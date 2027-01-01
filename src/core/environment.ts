import type { ConnectionConfig } from './types'
import { isReadOnly } from '../../bridge/policy.mjs'

export const environments = { development: '开发', test: '测试', production: '生产' } as const
export function environmentLabel(cfg: ConnectionConfig) {
  if (cfg.type === 'demo') return '演示'
  return (cfg.environment ? environments[cfg.environment] : '未标记') + (isReadOnly(cfg) ? ' · 只读' : '')
}

export function aiMode(cfg?: ConnectionConfig) {
  if (!cfg || cfg.aiAccess === 'assist') return 'assist'
  return isReadOnly(cfg) || cfg.aiAccess === 'read' ? 'read' : 'confirm'
}
export const aiLabels = { assist: '仅建议', read: '只读查询', confirm: '写入需确认' }
