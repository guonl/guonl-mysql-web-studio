import { isReadOnly, READ_ONLY_ERROR } from '../../bridge/policy.mjs'
import type { ConnectionConfig, DriverAdapter, ExecResult } from './types'

export type MonitorView = 'sessions' | 'digest' | 'log'
export interface MonitorRow {
  key: string
  id?: number
  own?: boolean
  user: string
  host: string
  db: string
  command: string
  state: string
  ms: number
  sql: string
  count?: number
  avg?: number
  scanned?: number
  seen?: string
}
const str = (value: unknown) => String(value ?? '')
const num = (value: unknown) => Number(value) || 0
function records(result: ExecResult) {
  return result.rows.map(row => Object.fromEntries(result.columns.map((col,i) => [col.name.toLowerCase(),row[i]])))
}

export async function sessions(ad: DriverAdapter): Promise<MonitorRow[]> {
  const own = num((await ad.execute('SELECT CONNECTION_ID()')).rows[0][0])
  const result = await ad.execute('SHOW FULL PROCESSLIST')
  return records(result).map(r => ({
    key: str(r.id), id: num(r.id), own: num(r.id) === own,
    user: str(r.user), host: str(r.host), db: str(r.db), command: str(r.command),
    state: str(r.state), ms: num(r.time) * 1000, sql: str(r.info),
  })).sort((a,b) => Number(a.command === 'Sleep') - Number(b.command === 'Sleep') || b.ms - a.ms)
}

export async function slowQueries(ad: DriverAdapter, view: 'log' | 'digest', threshold: number): Promise<MonitorRow[]> {
  const ms = Math.min(86400000, Math.max(0, Math.floor(threshold || 0)))
  const sql = view === 'digest' ? `
    SELECT SCHEMA_NAME AS db, DIGEST AS fingerprint, DIGEST_TEXT AS statement_text,
      COUNT_STAR AS executions, MAX_TIMER_WAIT / 1000000000 AS duration_ms,
      AVG_TIMER_WAIT / 1000000000 AS average_ms, SUM_ROWS_EXAMINED AS scanned, LAST_SEEN AS seen
    FROM performance_schema.events_statements_summary_by_digest
    WHERE DIGEST_TEXT IS NOT NULL AND MAX_TIMER_WAIT >= ${ms} * 1000000000
    ORDER BY MAX_TIMER_WAIT DESC LIMIT 200` : `
    SELECT db, user_host AS actor, start_time AS seen, TIME_TO_SEC(query_time) * 1000 AS duration_ms,
      rows_examined AS scanned, CONVERT(sql_text USING utf8mb4) AS statement_text
    FROM mysql.slow_log WHERE start_time >= NOW() - INTERVAL 1 DAY
      AND TIME_TO_SEC(query_time) * 1000 >= ${ms} ORDER BY start_time DESC LIMIT 200`
  return records(await ad.execute(sql)).map((r,i) => ({
    key: str(r.fingerprint ?? i) + ':' + str(r.db), user: str(r.actor), host: '', db: str(r.db),
    command: '', state: '', sql: str(r.statement_text), ms: num(r.duration_ms), seen: str(r.seen),
    scanned: num(r.scanned), count: num(r.executions), avg: num(r.average_ms),
  }))
}

export function canStop(row: MonitorRow, connection: boolean) {
  return Number.isSafeInteger(row.id) && !!row.id && row.id > 0 && !row.own &&
    !['system user','event_scheduler'].includes(row.user) &&
    (connection || (row.command === 'Query' && !!row.sql))
}

export async function stopSession(cfg: ConnectionConfig, ad: DriverAdapter, row: MonitorRow, connection: boolean) {
  if (isReadOnly(cfg)) throw new Error(READ_ONLY_ERROR)
  if (!canStop(row,connection)) throw new Error('当前会话不可操作')
  const fresh = (await sessions(ad)).find(r => r.id === row.id)
  if (!fresh || !canStop(fresh,connection) || fresh.user !== row.user || fresh.host !== row.host ||
      fresh.db !== row.db || fresh.sql !== row.sql || fresh.command !== row.command || fresh.ms < row.ms) {
    throw new Error('会话或 SQL 已改变，请刷新后重新确认')
  }
  await ad.execute('KILL ' + (connection ? 'CONNECTION ' : 'QUERY ') + row.id)
}
