import type { ConnectionConfig, DriverAdapter } from './types'
import { uid } from './utils'

interface TabSession {
  owner: string
  adapter: DriverAdapter
  ready: Promise<unknown>
}

const sessions = new Map<string, TabSession>()
export const running = new Map<string, AbortController>()

export function releaseTab(id: string) {
  const task = running.get(id)
  task?.abort()
  running.delete(id)
  const entry = sessions.get(id)
  sessions.delete(id)
  if (entry) void entry.ready.then(async () => {
    try { if (task) await entry.adapter.cancel?.() } finally { await entry.adapter.close() }
  }).catch(() => {})
}

export function releaseConnection(owner: string) {
  for (const [id, session] of sessions) if (session.owner === owner) releaseTab(id)
}

export async function tabSession(id: string, cfg: ConnectionConfig,
  create: (config: ConnectionConfig, lost: () => void) => DriverAdapter, onLost: () => void) {
  let entry = sessions.get(id)
  if (entry && entry.owner !== cfg.id) { releaseTab(id); entry = undefined }
  if (!entry) {
    const adapter = create({ ...cfg, id: uid('session') }, () => {
      if (sessions.get(id)?.adapter !== adapter) return
      sessions.delete(id)
      onLost()
    })
    entry = { owner: cfg.id, adapter, ready: adapter.connect() }
    sessions.set(id, entry)
  }
  try {
    await entry.ready
    if (sessions.get(id) !== entry) throw new Error('标签页连接已改变')
    return entry.adapter
  } catch (e) {
    if (sessions.get(id) === entry) sessions.delete(id)
    throw e
  }
}

export async function stopTab(id: string) {
  running.get(id)?.abort()
  await sessions.get(id)?.adapter.cancel?.()
}
