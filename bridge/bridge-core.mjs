import { isReadOnly, assertReadable } from './policy.mjs'
import { cancelQuery, enqueue, querySession, saveRows } from './session.mjs'
/**
 * MySQL 桥接核心（Web 与 Chrome 插件两种模式共用的实现）
 *
 * 浏览器安全模型禁止网页直连 TCP，本模块在 Node 侧用 mysql2 真正执行 SQL，
 * 通过 WebSocket 传输 JSON 结果。协议：{id, op, args} 请求 / {id, ok, data|error} 响应。
 *
 * 三个入口复用本模块：
 * - plugins/vite-plugin-mysql-bridge.mjs：挂到 Vite dev server（Web 开发模式）
 * - scripts/bridge-server.mjs：独立 Node 进程（Chrome 插件模式 / 生产部署）
 * - electron/mysql-service.mjs：Electron 主进程（桌面客户端，不走 WS，直接函数调用）
 *
 * 安全：默认仅允许本机访问的 MySQL 目标不做限制；如需白名单可设环境变量
 * MYSQL_BRIDGE_ALLOW（逗号分隔主机，或 * 表示任意）。
 */

import { WebSocketServer } from 'ws'
import mysql from 'mysql2/promise'

export const WS_PATH = '/__mysql_bridge'

export function log(...args) {
  console.log(new Date().toLocaleTimeString(), '[mysql-bridge]', ...args)
}

/** 目标主机白名单（空 = 不限制） */
const allowList = (process.env.MYSQL_BRIDGE_ALLOW || '')
  .split(',').map((s) => s.trim()).filter(Boolean)
const allowAll = allowList.includes('*')

function hostAllowed(host) {
  if (allowAll || allowList.length === 0) return true
  return allowList.some((h) => (h === 'localhost' ? '127.0.0.1' : h) === (host === 'localhost' ? '127.0.0.1' : host))
}

export function logAllowList() {
  if (allowList.length > 0 && !allowAll) log(`目标白名单: ${allowList.join(', ')}`)
}

const qesc = (s) => s.replace(/\\/g, '\\\\').replace(/'/g, "''")

/** mysql2 字段类型码 → 可读 SQL 类型名。
 *  mysql2 的 field.type 是协议数字码（如 253=VAR_STRING、3=LONG），
 *  前端表头类型标签与数值列判定（isNumericType）都需要真实类型名 */
const TYPE_NAMES = mysql.Types ?? {}
const TYPE_ALIASES = {
  DECIMAL: 'decimal', NEWDECIMAL: 'decimal',
  TINY: 'tinyint', SHORT: 'smallint', LONG: 'int', INT24: 'mediumint', LONGLONG: 'bigint',
  FLOAT: 'float', DOUBLE: 'double',
  TIMESTAMP: 'timestamp', DATETIME: 'datetime', DATE: 'date', NEWDATE: 'date', TIME: 'time', YEAR: 'year',
  VARCHAR: 'varchar', VAR_STRING: 'varchar', STRING: 'char',
  TINY_BLOB: 'tinytext', MEDIUM_BLOB: 'mediumtext', LONG_BLOB: 'longtext', BLOB: 'text',
  BIT: 'bit', JSON: 'json', ENUM: 'enum', SET: 'set', GEOMETRY: 'geometry', NULL: 'null',
}

function columnTypeName(t) {
  if (typeof t !== 'number') return String(t ?? '')
  const name = TYPE_NAMES[t]
  return String(TYPE_ALIASES[name] ?? name ?? t)
}

/** mysql2 字段 → 内部列元数据（含用于查注释的原始表/列名） */
function toColumnMeta(f) {
  const NOT_NULL = 1, PRI_KEY = 2, UNIQUE_KEY = 4, MULTIPLE_KEY = 8
  const flags = f.flags || 0
  const key = (flags & PRI_KEY) ? 'PRI' : (flags & UNIQUE_KEY) ? 'UNI' : (flags & MULTIPLE_KEY) ? 'MUL' : ''
  return {
    name: f.name,
    orgName: f.orgName || f.name,
    table: f.orgTable || f.table || '',
    schema: f.schema || '',
    type: columnTypeName(f.type),
    nullable: !(flags & NOT_NULL),
    key,
  }
}

/** 批量补齐字段注释（information_schema.COLUMNS.COLUMN_COMMENT） */
async function enrichComments(conn, cols) {
  const tableKeys = new Set()
  for (const c of cols) {
    if (c.schema && c.table && c.orgName) tableKeys.add(`${c.schema}\u0000${c.table}`)
  }
  if (!tableKeys.size) return
  const pairs = [...tableKeys].map((k) => {
    const [s, t] = k.split('\u0000')
    return `('${qesc(s)}', '${qesc(t)}')`
  })
  const [crows] = await conn.query(
    `SELECT TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, COLUMN_COMMENT, COLUMN_KEY
     FROM information_schema.COLUMNS
     WHERE (TABLE_SCHEMA, TABLE_NAME) IN (${pairs.join(', ')})`,
  )
  const primary = new Map()
  for (const [schema, table, name, , key] of crows) {
    const id = schema + '\0' + table
    if (!primary.has(id)) primary.set(id, [])
    if (key === 'PRI') primary.get(id).push(name)
  }
  const cmap = new Map()
  for (const r of crows) cmap.set(`${r[0]}\u0000${r[1]}\u0000${r[2]}`, String(r[3] ?? ''))
  for (const c of cols) {
    if (c.schema && c.table && c.orgName) {
      c.primaryKey = primary.get(c.schema + '\0' + c.table)
      c.comment = cmap.get(`${c.schema}\u0000${c.table}\u0000${c.orgName}`) || ''
    }
  }
}

/** 内部列元数据 → 发往前端的精简结构 */
function toWireColumn(c) {
  return {
    name: c.name,
    /* 原始列名（SELECT id AS uid 时 orgName=id），按主键生成 UPDATE 必须用它 */
    orgName: c.orgName || c.name,
    type: c.type,
    nullable: c.nullable,
    key: c.key,
    primaryKey: c.primaryKey,
    comment: c.comment || '',
    /* 结果集编辑需要定位来源表（按主键生成 UPDATE） */
    table: c.table || '',
    schema: c.schema || '',
  }
}

/** 建立 mysql2 连接并完成版本探测（WS 桥与桌面端共用） */
export async function createMysqlConn({ host = '127.0.0.1', port = 3306, user = 'root', password = '', database, environment, readOnly } = {}) {
  const conn = await mysql.createConnection({
    host,
    port: Number(port),
    user,
    password,
    database: database || undefined,
    connectTimeout: 10_000,
    charset: 'utf8mb4',
    supportBigNumbers: true,
    bigNumberStrings: true,
    dateStrings: true, // 日期按字符串返回，避免时区歧义
    rowsAsArray: true, // 与前端 ExecResult.rows: unknown[][] 对齐
    /* TCP keepalive：空闲一段时间后中间 NAT/防火墙会悄悄丢弃映射，
       下一次查询写进半开连接只能等 read ETIMEDOUT；keepalive 维持链路活性 */
    enableKeepAlive: true,
    keepAliveInitialDelay: 30_000,
  })
  // 空闲时的致命错误没有在途 query 接收，留给下一条命令走重连流程。
  conn.on('error', err => log('MySQL 连接异常', err.code))
  try {
    if (isReadOnly({ environment, readOnly })) await conn.query('SET SESSION TRANSACTION READ ONLY')
    const [vrows] = await conn.query('SELECT VERSION()')
    return { conn, serverVersion: String(vrows[0][0]) }
  } catch (err) {
    conn.destroy()
    throw err
  }
}

/** 连接已死亡（空闲被服务器/NAT 掐断、进程崩溃等）判定；WS 桥与桌面端共用 */
export function isDeadConnError(e) {
  const code = String(e?.code ?? '')
  return !!e?.fatal
    || code === 'PROTOCOL_CONNECTION_LOST' || code === 'ECONNRESET' || code === 'EPIPE' || code === 'ETIMEDOUT'
    || /read ETIMEDOUT|connection lost/i.test(String(e?.message ?? ''))
}

export const mysqlDriver = { connect: createMysqlConn, execute: execQueryOnConn, isDead: isDeadConnError }

function readBounded(connection, sql, maxRows) {
  // 流式模式下 mysql2 会把断线错误直接发给连接，已关闭时甚至在 query 返回前同步发出。
  let fail
  return new Promise((resolve, reject) => {
    fail = reject
    connection.once('error', fail)
    connection.once('end', onEnd)
    let fields, header
    const rows = []
    let truncated = false
    const query = connection.query(sql)
    query.on('fields', columns => { if (!fields) fields = columns })
    query.on('result', (row, index) => {
      if (!Array.isArray(row)) { header = row; return }
      if (index > 0 || rows.length >= maxRows) { truncated = true; return }
      rows.push(row)
    })
    query.on('error', reject)
    query.on('end', () => resolve([fields ? rows : header, fields, truncated]))
  }).finally(() => {
    connection.off('error', fail)
    connection.off('end', onEnd)
  })

  function onEnd() {
    fail(Object.assign(new Error('连接已断开'), { fatal: true }))
  }
}

/** 在既有连接上执行单条 SQL，整理为前端 ExecResult 形状（WS 桥与桌面端共用） */
export async function execQueryOnConn(conn, sql, maxRows) {
  // 用户查询按行消费，显式大 LIMIT 也不将全部记录留在内存或发送给渲染进程。
  const bounded = Number.isSafeInteger(maxRows) && maxRows > 0 && conn.connection
  const [rows, fields, truncated] = bounded
    ? await readBounded(conn.connection, sql, Math.min(maxRows, 20001))
    : await conn.query(sql)
  const isResultSet = Array.isArray(rows) && Array.isArray(fields)
  if (!isResultSet) {
    return {
      columns: [], rows: [], rowCount: 0,
      transaction: rows?.serverStatus == null ? undefined : !!(rows.serverStatus & 1) || !(rows.serverStatus & 2),
      affected: Number(rows?.affectedRows ?? 0),
      info: String(rows?.info ?? ''),
    }
  }
  let columns = (fields || []).map(toColumnMeta)
  try { await enrichComments(conn, columns) } catch { /* 注释获取失败不影响结果展示 */ }
  columns = columns.map(toWireColumn)
  return { columns, truncated, rows: rows || [], rowCount: (rows || []).length, affected: 0, info: '' }
}

/** 单个 WS 会话 = 一条 mysql2 连接（作为 ws 的 connection 处理器使用） */
export async function handleSession(ws) {
  let session
  let closed = false

  const send = (obj) => {
    if (!closed && ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify(obj))
    }
  }

  ws.on('message', async (raw) => {
    let msg
    try {
      msg = JSON.parse(raw.toString())
    } catch {
      send({ id: 0, ok: false, error: { code: 0, message: '无效的 JSON 消息' } })
      return
    }
    const { id, op, args } = msg || {}
    try {
      if (op === 'connect') {
        const { host = '127.0.0.1', port = 3306, user = 'root', password = '', database } = args || {}
        if (!hostAllowed(host)) {
          throw Object.assign(new Error(`目标 ${host} 不在 MYSQL_BRIDGE_ALLOW 白名单中`), { code: 0 })
        }
        log(`连接 ${user}@${host}:${port}${database ? '/' + database : ''}`)
        const opts = { host, port, user, password, database, environment: args?.environment, readOnly: args?.readOnly }
        const created = await createMysqlConn(opts)
        if (closed) return created.conn.destroy()
        if (session) { session.closed = session.socketClosed = true; session.conn.destroy() }
        session = { ...created, database, opts }
        send({ id, ok: true, data: { serverVersion: created.serverVersion, protocol: 3 } })
        return
      }

      if (op === 'cancel') {
        await cancelQuery(session, mysqlDriver)
        send({ id, ok: true, data: {} })
        return
      }
      if (op === 'query' || op === 'saveRows') {
        const current = session
        if (!current) throw new Error('尚未连接数据库，请重新连接')
        if (op === 'saveRows') assertReadable(current.opts)
        const data = await enqueue(current, () => op === 'saveRows'
          ? saveRows(current.conn, args)
          : querySession(current, String(args?.sql ?? ''), args?.schema, mysqlDriver, args?.maxRows))
        send({ id, ok: true, data })
        return
      }

      if (op === 'close') {
        teardown()
        return
      }

      send({ id, ok: false, error: { code: 0, message: `未知操作 ${op}` } })
    } catch (e) {
      const err = e || {}
      send({
        id,
        ok: false,
        error: {
          code: err.errno ?? err.code ?? 0,
          message: err.message || String(e),
          fatal: !!err.fatal,
        },
      })
    }
  })

  function teardown() {
    if (closed) return
    closed = true
    if (session) {
      session.closed = session.socketClosed = true
      session.conn.destroy()
      session = undefined
    }
    try { ws.close() } catch { /* noop */ }
  }

  ws.on('close', () => {
    log('会话关闭')
    teardown()
  })
  ws.on('error', () => teardown())
}

/** 通用升级分发：在给定 http server 上挂 WS 端点（其余 upgrade 请求原样交回） */
export function attachWebSocketServer(httpServer, { path = WS_PATH, onPath } = {}) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 })
  wss.on('connection', handleSession)
  httpServer.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url || '/', 'http://localhost')
    if (url.pathname !== path) {
      onPath?.(req, socket, head) // 非 WS_PATH 的 upgrade（如 HMR）交还给调用方
      return
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req))
  })
  return wss
}
