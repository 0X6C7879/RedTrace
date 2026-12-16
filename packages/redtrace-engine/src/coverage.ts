import type { Graph, ObservationOutcome } from './types.ts'

/**
 * Attack-surface = a flat set of atoms living in the FGS, projected the same way projectFgs() is:
 * a pure function of the recorded Facts, never a second persisted graph. One run (one ProjectGraph /
 * one FGS) yields exactly one frontier view.
 *
 * Each atom is five fields — (handle, action, hypothesis, state, evidence) — and the core is
 * category-blind: it only knows these five, never web/pwn/re/内网. Atoms are carried by the coverage
 * facet workers already record on each Fact (Observation, see runner.ts submit_fact), so no breaking
 * schema change is needed:
 *   handle     = observation.subject (+ condition.path)        什么能碰（开放类型前缀约定：host:<ip|fqdn> / service:<ip>:<port>/<proto> / endpoint:<url> / cred:<user>@<host>，图层不读类型）
 *   action     = observation.condition.method                  怎么探（candidate 裸资产种子可空，即 action='' 表示仅发现）
 *   hypothesis = observation.condition.payloadClass || vector  开放标签的弱点/子目标（candidate 裸资产种子可空）
 *   state      = state machine derived from outcome / leavesUntested (obs.candidate ⇒ 已发现未测 discovered)
 *   evidence   = the Facts (and their Steps) that produced or flagged the atom
 *
 * dedupe key = hash(handle, action, hypothesis), computed here (pure); it merges duplicate probes.
 *
 * State machine:
 *   未测 untested ─(枚举建表)▶ 已发现未测 discovered ─(worker 领取)▶ 测试中 testing
 *                                                       ├▶ 否定 negative
 *                                                       └▶ 不适用 not-applicable
 *   受阻 blocked = 非终态，可重试。终态 = negative / not-applicable。
 *
 * A non-candidate confirmed observation stays in testing with claim='positive'. In standard mode
 * such a lead counts as a hit. In benchmark mode only root Goal acceptance counts as a hit,
 * independently of atom states and convergence.
 */
export type AtomState = 'untested' | 'discovered' | 'testing' | 'positive' | 'negative' | 'not-applicable' | 'blocked'
export const ATOM_STATES: AtomState[] = ['untested', 'discovered', 'testing', 'positive', 'negative', 'not-applicable', 'blocked']
const TERMINAL: AtomState[] = ['negative', 'not-applicable']

export interface Atom {
  key: string
  handle: string
  action: string
  hypothesis: string
  state: AtomState
  claim?: 'positive'
  goalId: string
  factIds: string[]
  stepIds: string[]
}

export interface GoalFrontier {
  goalId: string
  description: string
  parentId: string | null
  counts: Record<AtomState, number>
  total: number
  terminal: number
  convergence: number // terminal / total, 0..1
  activeSteps: number // Steps still running under this goal — 测试中 at the goal level
  claims: number // atoms with worker claims
  atoms: Atom[] // non-terminal first (untested/discovered/testing), then folded terminal, capped at TOP_K
  terminalFolded: number // terminal atoms not included in `atoms` (folded away)
}

export interface HandleFrontier {
  handle: string
  counts: Record<AtomState, number>
  total: number
  terminal: number
  convergence: number // terminal / total, 0..1
  claims: number
  goalIds: string[]
  atoms: Atom[] // non-terminal first, then folded terminal, capped at TOP_K
  terminalFolded: number
}

export interface FrontierView {
  mode: Graph['project']['mode']
  goals: GoalFrontier[]
  byHandle: HandleFrontier[] // lowest convergence first, capped at TOP_K
  totalHandles: number
  handlesFolded: number
  counts: Record<AtomState, number>
  total: number
  terminal: number
  convergence: number
  activeSteps: number
  claims: number
  /** Standard: at least one claim. Benchmark: the root Goal was accepted. */
  hit: boolean
  converged: boolean
  /** The authoritative termination that already exists: the root Goal was accepted. */
  goalAchieved: boolean
}

const UNK = '—'
export const FRONTIER_TOP_K = 200
const TOP_K = FRONTIER_TOP_K // per-goal / per-handle payload cap; non-terminal atoms first, terminal folded past this
const ACTIVE_STEP_STATUSES = ['pending', 'running', 'paused', 'blocked']

// outcome → atom state. `confirmed` is a worker CLAIM, not a verdict, so it lands in the frontier as testing.
const OUTCOME_STATE: Record<ObservationOutcome, AtomState> = {
  confirmed: 'testing', 'denied-for-identity': 'negative',
  'not-applicable': 'not-applicable', blocked: 'blocked', inconclusive: 'testing',
}
// For the same dedupe key, keep a claim visible even alongside a negative observation.
const RANK: Record<AtomState, number> = { positive: 6, testing: 5, negative: 4, blocked: 3, 'not-applicable': 2, discovered: 1, untested: 0 }

/** dedupe key = hash(handle, action, hypothesis). djb2 over a delimiter-joined tuple; pure. */
export function atomKey(handle: string, action: string, hypothesis: string): string {
  const s = `${handle}\u0000${action}\u0000${hypothesis}`
  let h = 5381
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0
  return h.toString(36)
}

const emptyCounts = (): Record<AtomState, number> => ({ untested: 0, discovered: 0, testing: 0, positive: 0, negative: 0, 'not-applicable': 0, blocked: 0 })

export function projectFrontier(graph: Graph): FrontierView {
  // fact → the goal it pursues, via its producing step's goalId (Facts have no goalId of their own).
  const stepGoal = new Map<string, string>()
  for (const step of [...(graph.graph?.planner?.legacyAssignments ?? []), ...graph.steps]) stepGoal.set(step.id, step.goalId)
  const root = graph.goals.find(g => !g.parentId)
  const goalAchieved = root?.status === 'achieved'
  const factGoal = (f: { stepId: string | null; producerStepIds?: string[] }) => {
    for (const sid of [...(f.producerStepIds ?? []), ...(f.stepId ? [f.stepId] : [])]) { const g = stepGoal.get(sid); if (g) return g }
    return root?.id ?? UNK
  }

  const atoms = new Map<string, Atom>()
  const touch = (handle: string, action: string, hypothesis: string, goalId: string) => {
    const key = atomKey(handle, action, hypothesis)
    const atom = atoms.get(key) ?? { key, handle, action, hypothesis, state: 'untested' as AtomState, goalId, factIds: [], stepIds: [] }
    atoms.set(key, atom)
    return atom
  }
  const addFact = (atom: Atom, id: string) => { if (!atom.factIds.includes(id)) atom.factIds.push(id) }

  for (const fact of graph.facts) {
    const obs = fact.observation
    if (!obs) continue
    const handleBase = typeof obs.subject === 'string' ? obs.subject.trim() : ''
    if (!handleBase) continue
    const candidate = obs.candidate === true
    if (!candidate && !obs.outcome) continue
    const path = obs.condition?.path?.trim()
    const handle = path ? `${handleBase} ${path}` : handleBase
    const rawMethod = obs.condition?.method?.trim() || ''
    const action = candidate ? rawMethod : (rawMethod || UNK)
    const vector = obs.vector?.trim() || ''
    const rawHypothesis = obs.condition?.payloadClass?.trim() || vector
    const hypothesis = candidate ? rawHypothesis : (rawHypothesis || UNK)
    const goalId = factGoal(fact)

    const atom = touch(handle, action, hypothesis, goalId)
    // A `candidate` observation records an enumerated-but-untested atom (probe/worker/seed 建表), not a test
    // outcome: it lands as 'discovered' and carries no claim, keeping its own (handle, action, hypothesis).
    // Bare asset seeds omit method/hypothesis (action='', hypothesis=''), representing asset state (action=∅).
    // 'discovered' has the lowest non-zero rank, so it seeds a fresh atom but never downgrades a tested one.
    const state = candidate ? 'discovered' : OUTCOME_STATE[obs.outcome]
    if (RANK[state] >= RANK[atom.state]) atom.state = state
    if (obs.outcome === 'confirmed' && !candidate) atom.claim = 'positive'
    addFact(atom, fact.id)
    for (const sid of [...(fact.producerStepIds ?? []), ...(fact.stepId ? [fact.stepId] : [])]) if (!atom.stepIds.includes(sid)) atom.stepIds.push(sid)

    for (const axis of obs.leavesUntested ?? []) {
      const ax = axis.trim()
      if (!ax) continue
      const lead = touch(handle, UNK, ax, goalId) // 已发现未测: a flagged-but-untested lead, drilling back to this Fact
      if (RANK.discovered > RANK[lead.state]) lead.state = 'discovered'
      addFact(lead, fact.id)
    }
  }

  const activeByGoal = new Map<string, number>()
  for (const s of graph.steps) if (!s.deleted && ACTIVE_STEP_STATUSES.includes(s.status)) activeByGoal.set(s.goalId, (activeByGoal.get(s.goalId) ?? 0) + 1)

  const byGoal = new Map<string, Atom[]>()
  for (const atom of atoms.values()) { const list = byGoal.get(atom.goalId) ?? []; list.push(atom); byGoal.set(atom.goalId, list) }

  const goalMeta = new Map(graph.goals.map(g => [g.id, g]))
  const isTerminal = (a: Atom) => TERMINAL.includes(a.state)
  // non-terminal leads first (claims, then discovered/untested, then testing/blocked), terminal folded after
  const sortRank: Record<AtomState, number> = { discovered: 0, untested: 1, testing: 2, blocked: 3, positive: 4, negative: 5, 'not-applicable': 6 }
  const order = (a: Atom, b: Atom) => (a.claim ? -1 : 0) - (b.claim ? -1 : 0) || sortRank[a.state] - sortRank[b.state] || a.handle.localeCompare(b.handle) || a.hypothesis.localeCompare(b.hypothesis)

  const goals: GoalFrontier[] = []
  const totalCounts = emptyCounts()
  for (const [goalId, list] of byGoal) {
    const counts = emptyCounts()
    for (const a of list) { counts[a.state]++; totalCounts[a.state]++ }
    const terminal = list.filter(isTerminal).length
    list.sort(order)
    const nonTerminal = list.filter(a => !isTerminal(a))
    const terminalAtoms = list.filter(isTerminal)
    const keepTerminal = Math.max(0, TOP_K - nonTerminal.length)
    const kept = [...nonTerminal, ...terminalAtoms.slice(0, keepTerminal)]
    const meta = goalMeta.get(goalId)
    goals.push({
      goalId, description: meta?.description ?? goalId, parentId: meta?.parentId ?? null,
      counts, total: list.length, terminal, convergence: list.length ? terminal / list.length : 0,
      activeSteps: activeByGoal.get(goalId) ?? 0,
      claims: list.filter(a => a.claim).length,
      atoms: kept, terminalFolded: terminalAtoms.length - Math.min(terminalAtoms.length, keepTerminal),
    })
  }
  // most-open goals first: least converged, then more atoms
  goals.sort((a, b) => a.convergence - b.convergence || b.total - a.total || a.goalId.localeCompare(b.goalId))

  const byHandleMap = new Map<string, Atom[]>()
  for (const atom of atoms.values()) { const list = byHandleMap.get(atom.handle) ?? []; list.push(atom); byHandleMap.set(atom.handle, list) }
  const allHandles: HandleFrontier[] = []
  for (const [handle, list] of byHandleMap) {
    const counts = emptyCounts()
    for (const a of list) counts[a.state]++
    const terminal = list.filter(isTerminal).length
    list.sort(order)
    const nonTerminal = list.filter(a => !isTerminal(a))
    const terminalAtoms = list.filter(isTerminal)
    const keepTerminal = Math.max(0, TOP_K - nonTerminal.length)
    const kept = [...nonTerminal, ...terminalAtoms.slice(0, keepTerminal)].slice(0, TOP_K)
    const keptTerminal = kept.filter(isTerminal).length
    allHandles.push({
      handle, counts, total: list.length, terminal,
      convergence: list.length ? terminal / list.length : 0,
      claims: list.filter(a => a.claim).length,
      goalIds: [...new Set(list.map(a => a.goalId))].sort(),
      atoms: kept,
      terminalFolded: terminalAtoms.length - keptTerminal,
    })
  }
  // least-converged handles first, then more atoms, then deterministic handle order
  allHandles.sort((a, b) => a.convergence - b.convergence || b.total - a.total || a.handle.localeCompare(b.handle))
  const byHandle = allHandles.slice(0, TOP_K)
  const totalHandles = allHandles.length
  const handlesFolded = totalHandles - byHandle.length

  const all = [...atoms.values()]
  const terminal = all.filter(isTerminal).length
  const total = all.length
  const claims = all.filter(a => a.claim).length

  return {
    mode: graph.project.mode,
    goals,
    byHandle,
    totalHandles,
    handlesFolded,
    counts: totalCounts,
    total, terminal,
    convergence: total ? terminal / total : 0,
    activeSteps: graph.steps.filter(s => !s.deleted && ACTIVE_STEP_STATUSES.includes(s.status)).length,
    claims,
    hit: graph.project.mode === 'benchmark' ? goalAchieved : claims > 0,
    converged: total > 0 && all.every(isTerminal),
    goalAchieved,
  }
}

export interface HandleSummary {
  handle: string
  counts: Record<AtomState, number>
  total: number
  terminal: number
  convergence: number
  claims: number
  goalIds: string[]
}

export interface FrontierRollup {
  mode: Graph['project']['mode']
  counts: Record<AtomState, number>
  total: number
  terminal: number
  convergence: number
  activeSteps: number
  claims: number
  hit: boolean
  converged: boolean
  goalAchieved: boolean
  totalHandles: number
  handlesFolded: number
  handles: HandleSummary[]
}

export interface HandleDetailView extends HandleSummary {
  found: boolean
  atoms: Atom[]
  offset: number
  limit: number
  nextOffset: number | null
  terminalFolded: number
}

/** Compact planner-only attack-surface read: fixed-size byHandle rollup by default, or on-demand detail for one handle. */
export function readFrontierRollup(graph: Graph, options: { handle?: string; limit?: number; offset?: number } = {}): FrontierRollup | HandleDetailView {
  const view = projectFrontier(graph)
  const target = options.handle?.trim()
  if (target) {
    const offset = Math.max(0, options.offset ?? 0)
    const limit = Math.min(TOP_K, Math.max(1, options.limit ?? 50))
    const direct = view.byHandle.find(h => h.handle === target)
    // Fall back to scanning goal atoms if the handle was folded past TOP_K in byHandle.
    const matchedAtoms = direct ? direct.atoms : view.goals.flatMap(g => g.atoms).filter(a => a.handle === target)
    if (!direct && !matchedAtoms.length) {
      return {
        handle: target, found: false, counts: emptyCounts(), total: 0, terminal: 0, convergence: 0,
        claims: 0, goalIds: [], atoms: [], offset, limit, nextOffset: null, terminalFolded: 0,
      }
    }
    const counts = direct ? direct.counts : emptyCounts()
    if (!direct) for (const a of matchedAtoms) counts[a.state]++
    const total = direct ? direct.total : matchedAtoms.length
    const terminal = direct ? direct.terminal : matchedAtoms.filter(a => TERMINAL.includes(a.state)).length
    const claims = direct ? direct.claims : matchedAtoms.filter(a => a.claim).length
    const goalIds = direct ? direct.goalIds : [...new Set(matchedAtoms.map(a => a.goalId))].sort()
    const atoms = matchedAtoms.slice(offset, offset + limit)
    return {
      handle: target, found: true, counts, total, terminal,
      convergence: total ? terminal / total : 0,
      claims, goalIds, atoms, offset, limit,
      nextOffset: offset + atoms.length < matchedAtoms.length ? offset + atoms.length : null,
      terminalFolded: direct ? direct.terminalFolded : 0,
    }
  }
  const limit = Math.min(TOP_K, Math.max(1, options.limit ?? 20))
  const handles: HandleSummary[] = view.byHandle.slice(0, limit).map(({ handle, counts, total, terminal, convergence, claims, goalIds }) => ({
    handle, counts, total, terminal, convergence, claims, goalIds,
  }))
  return {
    mode: view.mode,
    counts: view.counts,
    total: view.total,
    terminal: view.terminal,
    convergence: view.convergence,
    activeSteps: view.activeSteps,
    claims: view.claims,
    hit: view.hit,
    converged: view.converged,
    goalAchieved: view.goalAchieved,
    totalHandles: view.totalHandles,
    handlesFolded: Math.max(0, view.totalHandles - handles.length),
    handles,
  }
}
