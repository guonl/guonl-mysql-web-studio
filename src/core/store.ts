import { releaseConnection, releaseTab } from './tabSessions'
/* 全局状态（Zustand） */
import { create } from 'zustand'
import type {
  ConnectionConfig, ConnRuntime, QueryTab, SavedScript, HistoryItem,
  UIPrefs, ResultSet, TableMeta, ColumnMeta, DriverAdapter,
} from './types'
import { loadStore, saveStore } from './storage'
import { uid } from './utils'

/* ---------------- 适配器注册表（运行期，不持久化） ---------------- */
const adapters = new Map<string, DriverAdapter>()

export function getAdapter(conn: ConnectionConfig): DriverAdapter | undefined {
  return adapters.get(conn.id)
}
export function registerAdapter(connId: string, ad: DriverAdapter) {
  adapters.set(connId, ad)
}
export async function disposeAdapter(connId: string) {
  releaseConnection(connId)
  const ad = adapters.get(connId)
  if (ad) {
    adapters.delete(connId)
    try { await ad.close() } catch { /* ignore */ }
  }
}

/* ---------------- 默认值 ---------------- */
const DEFAULT_PREFS: UIPrefs = {
  theme: 'dark',
  sidebarWidth: 272,
  sidebarCollapsed: false,
  resultHeight: Math.round(window.innerHeight * 0.45),
  maxRows: 1000,
  showCellJSON: false,
  sidePanelCollapsed: false,
}

function seedConnections(): ConnectionConfig[] {
  return [{
    id: 'conn_demo',
    name: '演示数据库（内置示例）',
    type: 'demo',
    host: 'demo.internal',
    port: 3306,
    user: 'demo_user',
    database: 'shop',
    rememberPassword: true,
    createdAt: Date.now(),
  }]
}

/* ---------------- 元数据缓存（树用，不持久化） ---------------- */
export interface ConnMetaCache {
  schemas: string[] | null
  tables: Record<string, TableMeta[] | undefined> // key=schema
  columns: Record<string, ColumnMeta[] | undefined> // key=`schema`.`table`
  serverVersion?: string
}

interface AppState {
  connections: ConnectionConfig[]
  runtime: Record<string, ConnRuntime>
  meta: Record<string, ConnMetaCache>
  /** 全局活动 Schema（连接 × 库）：左侧树最后打开 / 右键「设为活动 Schema」的库。
   *  未绑定查询标签页时供 AI 上下文使用。 */
  activeSchemaRef: { connId: string; schema: string } | null
  tabs: QueryTab[]
  activeTabId: string
  scripts: SavedScript[]
  history: HistoryItem[]
  prefs: UIPrefs

  /* 连接管理 */
  upsertConnection: (c: ConnectionConfig) => void
  removeConnection: (id: string) => void
  /** 设置全局活动 Schema（左侧树打开 Schema / 右键「设为活动 Schema」/ 打开连接的默认库时调用） */
  setActiveSchema: (connId: string, schema: string) => void

  /* 连接生命周期 */
  setRuntime: (id: string, rt: Partial<ConnRuntime>) => void
  connected: (id: string, serverVersion?: string, defaultSchema?: string) => void
  disconnected: (id: string) => void

  /* 元数据 */
  setSchemas: (connId: string, schemas: string[]) => void
  setTables: (connId: string, schema: string, tables: TableMeta[]) => void
  setColumns: (connId: string, schema: string, table: string, cols: ColumnMeta[]) => void
  /** DDL 执行后失效该连接的表/列缓存（保留 Schema 清单），驱动树 / 补全 / 设计器刷新 */
  invalidateMeta: (connId: string) => void

  /* 标签页 */
  newTab: (init?: Partial<QueryTab>) => string
  closeTab: (id: string) => void
  setActiveTab: (id: string) => void
  updateTab: (id: string, patch: Partial<QueryTab>) => void
  setTabSql: (id: string, sql: string) => void
  appendResult: (tabId: string, rs: ResultSet) => void
  removeResult: (tabId: string, rsId: string) => void
  clearResults: (tabId: string) => void
  /** 结果集编辑保存成功后，把更新后的行数据写回结果集 */
  updateResultRows: (tabId: string, rsId: string, rows: unknown[][]) => void

  /* 脚本 */
  saveScript: (s: { id?: string; name: string; sql: string; connId?: string; schema?: string }) => SavedScript
  deleteScript: (id: string) => void
  renameScript: (id: string, name: string) => void

  /* 历史 */
  pushHistory: (h: Omit<HistoryItem, 'id' | 'at'>) => void
  clearHistory: () => void

  /* 偏好 */
  setPrefs: (p: Partial<UIPrefs>) => void

  /* AI → 编辑器意图通道（AI 代码块「插入/替换」用；Workbench 订阅 seq 后执行并清空） */
  editorIntent: { seq: number; type: 'insert' | 'replace'; sql: string } | null
  pushEditorIntent: (type: 'insert' | 'replace', sql: string) => void
}

/* 持久化辅助：300ms 尾沿防抖。
   setTabSql 每个按键、拖拽每个 mousemove 都会触发 persist——防抖 + 剥离结果集
   避免把数 MB 的 results 反复 JSON.stringify（输入卡顿 + localStorage 5MB 配额爆掉后静默不再持久化） */
let persistTimer: ReturnType<typeof setTimeout> | null = null

function doPersist() {
  const s = useStore.getState()
  /* 未勾选「记住密码」的连接：密码仅本次会话内存有效，不写入 localStorage */
  saveStore('connections', s.connections.map((c) => (c.rememberPassword ? c : { ...c, password: undefined })))
  saveStore('activeTabId', s.activeTabId)
  /* 结果集是会话临时态，不落盘（刷新后为空是预期行为） */
  saveStore('tabs', s.tabs.map((t) => ({ ...t, transaction: false, results: [] })))
  saveStore('scripts', s.scripts)
  saveStore('history', s.history)
  saveStore('prefs', s.prefs)
}

function persist() {
  if (persistTimer) return
  persistTimer = setTimeout(() => {
    persistTimer = null
    doPersist()
  }, 300)
}

/* 页面卸载前排空防抖，避免最后一次编辑丢失 */
if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', () => {
    if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; doPersist() }
  })
}

const loadTabs = (): { tabs: QueryTab[]; activeTabId: string } => {
  const tabs = loadStore<QueryTab[]>('tabs', [])
  if (tabs.length) {
    /* 恢复上次的活动标签页（旧数据无 activeTabId 时回落到第一个） */
    const savedActive = loadStore<string>('activeTabId', '')
    return {
      tabs: tabs.map((t) => ({ ...t, transaction: false, running: false, results: [] })),
      activeTabId: tabs.some((t) => t.id === savedActive) ? savedActive : tabs[0].id,
    }
  }
  const id = uid('tab')
  return {
    tabs: [{
      id,
      title: '查询 1',
      sql: '-- 欢迎使用 MySQL Web Studio（纯前端版）\n-- 快捷键：⌘/Ctrl + Enter 执行当前语句或选中语句\n-- 左侧打开「演示数据库」即可浏览示例 schema 与表\n\nSELECT * FROM users ORDER BY id DESC LIMIT 20;\n',
      dirty: false,
      results: [],
      running: false,
    }],
    activeTabId: id,
  }
}

const bootTabs = loadTabs()

/* 旧版本结果区固定 330px 且拖拽失效：已保存的旧默认值升级为按视口计算的默认高度；
   非法值（0/负数/NaN，历史脏数据会导致结果区塌陷不可见）一并兜底归一化 */
const bootPrefs = loadStore<Partial<UIPrefs>>('prefs', {})
if (bootPrefs.resultHeight === 330) bootPrefs.resultHeight = DEFAULT_PREFS.resultHeight
if (!(typeof bootPrefs.resultHeight === 'number' && bootPrefs.resultHeight >= 120)) bootPrefs.resultHeight = DEFAULT_PREFS.resultHeight

export const useStore = create<AppState>((set, get) => ({
  connections: loadStore('connections', seedConnections()),
  runtime: {},
  meta: {},
  activeSchemaRef: null,
  tabs: bootTabs.tabs,
  activeTabId: bootTabs.activeTabId,
  scripts: loadStore('scripts', []),
  history: loadStore('history', []),
  prefs: { ...DEFAULT_PREFS, ...bootPrefs },

  /* 连接管理 */
  upsertConnection: (c) => {
    set((st) => {
      const old = st.connections.find((x) => x.id === c.id)
      if (old) {
        // 适配器在构造时固化连接参数，参数有变必须销毁旧实例，
        // 否则 ensureConnected 复用旧适配器，重连仍会使用旧地址
        const sig = (x: ConnectionConfig) =>
          [x.type, x.host, x.port, x.user, x.password, x.database, x.wsUrl, x.environment, x.readOnly, x.aiAccess].join('\u0000')
        if (sig(old) !== sig(c)) {
          void disposeAdapter(c.id)
          const { [c.id]: previous, ...meta } = st.meta
          return {
            connections: st.connections.map(x => x.id === c.id ? c : x),
            runtime: { ...st.runtime, [c.id]: { status: 'disconnected' as const } },
            activeSchemaRef: st.activeSchemaRef?.connId === c.id ? null : st.activeSchemaRef,
            meta,
            tabs: st.tabs.map(t => t.connId === c.id
              ? { ...t, results: [], activeResultId: undefined, schema: c.database, transaction: false, running: false } : t),
          }
        }
      }
      return {
        connections: old
          ? st.connections.map((x) => (x.id === c.id ? c : x))
          : [...st.connections, c],
      }
    })
    persist()
  },
  removeConnection: (id) => {
    void disposeAdapter(id)
    set((st) => {
      const { [id]: _rm, ...runtime } = st.runtime
      const { [id]: _rm2, ...meta } = st.meta
      return {
        connections: st.connections.filter((c) => c.id !== id),
        runtime, meta,
        activeSchemaRef: st.activeSchemaRef?.connId === id ? null : st.activeSchemaRef,
        tabs: st.tabs.map((t) => (t.connId === id ? { ...t, connId: undefined, schema: undefined, results: [], transaction: false, running: false } : t)),
      }
    })
    persist()
  },
  setActiveSchema: (connId, schema) => set({ activeSchemaRef: { connId, schema } }),

  /* 连接生命周期 */
  setRuntime: (id, rt) =>
    set((st) => {
      const base: ConnRuntime = st.runtime[id] ?? { status: 'disconnected' }
      return { runtime: { ...st.runtime, [id]: { ...base, ...rt } } }
    }),
  connected: (id, serverVersion, defaultSchema) => {
    get().setRuntime(id, { status: 'connected', error: undefined, serverVersion, currentSchema: defaultSchema })
    if (!get().meta[id]) set((st) => ({ meta: { ...st.meta, [id]: { schemas: null, tables: {}, columns: {} } } }))
    const m = get().meta[id]
    set((st) => ({ meta: { ...st.meta, [id]: { ...m, serverVersion } } }))
  },
  disconnected: (id) => {
    get().setRuntime(id, { status: 'disconnected' })
  },

  /* 元数据 */
  setSchemas: (connId, schemas) =>
    set((st) => {
      const m: ConnMetaCache = st.meta[connId] ?? { schemas: null, tables: {}, columns: {} }
      return { meta: { ...st.meta, [connId]: { ...m, schemas } } }
    }),
  setTables: (connId, schema, tables) =>
    set((st) => {
      const m: ConnMetaCache = st.meta[connId] ?? { schemas: null, tables: {}, columns: {} }
      return { meta: { ...st.meta, [connId]: { ...m, tables: { ...m.tables, [schema]: tables } } } }
    }),
  setColumns: (connId, schema, table, cols) =>
    set((st) => {
      const m: ConnMetaCache = st.meta[connId] ?? { schemas: null, tables: {}, columns: {} }
      return { meta: { ...st.meta, [connId]: { ...m, columns: { ...m.columns, [`${schema}.${table}`]: cols } } } }
    }),
  invalidateMeta: (connId) =>
    set((st) => {
      const m = st.meta[connId]
      if (!m) return {}
      /* 保留 Schema 清单与 serverVersion；表/列结构可能已被 DDL 改变，全部重新加载 */
      return { meta: { ...st.meta, [connId]: { ...m, tables: {}, columns: {} } } }
    }),

  /* 标签页 */
  newTab: (init) => {
    const id = uid('tab')
    const count = get().tabs.length + 1
    /* Schema 兜底：绑定了连接但未指定 Schema 的新标签页（⌘T / 打开 SQL 文件等入口），
       回填连接默认库，避免执行时因无默认库而报 No database selected */
    const cfg = init?.connId ? get().connections.find((c) => c.id === init.connId) : undefined
    const schema = init?.schema ?? cfg?.database
    set((st) => ({
      tabs: [...st.tabs, {
        id, title: init?.title ?? `查询 ${count}`,
        sql: init?.sql ?? '',
        connId: init?.connId,
        schema,
        dirty: false,
        results: [], running: false,
        savedScriptId: init?.savedScriptId,
        savedScriptName: init?.savedScriptName,
      }],
      activeTabId: id,
    }))
    persist()
    return id
  },
  closeTab: (id) => {
    releaseTab(id)
    set((st) => {
      const idx = st.tabs.findIndex((t) => t.id === id)
      const tabs = st.tabs.filter((t) => t.id !== id)
      let activeTabId = st.activeTabId
      if (activeTabId === id) {
        const next = tabs[Math.min(idx, tabs.length - 1)]
        activeTabId = next ? next.id : ''
      }
      if (!tabs.length) {
        const nid = uid('tab')
        tabs.push({ id: nid, title: '查询 1', sql: '', dirty: false, results: [], running: false })
        activeTabId = nid
      }
      return { tabs, activeTabId }
    })
    persist()
  },
  setActiveTab: (id) => {
    set({ activeTabId: id })
    persist()
  },
  updateTab: (id, patch) => {
    const tab = get().tabs.find(t => t.id === id)
    if (tab?.schema && 'schema' in patch && !patch.schema && !tab.transaction && !tab.running) releaseTab(id)
    if (tab && 'connId' in patch && tab.connId !== patch.connId) {
      if (tab.running || tab.transaction) return
      releaseTab(id)
      patch = { ...patch, results: [], activeResultId: undefined }
    }
    set((st) => ({ tabs: st.tabs.map((t) => (t.id === id ? { ...t, ...patch } : t)) }))
    persist()
  },
  setTabSql: (id, sql) => {
    set((st) => ({ tabs: st.tabs.map((t) => (t.id === id ? { ...t, sql, dirty: t.savedScriptId ? true : false } : t)) }))
    persist()
  },
  appendResult: (tabId, rs) => {
    set((st) => ({
      tabs: st.tabs.map((t) => {
        if (t.id !== tabId) return t
        const results = [...t.results, rs]
        return { ...t, results: results.slice(-12), activeResultId: rs.id }
      }),
    }))
    persist()
  },
  clearResults: (tabId) => {
    set((st) => ({
      tabs: st.tabs.map((t) => (t.id === tabId ? { ...t, results: [], activeResultId: undefined } : t)),
    }))
    persist()
  },
  removeResult: (tabId, rsId) => {
    set((st) => ({
      tabs: st.tabs.map((t) => {
        if (t.id !== tabId) return t
        const results = t.results.filter((r) => r.id !== rsId)
        /* 关闭的是激活页签时，切到剩余最后一个结果 */
        const activeResultId = t.activeResultId === rsId ? results[results.length - 1]?.id : t.activeResultId
        return { ...t, results, activeResultId }
      }),
    }))
    persist()
  },
  updateResultRows: (tabId, rsId, rows) => {
    set((st) => ({
      tabs: st.tabs.map((t) => {
        if (t.id !== tabId) return t
        return { ...t, results: t.results.map((r) => (r.id === rsId ? { ...r, rows, rowCount: rows.length } : r)) }
      }),
    }))
    persist()
  },

  /* 脚本 */
  saveScript: ({ id, name, sql, connId, schema }) => {
    const existing = id ? get().scripts.find((s) => s.id === id) : undefined
    const script: SavedScript = existing
      ? { ...existing, name, sql, connId, schema, updatedAt: Date.now() }
      : { id: uid('sc'), name, sql, connId, schema, createdAt: Date.now(), updatedAt: Date.now() }
    set((st) => ({
      scripts: existing
        ? st.scripts.map((s) => (s.id === script.id ? script : s))
        : [script, ...st.scripts],
      tabs: st.tabs.map((t) =>
        t.id === get().activeTabId
          ? { ...t, savedScriptId: script.id, savedScriptName: script.name, dirty: false }
          : t),
    }))
    persist()
    return script
  },
  deleteScript: (id) => {
    set((st) => ({
      scripts: st.scripts.filter((s) => s.id !== id),
      tabs: st.tabs.map((t) => (t.savedScriptId === id ? { ...t, savedScriptId: undefined, savedScriptName: undefined } : t)),
    }))
    persist()
  },
  renameScript: (id, name) => {
    set((st) => ({
      scripts: st.scripts.map((s) => (s.id === id ? { ...s, name, updatedAt: Date.now() } : s)),
      tabs: st.tabs.map((t) => (t.savedScriptId === id ? { ...t, savedScriptName: name } : t)),
    }))
    persist()
  },

  /* 历史 */
  pushHistory: (h) => {
    set((st) => {
      const item: HistoryItem = { ...h, id: uid('h'), at: Date.now() }
      const history = [item, ...st.history].slice(0, 500)
      saveStore('history', history)
      return { history }
    })
  },
  clearHistory: () => {
    set({ history: [] })
    persist()
  },

  /* 偏好 */
  setPrefs: (p) => {
    set((st) => ({ prefs: { ...st.prefs, ...p } }))
    persist()
  },

  /* AI → 编辑器意图通道 */
  editorIntent: null,
  pushEditorIntent: (type, sql) => {
    const seq = (get().editorIntent?.seq ?? 0) + 1
    set({ editorIntent: { seq, type, sql } })
  },
}))

/** 当前活动标签页 */
export function useActiveTab(): QueryTab | undefined {
  return useStore((s) => s.tabs.find((t) => t.id === s.activeTabId))
}
