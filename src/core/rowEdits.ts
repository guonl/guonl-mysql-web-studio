import { rowSql } from '../../bridge/row-sql.mjs'
import type { ResultSet, RowBatch } from './types'
import { isNumericType, parseCellValue, quoteTable, quoteValue } from './sql'
import { valueToText } from './utils'

export interface Draft {
  edits: Map<string, string | null>
  added: number
  removed: Set<number>
}

// 结果切换时保留草稿，结果淘汰时允许 GC 回收。
export const drafts = new WeakMap<ResultSet, Draft>()
export const emptyDraft = (): Draft => ({ edits: new Map(), added: 0, removed: new Set() })

export function editCell(rs: ResultSet, draft: Draft, r: number, c: number, text: string | null) {
  const key = r + ':' + c
  const orig = rs.rows[r]?.[c]
  if (r < rs.rows.length && (orig == null ? text === null : text === valueToText(orig))) draft.edits.delete(key)
  else draft.edits.set(key, text)
}

export function prepareRows(rs: ResultSet, pk: number[], draft: Draft) {
  const { schema, table } = rs.columns[0]
  if (!schema || !table || !pk.length) throw new Error('缺少来源表或主键')
  const batch: RowBatch = { schema, table, rows: [] }
  const name = (i: number) => rs.columns[i].orgName ?? rs.columns[i].name
  const rows = rs.rows.slice()
  const changed = new Map<number, number[]>()
  for (const key of draft.edits.keys()) {
    const [r, c] = key.split(':').map(Number)
    if (!changed.has(r)) changed.set(r, [])
    changed.get(r)!.push(c)
  }
  for (const r of draft.removed) changed.set(r, [])
  for (let r = rs.rows.length; r < rs.rows.length + draft.added; r++) if (!changed.has(r)) changed.set(r, [])
  for (const [r, cells] of [...changed].sort(([a], [b]) => a - b)) {
    const insert = r >= rs.rows.length
    const remove = draft.removed.has(r)
    if (insert && remove) continue
    const original = rs.rows[r]
    const next = original?.slice() ?? []
    const compare = remove ? rs.columns.map((_, i) => i).filter(i => !pk.includes(i)) : cells
    batch.rows.push({
      kind: insert ? 'insert' : remove ? 'delete' : 'update',
      keys: insert ? [] : pk.map(i => {
        if (original[i] == null) throw new Error('无法定位空主键')
        return [name(i), original[i]]
      }),
      original: insert ? [] : compare.map(i => [name(i), original[i]]),
      changes: cells.map(i => {
        const col = rs.columns[i]
        const text = draft.edits.get(r + ':' + i)!
        if (text === null && !col.nullable) throw new Error(col.name + ' 不可为空')
        if (text != null && isNumericType(col.type) && (!text.trim() || /^null$/i.test(text.trim()))) {
          throw new Error(col.name + ' 需要数字，请用右键菜单设置 NULL')
        }
        next[i] = text !== null && isNumericType(col.type) ? parseCellValue(col, text) : text
        return [name(i), next[i]]
      }),
    })
    if (!insert) rows[r] = next
  }
  if (!batch.rows.length) throw new Error('没有需要保存的变更')
  const preview = batch.rows.map(row => rowSql(quoteTable(schema, table), row, quoteValue).sql + ';').join('\n')
  return { batch, preview, rows: rows.filter((_, r) => !draft.removed.has(r)) }
}
