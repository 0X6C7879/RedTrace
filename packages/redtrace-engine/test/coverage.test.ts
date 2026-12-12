import test from 'node:test'
import assert from 'node:assert/strict'
import { projectCoverage } from '../src/coverage.ts'
import type { Fact, Graph, Observation, Project, Step } from '../src/types.ts'

const project = (mode: Project['mode']): Project => ({
  id: 'p', title: 't', mode, objective: 'o', status: 'active', bootstrap: false, createdAt: '2026-01-01',
  revision: 0, planningRevision: 0, decidedRevision: 0, retryAfter: 0, factSeq: 0, endedSeq: 0,
  acknowledgedFactSeq: 0, acknowledgedEndedSeq: 0, initialPlanningPending: false, planningRetryPending: false,
})
const fact = (id: string, observation: Observation, extra: Partial<Fact> = {}): Fact => ({
  id, projectId: 'p', kind: 'fact', title: id, description: id, stepId: null, evidence: [], creator: 'x', createdAt: '2026-01-01', observation, ...extra,
})
const graph = (mode: Project['mode'], facts: Fact[], steps: Step[] = [], goalAchieved = false): Graph => ({
  project: project(mode), facts,
  goals: [{ id: 'goal', projectId: 'p', kind: 'goal', description: 'g', parentId: null, status: goalAchieved ? 'achieved' : 'open', evidenceIds: [], creator: 'x', createdAt: '2026-01-01' }],
  steps, findings: [], hints: [], observations: [],
})
const step = (id: string, status: Step['status']): Step => ({
  id, projectId: 'p', kind: 'step', description: id, goalId: 'goal', sourceIds: ['origin'], factIds: [], status,
  priority: 0, worker: null, executionProfile: 'direct', attempts: 0, endedAt: null, failure: null, bootstrap: false, creator: 'x', createdAt: '2026-01-01',
})
const cell = (cov: ReturnType<typeof projectCoverage>, asset: string, identity: string, method: string, vulnClass: string) =>
  cov.cells.find(c => c.asset === asset && c.identity === identity && c.method === method && c.vulnClass === vulnClass)!

test('an atom is (asset, identity, method, vulnClass); outcome maps to state; the Fact and its Steps are recorded for drill-down', () => {
  const cov = projectCoverage(graph('general', [
    fact('f1', { subject: 'web-01', condition: { identity: 'anon', method: 'POST', payloadClass: 'SQLi' }, outcome: 'confirmed' }, { stepId: 's1', producerStepIds: ['s0'] }),
  ]))
  assert.deepEqual(cov.assets, ['web-01'])
  assert.deepEqual(cov.identities, ['anon'])
  assert.deepEqual(cov.vulnClasses, ['SQLi'])
  assert.deepEqual(cov.methods, ['POST'])
  const c = cell(cov, 'web-01', 'anon', 'POST', 'SQLi')
  assert.equal(c.state, 'positive')
  assert.deepEqual(c.factIds, ['f1'])
  assert.deepEqual([...c.stepIds].sort(), ['s0', 's1'])
})

test('vulnClass falls back to the free-text vector, and a missing condition leaves identity/method as —', () => {
  const cov = projectCoverage(graph('general', [
    fact('f1', { subject: 'web-01', vector: 'XSS', outcome: 'denied-for-identity' }),
  ]))
  const c = cell(cov, 'web-01', '—', '—', 'XSS')
  assert.equal(c.state, 'conditional-negative')
  assert.equal(c.vector, 'XSS')
})

test('method is its own dimension: same asset/identity/vulnClass under two methods are two atoms', () => {
  const cov = projectCoverage(graph('general', [
    fact('f1', { subject: 'A', condition: { identity: 'anon', method: 'GET', payloadClass: 'IDOR' }, outcome: 'not-applicable' }),
    fact('f2', { subject: 'A', condition: { identity: 'anon', method: 'POST', payloadClass: 'IDOR' }, outcome: 'confirmed' }),
  ]))
  assert.deepEqual(cov.methods, ['GET', 'POST'])
  assert.equal(cov.cells.length, 2)
  assert.equal(cell(cov, 'A', 'anon', 'GET', 'IDOR').state, 'not-applicable')
  assert.equal(cell(cov, 'A', 'anon', 'POST', 'IDOR').state, 'positive')
})

test('strongest outcome wins when several Facts land in one atom (confirmed dominates a prior negative)', () => {
  const cov = projectCoverage(graph('general', [
    fact('f1', { subject: 'A', condition: { identity: 'anon', method: 'GET', payloadClass: 'XSS' }, outcome: 'denied-for-identity' }),
    fact('f2', { subject: 'A', condition: { identity: 'anon', method: 'GET', payloadClass: 'XSS' }, outcome: 'confirmed' }),
  ]))
  const c = cell(cov, 'A', 'anon', 'GET', 'XSS')
  assert.equal(c.state, 'positive')
  assert.deepEqual([...c.factIds].sort(), ['f1', 'f2'])
})

test('leavesUntested seeds 已发现未测 atoms that never override a tested atom', () => {
  const cov = projectCoverage(graph('general', [
    fact('f1', { subject: 'A', condition: { identity: 'anon', payloadClass: 'SQLi' }, outcome: 'not-applicable', leavesUntested: ['XSS', 'SQLi'] }),
  ]))
  const tested = cell(cov, 'A', 'anon', '—', 'SQLi'), open = cell(cov, 'A', 'anon', '—', 'XSS')
  assert.equal(tested.state, 'not-applicable') // untested never downgrades the tested SQLi atom
  assert.equal(open.state, 'untested')
  assert.deepEqual(open.factIds, ['f1']) // drill-down points at the Fact that flagged the gap
  assert.equal(cov.counts.untested, 1)
  assert.equal(cov.terminal, 1)
  assert.equal(cov.convergence, 0.5)
})

test('benchmark converges only when no discovered atom is left untested (∀)', () => {
  const open = projectCoverage(graph('benchmark', [
    fact('f1', { subject: 'A', condition: { identity: 'anon', payloadClass: 'SQLi' }, outcome: 'confirmed', leavesUntested: ['XSS'] }),
  ]))
  assert.equal(open.mode, 'benchmark')
  assert.equal(open.converged, false)
  const closed = projectCoverage(graph('benchmark', [
    fact('f1', { subject: 'A', condition: { identity: 'anon', payloadClass: 'SQLi' }, outcome: 'confirmed' }),
    fact('f2', { subject: 'A', condition: { identity: 'anon', payloadClass: 'XSS' }, outcome: 'not-applicable' }),
  ]))
  assert.equal(closed.converged, true)
})

test('general hits on any confirmed atom (∃); active steps and goal acceptance are surfaced', () => {
  const cov = projectCoverage(graph('general', [
    fact('f1', { subject: 'A', condition: { identity: 'anon', payloadClass: 'SQLi' }, outcome: 'inconclusive' }),
    fact('f2', { subject: 'B', condition: { identity: 'user', payloadClass: 'XSS' }, outcome: 'confirmed' }),
  ], [step('s1', 'running'), step('s2', 'done')], true))
  assert.equal(cov.hit, true)
  assert.equal(cov.activeSteps, 1) // only running/pending/paused/blocked count
  assert.equal(cov.goalAchieved, true)
})

test('an empty graph is a valid, convergence-zero matrix', () => {
  const cov = projectCoverage(graph('benchmark', []))
  assert.deepEqual(cov.assets, [])
  assert.deepEqual(cov.vulnClasses, [])
  assert.equal(cov.total, 0)
  assert.equal(cov.convergence, 0)
  assert.equal(cov.converged, false)
})
