import type { ConnectionConfig } from '../core/types'
import { environmentLabel } from '../core/environment'

export function EnvironmentBadge({ cfg }: { cfg?: ConnectionConfig }) {
  if (!cfg || cfg.type === 'demo') return null
  return <span className={'env-tag env-' + (cfg.environment ?? 'none')}>{environmentLabel(cfg)}</span>
}
