import { isReadOnly, permitsRead, READ_ONLY_ERROR } from '../../bridge/policy.mjs'
import { environmentLabel } from './environment'
import { releaseTab, running, tabSession } from './tabSessions'
/* 连接编排与 SQL 执行调度 */
import { disposeAdapter, getAdapter, registerAdapter, useStore } from './store'
import type { ConnectionConfig, DriverAdapter, QueryTab, ResultSet } from './types'
import { DemoAdapter } from '../adapters/demo'
import { WsAdapter } from '../adapters/ws'
import { IpcAdapter } from '../adapters/ipc'
import { splitStatements, isReadOnlySql, isQueryStatement, hasTopLevelLimit, appendLimit } from './sql'
import { uid, fmtDuration } from './utils'
import { toast } from '../components/Toast'

/** 创建（或复用）连接的适配器并完成握手。
 *  按 connId 去重 in-flight 握手：断线后多标签并发执行只触发一次真正连接 */
const connecting = new Map<ConnectionConfig, Promise<DriverAdapter>>()

export async function ensureConnected(cfg: ConnectionConfig): Promise<DriverAdapter> {
  const st = useStore.getState()
  const existed = getAdapter(cfg)
  const rt = st.runtime[cfg.id]
  if (existed && rt?.status === 'connected') return existed
  const inflight = connecting.get(cfg)
  if (inflight) return inflight

  const task = (async (): Promise<DriverAdapter> => {
    st.setRuntime(cfg.id, { status: 'connecting', error: undefined })
    try {
      // 已有适配器则复用重连（connect 幂等）；否则新建
      const adapter: DriverAdapter = existed ?? (() => {
        const a = cfg.type === 'demo'
          ? new DemoAdapter(cfg.database || 'shop')
          : cfg.type === 'desktop'
            ? new IpcAdapter(cfg)
            : new WsAdapter(cfg)
        registerAdapter(cfg.id, a)
        return a
      })()
      const { serverVersion } = await adapter.connect()
      const schemas = await adapter.listSchemas()
      if (getAdapter(cfg) !== adapter) throw new Error('连接配置已改变')
      useStore.getState().connected(cfg.id, serverVersion, cfg.database)
      useStore.getState().setSchemas(cfg.id, schemas)
      return adapter
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      if (useStore.getState().connections.includes(cfg)) st.setRuntime(cfg.id, { status: 'error', error: msg })
      throw e
    }
  })()
  connecting.set(cfg, task)
  try {
    return await task
  } finally {
    connecting.delete(cfg)
  }
}

/** 断开连接 */
export async function disconnectConn(cfg: ConnectionConfig) {
  const state = useStore.getState()
  const tabs = state.tabs.filter(t => t.connId === cfg.id)
  if (tabs.some(t => t.running || t.transaction) && !window.confirm('断开连接会结束运行中的查询并回滚未提交事务，继续吗？')) return
  await disposeAdapter(cfg.id)
  for (const tab of tabs) state.updateTab(tab.id, { transaction: false, running: false })
  state.setRuntime(cfg.id, { status: 'disconnected' })
}

export async function getTabDriver(tabId: string, cfg: ConnectionConfig) {
  const state = useStore.getState()
  if (!state.connections.includes(cfg) || !state.tabs.some(t => t.id === tabId && t.connId === cfg.id)) throw new Error('连接已变更')
  // 左侧树与 AI 使用元数据连接，事务只驻留在独立的标签页连接内。
  if (state.runtime[cfg.id]?.status !== 'connected' && !state.tabs.find(t => t.id === tabId)?.transaction) {
    await ensureConnected(cfg)
    const current = useStore.getState()
    if (!current.connections.includes(cfg) || !current.tabs.some(t => t.id === tabId && t.connId === cfg.id)) throw new Error('连接已变更')
  }
  return tabSession(tabId, cfg, (options, lost) => options.type === 'desktop'
    ? new IpcAdapter(options) : options.type === 'ws'
      ? new WsAdapter(options, lost) : new DemoAdapter(options.database || 'shop'),
    () => {
      state.updateTab(tabId, { transaction: false })
      toast.warn('查询会话已断开，未提交事务已失效，请核实执行结果')
    })
}

function shorten(s: string, n = 42): string {
  const one = s.replace(/\s+/g, ' ').trim()
  return one.length > n ? one.slice(0, n) + '…' : one
}

/**
 * 执行标签页 SQL（或传入的指定 SQL 片段）。
 * 多条语句按顺序执行并追加多个结果集。
 */
interface RunOptions {
  single?: boolean
  page?: { result: ResultSet; offset: number }
  size?: number
}

export async function runTabSql(tabId: string, sqlOverride?: string, options: RunOptions = {}): Promise<void> {
  const st = useStore.getState()
  const tab = st.tabs.find((t) => t.id === tabId)
  if (!tab || tab.running) return
  const sqlText = (sqlOverride ?? tab.sql).trim()
  if (!sqlText) { toast.warn('没有可执行的 SQL 语句'); return }

  const cfg = st.connections.find((c) => c.id === tab.connId)
  if (!cfg) {
    toast.warn('请先在左上角选择一个数据库连接')
    return
  }

  const statements = options.single ? [sqlText] : splitStatements(sqlText)
  if (!statements.length) { toast.warn('没有可执行的 SQL 语句'); return }
  const page = options.page
  if (page && (page.result.connId !== cfg.id || !tab.results.includes(page.result))) return
  let execSchema = page ? page.result.schema : tab.schema ?? cfg.database
  if (isReadOnly(cfg) && !statements.every(permitsRead)) {
    toast.warn(READ_ONLY_ERROR + '，整批 SQL 未执行')
    return
  }
  const dangerous = statements.filter(sql => {
    if (/^(?:START TRANSACTION|BEGIN)$/i.test(sql)) return !!tab.transaction || statements.length > 1
    if (/^(?:COMMIT|ROLLBACK)$/i.test(sql)) return statements.length > 1
    if (/^USE\s+[^;]+$/i.test(sql)) return false
    return !isReadOnlySql(sql)
  })
  if (dangerous.length && !window.confirm([
    environmentLabel(cfg) + ' · ' + cfg.name + ' / ' + (execSchema || '未指定数据库'),
    '即将执行 ' + statements.length + ' 条语句，其中 ' + dangerous.length + ' 条可能修改数据或会话。确认继续？',
    ...statements,
  ].join('\n\n'))) return
  const ctl = new AbortController()
  running.set(tabId, ctl)
  st.updateTab(tabId, { running: true })
  try {
    const adapter = await getTabDriver(tabId, cfg)
    for (const stmt of statements) {
      if (ctl.signal.aborted || running.get(tabId) !== ctl) break
      const t0 = performance.now()
      const at = Date.now()
      const max = options.size ?? useStore.getState().prefs.maxRows
      const offset = page?.offset ?? 0
      /* 查询语句未写 LIMIT 时按右上角行数上限自动附加，避免大表全量拉取拖慢请求 */
      let exec = stmt
      const paged = max > 0 && isQueryStatement(stmt) && !hasTopLevelLimit(stmt) && isReadOnlySql(stmt)
      if (paged) {
        exec = appendLimit(stmt, max + 1, offset)
      }
      const rs: ResultSet = {
        id: uid('rs'),
        title: shorten(stmt),
        columns: [], rows: [], rowCount: 0,
        durationMs: 0, at, sql: exec,
        connId: cfg.id, connName: cfg.name, schema: execSchema,
        kind: 'query',
        autoLimit: exec !== stmt ? max : undefined,
      }
      try {
        const res = await adapter.execute(exec, execSchema, max + 1)
        if (running.get(tabId) !== ctl) return
        if (res.transaction != null) st.updateTab(tabId, { transaction: res.transaction })
        if (paged) rs.page = { source: stmt, offset, size: max, more: res.rows.length > max || !!res.truncated }
        if (res.database) {
          execSchema = res.database
          useStore.getState().updateTab(tabId, { schema: execSchema })
        }
        /* DDL 执行成功后失效该连接的表/列元数据缓存，避免补全 / 树 / 设计器展示旧结构 */
        if (/^\s*(CREATE|ALTER|DROP|RENAME|TRUNCATE)\b/i.test(stmt)) {
          useStore.getState().invalidateMeta(cfg.id)
        }
        rs.truncated = !paged && res.truncated
        if (res.rows.length > max) {
          rs.rows = res.rows.slice(0, max)
          rs.truncated = !paged
        } else {
          rs.rows = res.rows
        }
        rs.columns = res.columns
        rs.rowCount = rs.rows.length
        rs.durationMs = performance.now() - t0
        if (res.notice) rs.notice = res.notice
        if (res.info) rs.info = res.info
        if (res.affected !== undefined && res.columns.length === 0) {
          rs.kind = 'notice'
          rs.notice = `执行成功：影响 ${res.affected} 行${res.info ? `（${res.info}）` : ''}`
        }
        if (page) {
          const current = useStore.getState().tabs.find(t => t.id === tabId)
          if (current) st.updateTab(tabId, {
            results: current.results.map(r => r.id === page.result.id ? rs : r), activeResultId: rs.id,
          })
        } else st.appendResult(tabId, rs)
        useStore.getState().pushHistory({
          sql: stmt, connId: cfg.id, connName: cfg.name, schema: execSchema,
          ok: true, durationMs: rs.durationMs,
        })
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        if (running.get(tabId) !== ctl) return
        if (/连接已重建|会话已断开|尚未连接|超时|closed state/i.test(msg) || (e as { fatal?: boolean })?.fatal) {
          st.updateTab(tabId, { transaction: false })
          if (/超时|尚未连接|closed state/i.test(msg)) { st.updateTab(tabId, { running: false }); releaseTab(tabId) }
        }
        /* 1046（No database selected）：标签页与连接都没有默认库，给出可操作指引而非裸抛 MySQL 原文 */
        const noDbHint = /no database selected/i.test(msg) && !execSchema
          ? '—— 当前标签页未选择 Schema，且连接未设置默认库，请在工具条的 Schema 下拉中选择目标库'
          : ''
        rs.kind = 'error'
        rs.notice = noDbHint ? `${msg}\n${noDbHint}` : msg
        rs.durationMs = performance.now() - t0
        useStore.getState().appendResult(tabId, rs)
        useStore.getState().pushHistory({
          sql: stmt, connId: cfg.id, connName: cfg.name, schema: execSchema,
          ok: false, durationMs: rs.durationMs, error: msg,
        })
        // 切库或事务语句失败后继续执行，可能写入错误的库或脱离原事务。
        break
      }
    }
  } catch (e) {
    if (!ctl.signal.aborted) toast.error(e instanceof Error ? e.message : String(e))
    return
  } finally {
    if (running.get(tabId) === ctl) {
      running.delete(tabId)
      st.updateTab(tabId, { running: false })
    }
  }
  if (ctl.signal.aborted) { toast.info('已停止后续执行，请核实当前语句的执行结果'); return }
  const done = useStore.getState().tabs.find((t) => t.id === tabId)
  const last = done?.results[done.results.length - 1]
  if (last?.kind === 'error') toast.error(shorten(last.notice || '执行出错', 60))
  else if (last) toast.success(`执行完成（${fmtDuration(last.durationMs)}）`)
}

/** 打开查询标签页 */
export function openQueryTab(init: Partial<QueryTab> = {}) {
  return useStore.getState().newTab(init)
}
