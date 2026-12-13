import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import { projectFgs, liveSteps, type FgsNode, type FgsEdge } from '../src/fgs.ts'
import { verdictToObservation } from '../src/gate.ts'
import { graphContent } from '../src/graph-content.ts'
import { Store } from '../src/store.ts'
import type { Graph } from '../src/types.ts'

const worker = { name: 'overview-fixture', backend: 'mock' as const }
const canvas = (graph: Graph) => {
  const projection = projectFgs(graph), live = liveSteps(graph)
  return { ...graphContent(graph, false), nodes: [...projection.nodes, ...live.nodes], edges: [...projection.edges, ...live.edges] }
}
type OverviewNode = FgsNode & { state: string; color: string; x?: number }
type OverviewLink = Omit<FgsEdge, 'source' | 'target'> & { source: string | OverviewNode; target: string | OverviewNode }
const overview = (fgs: ReturnType<typeof canvas>) => {
  const context = vm.createContext({ window: {} })
  vm.runInContext(readFileSync(new URL('../../../static/fgs-overview.js', import.meta.url), 'utf8'), context)
  return {
    ...context.window.redtraceOverview,
    fgs,
  } as {
    fgs: typeof fgs
    overviewQuery: string
    overviewData(): { nodes: OverviewNode[]; links: OverviewLink[] }
    overviewSearchResults(): FgsNode[]
  }
}

test('3D overview preserves the complete FGS and isolates force-layout mutations from the projection', () => {
  const store = new Store(':memory:')
  try {
    const id = store.createProject({ title: 'Overview', origin: 'Local fixture', goal: 'Verify path' }).project.id
    const webGoal = store.addGoal(id, 'Web entry'), internalGoal = store.addGoal(id, 'Internal asset', webGoal.id)
    const webStep = store.addStep(id, { description: 'Collect Web evidence', sourceIds: ['origin'], goalId: webGoal.id })
    const webRun = store.claim(id, 'execute', worker, webStep.id)
    const webFact = store.addFact(id, 'Web foothold', { runId: webRun.id })
    const finding = store.addFinding(id, { title: 'Web finding', description: 'Web evidence', factIds: [webFact.id], runId: webRun.id })
    store.finishRun(webRun.id, 'succeeded')
    const internalStep = store.addStep(id, { description: 'Explore internal asset', sourceIds: [finding.id], goalId: internalGoal.id })
    const internalRun = store.claim(id, 'execute', worker, internalStep.id)
    const internalFact = store.addFact(id, 'Internal evidence', { runId: internalRun.id })
    const fgs = canvas(store.graph(id)), before = JSON.stringify(fgs), app = overview(fgs), data = app.overviewData()

    assert.equal(fgs.nodes.find(node => node.id === webFact.id)?.folded, true)
    assert.deepEqual(data.nodes.map(node => node.id), fgs.nodes.map(node => node.id))
    assert.deepEqual(data.links.map(link => link.id), fgs.edges.map(edge => edge.id))
    assert.ok(data.nodes.some(node => node.id === internalStep.id && node.nodeType === 'step'))
    const bridge = data.links.find(link => link.source === finding.id && link.target === internalFact.id && link.relation === 'derived')!
    assert.ok(bridge)
    assert.notEqual(data.nodes[0], fgs.nodes[0])
    assert.notEqual(bridge, fgs.edges.find(edge => edge.id === bridge.id))
    assert.notEqual(bridge.stepIds, fgs.edges.find(edge => edge.id === bridge.id)!.stepIds)

    data.nodes[0].x = 123
    bridge.source = data.nodes.find(node => node.id === finding.id)!
    bridge.target = data.nodes.find(node => node.id === internalFact.id)!
    bridge.stepIds.push('layout-only')
    assert.equal(JSON.stringify(fgs), before)
    assert.equal(typeof app.overviewData().links.find(link => link.id === bridge.id)!.source, 'string')
  } finally { store.close() }
})

test('3D overview distinguishes worker claims, gate verdicts and accepted goals', () => {
  const store = new Store(':memory:')
  try {
    const id = store.createProject({ title: 'Verdicts', origin: 'Local fixture', goal: 'Verify' }).project.id
    const goal = store.addGoal(id, 'Human accepted result')
    const recipe = { handle: 'fixture', action: 'POST', hypothesis: 'RCE' }
    const claim = store.addFact(id, 'Worker claim', { observation: { ...verdictToObservation(recipe, 'reproduced'), verified: false } })
    const verified = store.addFact(id, 'Gate reproduction', { creator: 'gate', observation: verdictToObservation(recipe, 'reproduced') })
    const denied = store.addFact(id, 'Gate refutation', { creator: 'gate', observation: verdictToObservation(recipe, 'not_reproduced') })
    const pending = store.addFact(id, 'Gate unresolved', { creator: 'gate', observation: verdictToObservation(recipe, 'inconclusive') })
    const candidate = store.addFact(id, 'Enumerated lead', { observation: { ...verdictToObservation(recipe, 'inconclusive'), verified: false, candidate: true } })
    store.updateGoal(id, goal.id, { status: 'achieved', evidenceIds: [claim.id] })
    const data = overview(canvas(store.graph(id))).overviewData()
    const node = (id: string) => data.nodes.find(node => node.id === id)!

    assert.equal(node(claim.id).state, 'testing')
    assert.equal(node(verified.id).state, 'positive')
    assert.equal(node(denied.id).state, 'negative')
    assert.equal(node(pending.id).state, 'testing')
    assert.equal(node(candidate.id).state, 'discovered')
    assert.notEqual(node(claim.id).color, node(verified.id).color)
    assert.equal(node(goal.id).status, 'achieved')
    assert.equal(node(goal.id).state, '')
    assert.notEqual(node(goal.id).color, node(verified.id).color, 'accepted Goal must not look like a gate-verified positive')
  } finally { store.close() }
})

test('overview search matches labels and IDs as literal text without changing projection labels', () => {
  const store = new Store(':memory:')
  try {
    const id = store.createProject({ title: 'Search', origin: 'Local fixture', goal: 'Verify' }).project.id
    const title = '[Web] <img src=x onerror="alert(1)">'
    const fact = store.addFact(id, 'Fixture', { title })
    const app = overview(canvas(store.graph(id))), before = JSON.stringify(app.fgs)

    app.overviewQuery = '  [wEB]  '
    assert.deepEqual(app.overviewSearchResults().map(node => node.id), [fact.id])
    assert.equal(app.overviewSearchResults()[0].label, title)
    app.overviewQuery = fact.id.toUpperCase()
    assert.ok(app.overviewSearchResults().some(node => node.id === fact.id))
    app.overviewQuery = '.*'
    assert.equal(app.overviewSearchResults().length, 0)
    app.overviewQuery = '   '
    assert.equal(app.overviewSearchResults().length, 0)
    assert.equal(JSON.stringify(app.fgs), before)
  } finally { store.close() }
})
