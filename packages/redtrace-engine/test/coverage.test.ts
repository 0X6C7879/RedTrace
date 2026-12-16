import test from 'node:test'
import assert from 'node:assert/strict'
import { projectFrontier, atomKey, FRONTIER_TOP_K } from '../src/coverage.ts'
import type { Fact, Graph, Observation, Project, Step } from '../src/types.ts'

const project = (mode: Project['mode']): Project => ({
  id: 'p', title: 't', mode, objective: 'o', status: 'active', bootstrap: false, createdAt: '2026-01-01',
  revision: 0, planningRevision: 0, decidedRevision: 0, retryAfter: 0, factSeq: 0, endedSeq: 0,
  acknowledgedFactSeq: 0, acknowledgedEndedSeq: 0, initialPlanningPending: false, planningRetryPending: false,
})
const fact = (id: string, observation: Observation, extra: Partial<Fact> = {}): Fact => ({
  id, projectId: 'p', kind: 'fact', title: id, description: id, stepId: null, evidence: [], creator: 'x', createdAt: '2026-01-01', observation, ...extra,
})
const step = (id: string, status: Step['status'], goalId = 'goal'): Step => ({
  id, projectId: 'p', kind: 'step', description: id, goalId, sourceIds: ['origin'], factIds: [], status,
  priority: 0, worker: null, executionProfile: 'direct', attempts: 0, endedAt: null, failure: null, bootstrap: false, creator: 'x', createdAt: '2026-01-01',
})
const graph = (mode: Project['mode'], facts: Fact[], steps: Step[] = [], goalAchieved = false, goals?: Graph['goals']): Graph => ({
  project: project(mode), facts,
  goals: goals ?? [{ id: 'goal', projectId: 'p', kind: 'goal', description: 'g', parentId: null, status: goalAchieved ? 'achieved' : 'open', evidenceIds: [], creator: 'x', createdAt: '2026-01-01' }],
  steps, findings: [], hints: [], observations: [],
})
const atomOf = (view: ReturnType<typeof projectFrontier>, handle: string, hypothesis: string) =>
  view.goals.flatMap(g => g.atoms).find(a => a.handle === handle && a.hypothesis === hypothesis)!

test('an atom is (handle, action, hypothesis, state, evidence); dedupe key is hash(handle, action, hypothesis)', () => {
  const view = projectFrontier(graph('standard', [
    fact('f1', { subject: 'web-01', condition: { identity: 'anon', method: 'POST', payloadClass: 'SQLi' }, outcome: 'denied-for-identity' }, { stepId: 's1', producerStepIds: ['s0'] }),
  ]))
  const a = atomOf(view, 'web-01', 'SQLi')
  assert.equal(a.action, 'POST')
  assert.equal(a.state, 'negative')
  assert.equal(a.key, atomKey('web-01', 'POST', 'SQLi'))
  assert.deepEqual(a.factIds, ['f1'])
  assert.deepEqual([...a.stepIds].sort(), ['s0', 's1'])
})

test('standard counts a worker claim as a hit while the atom stays in testing', () => {
  const view = projectFrontier(graph('standard', [
    fact('f1', { subject: 'A', condition: { identity: 'anon', payloadClass: 'RCE' }, outcome: 'confirmed' }),
  ]))
  const a = atomOf(view, 'A', 'RCE')
  assert.equal(a.state, 'testing')
  assert.equal(a.claim, 'positive')
  assert.equal(view.terminal, 0)
  assert.equal(view.hit, true)
  assert.equal(view.converged, false)
})

test('only benchmark counts an achieved root goal without claims as a hit', () => {
  const accepted = projectFrontier(graph('benchmark', [], [], true))
  assert.equal(accepted.goalAchieved, true)
  assert.equal(accepted.hit, true)
  assert.equal(projectFrontier(graph('standard', [], [], true)).hit, false)
})

test('handle folds in condition.path; hypothesis falls back to the free-text vector', () => {
  const view = projectFrontier(graph('standard', [
    fact('f1', { subject: 'web-01', vector: 'XSS', condition: { identity: 'anon', path: '/search' }, outcome: 'not-applicable' }),
  ]))
  const a = atomOf(view, 'web-01 /search', 'XSS')
  assert.equal(a.action, '—')
  assert.equal(a.state, 'not-applicable')
})

test('leavesUntested seeds 已发现未测 (discovered) leads that never override a tested atom', () => {
  const view = projectFrontier(graph('standard', [
    fact('f1', { subject: 'A', condition: { identity: 'anon', payloadClass: 'SQLi' }, outcome: 'not-applicable', leavesUntested: ['XSS', 'SQLi'] }),
  ]))
  assert.equal(atomOf(view, 'A', 'SQLi').state, 'not-applicable') // the 'SQLi' lead shares the tested atom's key and never downgrades it
  const lead = atomOf(view, 'A', 'XSS')
  assert.equal(lead.state, 'discovered')
  assert.deepEqual(lead.factIds, ['f1']) // drills back to the Fact that flagged the gap
  assert.equal(view.counts.discovered, 1)
})

test('strongest signal wins on one dedupe key: a claim outranks a prior negative', () => {
  const view = projectFrontier(graph('standard', [
    fact('f1', { subject: 'A', condition: { identity: 'anon', method: 'GET', payloadClass: 'XSS' }, outcome: 'denied-for-identity' }),
    fact('f2', { subject: 'A', condition: { identity: 'anon', method: 'GET', payloadClass: 'XSS' }, outcome: 'confirmed' }),
  ]))
  const a = atomOf(view, 'A', 'XSS')
  assert.equal(a.state, 'testing')
  assert.equal(a.claim, 'positive')
  assert.deepEqual([...a.factIds].sort(), ['f1', 'f2'])
})

test('atoms are grouped by the goal their producing step pursues; convergence = terminal/total per goal', () => {
  const goals: Graph['goals'] = [
    { id: 'root', projectId: 'p', kind: 'goal', description: 'root', parentId: null, status: 'open', evidenceIds: [], creator: 'x', createdAt: '2026-01-01' },
    { id: 'g1', projectId: 'p', kind: 'goal', description: 'web', parentId: 'root', status: 'open', evidenceIds: [], creator: 'x', createdAt: '2026-01-01' },
  ]
  const view = projectFrontier(graph('standard', [
    fact('f1', { subject: 'A', condition: { identity: 'anon', payloadClass: 'SQLi' }, outcome: 'not-applicable' }, { stepId: 's1' }),
    fact('f2', { subject: 'B', condition: { identity: 'anon', payloadClass: 'XSS' }, outcome: 'blocked' }, { stepId: 's1' }),
  ], [step('s1', 'running', 'g1')], false, goals))
  const g1 = view.goals.find(g => g.goalId === 'g1')!
  assert.equal(g1.description, 'web')
  assert.equal(g1.total, 2)
  assert.equal(g1.terminal, 1) // not-applicable is terminal, blocked is not
  assert.equal(g1.convergence, 0.5)
  assert.equal(g1.activeSteps, 1)
})

test('benchmark converges only when no atom is left non-terminal (∀); a claim blocks convergence', () => {
  const open = projectFrontier(graph('benchmark', [
    fact('f1', { subject: 'A', condition: { identity: 'anon', payloadClass: 'SQLi' }, outcome: 'confirmed' }),
  ]))
  assert.equal(open.mode, 'benchmark')
  assert.equal(open.claims, 1)
  assert.equal(open.hit, false)
  assert.equal(open.converged, false) // the claim is not terminal
  const closed = projectFrontier(graph('benchmark', [
    fact('f1', { subject: 'A', condition: { identity: 'anon', payloadClass: 'SQLi' }, outcome: 'denied-for-identity' }),
    fact('f2', { subject: 'A', condition: { identity: 'anon', payloadClass: 'XSS' }, outcome: 'not-applicable' }),
  ]))
  assert.equal(closed.converged, true)
  assert.equal(closed.hit, false)
})

test('an empty graph is a valid, convergence-zero view', () => {
  const view = projectFrontier(graph('benchmark', []))
  assert.deepEqual(view.goals, [])
  assert.equal(view.total, 0)
  assert.equal(view.convergence, 0)
  assert.equal(view.converged, false)
  assert.equal(view.hit, false)
})

test('candidate-only asset seeds enter frontier as discovered atoms with empty action without changing non-candidate behavior', () => {
  const view = projectFrontier(graph('standard', [
    fact('f1', { subject: 'host:10.0.0.5', outcome: 'inconclusive', candidate: true }),
    fact('f2', { subject: 'service:10.0.0.5:443/tcp', outcome: 'confirmed', candidate: true }),
    fact('f3', { subject: 'endpoint:https://x/login', condition: { identity: 'anon', payloadClass: 'auth-bypass' }, outcome: 'inconclusive', candidate: true }),
    fact('f4', { subject: 'cred:admin@10.0.0.5', outcome: 'inconclusive', candidate: true }),
  ]))
  assert.equal(view.total, 4)
  assert.equal(view.counts.discovered, 4)
  assert.equal(view.claims, 0)
  assert.equal(view.hit, false)
  const hostAtom = atomOf(view, 'host:10.0.0.5', '')
  assert.equal(hostAtom.state, 'discovered')
  assert.equal(hostAtom.action, '')
  assert.equal(hostAtom.hypothesis, '')
  assert.equal(hostAtom.key, atomKey('host:10.0.0.5', '', ''))
  const svcAtom = atomOf(view, 'service:10.0.0.5:443/tcp', '')
  assert.equal(svcAtom.state, 'discovered')
  assert.equal(svcAtom.action, '')
  assert.equal(svcAtom.claim, undefined)
  const epAtom = atomOf(view, 'endpoint:https://x/login', 'auth-bypass')
  assert.equal(epAtom.state, 'discovered')
  assert.equal(epAtom.action, '')
  assert.equal(atomOf(view, 'cred:admin@10.0.0.5', '').state, 'discovered')
})

test('byHandle aggregates atoms across goals, computes convergence per handle, and keeps byGoal intact', () => {
  const goals: Graph['goals'] = [
    { id: 'root', projectId: 'p', kind: 'goal', description: 'root', parentId: null, status: 'open', evidenceIds: [], creator: 'x', createdAt: '2026-01-01' },
    { id: 'g1', projectId: 'p', kind: 'goal', description: 'sqli', parentId: 'root', status: 'open', evidenceIds: [], creator: 'x', createdAt: '2026-01-01' },
    { id: 'g2', projectId: 'p', kind: 'goal', description: 'xss', parentId: 'root', status: 'open', evidenceIds: [], creator: 'x', createdAt: '2026-01-01' },
  ]
  const view = projectFrontier(graph('standard', [
    fact('f1', { subject: 'service:10.0.0.5:443/tcp', condition: { identity: 'anon', method: 'POST', payloadClass: 'SQLi' }, outcome: 'denied-for-identity' }, { stepId: 's1' }),
    fact('f2', { subject: 'service:10.0.0.5:443/tcp', condition: { identity: 'anon', method: 'GET', payloadClass: 'XSS' }, outcome: 'inconclusive', candidate: true }, { stepId: 's2' }),
    fact('f3', { subject: 'host:10.0.0.6', outcome: 'inconclusive', candidate: true }, { stepId: 's2' }),
    fact('f4', { subject: 'host:10.0.0.7', condition: { identity: 'anon', payloadClass: 'SSH' }, outcome: 'not-applicable' }, { stepId: 's1' }),
  ], [step('s1', 'done', 'g1'), step('s2', 'running', 'g2')], false, goals))

  // byGoal stays intact
  assert.equal(view.goals.length, 2)
  // byHandle merges across goals and sorts lowest convergence first
  assert.equal(view.totalHandles, 3)
  assert.equal(view.handlesFolded, 0)
  assert.deepEqual(view.byHandle.map(h => h.handle), ['host:10.0.0.6', 'service:10.0.0.5:443/tcp', 'host:10.0.0.7'])
  const svc = view.byHandle[1]
  assert.equal(svc.total, 2)
  assert.equal(svc.terminal, 1)
  assert.equal(svc.convergence, 0.5)
  assert.equal(svc.counts.negative, 1)
  assert.equal(svc.counts.discovered, 1)
  assert.deepEqual(svc.goalIds, ['g1', 'g2'])
})

test('byHandle stays bounded at FRONTIER_TOP_K with lowest-convergence handles prioritized and terminal atoms folded', () => {
  const facts: Fact[] = []
  // 250 fully converged handles + 5 uncovered handles
  for (let i = 0; i < 250; i++) {
    facts.push(fact(`done-${i}`, { subject: `host:10.0.1.${i}`, condition: { identity: 'anon', payloadClass: 'scan' }, outcome: 'not-applicable' }))
  }
  for (let i = 0; i < 5; i++) {
    facts.push(fact(`open-${i}`, { subject: `host:10.0.2.${i}`, outcome: 'inconclusive', candidate: true }))
  }
  // plus one handle with 230 terminal atoms and 2 discovered atoms
  for (let i = 0; i < 230; i++) {
    facts.push(fact(`many-term-${i}`, { subject: 'service:10.0.9.9:80/tcp', condition: { identity: 'anon', method: 'GET', payloadClass: `p${i}` }, outcome: 'not-applicable' }))
  }
  facts.push(fact('many-open-1', { subject: 'service:10.0.9.9:80/tcp', outcome: 'inconclusive', candidate: true }))
  facts.push(fact('many-open-2', { subject: 'service:10.0.9.9:80/tcp', condition: { identity: 'anon', payloadClass: 'rce' }, outcome: 'inconclusive', candidate: true }))

  const view = projectFrontier(graph('standard', facts))
  assert.equal(view.totalHandles, 256)
  assert.equal(view.byHandle.length, FRONTIER_TOP_K)
  assert.equal(view.handlesFolded, 256 - FRONTIER_TOP_K)
  // The 5 uncovered handles (convergence 0) must come first, then the partially covered service
  assert.deepEqual(view.byHandle.slice(0, 5).map(h => h.handle), ['host:10.0.2.0', 'host:10.0.2.1', 'host:10.0.2.2', 'host:10.0.2.3', 'host:10.0.2.4'])
  const dense = view.byHandle[5]
  assert.equal(dense.handle, 'service:10.0.9.9:80/tcp')
  assert.equal(dense.atoms.length, FRONTIER_TOP_K)
  assert.equal(dense.terminalFolded, 230 - (FRONTIER_TOP_K - 2))
  assert.equal(dense.atoms.filter(a => a.state === 'discovered').length, 2)
})
