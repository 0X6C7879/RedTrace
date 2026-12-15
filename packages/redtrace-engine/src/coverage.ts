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
 *   handle     = observation.subject (+ condition.path)        什么能碰
 *   action     = observation.condition.method                  怎么探
 *   hypothesis = observation.condition.payloadClass || vector  开放标签的弱点/子目标
 *   state      = state machine derived from outcome / leavesUntested (obs.candidate ⇒ 已发现未测 discovered)
 *   evidence   = the Facts (and their Steps) that produced or flagged the atom
 *
 * dedupe key = hash(handle, action, hypothesis), computed here (pure); it merges duplicate probes.
 *
 * State machine:
 *   未测 untested ─(枚举建表)▶ 已发现未测 discovered ─(worker 领取)▶ 测试中 testing
 *                                                       ├▶ 阳性 positive   ◀ 仅验收门可判（obs.verified 置）
 *                                                       ├▶ 否定 negative
 *                                                       └▶ 不适用 not-applicable
 *   受阻 blocked = 非终态，可重试。终态 = negative / not-applicable / (gate-verified positive)。
 *
 * ACCEPTANCE GATE (增量 3): 'positive' is set ONLY by the code verifier (gate.ts). A worker's `confirmed`
 * outcome is a *claim*, surfaced as a 'testing' atom with claim='positive' that stays in the frontier
 * until the gate rules. A gate verdict is an Observation with `verified:true` (worker submit_fact is
 * schema-closed and cannot set it): it is AUTHORITATIVE for its atom, overriding the worker claim and
 * ignoring RANK — confirmed→positive(verified, terminal), denied-for-identity→negative, inconclusive→
 * testing (未决, 不强行给绿). So failures/false-positives are never marked as coverage, and a claim is a
 * lead, not a win, until the gate reproduces it in a clean sandbox.
 */
export type AtomState = 'untested' | 'discovered' | 'testing' | 'positive' | 'negative' | 'not-applicable' | 'blocked'
export const ATOM_STATES: AtomState[] = ['untested', 'discovered', 'testing', 'positive', 'negative', 'not-applicable', 'blocked']
/** Terminal = done for this atom. A positive is terminal only once the gate verified it (atom.verified). */
const TERMINAL: AtomState[] = ['negative', 'not-applicable', 'positive']

export interface Atom {
  key: string
  handle: string
  action: string
  hypothesis: string
  state: AtomState
  claim?: 'positive' // worker claims a hit; cleared once the gate rules (only the gate sets state 'positive')
  verified: boolean // true once an acceptance-gate verdict (obs.verified) ruled on this atom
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
  claims: number // atoms a worker claims positive, awaiting the gate
  atoms: Atom[] // non-terminal first (untested/discovered/testing), then folded terminal, capped at TOP_K
  terminalFolded: number // terminal atoms not included in `atoms` (folded away)
}

export interface FrontierView {
  mode: Graph['project']['mode']
  goals: GoalFrontier[]
  counts: Record<AtomState, number>
  total: number
  terminal: number
  convergence: number
  activeSteps: number
  claims: number
  /** Standard ∃: at least one claimed/verified positive. Benchmark ∀: no non-terminal atom left. */
  hit: boolean
  converged: boolean
  /** The authoritative termination that already exists: the root Goal was accepted. */
  goalAchieved: boolean
}

const UNK = '—'
const TOP_K = 200 // per-goal payload cap; non-terminal atoms are always kept, terminal are folded past this
const ACTIVE_STEP_STATUSES = ['pending', 'running', 'paused', 'blocked']

// outcome → atom state. `confirmed` is a worker CLAIM, not a verdict, so it lands in the frontier as testing.
const OUTCOME_STATE: Record<ObservationOutcome, AtomState> = {
  confirmed: 'testing', 'denied-for-identity': 'negative',
  'not-applicable': 'not-applicable', blocked: 'blocked', inconclusive: 'testing',
}
// Gate verdict → atom state. Distinct from OUTCOME_STATE: a GATE `confirmed` is a verified hit (positive),
// not a claim; `inconclusive` stays a non-terminal lead (未决, never forced green). Applied authoritatively
// after the per-fact merge, so a gate verdict overrides a worker claim regardless of RANK.
const GATE_STATE: Record<ObservationOutcome, AtomState> = {
  confirmed: 'positive', 'denied-for-identity': 'negative',
  'not-applicable': 'not-applicable', blocked: 'blocked', inconclusive: 'testing',
}
// Strongest signal wins when several Facts share one dedupe key. A claimed hit outranks a closed
// negative (we want the lead visible); a terminal verdict outranks a bare lead.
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
  const factGoal = (f: { stepId: string | null; producerStepIds?: string[] }) => {
    for (const sid of [...(f.producerStepIds ?? []), ...(f.stepId ? [f.stepId] : [])]) { const g = stepGoal.get(sid); if (g) return g }
    return root?.id ?? UNK
  }

  const atoms = new Map<string, Atom>()
  const touch = (handle: string, action: string, hypothesis: string, goalId: string) => {
    const key = atomKey(handle, action, hypothesis)
    const atom = atoms.get(key) ?? { key, handle, action, hypothesis, state: 'untested' as AtomState, verified: false, goalId, factIds: [], stepIds: [] }
    atoms.set(key, atom)
    return atom
  }
  const addFact = (atom: Atom, id: string) => { if (!atom.factIds.includes(id)) atom.factIds.push(id) }
  // Gate verdicts collected during the pass, applied authoritatively afterwards (last verdict per atom wins,
  // facts being append-ordered). Kept out of the RANK merge so a verdict can refute a higher-ranked claim.
  const gateVerdicts = new Map<string, ObservationOutcome>()

  for (const fact of graph.facts) {
    const obs = fact.observation
    if (!obs) continue
    const handleBase = obs.subject.trim()
    if (!handleBase) continue
    const path = obs.condition?.path?.trim()
    const handle = path ? `${handleBase} ${path}` : handleBase
    const action = obs.condition?.method?.trim() || UNK
    const vector = obs.vector?.trim() || ''
    const hypothesis = obs.condition?.payloadClass?.trim() || vector || UNK
    const goalId = factGoal(fact)

    const atom = touch(handle, action, hypothesis, goalId)
    // A gate verdict (obs.verified) is not a worker claim: record its evidence and the verdict, then skip the
    // claim/RANK merge and leads. It is applied authoritatively after the loop (阳性只由验收门置).
    if (obs.verified) { addFact(atom, fact.id); for (const sid of [...(fact.producerStepIds ?? []), ...(fact.stepId ? [fact.stepId] : [])]) if (!atom.stepIds.includes(sid)) atom.stepIds.push(sid); gateVerdicts.set(atom.key, obs.outcome); continue }
    // A `candidate` observation records an enumerated-but-untested atom (probe/worker 建表), not a test
    // outcome: it lands as 'discovered' and carries no claim, keeping its own (handle, action, hypothesis).
    // 'discovered' has the lowest non-zero rank, so it seeds a fresh atom but never downgrades a tested one.
    const state = obs.candidate ? 'discovered' : OUTCOME_STATE[obs.outcome]
    if (RANK[state] >= RANK[atom.state]) atom.state = state
    if (obs.outcome === 'confirmed' && !obs.candidate) atom.claim = 'positive' // worker claim, not a gate verdict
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

  // Apply gate verdicts last: authoritative for the atom, overriding the worker claim and ignoring RANK. The
  // verdict clears the claim (the gate has ruled — no longer "awaiting the gate") and marks the atom verified.
  for (const [key, outcome] of gateVerdicts) {
    const atom = atoms.get(key)
    if (!atom) continue
    atom.state = GATE_STATE[outcome]
    atom.verified = true
    atom.claim = undefined
  }

  const activeByGoal = new Map<string, number>()
  for (const s of graph.steps) if (!s.deleted && ACTIVE_STEP_STATUSES.includes(s.status)) activeByGoal.set(s.goalId, (activeByGoal.get(s.goalId) ?? 0) + 1)

  const byGoal = new Map<string, Atom[]>()
  for (const atom of atoms.values()) { const list = byGoal.get(atom.goalId) ?? []; list.push(atom); byGoal.set(atom.goalId, list) }

  const goalMeta = new Map(graph.goals.map(g => [g.id, g]))
  const isTerminal = (a: Atom) => TERMINAL.includes(a.state) && (a.state !== 'positive' || a.verified)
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

  const all = [...atoms.values()]
  const terminal = all.filter(isTerminal).length
  const total = all.length
  const claims = all.filter(a => a.claim).length

  return {
    mode: graph.project.mode,
    goals,
    counts: totalCounts,
    total, terminal,
    convergence: total ? terminal / total : 0,
    activeSteps: graph.steps.filter(s => !s.deleted && ACTIVE_STEP_STATUSES.includes(s.status)).length,
    claims,
    hit: claims > 0 || all.some(a => a.state === 'positive' && a.verified),
    converged: total > 0 && all.every(isTerminal),
    goalAchieved: root?.status === 'achieved',
  }
}
