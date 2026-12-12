import type { Graph, ObservationOutcome } from './types.ts'

/**
 * Coverage matrix: a deterministic projection of the current FGS state, built the same way
 * projectFgs() is — a pure function of the recorded nodes, never a second persisted graph.
 * One run (one ProjectGraph / one FGS) yields exactly one matrix.
 *
 * Axes come from the coverage facet workers record on each Fact (Observation, see runner.ts
 * submit_fact). PR-2 made the condition machine-comparable, so coverage is four-dimensional:
 *   asset     = observation.subject              (what was probed)
 *   identity  = observation.condition.identity   (as whom)
 *   method    = observation.condition.method     (how)
 *   vulnClass = observation.condition.payloadClass (what weakness), falling back to the free-text vector
 * A cell is one (asset, identity, method, vulnClass) atom; the frontend lays the atoms out as a
 * 2-D grid (row = asset×identity, col = vulnClass) and uses method as a filter. Each leavesUntested
 * axis becomes an 'untested' atom for that asset/identity (已发现未测). A cell's terminal state is the
 * strongest outcome recorded for it (confirmed dominates; 'untested' never overrides a tested outcome),
 * so re-running the projection over the same Facts always yields the same matrix.
 */
export type CoverageState = 'positive' | 'conditional-negative' | 'not-applicable' | 'blocked' | 'inconclusive' | 'untested'
export interface CoverageCell {
  asset: string; identity: string; method: string; vulnClass: string; vector: string
  state: CoverageState; factIds: string[]; stepIds: string[]
}
export interface CoverageMatrix {
  mode: 'benchmark' | 'general'
  cells: CoverageCell[]
  assets: string[]; identities: string[]; vulnClasses: string[]; methods: string[]
  counts: Record<CoverageState, number>
  terminal: number; untested: number; total: number
  convergence: number // terminal / total, 0..1
  activeSteps: number // Steps still running — 测试中 at the run level
  /** Benchmark ∀: every discovered atom reached a terminal state. General ∃: at least one confirmed hit. */
  converged: boolean
  hit: boolean
  /** The authoritative termination that already exists: the root Goal was accepted. */
  goalAchieved: boolean
}

const OUTCOME_STATE: Record<ObservationOutcome, CoverageState> = {
  confirmed: 'positive', 'denied-for-identity': 'conditional-negative',
  'not-applicable': 'not-applicable', blocked: 'blocked', inconclusive: 'inconclusive',
}
// Precedence when several Facts land in one cell: a confirmed hit dominates; 'untested' never overrides a tested outcome.
const RANK: Record<CoverageState, number> = { positive: 5, 'conditional-negative': 4, blocked: 3, inconclusive: 2, 'not-applicable': 1, untested: 0 }
const ACTIVE_STEP_STATUSES = ['pending', 'running', 'paused', 'blocked']
const UNK = '—'

export function projectCoverage(graph: Graph): CoverageMatrix {
  const cells = new Map<string, CoverageCell>()
  const key = (asset: string, identity: string, method: string, vulnClass: string) => JSON.stringify([asset, identity, method, vulnClass])
  const touch = (asset: string, identity: string, method: string, vulnClass: string, vector: string) => {
    const k = key(asset, identity, method, vulnClass)
    const cell = cells.get(k) ?? { asset, identity, method, vulnClass, vector, state: 'untested' as CoverageState, factIds: [], stepIds: [] }
    cells.set(k, cell)
    return cell
  }
  const raise = (cell: CoverageCell, state: CoverageState) => { if (RANK[state] > RANK[cell.state]) cell.state = state }
  const addFact = (cell: CoverageCell, id: string) => { if (!cell.factIds.includes(id)) cell.factIds.push(id) }

  for (const fact of graph.facts) {
    const obs = fact.observation
    if (!obs) continue
    const asset = obs.subject.trim()
    if (!asset) continue
    const identity = obs.condition?.identity.trim() || UNK
    const method = obs.condition?.method?.trim() || UNK
    const vector = obs.vector?.trim() || ''
    const vulnClass = obs.condition?.payloadClass?.trim() || vector || UNK
    const cell = touch(asset, identity, method, vulnClass, vector)
    raise(cell, OUTCOME_STATE[obs.outcome])
    addFact(cell, fact.id)
    for (const sid of [...(fact.producerStepIds ?? []), ...(fact.stepId ? [fact.stepId] : [])]) if (!cell.stepIds.includes(sid)) cell.stepIds.push(sid)
    for (const axis of obs.leavesUntested ?? []) {
      const ax = axis.trim()
      if (!ax) continue
      // a still-untested axis for this asset/identity surfaces as an untested column, drilling back to the Fact that flagged it
      addFact(touch(asset, identity, UNK, ax, vector), fact.id)
    }
  }

  const list = [...cells.values()]
  const uniq = (xs: string[]) => [...new Set(xs)].sort((a, b) => (a === UNK ? -1 : b === UNK ? 1 : a.localeCompare(b)))
  const counts: Record<CoverageState, number> = { positive: 0, 'conditional-negative': 0, 'not-applicable': 0, blocked: 0, inconclusive: 0, untested: 0 }
  for (const cell of list) counts[cell.state]++
  const untested = counts.untested
  const terminal = list.length - untested
  const total = list.length
  const activeSteps = graph.steps.filter(s => !s.deleted && ACTIVE_STEP_STATUSES.includes(s.status)).length
  const root = graph.goals.find(g => !g.parentId)

  return {
    mode: graph.project.mode,
    cells: list,
    assets: uniq(list.map(c => c.asset)),
    identities: uniq(list.map(c => c.identity)),
    vulnClasses: uniq(list.map(c => c.vulnClass)),
    methods: uniq(list.map(c => c.method)),
    counts, terminal, untested, total,
    convergence: total ? terminal / total : 0,
    activeSteps,
    converged: untested === 0 && terminal > 0,
    hit: counts.positive > 0,
    goalAchieved: root?.status === 'achieved',
  }
}
