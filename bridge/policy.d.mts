import type { ConnectionConfig } from '../src/core/types'
export const READ_ONLY_ERROR: string
export function isReadOnly(cfg?: Partial<ConnectionConfig>): boolean
export function permitsRead(sql: string): boolean
export function assertReadable(cfg?: Partial<ConnectionConfig>, sql?: string): void
