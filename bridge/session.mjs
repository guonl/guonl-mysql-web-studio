import { assertReadable } from './policy.mjs'
import { rowSql } from './row-sql.mjs'
const ident = name => '`' + name.replace(/`/g, '``') + '`'

// 只有可以确定无副作用的探测语句才允许在新会话中重放。
function canReplay(sql) {
  return /^\s*(?:SELECT\s+(?:1|VERSION\(\)|DATABASE\(\))|SHOW\s+DATABASES)\s*;?\s*$/i.test(sql)
}

// 前端超时不会取消已经到达服务端的请求，必须在服务端串行化整个操作。
export function enqueue(session, fn) {
  const task = (session.tail ?? Promise.resolve()).then(() => {
    if (session.closed) throw new Error('会话已关闭')
    return fn()
  })
  session.tail = task.catch(() => {})
  return task
}

// 取消必须绕过业务队列。只使用服务端记录的线程 ID，避免误停下一条命令。
export async function cancelQuery(session, driver) {
  const task = session?.active
  if (!task) return
  task.cancelled = true
  if (!task.executing) return
  if (!task.stop) task.stop = (async () => {
    const { conn } = await driver.connect({ ...session.opts, database: undefined })
    try {
      if (session.active !== task || !task.executing || session.socketClosed) return
      const id = session.conn.threadId
      if (!Number.isSafeInteger(id) || id <= 0) throw new Error('无法定位数据库线程')
      await conn.query('KILL QUERY ' + id)
    } finally {
      conn.destroy()
    }
  })()
  return task.stop
}

export async function querySession(session, sql, schema, driver, maxRows) {
  assertReadable(session.opts, sql)
  const task = { cancelled: false, executing: false }
  session.active = task
  const timer = setTimeout(() => {
    cancelQuery(session, driver).catch(() => {
      if (session.active === task && task.executing) session.conn.destroy()
    })
  }, 50000)
  try {
    return await runQuery(session, sql, schema, driver, task, maxRows)
  } finally {
    clearTimeout(timer)
    task.executing = false
    session.active = undefined
    // 取消请求到达数据库以后才能开始下一条查询。
    await task.stop?.catch(() => {})
  }
}

async function runQuery(session, sql, schema, driver, task, maxRows) {
  if (!sql.trim()) throw new Error('SQL 为空')
  const run = async () => {
    // 明确指定库时始终以调用方为准，不能假设缓存等于服务器当前库。
    if (schema && !/^\s*(?:COMMIT|ROLLBACK|USE)\b/i.test(sql)) {
      await session.conn.query('USE ' + ident(schema))
      session.database = schema
    }
    if (task.cancelled || session.closed) throw new Error('查询已停止')
    task.executing = true
    const result = await driver.execute(session.conn, sql, maxRows)
    task.executing = false
    if (result.transaction != null) session.transaction = result.transaction
    if (task.cancelled && result.columns?.length) throw new Error('查询已停止或超过时间上限')
    // 手工 USE 也要同步实际库名，包含转义标识符和前导注释。
    if (/^\s*(?:(?:\/\*[\s\S]*?\*\/|--[^\n]*|#[^\n]*)\s*)*USE\b/i.test(sql)) {
      session.database = undefined
      const [rows] = await session.conn.query('SELECT DATABASE()')
      session.database = result.database = rows[0][0]
    }
    return result
  }
  try {
    return await run()
  } catch (error) {
    task.executing = false
    if (error.errno === 1317 && task.cancelled) throw new Error('查询已停止或超过时间上限')
    if (session.closed || !driver.isDead(error)) throw error
    session.conn.destroy()
    const database = schema || session.database
    const created = await driver.connect({ ...session.opts, database })
    if (session.closed) {
      created.conn.destroy()
      throw error
    }
    Object.assign(session, created, { database })
    const transaction = session.transaction
    session.transaction = false
    if (!transaction && !task.cancelled && canReplay(sql)) return run()
    throw new Error('连接已重建，原会话和事务已失效。执行结果未知，请核实后再操作。')
  }
}

export async function saveRows(conn, { schema, table, rows }) {
  if (!schema || !table || !Array.isArray(rows) || !rows.length) throw new Error('缺少待保存的记录')
  // 在前端等待超时之前停止继续写入，避免长批次在用户重试时才提交。
  const deadline = Date.now() + 50000
  const checkDeadline = () => {
    if (Date.now() >= deadline) throw new Error('保存超时，已停止提交，请减少批次大小')
  }
  const target = ident(schema) + '.' + ident(table)
  // OK 包的 SERVER_STATUS_IN_TRANS / AUTOCOMMIT 位。START TRANSACTION 会隐式提交已有事务。
  const [status] = await conn.query('DO 0')
  if ((status.serverStatus & 3) !== 2) throw new Error('请先结束当前事务并开启自动提交，再保存结果集')
  await conn.beginTransaction()
  let committing = false
  try {
    // 持有表的元数据锁直到提交，防止校验后主键或引擎被修改。
    await conn.query('SELECT 1 FROM ' + target + ' LIMIT 0')
    const [ddl] = await conn.query('SHOW CREATE TABLE ' + target)
    if (!/^CREATE (?:TEMPORARY )?TABLE [\s\S]*?\n\) ENGINE=InnoDB\b/i.test(ddl[0]?.[1])) throw new Error('仅支持保存到可回滚的 InnoDB 表')
    const [indexes] = await conn.query('SHOW INDEX FROM ' + target)
    const pk = indexes.filter(row => row[2] === 'PRIMARY').map(row => row[4])
    if (!pk.length) throw new Error('表没有主键')
    for (const row of rows) {
      checkDeadline()
      const { kind = 'update', keys, changes } = row
      if (kind !== 'insert' && (keys.length !== pk.length || !pk.every(k => keys.some(([name, v]) => name === k && v != null)))) {
        throw new Error('缺少完整主键，请重新查询')
      }
      if (kind === 'update' && (!changes.length || changes.some(([name]) => pk.includes(name)))) throw new Error('修改列无效')
      if (kind === 'update' && row.original && !changes.every(([name]) => row.original.some(([n]) => n === name))) throw new Error('缺少修改前的字段值')
      const { sql, values } = rowSql(target, row)
      const [result] = await conn.execute(sql, values)
      if (result.warningStatus) throw new Error('数据库返回写入警告，请检查字段值和类型')
      if (result.affectedRows !== 1) throw new Error('记录已变更、删除或匹配行数异常，请重新查询')
    }
    checkDeadline()
    committing = true
    await conn.commit()
  } catch (err) {
    try { await conn.rollback() } catch { conn.destroy() }
    if (committing) throw new Error('提交结果未知，请刷新核实后再操作')
    throw err
  }
}
