import { FIXED_ROLES, coordinatorRole, type ProjectMode } from '../../redtrace-dsh/src/roles.ts'
import { auditRole } from './audit-projection.ts'
import type { Store } from './store.ts'

const empty = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 })

/** Prompt cache hit rate in [0, 1] over disjoint prompt buckets: cacheRead / (input + cacheRead + cacheWrite). */
export function cacheHitRate(input: number, cacheRead: number, cacheWrite = 0): number {
  const promptTokens = input + cacheRead + cacheWrite
  return promptTokens > 0 ? cacheRead / promptTokens : 0
}

function summary(roles: Record<string, ReturnType<typeof empty>>) {
  let total = 0, input = 0, cacheRead = 0, cacheWrite = 0
  for (const v of Object.values(roles)) {
    v.total = v.input + v.output + v.cacheRead + v.cacheWrite
    total += v.total
    input += v.input
    cacheRead += v.cacheRead
    cacheWrite += v.cacheWrite
  }
  return {
    ...Object.fromEntries(Object.entries(roles).map(([role, v]) => [role, v.total])),
    total,
    cacheHitRate: cacheHitRate(input, cacheRead, cacheWrite),
    breakdown: roles,
  }
}

/** Disjoint provider buckets, not prices. Campaign usage is the coordinator's lifetime ledger. */
export function tokenUsage(store: Store, projectId = store.projectScope, graphId = store.graphScope, runId?: string) {
  const roles = Object.fromEntries(FIXED_ROLES.map(role => [role, empty()]))
  if ((store.projectScope && projectId !== store.projectScope) || (store.graphScope && graphId !== store.graphScope)) return summary(roles)
  const conditions: string[] = [], values: string[] = []
  if (projectId != null) { conditions.push('a.project_id=?'); values.push(projectId) }
  if (graphId != null) { conditions.push("json_extract(a.data,'$.graph_id')=?"); values.push(graphId) }
  if (runId != null) { conditions.push('a.id=?'); values.push(runId) }

  // A project ledger covers all coordinator sessions, including earlier names.
  // Graph and run views can only use the audits within their own scope.
  const covered = new Map<string, string>()
  if (graphId == null && runId == null) {
    const campaigns = store.db.prepare(`SELECT c.project_id, json_extract(p.data,'$.mode') AS mode,
      json_extract(c.data,'$.usage') AS usage FROM project_campaigns c JOIN projects p ON p.id=c.project_id
      ${projectId == null ? '' : 'WHERE c.project_id=?'}`).iterate(...values)
    for (const row of campaigns) {
      if (row.usage == null) continue
      const usage = JSON.parse(String(row.usage))
      const role = coordinatorRole(row.mode as ProjectMode)
      covered.set(String(row.project_id), role)
      const bucket = roles[role]
      bucket.input += Number(usage.inputTokens ?? 0)
      bucket.output += Number(usage.outputTokens ?? 0)
      bucket.cacheRead += Number(usage.cacheReadTokens ?? 0)
      bucket.cacheWrite += Number(usage.cacheWriteTokens ?? 0)
    }
  }
  const audits = store.db.prepare(`SELECT a.data, json_extract(p.data,'$.mode') AS mode
    FROM audit_runs a JOIN projects p ON p.id=a.project_id
    ${conditions.length ? 'WHERE ' + conditions.join(' AND ') : ''}`).iterate(...values)
  for (const row of audits) {
    const r = JSON.parse(String(row.data))
    const role = auditRole(row.mode as ProjectMode, r.task_type, r.phase)
    if (role != null && covered.get(r.project_id) === role) continue
    const bucket = roles[role] ??= empty()
    bucket.input += Number(r.input_tokens ?? 0)
    bucket.output += Number(r.output_tokens ?? 0)
    bucket.cacheRead += Number(r.cache_read_tokens ?? 0)
    bucket.cacheWrite += Number(r.cache_write_tokens ?? 0)
  }
  return summary(roles)
}
