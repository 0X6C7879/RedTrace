import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import { coordinatorRole, executorRole, type ProjectMode } from '../../redtrace-dsh/src/roles.ts'
import type { Json } from './types.ts'

const require = createRequire(import.meta.url)

// Only these two historical Standard combinations have unambiguous successors.
export const HISTORICAL_STANDARD_ROLES = [
  { previous: 'general', phase: 'decide', current: coordinatorRole('standard') },
  { previous: 'soldier', phase: 'execute', current: executorRole('standard') },
] as const

export function auditRole(mode: ProjectMode, role: string, phase: unknown) {
  if (mode !== 'standard') return role
  return HISTORICAL_STANDARD_ROLES.find(r => r.previous === role && r.phase === phase)?.current ?? role
}

/** SQLite buffers stay outside the JS heap; only the bounded index is decoded. */
export function auditSummaries(rows: Record<string, unknown>[]) {
  const native = require('./native/redtrace_native.node') as { projectAuditEvents(rows: Uint8Array[]): string }
  const events = JSON.parse(native.projectAuditEvents(rows.map(row => row.data as Uint8Array))) as Record<string, any>[]
  return events.map((event, index) => ({ id: Number(rows[index].id), kind: event.kind, title: event.title, callId: event.callId, timestamp: event.timestamp, error: event.error, summary: event.summary as string | undefined, detailAvailable: true }))
}

const AUDIT_CONVERSATION_KINDS = new Set([
  'system.prompt', 'user.message', 'assistant.message', 'assistant.delta',
  'thinking.message', 'thinking.delta', 'tool.started', 'tool.completed',
  'command.started', 'command.completed', 'skill.started', 'skill.completed',
  'file.changed', 'run.completed', 'error', 'stderr',
])

export function conversationAuditEvents(event: Record<string, Json>): Record<string, Json>[] {
  const data = event.data && typeof event.data === 'object' && !Array.isArray(event.data)
    ? event.data as Record<string, Json> : {}
  const message = data.message && typeof data.message === 'object' && !Array.isArray(data.message)
    ? data.message as Record<string, Json> : undefined
  if (data.type === 'message_end' && message) {
    const blocks = Array.isArray(message.content)
      ? message.content.filter((item): item is Record<string, Json> => !!item && typeof item === 'object' && !Array.isArray(item)) : []
    const text = blocks.filter(item => item.type === 'text').map(item => String(item.text ?? '')).join('')
    const thinking = blocks.filter(item => item.type === 'thinking' || item.type === 'reasoning')
      .map(item => String(item.thinking ?? item.text ?? '')).join('')
    const uid = String(event.event_uid ?? event.id ?? randomUUID())
    if (message.role === 'user') return text ? [{ ...event, event_uid: `${uid}-user`, kind: 'user.message', role: 'user', content: text }] : []
    if (message.role === 'assistant') return [
      ...(thinking ? [{ ...event, event_uid: `${uid}-thinking`, kind: 'thinking.message', content: thinking }] : []),
      ...(text ? [{ ...event, event_uid: `${uid}-text`, kind: 'assistant.message', role: 'assistant', content: text }] : []),
    ]
    return []
  }
  const kind = String(event.kind ?? '')
  if (!AUDIT_CONVERSATION_KINDS.has(kind)) return []
  const content = event.content ?? data.content
  if (['system.prompt', 'user.message', 'assistant.message', 'assistant.delta', 'thinking.message', 'thinking.delta'].includes(kind) && !content) return []
  return content === event.content ? [event] : [{ ...event, content }]
}
