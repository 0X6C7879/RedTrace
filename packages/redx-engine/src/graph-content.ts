import type { Graph, GraphNode } from './types.ts'

/** Sapper title/description/doc semantics; raw bytes stay in ProjectEvidence. */
export const factTitle = (description: string) => Array.from(description.split(/[\n。！？.!?]/u)[0].trim()).slice(0, 40).join('') || Array.from(description.trim()).slice(0, 40).join('')
export const activeStep = (status: string) => !['done', 'cancelled'].includes(status)
export function foldedFactIds(graph: Graph) {
  const covered = new Set(graph.findings.flatMap(f => f.factIds))
  for (const step of graph.steps) if (!step.deleted && activeStep(step.status)) for (const id of step.sourceIds) covered.delete(id)
  return covered
}
export function nodeContent(node: GraphNode, detail: 'title' | 'summary' | 'doc' = 'title'): Record<string, unknown> & { id: string; kind: GraphNode['kind'] } {
  if (node.kind === 'step' && detail === 'title') {
    const { handoff, failure, ...index } = node
    return { ...index, hasHandoff: !!handoff, hasFailure: !!failure }
  }
  if (node.kind !== 'fact' && node.kind !== 'finding') return { ...node }
  const { description, ...rest } = node
  const index: Record<string, unknown> = { ...rest }
  for (const field of ['evidence', 'doc', 'details', 'report']) delete index[field]
  const title = { ...index, id: node.id, kind: node.kind, hasDoc: node.kind === 'fact' && !!node.doc, ...(node.kind === 'finding' ? { factCount: node.factIds.length, hasReport: !!node.report } : {}) }
  return detail === 'doc' ? { ...node } : detail === 'summary' ? { ...title, description } : title
}
const STORE_FIELDS = new Set(['projectId', 'graphId', 'creator', 'createdAt', 'taskKey', 'plannerId', 'deleted'])
/** What the model reads of a node: no storage identity, no empty fields. A Finding keeps its version, which saving its report requires. */
export function nodeView(node: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(node).filter(([key, value]) => !STORE_FIELDS.has(key) && !(key === 'version' && node.kind !== 'finding')
    && value !== null && value !== undefined && value !== false && !(key === 'failureCount' && value === 0) && !(Array.isArray(value) && !value.length)))
}
const SELF_EVENTS = new Set(['project.created', 'graph.created', 'planner.created', 'planner.started', 'planner.succeeded'])
const STORE_PAYLOAD = new Set(['graphId', 'evidenceSeq', 'hintSeq', 'version'])
/** Events as the model reads them: consecutive bare events of one type share an entry. Paging uses the returned cursor, so ids and a round's own lifecycle are left out. */
export function eventViews(events: { type: string; nodeId: unknown; payload: unknown; message?: unknown }[]) {
  const views: { type: string; nodeIds?: string[]; payload?: Record<string, unknown>; message?: Record<string, unknown> }[] = []
  for (const { type, nodeId, payload, message } of events) {
    if (SELF_EVENTS.has(type)) continue
    const nodeIds = nodeId ? [String(nodeId)] : undefined, last = views.at(-1)
    const rest = message ? {} : Object.fromEntries(Object.entries((payload ?? {}) as Record<string, unknown>).filter(([key]) => !STORE_PAYLOAD.has(key)))
    const { id, sender, type: kind, content } = (message ? JSON.parse(String(message)) : {}) as Record<string, unknown>
    const bare = !message && !Object.keys(rest).length
    if (bare && nodeIds && last?.type === type && last.nodeIds && !last.payload) last.nodeIds.push(...nodeIds)
    else views.push({ type, ...(nodeIds ? { nodeIds } : {}), ...(bare || message ? {} : { payload: rest }), ...(message ? { message: { id, sender, type: kind, content } } : {}) })
  }
  return views
}
export function graphContent(graph: Graph, fold = true) {
  const folded = fold ? foldedFactIds(graph) : new Set<string>()
  return { ...graph, facts: graph.facts.filter(f => !folded.has(f.id)).map(f => nodeContent(f)), findings: graph.findings.map(f => nodeContent(f)) }
}

export const INERT_SCAN_CREATOR = 'ingest_scan_inert'
export const SCAN_SUMMARY_CREATOR = 'ingest_scan'

/** Events (alias e, node alias n) the Planner never reacts to: passive-ingest Facts and its own report-request Hints. */
export const PLANNER_IGNORED_EVENT_SQL = `(e.type='fact.added' AND COALESCE(json_extract(n.data,'$.creator'),'') IN ('${INERT_SCAN_CREATOR}','${SCAN_SUMMARY_CREATOR}')
  OR e.type='hint.added' AND COALESCE(json_extract(n.data,'$.creator'),'')='planner')`

// Project-local IN sets are materialized once, not scanned once per Fact. IDs are Project-unique.
// Inert scan intel Facts (raw banners, PTRs, out-of-scope lines) stay out of full-graph context
// reads and SubGoal slices unless referenced by an active Step, while remaining readable by ID.
// Superseded Facts and Findings leave every context read, even when a running Step still cites them.
export const CONTEXT_FACT_SQL = `(json_extract(data,'$.superseded') IS NULL AND (kind!='fact' OR (
  COALESCE(json_extract(data,'$.creator'),'')!='${INERT_SCAN_CREATOR}'
  AND id NOT IN (
    SELECT ref.value FROM nodes finding, json_each(finding.data,'$.factIds') ref
    WHERE finding.project_id=? AND finding.kind='finding'
  )
) OR id IN (
  SELECT ref.value FROM nodes step, json_each(step.data,'$.sourceIds') ref
  WHERE step.project_id=? AND step.kind='step'
  AND COALESCE(json_extract(step.data,'$.deleted'),0)=0 AND step.status NOT IN ('done','cancelled')
)))`
