import type { ResultSet } from './types'

/* ---------------- 可编辑性判定 ---------------- */
export interface Editability {
  ok: boolean
  /** 不可编辑时的原因（tooltip 展示） */
  reason?: string
  /** 主键列下标 */
  pkIdx: number[]
}

/**
 * 结果集可编辑判定：
 * 1. 是查询结果；2. 包含主键列；3. 非 DISTINCT/GROUP BY/UNION/聚合（行必须是物理行）；
 * 4. 全部列来自同一张表（排除 JOIN / 表达式列），且能拿到原始表名定位 UPDATE。
 */
/* 单遍扫描剥离字符串与注释：后续关键字正则只看真实 SQL 结构，
   避免 WHERE note = '如何 group by 处理' 或注释里的 distinct 造成误判 */
function stripSqlLiterals(sql: string): string {
  let out = ''
  let i = 0
  const n = sql.length
  while (i < n) {
    const ch = sql[i]
    if (ch === "'" || ch === '"' || ch === '`') {
      const q = ch
      i++
      while (i < n) {
        if (q !== '`' && sql[i] === '\\') { i += 2; continue } // 反斜杠转义（MySQL 字符串）
        if (sql[i] === q) {
          if (q !== '`' && sql[i + 1] === q) { i += 2; continue } // '' / "" 转义
          i++
          break
        }
        i++
      }
      out += q + q // 占位，保持词边界
      continue
    }
    if (ch === '-' && sql[i + 1] === '-') { while (i < n && sql[i] !== '\n') i++; out += ' '; continue }
    if (ch === '#') { while (i < n && sql[i] !== '\n') i++; out += ' '; continue }
    if (ch === '/' && sql[i + 1] === '*') {
      i += 2
      while (i < n && !(sql[i] === '*' && sql[i + 1] === '/')) i++
      i += 2
      out += ' '
      continue
    }
    out += ch
    i++
  }
  return out
}

export function checkEditable(rs: ResultSet): Editability {
  const no = (reason: string): Editability => ({ ok: false, reason, pkIdx: [] })
  if (rs.kind !== 'query') return no('仅查询结果支持编辑')
  if (!rs.columns.length) return no('无列信息')
  const pkIdx = rs.columns.map((c, i) => (c.key === 'PRI' ? i : -1)).filter((i) => i >= 0)
  if (!pkIdx.length) return no('查询结果中未包含主键列，无法定位记录')
  const primary = rs.columns[pkIdx[0]].primaryKey
  const names = pkIdx.map(i => rs.columns[i].orgName ?? rs.columns[i].name)
  if (!primary?.length || primary.length !== names.length || !primary.every(name => names.includes(name))) {
    return no('无法确认完整主键，请查询全部主键列后再编辑')
  }
  const bareSql = stripSqlLiterals(rs.sql)
  if (/\b(distinct|group\s+by|union(\s+all)?|having)\b/i.test(bareSql) || /\b(count|sum|avg|min|max)\s*\(/i.test(bareSql)) {
    return no('聚合 / 分组 / DISTINCT 结果不是物理行，不支持编辑')
  }
  const tables = new Set(rs.columns.map((c) => `${c.schema ?? ''}.${c.table ?? ''}`))
  if (tables.size > 1) return no('列来自多张表（JOIN），不支持按主键更新')
  if (!rs.columns[0].schema || !rs.columns[0].table) return no('缺少字段来源表信息，无法定位记录')
  const physical = rs.columns.map(c => c.orgName ?? c.name)
  if (new Set(physical).size !== physical.length || /\bjoin\b/i.test(bareSql)) return no('重复列或关联查询不支持直接编辑')
  return { ok: true, pkIdx }
}
