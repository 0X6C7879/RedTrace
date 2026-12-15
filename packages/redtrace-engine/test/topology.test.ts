import test from 'node:test'
import assert from 'node:assert/strict'
import { projectTopology } from '../src/topology.ts'
import type { Fact, Graph, Observation, Project } from '../src/types.ts'

const project = (): Project => ({
  id: 'p', title: 't', mode: 'standard', objective: 'o', status: 'active', bootstrap: false, createdAt: '2026-01-01',
  revision: 0, planningRevision: 0, decidedRevision: 0, retryAfter: 0, factSeq: 0, endedSeq: 0,
  acknowledgedFactSeq: 0, acknowledgedEndedSeq: 0, initialPlanningPending: false, planningRetryPending: false,
})
const reach = (id: string, from: string, to: string, via: string, outcome: Observation['outcome']): Fact => ({
  id, projectId: 'p', kind: 'fact', title: id, description: id, stepId: null, evidence: [], creator: 'x', createdAt: '2026-01-01',
  observation: { subject: from, vector: via, condition: { identity: from, path: to, payloadClass: 'reachability' }, outcome },
})
const graph = (facts: Fact[]): Graph => ({
  project: project(), facts,
  goals: [{ id: 'goal', projectId: 'p', kind: 'goal', description: 'g', parentId: null, status: 'open', evidenceIds: [], creator: 'x', createdAt: '2026-01-01' }],
  steps: [], findings: [], hints: [], observations: [],
})

test('only reachability atoms become edges; a principal→principal edge carries its mechanism', () => {
  const view = projectTopology(graph([
    reach('r1', 'attacker', 'host-a', 'ssh-key-reuse', 'confirmed'),
    { id: 'f1', projectId: 'p', kind: 'fact', title: 'f1', description: 'f1', stepId: null, evidence: [], creator: 'x', createdAt: '2026-01-01',
      observation: { subject: 'web-01', condition: { identity: 'anon', payloadClass: 'SQLi' }, outcome: 'confirmed' } },
  ]))
  assert.equal(view.edges.length, 1)
  assert.equal(view.edges[0].via, 'ssh-key-reuse')
  assert.equal(view.edges[0].explored, true)
})

test('control propagates over explored edges from a seed principal, and shortest path reaches a target', () => {
  const view = projectTopology(graph([
    reach('r1', 'attacker', 'host-a', 'ssh-key-reuse', 'confirmed'),
    reach('r2', 'host-a', 'host-b', 'sudo-misconfig', 'confirmed'),
    reach('r3', 'host-b', 'dc', 'hash-reuse', 'denied-for-identity'), // candidate, not yet explored
  ]))
  assert.deepEqual(view.controlled.sort(), ['attacker', 'host-a', 'host-b']) // dc not controlled: the edge to it is unexplored
  assert.deepEqual(view.targets, ['dc']) // sink we do not control
  const chain = view.chains.find(c => c.target === 'dc')!
  assert.equal(chain.length, 1) // shortest from the nearest controlled foothold: host-b→dc
  assert.equal(chain.hops[0].from, 'host-b')
  assert.equal(chain.unexplored, 1) // that hop is still a candidate (denied-for-identity, not explored)
})

test('no reachability facts → a valid empty topology (增量 2 fills it)', () => {
  const view = projectTopology(graph([
    { id: 'f1', projectId: 'p', kind: 'fact', title: 'f1', description: 'f1', stepId: null, evidence: [], creator: 'x', createdAt: '2026-01-01',
      observation: { subject: 'web-01', condition: { identity: 'anon', payloadClass: 'SQLi' }, outcome: 'confirmed' } },
  ]))
  assert.deepEqual(view.nodes, [])
  assert.deepEqual(view.edges, [])
  assert.deepEqual(view.chains, [])
})
