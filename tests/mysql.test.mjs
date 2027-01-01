import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'vite'
import mysql from 'mysql2/promise'
import { EventEmitter, once } from 'node:events'
import { handleSession, execQueryOnConn } from '../bridge/bridge-core.mjs'
import { handleMysqlOp } from '../electron/mysql-service.mjs'
import { saveRows, enqueue } from '../bridge/session.mjs'

const id = '18446744073709551615'
const update = 'WITH c AS (SELECT 1 AS id) UPDATE t JOIN c USING(id) SET n=n+1'

for (const mode of ['desktop', 'ws']) {
  test(mode + ' 恢复目标库，断线时不重放写操作', async t => {
    const calls = []
    let drop = false
    t.mock.method(mysql, 'createConnection', async opts => {
      assert.equal(opts.supportBigNumbers && opts.bigNumberStrings, true)
      let db = opts.database
      return {
        on() {}, destroy() {}, async end() {},
        async query(sql) {
          if (sql === 'SELECT VERSION()') return [[['mock']]]
          if (sql.startsWith('USE ')) db = sql.split('`')[1]
          calls.push([db, sql])
          if (drop) {
            drop = false
            throw Object.assign(new Error('lost'), { code: 'ECONNRESET' })
          }
          if (sql === 'SELECT DATABASE()') return [[[db]], [{}]]
          return [{ affectedRows: 1 }]
        },
      }
    })
    const ws = Object.assign(new EventEmitter(), {
      readyState: 1, OPEN: 1, send: data => ws.emit('reply', JSON.parse(data)), close() {},
    })
    if (mode === 'ws') await handleSession(ws)
    const rpc = async (op, args) => {
      if (mode === 'desktop') return handleMysqlOp(op, { connId: 'test', ...args })
      const reply = once(ws, 'reply')
      ws.emit('message', JSON.stringify({ op, args, id: 1 }))
      const [res] = await reply
      if (!res.ok) throw new Error(res.error.message)
      return res.data
    }
    await rpc('connect', { database: 'a' })
    t.after(() => mode === 'desktop' ? rpc('close') : void ws.emit('close'))
    await rpc('query', { sql: 'SELECT 1', schema: 'b' })
    drop = true
    assert.equal((await rpc('query', { sql: 'SELECT DATABASE()' })).rows[0][0], 'b')
    for (const sql of [update, 'WITH c AS (SELECT 1) DELETE FROM t', 'UPDATE t SET n=n+1', 'SELECT f()']) {
      drop = true
      await assert.rejects(rpc('query', { sql }), /结果未知/)
      assert.equal(calls.filter(c => c[1] === sql).length, 1)
    }
    assert.ok(calls.every(c => c[0] === 'b'))
    assert.equal((await rpc('query', { sql: 'USE `other`' })).database, 'other')
    await rpc('query', { sql: 'SELECT 1', schema: 'b' })
    assert.equal(calls.at(-1)[0], 'b')
  })
}

const row = { keys: [['tenant', 1], ['id', id]], changes: [['note', "O'Brien"]] }
const batch = { schema: 'b', table: 't', rows: [row, { ...row, keys: [['tenant', 2], ['id', id]] }] }
function fixture({ status = 2, engine = 'InnoDB', fail = false, affected = 1 } = {}) {
  const events = []
  return {
    events,
    async query(sql) {
      if (sql === 'DO 0') return [{ serverStatus: status }]
      if (sql.startsWith('SHOW CREATE')) return [[['t', 'CREATE TABLE `t` (\n id bigint\n) ENGINE=' + engine]]]
      if (sql.startsWith('SHOW INDEX')) return [[['t', 0, 'PRIMARY', 1, 'tenant'], ['t', 0, 'PRIMARY', 2, 'id']]]
      assert.match(sql, /^SELECT 1 FROM/)
    },
    async beginTransaction() { events.push('begin') },
    async commit() { events.push('commit') },
    async rollback() { events.push('rollback') },
    async execute(sql, params) {
      assert.equal(sql, 'UPDATE `b`.`t` SET `note` = ? WHERE `tenant` = ? AND `id` = ?')
      assert.equal(params[2], id)
      events.push(params[1])
      if (fail && params[1] === 2) throw new Error('conflict')
      return [{ affectedRows: affected }]
    },
  }
}

test('按完整联合主键参数化保存，同一会话的其他查询等待提交', async () => {
  const conn = fixture()
  await Promise.all([enqueue(conn, () => saveRows(conn, batch)), enqueue(conn, () => conn.events.push('next'))])
  assert.deepEqual(conn.events, ['begin', 1, 2, 'commit', 'next'])
})

test('任一行失败、主键不全、记录丢失或引擎不支持时回滚', async () => {
  for (const options of [{ fail: true }, { affected: 0 }, { affected: 2 }, { engine: 'MyISAM' }, { partial: true }]) {
    const conn = fixture(options)
    const data = options.partial ? { ...batch, rows: [{ ...row, keys: [row.keys[0]] }] } : batch
    await assert.rejects(saveRows(conn, data), /conflict|匹配行数|InnoDB|完整主键/)
    assert.equal(conn.events.at(-1), 'rollback')
    assert.ok(!conn.events.includes('commit'))
    if (options.fail) assert.deepEqual(conn.events, ['begin', 1, 2, 'rollback'])
  }
})

test('不隐式提交用户事务', async () => {
  for (const status of [0, 1, 3]) {
    const conn = fixture({ status })
    await assert.rejects(saveRows(conn, batch), /事务/)
    assert.deepEqual(conn.events, [])
  }
})

test('前端校验完整联合主键，保留 BIGINT，避免给 WITH 写语句加 LIMIT', async t => {
  const vite = await createServer({ configFile: false, server: { middlewareMode: true, ws: false, hmr: false, watch: null }, optimizeDeps: { noDiscovery: true } })
  t.after(() => vite.close())
  const { checkEditable } = await vite.ssrLoadModule('/src/core/editability.ts')
  const { parseCellValue, buildUpdates, isQueryStatement } = await vite.ssrLoadModule('/src/core/sql.ts')
  const fields = ['id', 'tenant', 'note'].map((orgName, i) => ({
    orgName, name: i ? orgName : 'alias', type: i ? 253 : 8, flags: i < 2 ? 2 : 0, orgTable: 't', schema: 'b',
  }))
  const result = await execQueryOnConn({ query: async sql => sql === 'SELECT * FROM t'
    ? [[[id, 'x', 'abc']], fields]
    : [fields.map(f => ['b', 't', f.orgName, '', f.flags ? 'PRI' : ''])] }, 'SELECT * FROM t')
  const rs = { ...result, kind: 'query', sql: 'SELECT * FROM t' }
  assert.equal(checkEditable(rs).ok, true)
  assert.equal(checkEditable({ ...rs, columns: [rs.columns[0], rs.columns[2]] }).ok, false)
  assert.equal(parseCellValue(rs.columns[0], id), id)
  assert.match(buildUpdates('t', rs.columns, rs.rows, [0, 1])[0], /`id` = 18446744073709551615 AND/)
  assert.equal(isQueryStatement(update), false)
  assert.equal(isQueryStatement('WITH c AS (SELECT 1) SELECT * FROM c'), true)
})

test('提交响应丢失时告知结果未知，不重复提交', async () => {
  const conn = fixture()
  conn.commit = async () => {
    conn.events.push('commit')
    throw new Error('connection lost')
  }
  await assert.rejects(saveRows(conn, batch), /结果未知/)
  assert.deepEqual(conn.events, ['begin', 1, 2, 'commit', 'rollback'])
})

test('WebSocket 生产模式在桥接端拒绝写入和结果集保存', async t => {
  const calls = []
  t.mock.method(mysql, 'createConnection', async () => ({
    on(){}, destroy(){},
    async query(sql) {
      calls.push(sql)
      return sql === 'SELECT VERSION()' ? [[['mock']]] : [{affectedRows:0}]
    },
  }))
  const socket = Object.assign(new EventEmitter(),{
    OPEN:1,readyState:1,close(){},send:data=>socket.emit('reply',JSON.parse(data)),
  })
  await handleSession(socket)
  const rpc = async (op,args) => {
    const reply = once(socket,'reply')
    socket.emit('message',JSON.stringify({op,args,id:1}))
    return (await reply)[0]
  }
  assert.equal((await rpc('connect',{environment:'production',readOnly:false})).data.protocol,3)
  for(const [op,args] of [['query',{sql:'UPDATE t SET n=1'}],['saveRows',{rows:[]}],['query',{sql:'SET SESSION TRANSACTION READ WRITE'}]]) {
    const response = await rpc(op,args)
    assert.equal(response.ok,false)
    assert.match(response.error.message,/只读/)
  }
  assert.deepEqual(calls,['SET SESSION TRANSACTION READ ONLY','SELECT VERSION()'])
  socket.emit('close')
})
