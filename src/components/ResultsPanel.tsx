import { isReadOnly } from '../../bridge/policy.mjs'
/* 结果面板：结果集标签页 + 消息页 + 虚拟滚动表格（表头含字段注释）+ 结果集编辑 */
import { useEffect, useMemo, useRef, useState } from 'react'
import type { ColumnMeta, QueryTab, ResultSet } from '../core/types'
import { checkEditable, type Editability } from '../core/editability'
import { useStore } from '../core/store'
import { drafts, emptyDraft, editCell, prepareRows, type Draft } from '../core/rowEdits'
import { openSqlModal } from './ModalHost'
import { getTabDriver, runTabSql } from '../core/connOps'
import { buildInserts, buildUpdates, extractTableFromSql, quoteTable, toCsv } from '../core/sql'
import { copyText, downloadText, fmtDuration, fmtNum, fmtTime, isNumLike, valueToText } from '../core/utils'
import { openContextMenu, type CtxItem } from './ContextMenu'
import { toast } from './Toast'
import { requestAiFix, requestAiReadout } from '../ai/chat'
import { IconCopy, IconDownload, IconEdit, IconInfo, IconSave, IconSparkle, IconTable } from './icons'

const ROW_H = 26
const OVERSCAN = 10

/* 列宽：按表头内容估算并封顶，超长内容由单元格省略号截断（悬停 title 查看完整值） */
function colWidth(c: ColumnMeta): number {
  const nameW = c.name.length * 7.5 + 44 // 列名 + PK 徽标 + 内边距
  const commentW = (c.comment ?? '').length * 6.6 + 26
  return Math.min(320, Math.max(120, Math.round(Math.max(nameW, commentW))))
}

/* 单元格展示截断：JSON/TEXT 等长内容只展示前 N 字符，避免撑宽整表（悬停 title 查看完整值） */
const CELL_MAX = 100
const clipCell = (s: string): string => (s.length > CELL_MAX ? s.slice(0, CELL_MAX) + '…' : s)

/* ---------------- 结果集复制 / 导出（工具条与页签右键菜单共用） ---------------- */

/** 从 SQL 粗解析目标表名（生成 INSERT 用），解析失败返回 undefined */
function resultTable(rs: ResultSet): string | undefined {
  const m = extractTableFromSql(rs.sql)
  return m ? quoteTable(rs.schema ?? m.schema, m.table) : undefined
}

function copyResultCsv(rs: ResultSet) {
  void copyText(toCsv(rs.columns, rs.rows))
    .then((ok) => ok ? toast.success(`已复制 ${rs.rows.length} 行 CSV`) : toast.error('复制失败'))
}

function copyResultInsert(rs: ResultSet) {
  const t = resultTable(rs) ?? '`result`'
  void copyText(buildInserts(t, rs.columns, rs.rows)).then((ok) => ok ? toast.success('已复制 INSERT 语句') : toast.error('复制失败'))
}

function downloadResultCsv(rs: ResultSet) {
  downloadText(`result_${new Date(rs.at).toISOString().slice(0, 19).replace(/[:T]/g, '-')}.csv`, toCsv(rs.columns, rs.rows), 'text/csv;charset=utf-8')
  toast.success('已下载 CSV')
}

function downloadResultInsert(rs: ResultSet) {
  const t = resultTable(rs) ?? '`result`'
  downloadText(`insert_${Date.now()}.sql`, buildInserts(t, rs.columns, rs.rows), 'application/sql')
  toast.success('已下载 INSERT 脚本')
}

/* ---------------- 结果面板入口 ---------------- */
export function ResultsPanel({ tab }: { tab?: QueryTab }) {
  const results = tab?.results ?? []
  const activeResultId = tab?.activeResultId
  const active = results.find((r) => r.id === activeResultId) ?? results[results.length - 1]
  const [showMsg, setShowMsg] = useState(results.length === 0)

  /* 新结果到达时自动切到该结果集 */
  useEffect(() => {
    if (activeResultId) setShowMsg(false)
  }, [activeResultId])

  /* 无任何结果：空态引导 */
  if (!results.length) {
    return (
      <div className="empty-state">
        <IconTable />
        <div className="big">还没有结果</div>
        <div className="hint">
          编写 SQL 后按 <span className="kbd">⌘/Ctrl</span> + <span className="kbd">Enter</span> 执行<br />
          选中部分语句可只执行选中内容
        </div>
      </div>
    )
  }

  /* 结果页签右键菜单：整合工具条的复制/导出功能 + 页签关闭操作 */
  const rtabMenu = (r: ResultSet): CtxItem[] => {
    const isQuery = r.kind === 'query' && r.columns.length > 0
    const hasTable = !!resultTable(r)
    return [
      { label: '复制CSV', icon: <IconCopy />, disabled: !isQuery, onClick: () => copyResultCsv(r) },
      { label: '复制INSERT', icon: <IconCopy />, disabled: !isQuery || !hasTable, onClick: () => copyResultInsert(r) },
      { label: '下载CSV', icon: <IconDownload />, disabled: !isQuery, onClick: () => downloadResultCsv(r) },
      { label: '下载INSERT', icon: <IconDownload />, disabled: !isQuery || !hasTable, onClick: () => downloadResultInsert(r) },
      { sep: true },
      {
        label: '让 AI 解读', icon: <IconSparkle />, disabled: !isQuery,
        onClick: () => void requestAiReadout({
          sql: r.sql,
          columns: r.columns.map((c) => c.name),
          rows: r.rows.slice(0, 10).map((row) => row.map((c) => (c == null ? null : String(c).slice(0, 40)))),
          rowCount: r.rowCount,
          truncated: r.rowCount > 10,
        }),
      },
      { label: '让 AI 修复', icon: <IconSparkle />, disabled: r.kind !== 'error', onClick: () => void requestAiFix(r.sql, r.notice ?? '未知错误') },
      { sep: true },
      { label: '关闭', onClick: () => useStore.getState().removeResult(tab!.id, r.id) },
      { label: '关闭其他标签页', disabled: results.length <= 1, onClick: () => useStore.getState().updateTab(tab!.id, { results: [r], activeResultId: r.id }) },
      { label: '关闭全部', danger: true, onClick: () => useStore.getState().clearResults(tab!.id) },
    ]
  }

  return (
    <div className="results">
      <div className="results-tabs">
        {results.map((r) => (
          <button
            key={r.id}
            className={`rtab ${!showMsg && active?.id === r.id ? 'on' : ''}`}
            title={r.sql}
            onClick={() => { setShowMsg(false); useStore.getState().updateTab(tab!.id, { activeResultId: r.id }) }}
            onContextMenu={(e) => openContextMenu(e, rtabMenu(r))}
          >
            <span className="t-title">{r.title}</span>
            <span className={`rtag ${r.kind === 'error' ? 'err' : 'ok'}`}>
              {r.kind === 'error' ? '失败' : r.kind === 'notice' ? 'OK' : fmtNum(r.rowCount)}
            </span>
            <span
              className="rtab-close"
              title="关闭此结果页"
              onClick={(e) => { e.stopPropagation(); useStore.getState().removeResult(tab!.id, r.id) }}
            >
              ×
            </span>
          </button>
        ))}
        <button className={`rtab ${showMsg ? 'on' : ''}`} onClick={() => setShowMsg(true)}>
          <span className="t-title">消息</span>
          <span className={`rtag ${results.some((r) => r.kind === 'error') ? 'err' : 'ok'}`}>
            {results.filter((r) => r.kind === 'error').length > 0
              ? `${results.filter((r) => r.kind === 'error').length} 错误`
              : `${results.length} 条`}
          </span>
        </button>
        <button className="rtab rtab-clear" title="清空当前标签页的全部结果" onClick={() => { useStore.getState().clearResults(tab!.id); setShowMsg(false) }}>
          <span className="t-title">清空结果</span>
        </button>
      </div>

      {showMsg
        ? <MessagePanel results={results} />
        : active && <ResultView key={active.id} tabId={tab!.id} rs={active} />}
    </div>
  )
}

/* ---------------- 单个结果集（工具条 + 表格 + footer） ---------------- */
function ResultView({ tabId, rs }: { tabId: string; rs: ResultSet }) {
  /* 编辑态：editing=修改模式；edits="行:列" -> 新值文本；saving=保存进行中 */
  const [editing, setEditing] = useState(() => drafts.has(rs))
  const [draft, setDraft] = useState(() => drafts.get(rs) ?? emptyDraft())
  const { edits, added, removed } = draft
  const dirty = edits.size > 0 || added > 0 || removed.size > 0
  const [saving, setSaving] = useState(false)
  const tab = useStore(s => s.tabs.find(t => t.id === tabId))
  const source = useStore(s => s.connections.find(c => c.id === rs.connId))
  const locked = saving || !!tab?.running
  const view = useMemo(() => added ? {
    ...rs, rows: rs.rows.concat(Array.from({ length: added }, () => Array(rs.columns.length).fill(undefined))),
  } : rs, [added, rs])
  const change = (fn: (next: Draft) => void) => {
    const next = { added, edits: new Map(edits), removed: new Set(removed) }
    fn(next)
    drafts.set(rs, next)
    setDraft(next)
  }

  const editable = useMemo(() => checkEditable(rs), [rs])
  const pkSet = useMemo(() => new Set(editable.pkIdx), [editable])

  /* 早退分支（错误 / 提示结果不提供编辑） */
  if (rs.kind === 'error') {
    return (
      <div className="msg-panel">
        <div className="msg-item err">
          <span className="m-time">{fmtTime(rs.at)}</span>
          <span className="m-body">{rs.notice}</span>
        </div>
        <div className="msg-item">
          <span className="m-time" />
          <span className="m-body" style={{ color: 'var(--text-3)' }}>SQL：{rs.sql}</span>
        </div>
        <div className="msg-item">
          <span className="m-time" />
          <button className="btn" onClick={() => void requestAiFix(rs.sql, rs.notice ?? '未知错误')}>
            <IconSparkle /> 让 AI 修复
          </button>
        </div>
      </div>
    )
  }
  if (rs.kind === 'notice' || !rs.columns.length) {
    return (
      <div className="msg-panel">
        <div className="msg-item ok">
          <span className="m-time">{fmtTime(rs.at)}</span>
          <span className="m-body">{rs.notice ?? '执行成功'}</span>
        </div>
        {rs.info && (
          <div className="msg-item info">
            <span className="m-time" />
            <span className="m-body">{rs.info}</span>
          </div>
        )}
      </div>
    )
  }

  const reset = () => {
    drafts.delete(rs)
    setDraft(emptyDraft())
    setEditing(false)
  }
  const toggleEdit = () => {
    if (!editing) setEditing(true)
    else if (!dirty || window.confirm('放弃全部未保存的修改？')) reset()
  }
  const onCellEdit = (r: number, c: number, text: string | null) => change(next => editCell(rs, next, r, c, text))
  const add = (copy?: number) => change(next => {
    const r = rs.rows.length + next.added++
    if (copy == null) return
    rs.columns.forEach((_, c) => {
      if (pkSet.has(c)) return
      const key = copy + ':' + c
      const value = view.rows[copy][c]
      if (edits.has(key)) editCell(rs, next, r, c, edits.get(key)!)
      else if (value !== undefined) editCell(rs, next, r, c, value === null ? null : valueToText(value))
    })
  })
  const paste = (r: number, c: number, text: string) => {
    const lines = text.replace(/\r?\n$/, '').split(/\r?\n/).map(line => line.split('\t'))
    if (lines.some((line, i) => line.length + c > rs.columns.length || removed.has(r+i) ||
        (r+i < rs.rows.length && line.some((_, j) => pkSet.has(c+j))))) {
      toast.warn('粘贴范围包含主键、待删除行或超出列数')
      return
    }
    change(next => {
      next.added = Math.max(added, r + lines.length - rs.rows.length)
      lines.forEach((line, i) => line.forEach((v, j) => editCell(rs, next, r+i, c+j, v)))
    })
  }
  const page = rs.page
  const load = (offset: number) => {
    if (page) void runTabSql(tabId, page.source, { single: true, size: page.size, page: { result: rs, offset } })
  }
  const saveEdits = () => {
    if (!editable.ok || locked || !dirty) return
    const cfg = useStore.getState().connections.find(c => c.id === rs.connId)
    if (!cfg) return
    try {
      const { batch, preview, rows } = prepareRows(rs, editable.pkIdx, draft)
      openSqlModal({
        title: '确认保存 · ' + cfg.name + ' / ' + batch.schema + '.' + batch.table,
        sub: '共 ' + batch.rows.length + ' 行，参数化执行，任一行失败将回滚整批变更',
        sql: preview,
        onExecute: async () => {
          const current = useStore.getState().tabs.find(t => t.id === tabId)
          if (!current?.results.includes(rs) || current.running || current.transaction || drafts.get(rs) !== draft) {
            throw new Error('结果已改变或事务尚未结束，请重新检查后保存')
          }
          setSaving(true)
          try {
            const adapter = await getTabDriver(tabId, cfg)
            if (!adapter.saveRows) throw new Error('当前连接不支持事务保存')
            await adapter.saveRows(batch)
            reset()
            if (page) load(page.offset)
            else useStore.getState().updateResultRows(tabId, rs.id, rows)
            toast.success('已提交 ' + batch.rows.length + ' 行' + (!page && added ? '，请重新查询查看新增行' : ''))
          } finally { setSaving(false) }
        },
      })
    } catch (e) { toast.error(e instanceof Error ? e.message : String(e)) }
  }

  return (
    <>
      <ResultToolbar
        rs={rs}
        editable={source?.type === 'demo' || isReadOnly(source) ? { ok: false, pkIdx: [], reason: '连接为只读模式' } : editable}
        editing={editing}
        dirty={dirty}
        saving={locked || !!tab?.transaction}
        onAdd={() => add()}
        onToggleEdit={toggleEdit}
        onSave={() => void saveEdits()}
      />
      <div className="results-body">
        <ResultGrid rs={view} editing={editing} edits={edits} pkSet={pkSet} locked={locked} onCellEdit={onCellEdit}
          removed={removed} originalCount={rs.rows.length} onCopy={add} onPaste={paste}
          onRemove={r => change(d => { if (d.removed.has(r)) d.removed.delete(r); else d.removed.add(r) })} />
      </div>
      <div className="grid-footer">
        <span><b>{fmtNum(rs.rowCount)}</b> 行</span>
        <span className="sep" />
        <span>耗时 <b>{fmtDuration(rs.durationMs)}</b></span>
        {rs.truncated && <><span className="sep" /><span style={{ color: 'var(--warn)' }}>结果已截断（可在偏好中调大行数上限）</span></>}
        {page && <>
          <button className="btn sm ghost" disabled={dirty || locked || !page.offset} onClick={() => load(page.offset - page.size)}>上一页</button>
          <span title="建议使用唯一排序键 ORDER BY 保持分页顺序稳定">第 {page.offset / page.size + 1} 页 · 每页 {page.size} 行</span>
          <button className="btn sm ghost" disabled={dirty || locked || !page.more} onClick={() => load(page.offset + page.size)}>下一页</button>
          <button className="btn sm ghost" disabled={dirty || locked} onClick={() => load(page.offset)}>刷新</button>
        </>}
        {editing && <span>{tab?.transaction ? '请先结束事务再保存' : '双击编辑 · 右键复制行、删除或设为 NULL'}</span>}
        {dirty && <span style={{ color: 'var(--warn)' }}>未保存 · {edits.size} 处编辑 / 新增 {added} / 删除 {removed.size}</span>}
        <span style={{ flex: 1 }} />
        <span style={{ color: 'var(--text-3)' }}>{rs.connName}{rs.schema ? ` / ${rs.schema}` : ''} · {fmtTime(rs.at)}</span>
      </div>
    </>
  )
}

/* ---------------- 工具条：复制 / 导出 / 修改保存 ---------------- */
function ResultToolbar({ rs, editable, editing, dirty, saving, onToggleEdit, onSave, onAdd }: {
  rs: ResultSet
  editable: Editability
  editing: boolean
  dirty: boolean
  saving: boolean
  onToggleEdit: () => void
  onSave: () => void
  onAdd: () => void
}) {
  const targetTable = resultTable(rs)

  return (
    <div className="results-toolbar">
      <button className="btn sm ghost" onClick={() => copyResultCsv(rs)} title="以 CSV 格式复制全部结果"><IconCopy /> 复制 CSV</button>
      <button className="btn sm ghost" onClick={() => copyResultInsert(rs)} disabled={!targetTable} title={targetTable ? `生成到 ${targetTable} 的 INSERT` : '无法从 SQL 识别表名'}><IconCopy /> 复制 INSERT</button>
      <button className="btn sm ghost" onClick={() => downloadResultCsv(rs)}><IconDownload /> CSV</button>
      <button className="btn sm ghost" onClick={() => downloadResultInsert(rs)} disabled={!targetTable}><IconDownload /> INSERT</button>
      {rs.truncated && <span style={{ color: 'var(--warn)', fontSize: 11, marginLeft: 6 }}>仅导出已加载的 {fmtNum(rs.rowCount)} 行</span>}
      <span className="tb-sep" />
      {editable.ok ? (
        <>
          <button
            className={`btn sm ${editing ? 'primary' : 'ghost'}`}
            onClick={onToggleEdit}
            title={editing ? '退出修改模式（未保存的修改将丢弃）' : '进入修改模式：双击非主键单元格编辑值'}
          >
            <IconEdit /> {editing ? '退出修改' : '修改'}
          </button>
          {editing && <button className="btn sm" disabled={saving} onClick={onAdd}>＋ 新增行</button>}
          <button
            className="btn sm ghost"
            onClick={onSave}
            disabled={!editing || !dirty || saving}
            title="预览变更 SQL，确认后以事务保存"
          >
            <IconSave /> 预览保存
          </button>
        </>
      ) : (
        <button className="btn sm ghost" disabled title={editable.reason}>
          <IconEdit /> 修改
        </button>
      )}
    </div>
  )
}

/* ---------------- 虚拟滚动网格（支持结果集编辑） ---------------- */
function ResultGrid({ rs, editing, edits, pkSet, locked, onCellEdit, removed, originalCount, onCopy, onRemove, onPaste }: {
  rs: ResultSet
  /** 是否处于修改模式 */
  editing: boolean
  /** 已修改单元格："行:列" -> 新值文本 */
  edits: Draft['edits']
  originalCount: number
  removed: Set<number>
  onCopy: (r: number) => void
  onRemove: (r: number) => void
  onPaste: (r: number, c: number, text: string) => void
  /** 主键列下标集合（锁定不可编辑） */
  pkSet: Set<number>
  /** 保存进行中，禁止再编辑 */
  locked: boolean
  onCellEdit: (r: number, c: number, text: string | null) => void
}) {
  const wrapRef = useRef<HTMLDivElement>(null)
  const [scrollTop, setScrollTop] = useState(0)
  const [viewH, setViewH] = useState(360)
  const [sel, setSel] = useState<{ r: number; c: number } | null>(null)
  const [cellEdit, setCellEdit] = useState<{ r: number; c: number } | null>(null)

  /* 容器尺寸监听 */
  useEffect(() => {
    const el = wrapRef.current
    if (!el) return
    const ro = new ResizeObserver(() => setViewH(el.clientHeight))
    ro.observe(el)
    setViewH(el.clientHeight)
    return () => ro.disconnect()
  }, [])

  const total = rs.rows.length
  const prevTotal = useRef(total)
  useEffect(() => {
    if (total > prevTotal.current && wrapRef.current) wrapRef.current.scrollTop = wrapRef.current.scrollHeight
    prevTotal.current = total
  }, [total])
  const start = Math.max(0, Math.floor(scrollTop / ROW_H) - OVERSCAN)
  const end = Math.min(total, Math.ceil((scrollTop + viewH) / ROW_H) + OVERSCAN)
  const visible = rs.rows.slice(start, end)

  const cellMenu = (r: number, c: number): CtxItem[] => {
    const v = rs.rows[r]?.[c]
    const col = rs.columns[c]
    const row = rs.rows[r]
    const rowText = rs.columns.map((cc, idx) => `${cc.name}: ${valueToText(rs.rows[r]?.[idx])}`).join('\n')

    /* 单行 SQL 生成：INSERT 整行直接生成；UPDATE 需要主键定位（仅可编辑结果集携带主键） */
    const insTable = r >= originalCount ? undefined : resultTable(rs)
    let updSql: string | null = null
    if (r < originalCount && pkSet.size && row && rs.columns[0]) {
      const tbl = quoteTable(rs.columns[0].schema || rs.schema, rs.columns[0].table ?? '')
      try { updSql = buildUpdates(tbl, rs.columns, [row], Array.from(pkSet))[0] ?? null } catch { updSql = null }
    }

    return [
      ...(editing && !locked ? [
        { label: '复制为新行（不含主键）', disabled: removed.has(r) || row.some(v => v !== null && typeof v === 'object'), onClick: () => onCopy(r) },
        { label: removed.has(r) ? '撤销删除' : '标记删除行', danger: !removed.has(r), onClick: () => onRemove(r) },
        { label: '设为 NULL', disabled: !col.nullable || pkSet.has(c) || removed.has(r), onClick: () => onCellEdit(r, c, null) },
        { label: '设为空字符串', disabled: pkSet.has(c) || removed.has(r), onClick: () => onCellEdit(r, c, '') },
        { sep: true },
      ] : []),
      { label: `复制值${col ? `（${col.name}）` : ''}`, icon: <IconCopy />, disabled: v === null, onClick: () => { void copyText(valueToText(v)).then((ok) => ok && toast.success('已复制单元格值')) } },
      { label: '复制整行（key: value）', icon: <IconCopy />, onClick: () => { void copyText(rowText).then((ok) => ok && toast.success('已复制整行')) } },
      { label: '复制整行（CSV）', icon: <IconCopy />, onClick: () => { void copyText(rs.rows[r].map((x) => valueToText(x)).join(',')).then((ok) => ok && toast.success('已复制整行')) } },
      { sep: true },
      {
        label: '复制为INSERT语句', icon: <IconCopy />, disabled: !insTable,
        onClick: () => { if (!insTable) return; void copyText(buildInserts(insTable, rs.columns, [row])).then((ok) => ok && toast.success('已复制 INSERT 语句')) },
      },
      {
        label: '复制为UPDATE语句', icon: <IconCopy />, disabled: !updSql,
        onClick: () => { void copyText(updSql!).then((ok) => ok && toast.success('已复制 UPDATE 语句')) },
      },
      { sep: true },
      { label: '复制列名', icon: <IconCopy />, onClick: () => { if (col) void copyText(col.name).then((ok) => ok && toast.success('已复制')) } },
    ]
  }

  return (
    <div className="grid-wrap" ref={wrapRef} tabIndex={0}
      onPaste={e => {
        if (!editing || locked || !sel || sel.c < 0 || cellEdit) return
        e.preventDefault()
        onPaste(sel.r, sel.c, e.clipboardData.getData('text/plain'))
      }} onScroll={(e) => setScrollTop((e.target as HTMLDivElement).scrollTop)}>
      <table className="grid vgrid">
        <thead>
          <tr>
            <th className="rownum-h" style={{ width: 52, minWidth: 52 }}>#</th>
            {rs.columns.map((c, i) => (
              <th key={i} style={{ width: colWidth(c) }} onContextMenu={(e) => openContextMenu(e, [
                { label: `复制列名 ${c.name}`, icon: <IconCopy />, onClick: () => { void copyText(c.name).then((ok) => ok && toast.success('已复制')) } },
                { label: '复制列注释', icon: <IconCopy />, disabled: !c.comment, onClick: () => { void copyText(c.comment ?? '').then((ok) => ok && toast.success('已复制')) } },
              ])}
                title={c.comment ? `${c.name} — ${c.comment}` : c.name}
              >
                <div className="th-inner">
                  <div className="col-name">
                    {c.name}
                    {c.key === 'PRI' && <span className="badge pri">PK</span>}
                  </div>
                  <div className={`col-comment ${c.comment ? 'has' : ''}`}>{c.comment || '\u00a0'}</div>
                </div>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {start > 0 && (
            <tr className="spacer-top" style={{ height: start * ROW_H }}>
              <td colSpan={rs.columns.length + 1} style={{ height: start * ROW_H, padding: 0, border: 'none' }} />
            </tr>
          )}
          {visible.map((row, vi) => {
            const ri = start + vi
            const rowSel = sel?.r === ri
            return (
              <tr key={ri} className={removed.has(ri) ? 'pending-delete' : rowSel ? 'selected' : ''}>
                <td
                  className="rownum"
                  onClick={() => setSel({ r: ri, c: -1 })}
                >{ri >= originalCount ? '+' : ri + 1 + (rs.page?.offset ?? 0)}</td>
                {row.map((v, ci) => {
                  const isSel = rowSel || (sel?.r === ri && sel?.c === ci)
                  const isPk = pkSet.has(ci) && ri < originalCount
                  const modified = edits.has(`${ri}:${ci}`)
                  const text = v === null || v === undefined ? 'NULL' : valueToText(v)
                  const value = modified ? edits.get(`${ri}:${ci}`) : v
                  const display = value === undefined ? 'DEFAULT' : valueToText(value)
                  const canEdit = editing && !isPk && !locked && !removed.has(ri)
                  const cls = [
                    value == null ? 'null' : isNumLike(v) ? 'num' : '',
                    isSel && !rowSel ? 'selected' : '',
                    canEdit ? 'editable' : '',
                    isPk && editing ? 'pk-locked' : '',
                    modified ? 'modified' : '',
                  ].filter(Boolean).join(' ')
                  return (
                    <td
                      key={ci}
                      className={cls}
                      onClick={() => setSel({ r: ri, c: ci })}
                      onDoubleClick={() => {
                        if (canEdit) { setSel({ r: ri, c: ci }); setCellEdit({ r: ri, c: ci }) }
                        else if (!editing && v !== null) { void copyText(valueToText(v)); toast.success('已复制单元格值') }
                      }}
                      onContextMenu={(e) => { setSel({ r: ri, c: ci }); openContextMenu(e, cellMenu(ri, ci)) }}
                      title={editing && isPk ? `${text}（主键列，不可修改）` : text}
                    >
                      {cellEdit && cellEdit.r === ri && cellEdit.c === ci ? (
                        <CellEditor
                          initial={value == null ? '' : display}
                          onCommit={(t) => { setCellEdit(null); if (t || value != null) onCellEdit(ri, ci, t) }}
                          onCancel={() => setCellEdit(null)}
                        />
                      ) : clipCell(display)}
                    </td>
                  )
                })}
              </tr>
            )
          })}
          {end < total && (
            <tr className="spacer-bottom" style={{ height: (total - end) * ROW_H }}>
              <td colSpan={rs.columns.length + 1} style={{ height: (total - end) * ROW_H, padding: 0, border: 'none' }} />
            </tr>
          )}
          {!total && (
            <tr><td colSpan={rs.columns.length + 1} style={{ textAlign: 'center', color: 'var(--text-3)', padding: 18 }}>查询成功，0 行</td></tr>
          )}
        </tbody>
      </table>
    </div>
  )
}

/* ---------------- 单元格编辑输入框 ---------------- */
function CellEditor({ initial, onCommit, onCancel }: {
  initial: string
  onCommit: (text: string) => void
  onCancel: () => void
}) {
  const ref = useRef<HTMLInputElement>(null)
  const [val, setVal] = useState(initial)
  /* 卸载清理闭包捕获的是首帧 val，用 ref 取最新值 */
  const valRef = useRef(val)
  valRef.current = val
  const settled = useRef(false)
  const settle = (commit: boolean) => {
    if (settled.current) return
    settled.current = true
    commit ? onCommit(valRef.current) : onCancel()
  }

  useEffect(() => {
    settled.current = false
    ref.current?.focus()
    ref.current?.select()
    /* 虚拟滚动把行滚出视口时输入框被直接卸载，不触发 blur：
       卸载时若有改动按 blur 语义补提交（onCellEdit 对与原值相同的提交是 no-op，不会误标修改） */
    return () => { settle(valRef.current !== initial) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return (
    <input
      ref={ref}
      className="cell-input"
      value={val}
      onChange={(e) => setVal(e.target.value)}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation()
        if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); settle(true) }
        else if (e.key === 'Escape') { e.preventDefault(); settle(false) }
      }}
      onBlur={() => settle(true)}
    />
  )
}

/* ---------------- 消息页 ---------------- */
function MessagePanel({ results }: { results: ResultSet[] }) {
  return (
    <div className="results-body">
      <div className="msg-panel">
        {results.map((r) => (
          <div key={r.id} className={`msg-item ${r.kind === 'error' ? 'err' : r.kind === 'notice' ? 'ok' : 'ok'}`}>
            <span className="m-time">{fmtTime(r.at)}</span>
            <span className="m-body">
              {r.kind === 'error' && <>执行失败：{r.notice}<br /></>}
              {r.kind === 'notice' && <>{r.notice}<br /></>}
              {r.kind === 'query' && <>成功 · {fmtNum(r.rowCount)} 行 · {fmtDuration(r.durationMs)}<br /></>}
              <span style={{ color: 'var(--text-3)' }}>{r.sql}</span>
            </span>
          </div>
        ))}
        <div className="msg-item">
          <IconInfo /> <span style={{ color: 'var(--text-3)', fontSize: 11 }}>共 {results.length} 条执行记录（保留最近 12 条）</span>
        </div>
      </div>
    </div>
  )
}
