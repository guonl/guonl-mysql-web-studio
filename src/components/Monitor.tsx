import { useEffect, useState, useRef } from 'react'
import type { ConnectionConfig } from '../core/types'
import { isReadOnly } from '../../bridge/policy.mjs'
import { canStop, sessions, slowQueries, stopSession, type MonitorView, type MonitorRow } from '../core/monitor'
import { ensureConnected } from '../core/connOps'
import { useStore } from '../core/store'
import { copyText } from '../core/utils'
import { useAiStore } from '../ai/store'
import { diagnosticPrompt } from '../ai/diagnostics'
import { Modal } from './Modal'
import { EnvironmentBadge } from './EnvironmentBadge'
import { toast } from './Toast'

const tabs = { sessions: '数据库会话', digest: '慢查询统计', log: '慢查询日志' }
const duration = (n: number) => n >= 1000 ? (n/1000).toFixed(2) + ' s' : n.toFixed(1) + ' ms'

export function Monitor({ cfg, onClose }: { cfg: ConnectionConfig; onClose: () => void }) {
  const [view, setView] = useState<MonitorView>('sessions')
  const [threshold, setThreshold] = useState(1000)
  const [search, setSearch] = useState('')
  const [active, setActive] = useState(true)
  const [slowOnly, setSlowOnly] = useState(false)
  const [auto, setAuto] = useState(false)
  const [tick, setTick] = useState(0)
  const [busy, setBusy] = useState(false)
  const [updated, setUpdated] = useState('')
  const [error, setError] = useState('')
  const [rows, setRows] = useState<MonitorRow[]>([])
  const [selected, select] = useState('')
  const [acting, setActing] = useState(false)
  const valid = useStore(s => s.connections.includes(cfg))
  const isSessions = view === 'sessions'
  const digest = view === 'digest'
  const last = useRef('')
  const refresh = () => setTick(n => n + 1)
  useEffect(() => {
    if (!valid || acting) return
    let gone = false
    setBusy(true)
    const key = view + (view === 'sessions' ? '' : threshold)
    if (last.current !== key) { setRows([]); select(''); setUpdated(''); setError(''); last.current = key }
    void ensureConnected(cfg).then(ad => view === 'sessions' ? sessions(ad) : slowQueries(ad,view,threshold))
      .then(result => {
        if (gone) return
        setRows(result)
        setUpdated(new Date().toLocaleTimeString())
        setError('')
      }).catch(e => {
        if (!gone) { setRows([]); setError(String(e.message ?? e)); setAuto(false) }
      }).finally(() => { if (!gone) setBusy(false) })
    return () => { gone = true }
  }, [cfg,valid,view,threshold,tick,acting])
  useEffect(() => {
    if (!auto || busy || acting || !valid) return
    const timer = window.setTimeout(refresh,5000)
    return () => clearTimeout(timer)
  }, [auto,busy,acting,valid,tick])

  const visible = rows.filter(r => {
    if (isSessions && ((active && (r.command === 'Sleep' || r.own)) ||
        (slowOnly && (r.command !== 'Query' || r.ms < threshold || r.own)))) return false
    return [r.id,r.db,r.user,r.host,r.sql,r.state].join(' ').toLowerCase().includes(search.trim().toLowerCase())
  })
  const row = visible.find(r => r.key === selected) ?? visible[0]
  const stop = async (r: MonitorRow, connection: boolean) => {
    const action = connection ? '断开会话（未提交事务将回滚）' : '终止当前查询'
    if (!window.confirm([action + '？', cfg.name + ' · #' + r.id + ' · ' + r.user + '@' + r.host, r.sql].join('\n'))) return
    setActing(true)
    try {
      if (!useStore.getState().connections.includes(cfg)) throw new Error('连接已改变')
      await stopSession(cfg, await ensureConnected(cfg), r, connection)
      toast.success('已发送终止请求')
    } catch (e) { toast.error(String(e)) }
    finally { setActing(false); refresh() }
  }
  return <Modal title={<><EnvironmentBadge cfg={cfg} /> 会话与慢查询</>} sub={cfg.name + ' · ' + cfg.host + ':' + cfg.port}
    width={1060} onClose={onClose} resizable>
    <div className="monitor">
      <div className="mon-bar">
        {(Object.keys(tabs) as MonitorView[]).map(key => <button key={key} className={'btn sm ' + (view === key ? 'primary' : '')}
          disabled={acting} onClick={() => { if (key !== view) setRows([]); setView(key); setSearch(''); setAuto(false) }}>{tabs[key]}</button>)}
        <span className="spacer" />
        <span>{updated && '更新于 ' + updated}</span>
        {isSessions && <label><input type="checkbox" checked={auto} onChange={e => setAuto(e.target.checked)} /> 每 5 秒刷新</label>}
        <button className="btn sm" disabled={busy || acting || !valid} onClick={refresh}>{busy ? '加载中…' : '刷新'}</button>
      </div>
      <div className="mon-bar">
        <input className="input" placeholder="搜索数据库、用户、SQL…" value={search} onChange={e => setSearch(e.target.value)} />
        {isSessions && <>
          <label><input type="checkbox" checked={active} onChange={e => setActive(e.target.checked)} /> 隐藏空闲和本连接</label>
          <label><input type="checkbox" checked={slowOnly} onChange={e => setSlowOnly(e.target.checked)} /> 仅慢查询</label>
        </>}
        <label>慢查询阈值 <select className="select" value={threshold} onChange={e => setThreshold(+e.target.value)}>
          {[0,100,500,1000,3000,5000,10000,30000].map(v => <option key={v} value={v}>{duration(v)}</option>)}
        </select></label>
        <span className="spacer" />{visible.length} / {rows.length} 条
      </div>
      <div className="mon-note">{isSessions ? '仅展示账号可见的会话。耗时为当前状态持续时间，单位精度为秒。' :
        digest ? 'Performance Schema 按 SQL 模板聚合，按单次最大耗时筛选前 200 条。扫描行为累计值。' :
        '读取 mysql.slow_log 最近 24 小时内的 200 条记录。需启用慢日志并输出到 TABLE。'}</div>
      {!valid || error ? <div className="mon-warn">{!valid ? '连接配置已改变，请重新打开。' : error}
        {error && <div>请检查账号访问权限和数据源配置。客户端不会更改服务器日志设置。</div>}</div>
      : <div className="mon-grid"><table><thead><tr>
        {(isSessions ? ['ID','用户 / 来源','库','命令','状态','耗时','SQL'] : digest ?
          ['库','执行次数','平均耗时','最大耗时','扫描行','最近执行','SQL 模板'] :
          ['时间','库','用户','耗时','扫描行','SQL']).map(c => <th key={c}>{c}</th>)}
      </tr></thead><tbody>
        {visible.map(r => <tr key={r.key} className={r === row ? 'chosen' : ''} onClick={() => select(r.key)}>
          {(isSessions ? [r.id,r.user+'@'+r.host,r.db,r.command,r.state,duration(r.ms)] : digest ?
            [r.db,r.count,duration(r.avg ?? 0),duration(r.ms),r.scanned,r.seen] : [r.seen,r.db,r.user,duration(r.ms),r.scanned])
            .map((x,i) => <td key={i} title={String(x ?? '')}>{x === '' ? '—' : x}</td>)}
          <td>{r.sql || '—'}</td></tr>)}
      </tbody></table>
      {!visible.length && <div className="mon-empty">{busy ? '正在读取…' : '没有符合条件的记录'}</div>}</div>}
      {valid && row && <>
        <div className="mon-bar">
          <strong>{row.db || '未选库'} · {duration(row.ms)}</strong>
          <button className="btn sm" disabled={!row.sql} onClick={() => void copyText(row.sql).then(ok => ok && toast.success('已复制 SQL'))}>复制 SQL</button>
          <button className="btn sm" disabled={!row.sql} title="先生成草稿，确认后才发送" onClick={() => {
            const ai = useAiStore.getState()
            if (ai.analysisDraft && !window.confirm('替换当前未发送的诊断草稿？')) return
            ai.prepareAnalysis(diagnosticPrompt(row, digest))
            onClose()
          }}>AI 诊断草稿</button>
          <span className="spacer" />
          {isSessions && (isReadOnly(cfg) ? '只读连接不可终止其他会话' : <>
            <button className="btn sm danger" disabled={busy || acting || !canStop(row,false)} onClick={() => void stop(row,false)}>终止查询</button>
            <button className="btn sm danger" disabled={busy || acting || !canStop(row,true)} onClick={() => void stop(row,true)}>断开会话</button>
          </>)}
        </div>
        <pre>{row.sql || '当前没有 SQL'}</pre>
      </>}
    </div>
  </Modal>
}
