// 仅在显式指定的测试实例中运行，创建独立随机数据库并在结束时清理。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'vite'
import mysql from 'mysql2/promise'
import { handleMysqlOp } from '../electron/mysql-service.mjs'
import { randomUUID } from 'node:crypto'

const socketPath = process.env.MWS_TEST_SOCKET
test('MySQL 实例 · 精度、原值冲突、回滚、标签页事务和取消', {skip:!socketPath}, async t => {
  const connect = mysql.createConnection.bind(mysql)
  t.mock.method(mysql,'createConnection',opts => connect({...opts,socketPath}))
  const db = 'mws_' + randomUUID().replaceAll('-','')
  const setup = await connect({socketPath,user:'root'})
  await setup.query('CREATE DATABASE '+db)
  const rpc = (connId,op,args={}) => handleMysqlOp(op,{connId,...args})
  const run = (sql,connId='a') => rpc(connId,'query',{sql,schema:db,maxRows:3})
  t.after(async () => {
    await Promise.all(['a','b','prod'].map(id=>rpc(id,'close')))
    await setup.query('DROP DATABASE '+db)
    await setup.end()
  })
  for (const id of ['a','b']) await rpc(id,'connect',{database:db})
  await run('CREATE TABLE t (tenant INT, id BIGINT UNSIGNED, note VARCHAR(32), PRIMARY KEY(id,tenant)) ENGINE=InnoDB')
  const id = '18446744073709551615'
  await run("INSERT INTO t VALUES (1,"+id+",'Old'),(2,2,'Keep'),(3,3,NULL),(4,4,'End')")
  const read = () => run('SELECT * FROM t ORDER BY tenant')
  const rs = await read()
  assert.equal(rs.truncated,true)
  assert.equal(rs.rows.length,3)
  assert.equal(rs.rows[0][1],id)
  assert.deepEqual(rs.columns[0].primaryKey.sort(),['id','tenant'])
  const save = (...rows) => rpc('a','saveRows',{table:'t',schema:db,rows})
  const row = {kind:'update',keys:[['tenant',1],['id',id]],changes:[['note','New']],original:[['note','Old']]}
  const conflict = {...row,keys:[['tenant',2],['id','2']],original:[['note','keep']]}
  await assert.rejects(save(row,conflict),/记录已变更/)
  assert.equal((await read()).rows[0][2],'Old')
  await save(row,{kind:'delete',keys:[['tenant',3],['id','3']],changes:[],original:[['note',null]]},
    {kind:'insert',keys:[],changes:[['id','5'],['tenant',5],['note','']]})
  assert.equal((await read()).rows[0][2],'New')
  assert.equal((await run('SELECT note FROM t WHERE tenant=5')).rows[0][0],'')
  assert.equal((await run('START TRANSACTION')).transaction,true)
  await run("UPDATE t SET note='uncommitted' WHERE tenant=1")
  await assert.rejects(save(row),/事务/)
  assert.equal((await run('SELECT note FROM t WHERE tenant=1','b')).rows[0][0],'New')
  assert.equal((await run('ROLLBACK')).transaction,false)
  assert.equal((await read()).rows[0][2],'New')
  // 用真实列元数据生成 DDL，验证仅改注释不会重排联合主键或清除列属性。
  const vite = await createServer({configFile:false,server:{middlewareMode:true,ws:false,hmr:false,watch:null},optimizeDeps:{noDiscovery:true}})
  t.after(() => vite.close())
  const { IpcAdapter } = await vite.ssrLoadModule('/src/adapters/ipc/index.ts')
  const { draftFromColumn, designAlterSql } = await vite.ssrLoadModule('/src/core/tableDesign.ts')
  const ad = new IpcAdapter({id:'a'})
  ad.execute = sql => rpc('a','query',{sql,schema:db})
  await run("CREATE TABLE design_test (a INT, b INT, note VARCHAR(30) COLLATE utf8mb4_bin DEFAULT ' NULL ', ts TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3), PRIMARY KEY(b,a), INDEX note_ix(note(5) DESC)) ENGINE=InnoDB")
  const origColumns = await ad.getColumns(db,'design_test')
  const origPK = await ad.getPK(db,'design_test')
  const indexes = await ad.getIndexes(db,'design_test')
  assert.deepEqual(indexes[0].cols,['note(5) DESC'])
  const drafts = origColumns.map((c,i) => draftFromColumn(c,String(i)))
  const gen = () => designAlterSql({schema:db,table:'design_test',newTable:'design_test',origColumns,origPK,origComment:'',newComment:'',drafts}).sql
  assert.equal(gen(),'')
  drafts[2].comment = drafts[3].comment = 'edited'
  await run(gen())
  const updated = await ad.getColumns(db,'design_test')
  assert.deepEqual(await ad.getPK(db,'design_test'),['b','a'])
  assert.deepEqual(updated.map(c=>({...c,comment:''})),origColumns)
  assert.equal(updated[3].comment,'edited')
  await rpc('prod','connect',{database:db,environment:'production',readOnly:false})
  const prod = sql => rpc('prod','query',{sql,schema:db})
  assert.equal(Number((await prod('SELECT @@transaction_read_only')).rows[0][0]),1)
  await assert.rejects(prod('DELETE FROM t'),/只读/)
  await assert.rejects(rpc('prod','saveRows',{schema:db,table:'t',rows:[row]}),/只读/)
  assert.ok((await prod('EXPLAIN SELECT * FROM t')).rows.length)
  const { sessions, slowQueries, stopSession } = await vite.ssrLoadModule('/src/core/monitor.ts')
  const inspect = {execute:prod}
  assert.ok((await sessions(inspect)).some(r=>r.own))
  assert.ok((await slowQueries(inspect,'digest',0)).some(r=>r.sql))
  assert.ok(Array.isArray(await slowQueries(inspect,'log',0)))
  const worker = await connect({socketPath,user:'root',database:db})
  t.after(() => worker.destroy())
  const long = assert.rejects(worker.query('SELECT SLEEP(5) FROM t'), e=>e.errno===1317)
  await new Promise(r=>setTimeout(r,100))
  const victim = (await sessions(ad)).find(r=>r.id===worker.threadId)
  assert.equal(victim.command,'Query')
  await stopSession({},ad,victim,false)
  await long
  const idle = (await sessions(ad)).find(r=>r.id===worker.threadId)
  const ended = new Promise(resolve=>worker.once('error',resolve))
  await stopSession({},ad,idle,true)
  await ended
  const prodThread = Number((await prod('SELECT CONNECTION_ID()')).rows[0][0])
  await setup.query('KILL CONNECTION '+prodThread)
  await new Promise(resolve=>setTimeout(resolve,50))
  await prod('SELECT 1')
  assert.equal(Number((await prod('SELECT @@transaction_read_only')).rows[0][0]),1)
  // 实际切换到非默认库，终止测试线程后检查安全探测是否恢复该库。
  await run('USE information_schema')
  const probe = sql => rpc('a','query',{sql,maxRows:3})
  const thread = Number((await probe('SELECT CONNECTION_ID()')).rows[0][0])
  await setup.query('KILL CONNECTION ' + thread)
  await new Promise(resolve=>setTimeout(resolve,50))
  assert.equal((await probe('SELECT DATABASE()')).rows[0][0],'information_schema')
  const sleep = assert.rejects(run('SELECT SLEEP(4) FROM t'), /停止/)
  await new Promise(resolve=>setTimeout(resolve,150))
  await rpc('a','cancel')
  await sleep
  assert.equal((await run('SELECT DATABASE()')).rows[0][0],db)
})
