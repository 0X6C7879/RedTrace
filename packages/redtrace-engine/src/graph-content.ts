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
export function graphContent(graph: Graph, fold = true) {
  const folded = fold ? foldedFactIds(graph) : new Set<string>()
  return { ...graph, facts: graph.facts.filter(f => !folded.has(f.id)).map(f => nodeContent(f)), findings: graph.findings.map(f => nodeContent(f)) }
}

export const INERT_SCAN_CREATOR = 'ingest_scan_inert'

/** Events (alias e, node alias n) the Planner never reacts to: passive-ingest Facts and its own report-request Hints. */
export const PLANNER_IGNORED_EVENT_SQL = `(e.type='fact.added' AND COALESCE(json_extract(n.data,'$.creator'),'')='${INERT_SCAN_CREATOR}'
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
