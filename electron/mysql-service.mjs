/**
 * 桌面客户端 MySQL 服务（Electron 主进程）
 *
 * 渲染进程经 preload 暴露的 desktopBridge.invoke(op, args) 调到这里；
 * 连接与 SQL 执行逻辑直接复用 bridge-core（与 WS 桥同一套 mysql2 实现）。
 * 桌面形态下用户完全拥有应用，无需 WS 桥的主机白名单限制。
 * 协议与 WS 桥对齐：op ∈ connect / query / saveRows / close。
 */
import { assertReadable } from '../bridge/policy.mjs'
import { createMysqlConn, mysqlDriver } from '../bridge/bridge-core.mjs'
import { cancelQuery, enqueue, querySession, saveRows } from '../bridge/session.mjs'

const conns = new Map()

async function opConnect({ connId, host = '127.0.0.1', port = 3306, user = 'root', password = '', database, environment, readOnly } = {}) {
  if (!connId) throw Object.assign(new Error('缺少 connId'), { code: 0 })
  await opClose({ connId }) // 幂等：重连前先清理旧连接
  const opts = { host, port, user, password, database, environment, readOnly }
  const { conn, serverVersion } = await createMysqlConn(opts)
  conns.set(connId, { conn, serverVersion, opts, database })
  return { serverVersion }
}

async function opQuery(op, args) {
  const rec = conns.get(args.connId)
  if (!rec) throw new Error('尚未连接数据库，请重新连接')
  if (op === 'saveRows') assertReadable(rec.opts)
  return enqueue(rec, () => op === 'saveRows'
    ? saveRows(rec.conn, args)
    : querySession(rec, String(args.sql ?? ''), args.schema, mysqlDriver, args.maxRows))
}

async function opClose({ connId } = {}) {
  const rec = conns.get(connId)
  if (!rec) return {}
  conns.delete(connId)
  const stopping = rec.active && cancelQuery(rec, mysqlDriver)
  rec.closed = true
  if (stopping) await stopping.catch(() => {})
  await rec.tail
  try { await rec.conn.end() } catch { try { rec.conn.destroy() } catch { /* noop */ } }
  return {}
}

/** 退出前释放全部数据库连接 */
export function closeAllConns() {
  for (const id of [...conns.keys()]) void opClose({ connId: id })
}

/** 渲染进程 RPC 入口（由 electron/main.mjs 注册到 ipcMain.handle） */
export async function handleMysqlOp(op, args) {
  switch (op) {
    case 'connect': return opConnect(args)
    case 'cancel': return cancelQuery(conns.get(args.connId), mysqlDriver)
    case 'query': case 'saveRows': return opQuery(op, args)
    case 'close': return opClose(args)
    default: throw Object.assign(new Error(`未知操作 ${op}`), { code: 0 })
  }
}
