import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'vite'
import { EventEmitter } from 'node:events'
import { cancelQuery, querySession } from '../bridge/session.mjs'
import { execQueryOnConn } from '../bridge/bridge-core.mjs'
import { rowSql } from '../bridge/row-sql.mjs'

let vite
const data = new Map()
const load = name => vite.ssrLoadModule('/src/' + name + '.ts')
before(async () => {
  globalThis.window = { innerHeight: 800, addEventListener() {}, setTimeout, clearTimeout, confirm: () => false }
  globalThis.localStorage = {
    getItem: k => data.get(k) ?? null, setItem: (k,v) => data.set(k,v), removeItem: k => data.delete(k),
  }
  vite = await createServer({ configFile: false, server: { middlewareMode: true, ws: false, hmr: false, watch: null }, optimizeDeps: { noDiscovery: true } })
})
after(() => vite.close())

test('当前语句按光标定位，保留字符串内的分号及存储过程体', async () => {
  const { splitStatements, currentStatement, appendLimit } = await load('core/sql')
  const doc = "SELECT ';';\nSELECT 2;\nDELETE FROM t;"
  assert.equal(currentStatement(doc, doc.indexOf('2')), 'SELECT 2')
  assert.equal(currentStatement(doc, 1), "SELECT ';'")
  assert.equal(currentStatement(doc, doc.length), 'DELETE FROM t')
  const script = 'DELIMITER $$\nCREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END$$\nDELIMITER ;\nSELECT 3;'
  assert.deepEqual(splitStatements(script), ['CREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END', 'SELECT 3'])
  assert.equal(appendLimit('SELECT * FROM t', 11, 10), 'SELECT * FROM t\nLIMIT 11 OFFSET 10')
})

test('AI 对事务、CTE 写操作及可能改变会话的语句要求确认', async () => {
  const { classifySql } = await load('ai/agent/guard')
  for (const s of ['COMMIT','ROLLBACK','SET autocommit=1','START TRANSACTION','USE db','WITH c AS (SELECT 1) DELETE FROM t','WITH c AS (SELECT 1) UPDATE t SET x=1','SELECT * FROM t FOR UPDATE']) {
    assert.ok(classifySql(s).level > 0, s)
  }
  assert.equal(classifySql("WITH c AS (SELECT 'delete') SELECT * FROM c").level, 0)
})

test('未改动的联合主键、字段属性、字面量和索引保持原样', async () => {
  const { draftFromColumn, designAlterSql, idxColsLiteral } = await load('core/tableDesign')
  const origColumns = ['a','b','ts','note'].map((name,i) => ({
    name, type: ['int','int','timestamp','varchar(20)'][i], key: i<2 ? 'PRI' : '', nullable: false,
    extra: i===2 ? 'on update CURRENT_TIMESTAMP(3)' : '', collation: i===3 ? 'utf8mb4_bin' : undefined,
    charset: i===3 ? 'utf8mb4' : undefined, defaultValue: i===3 ? ' NULL ' : undefined,
  }))
  const drafts = origColumns.map((c,i) => draftFromColumn(c,String(i)))
  const gen = () => designAlterSql({ schema:'test', table:'t', newTable:'t', origColumns, origPK:['b','a'], origComment:'', newComment:'', drafts }).sql
  assert.equal(gen(), '')
  drafts[2].comment = drafts[3].comment = 'new'
  assert.doesNotMatch(gen(), /PRIMARY KEY/)
  assert.match(gen(), /on update CURRENT_TIMESTAMP\(3\)/)
  assert.match(gen(), /CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL DEFAULT ' NULL '/)
  assert.equal(idxColsLiteral('name(10) DESC, id'), '`name`(10) DESC, `id`')
})

test('AI 返回实际结果，删除会话清理本地记录，替换连接清除旧结果', async () => {
  const { useStore } = await load('core/store')
  const cfg = { type:'demo', id:'demo', name:'demo', database:'shop' }
  const tab = { id:'tab', connId:'demo', schema:'shop', results:[{connId:'demo'}] }
  useStore.setState({ tabs:[tab], activeTabId:'tab', connections:[cfg] })
  const { runTool } = await load('ai/agent/tools')
  const { useAiStore, newMsg } = await load('ai/store')
  const result = await runTool('run_query', JSON.stringify({sql:'SELECT * FROM users LIMIT 2'}))
  assert.match(result, /行数：2/)
  const pending = runTool('run_query', JSON.stringify({sql:'COMMIT'}))
  assert.match(useAiStore.getState().pendingConfirm.target, /demo/)
  useStore.getState().upsertConnection({...cfg, database:'other'})
  assert.equal(useStore.getState().tabs[0].results.length, 0)
  useAiStore.getState().resolveConfirm('run')
  assert.match(await pending, /连接已变更/)
  const ai = useAiStore.getState()
  ai.append(newMsg('user','dummy'))
  ai.deleteSession(ai.sessionId)
  assert.equal(data.has('mws.v1.ai.session.' + ai.sessionId), false)
})

test('演示库分页通过 OFFSET 更换同一个结果页，拒绝确认不执行', async () => {
  const { useStore } = await load('core/store')
  const { runTabSql } = await load('core/connOps')
  const cfg = { type:'demo', id:'demo2', name:'demo', database:'shop' }
  const tab = { id:'page', connId:cfg.id, schema:'shop', results:[], sql:'SELECT * FROM users ORDER BY id' }
  useStore.setState({ tabs:[tab], activeTabId:tab.id, connections:[cfg] })
  await runTabSql(tab.id, undefined, {size:2})
  const results = () => useStore.getState().tabs[0].results
  const first = results()[0]
  assert.equal(first.page.more, true)
  await runTabSql(tab.id, tab.sql, {size:2, page:{result:first, offset:2}})
  assert.equal(results().length, 1)
  assert.notEqual(results()[0].rows[0][0], first.rows[0][0])
  await runTabSql(tab.id, 'DELETE FROM users')
  assert.equal(results().length, 1)
})

test('标签页连接隔离，同一页复用，释放后重新建连', async () => {
  const { tabSession, releaseTab } = await load('core/tabSessions')
  const cfg = {id:'c'}
  const create = options => ({ id:options.id, connect: async () => {}, close: async () => {} })
  const a = await tabSession('a',cfg,create)
  assert.equal(await tabSession('a',cfg,create),a)
  assert.notEqual((await tabSession('b',cfg,create)).id,a.id)
  releaseTab('a')
  assert.notEqual(await tabSession('a',cfg,create),a)
})

test('停止查询通过独立控制连接执行，完成后不再发送取消', async () => {
  const session = {conn:{threadId:41}, opts:{}}
  let fail
  const commands = []
  const driver = {
    execute: () => new Promise((_,reject) => { fail = reject }),
    connect: async () => ({conn:{query: async sql => { commands.push(sql); fail({errno:1317}) }, destroy() {}}}),
    isDead: () => false,
  }
  const task = querySession(session, 'SELECT SLEEP(5)', undefined, driver)
  await cancelQuery(session,driver)
  await assert.rejects(task,/停止/)
  await cancelQuery(session,driver)
  assert.deepEqual(commands,['KILL QUERY 41'])
})

test('大结果集按行消费并限制返回数量', async () => {
  const q = new EventEmitter()
  const connection = Object.assign(new EventEmitter(), {query: () => q})
  const result = execQueryOnConn({connection}, 'SELECT 1', 2)
  q.emit('fields',[{name:'i'}])
  for (let i=0;i<100;i++) q.emit('result',[i],0)
  q.emit('end')
  const r = await result
  assert.deepEqual(r.rows, [[0],[1]])
  assert.ok(r.truncated)
  assert.equal(connection.listenerCount('error'), 0)
  connection.query = () => { connection.emit('error',new Error('closed')); return new EventEmitter() }
  await assert.rejects(execQueryOnConn({connection}, 'SELECT 1', 2), /closed/)
  assert.equal(connection.listenerCount('error'), 0)
})

test('结果集变更区分空字符串与 NULL，更新和删除核对原值，新增保留默认值', async () => {
  const { emptyDraft, editCell, prepareRows } = await load('core/rowEdits')
  const rs = {columns:['id','note'].map(name => ({name,schema:'db',table:'t',type:'varchar',nullable:true})), rows:[['1','old'],['2',''],['3',null]]}
  const d = emptyDraft()
  editCell(rs,d,0,1,'')
  editCell(rs,d,1,1,null)
  d.removed.add(2)
  d.added++
  editCell(rs,d,3,1,'NULL')
  const { batch, preview } = prepareRows(rs,[0],d)
  assert.deepEqual(batch.rows.map(r=>r.kind), ['update','update','delete','insert'])
  assert.deepEqual(rowSql('t',batch.rows[0]).values,['','1','old'])
  assert.deepEqual(rowSql('t',batch.rows[1]).values,[null,'2',''])
  assert.match(preview,/DELETE FROM .*<=> NULL/)
  assert.match(preview,/INSERT INTO .*\(`note`\) VALUES \('NULL'\)/)
})

test('生产环境强制只读，选择只读后限制同样覆盖 AI 与整批执行', async () => {
  const { permitsRead, isReadOnly } = await import('../bridge/policy.mjs')
  const { aiMode } = await load('core/environment')
  const { useStore } = await load('core/store')
  const { runTabSql } = await load('core/connOps')
  const { runTool } = await load('ai/agent/tools')
  const { useAiStore } = await load('ai/store')
  for (const sql of ["SELECT 'UPDATE' AS s;",'WITH c AS (SELECT 1) SELECT * FROM c','SHOW FULL PROCESSLIST','EXPLAIN SELECT * FROM t','DESC t','USE db']) {
    assert.equal(permitsRead(sql),true,sql)
  }
  for (const sql of ['UPDATE t SET n=1','SET autocommit=0','WITH c AS (SELECT 1) DELETE FROM t','KILL 5','DROP TABLE t','SELECT * FROM t FOR UPDATE','CALL p()','SELECT 1; SELECT 2','EXPLAIN ANALYZE SELECT * FROM t']) {
    assert.equal(permitsRead(sql),false,sql)
  }
  const cfg = { id:'protected', environment:'production', readOnly:false, aiAccess:'confirm', type:'ws', name:'test' }
  assert.equal(isReadOnly(cfg),true)
  assert.equal(aiMode(cfg),'read')
  assert.equal(aiMode({...cfg,aiAccess:'assist'}),'assist')
  assert.equal(isReadOnly({environment:'test'}),false)
  const tab = {id:'locked',connId:cfg.id,results:[]}
  useStore.setState({connections:[cfg],tabs:[tab],activeTabId:tab.id})
  await runTabSql(tab.id,'SELECT 1; UPDATE t SET n=2')
  assert.equal(useStore.getState().runtime[cfg.id],undefined)
  assert.match(await runTool('run_query',JSON.stringify({sql:'DELETE FROM t'})),/只读/)
  assert.match(await runTool('sample_data',JSON.stringify({table:'t'})),/禁止/)
  const pending=runTool('run_query',JSON.stringify({sql:'SELECT * FROM t'}))
  assert.equal(useAiStore.getState().pendingConfirm.allowRemember,false)
  useAiStore.getState().resolveConfirm('deny')
  await pending
  useStore.setState({connections:[{...cfg,aiAccess:'assist'}]})
  assert.match(await runTool('list_schemas','{}'),/仅建议/)
})

test('会话管理排除自身、只读连接和已更换 SQL 的目标', async () => {
  const { sessions,stopSession } = await load('core/monitor')
  const calls = []
  let query='SELECT 1'
  const ad = {execute: async sql => {
    calls.push(sql)
    if(sql.startsWith('SELECT')) return {rows:[[23]]}
    return {columns:['Id','User','Host','Command','Info','Time'].map(name=>({name})),
      rows:[[23,'mysql','localhost','Query','SHOW FULL PROCESSLIST',0],[25,'test','local','Query',query,2]]}
  }}
  const list=await sessions(ad)
  const other=list.find(r=>r.id===25)
  await assert.rejects(stopSession({},ad,list.find(r=>r.own),true),/不可操作/)
  await assert.rejects(stopSession({environment:'production'},ad,other,false),/只读/)
  query='SELECT 2'
  await assert.rejects(stopSession({},ad,other,false),/已改变/)
  assert.ok(!calls.some(sql=>sql.startsWith('KILL')))
})

test('诊断草稿去掉常见字面值和注释，本地风险报告识别全表修改', async () => {
  const {maskSql,riskReview} = await load('ai/diagnostics')
  assert.equal(maskSql("SELECT * FROM t WHERE name='Alice' AND n=12"),"SELECT * FROM t WHERE name=? AND n=?")
  assert.doesNotMatch(maskSql('SELECT 1 /* sample */'),/sample/)
  assert.match(riskReview("UPDATE t SET n=2"),/全表变更/)
})

test('独立诊断和仅建议使用模拟模型，不携带数据库工具、历史记录或自动上下文', async t => {
  const { useStore } = await load('core/store')
  const { useAiStore, newMsg } = await load('ai/store')
  const { runAgentTurn } = await load('ai/agent/loop')
  const requests = []
  t.mock.method(globalThis,'fetch',async (_url,req) => {
    requests.push(JSON.parse(req.body))
    return new Response('data: {"choices":[{"delta":{"content":"诊断完成"}}]}\n\ndata: [DONE]\n\n')
  })
  useAiStore.getState().append(newMsg('user','旧会话内容'))
  for (const standalone of [true,false]) {
    const cfg = {id:'analysis',name:'私有连接名',type:'ws',aiAccess:standalone?'confirm':'assist'}
    useStore.setState({connections:[cfg],tabs:[{id:'a',connId:cfg.id}],activeTabId:'a'})
    await runAgentTurn('分析 SQL',standalone)
    const req=requests.at(-1)
    assert.equal(req.tools,undefined)
    assert.equal(req.messages.length,2)
    assert.doesNotMatch(JSON.stringify(req),/私有连接名|旧会话内容/)
    assert.equal(useAiStore.getState().messages.at(-1).content,'诊断完成')
  }
})
