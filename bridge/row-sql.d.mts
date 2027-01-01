import type { RowBatch } from '../src/core/types'
export function rowSql(target: string, row: RowBatch['rows'][number], literal?: (v: unknown) => string): { sql: string; values: unknown[] }
