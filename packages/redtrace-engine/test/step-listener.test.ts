import assert from 'node:assert/strict'
import test from 'node:test'
import { Store } from '../src/store.ts'
import { INERT_SCAN_CREATOR } from '../src/graph-content.ts'
import { graphUpdate } from '../src/runner.ts'

const cordisPath = '../compat/cordis.mjs'
const { listenGraphChanges, steerGraphNotice, PLANNER_NOTICE_LIMIT } = await import(cordisPath)
const turn = () => new Promise<void>(resolve => setImmediate(resolve))
const worker = { name: 'fixture', backend: 'mock' as const }

test('committed Step notices coalesce, rollbacks stay silent, and subscriptions are project scoped', async () => {
  const store = new Store(':memory:')
  const a = store.createProject({ title: 'A', origin: 'Local', goal: 'Check' }).project.id
  const b = store.createProject({ title: 'B', origin: 'Local', goal: 'Check' }).project.id
  const step = store.addStep(a, { description: 'A', sourceIds: ['origin'] })
  const foreign = store.addStep(b, { description: 'B', sourceIds: ['origin'] })
  const run = store.claim(a, 'execute', worker, step.id)
  await turn()
  let checks = 0, reason = 0
  const off = listenGraphChanges(store, run, () => { checks++ })
  const offReason = listenGraphChanges(store, { projectId: a, stepId: null }, (id: string) => { if (id === a) reason++ })
  try {
    for (let i = 0; i < 1000; i++) store.updateStep(a, step.id, { priority: i })
    await turn(); assert.equal(checks, 1); assert.equal(reason, 1)
    store.updateStep(b, foreign.id, { priority: 1 })
    assert.throws(() => store.transaction(() => { store.updateStep(a, step.id, { priority: 9999 }); throw new Error('rollback') }), /rollback/)
    await turn(); assert.equal(checks, 1); assert.equal(reason, 1)
    assert.equal(store.node(a, step.id).kind, 'step')
    store.addFact(a, 'New evidence')
    await turn(); assert.equal(checks, 1); assert.equal(reason, 2)
    store.updateStep(a, step.id, { description: 'Replaced', mode: 'replace', expectedVersion: store.node(a, step.id).version })
    await turn(); assert.equal(checks, 2)
    assert.equal(graphUpdate(store, a, run.deliveredGraphCursor!, step.id, run.id).stopped, true)
  } finally { off(); offReason(); assert.equal(store.changes.eventNames().length, 0); store.close() }
})

test('Step scans use the scoped index and never parse unrelated FGS events', () => {
  const store = new Store(':memory:')
  const id = store.createProject({ title: 'Scan', origin: 'Local', goal: 'Check' }).project.id
  const step = store.addStep(id, { description: 'Explore', sourceIds: ['origin'] })
  const run = store.claim(id, 'execute', worker, step.id)
  try {
    for (let i = 0; i < 501; i++) store.addFact(id, `Evidence ${i}`)
    store.db.prepare("UPDATE events SET data='invalid JSON' WHERE project_id=? AND type='fact.added'").run(id)
    store.updateStep(id, step.id, { description: 'Amended', mode: 'amend', expectedVersion: store.node(id, step.id).version })
    const update = graphUpdate(store, id, run.deliveredGraphCursor!, step.id, run.id)
    assert.equal(update.planChanged, true); assert.deepEqual(update.counts, { 'step.revised': 1 })
    const plan = store.db.prepare('EXPLAIN QUERY PLAN SELECT * FROM events WHERE project_id=? AND node_id=? AND id>? ORDER BY id LIMIT ?').all(id, step.id, 0, 500)
    assert.ok(plan.some(row => String(row.detail).includes('events_step')), JSON.stringify(plan))
  } finally { store.close() }
})

function runningPlanner() {
  const store = new Store(':memory:')
  const p = store.createProject({ mode: 'standard', title: 'Notices', origin: 'Local', goal: 'Check' }).project
  const graph = store.projectGraphs(p.id)[0], scoped = store.forGraph(p.id, graph.id)
  const plan = scoped.claim(p.id, 'plan', worker)
  let pushes = 0, serial = 0
  const inbox = { nextStep: [] as any[], remove: (id: string) => { inbox.nextStep = inbox.nextStep.filter(m => m.id !== id); return true }, replace: (id: string, next: any) => { inbox.nextStep = inbox.nextStep.map(m => m.id === id ? next : m); return true } }
  const agent = { status: 'running', inbox, steer: (m: any) => { inbox.nextStep.push(m); pushes++ }, inject: (m: any) => { inbox.nextStep.push(m); pushes++ } }
  const message = (text: string, source: object) => ({ id: 'm' + serial++, content: [{ type: 'text', text }], source: { kind: 'user', ...source } })
  const notices = { cursor: store.run(plan.id).deliveredGraphCursor ?? 0, pushed: 0, limited: true }
  return {
    store, p, graph, scoped, notices, pushes: () => pushes,
    workerFails: () => { const step = scoped.addStep(p.id, { description: 'probe ' + serial, sourceIds: [graph.originId] }); store.finishRun(store.claim(p.id, 'execute', worker, step.id).id, 'failed', 'boom') },
    consume: () => { inbox.nextStep = [] },
    signal: () => steerGraphNotice(scoped, store.run(plan.id), agent, notices, message, true),
  }
}

test('a running Planner is signalled when Workers end, at most 3 times; legion_triggers still delivers everything', () => {
  const t = runningPlanner()
  for (let i = 0; i < PLANNER_NOTICE_LIMIT + 2; i++) {
    t.workerFails(); t.signal()
    if (!i) assert.equal(t.pushes(), 1, 'a Worker ending signals the running Planner')
    t.consume()
  }
  assert.equal(t.pushes(), PLANNER_NOTICE_LIMIT)
  assert.equal(t.store.plannerEvents(t.store.projectGraph(t.p.id, t.graph.id).planner!).events.filter(e => e.type === 'execute.failed').length, PLANNER_NOTICE_LIMIT + 2)
  t.store.close()
})

test('merging into a pending signal does not spend the limit; a consumed signal frees the next push', () => {
  const t = runningPlanner()
  for (let i = 0; i < PLANNER_NOTICE_LIMIT + 2; i++) { t.workerFails(); t.signal() }
  assert.equal(t.pushes(), 1); assert.equal(t.notices.pushed, 1)
  t.consume(); t.workerFails(); t.signal()
  assert.equal(t.pushes(), 2); assert.equal(t.notices.pushed, 2)
  t.store.close()
})

test('Planner signals skip inert/enrich Facts and its own report Hints without spending the limit, but still advance the cursor', () => {
  const t = runningPlanner(), before = t.notices.cursor
  for (const creator of [INERT_SCAN_CREATOR, 'enrich']) t.scoped.addFact(t.p.id, 'noise ' + creator, { creator, evidence: [] })
  t.scoped.addInput(t.p.id, 'hint', 'report request', 'planner')
  t.signal()
  assert.equal(t.pushes(), 0); assert.equal(t.notices.pushed, 0); assert(t.notices.cursor > before)
  t.scoped.addFact(t.p.id, 'Worker proof', { evidence: [] })
  t.signal()
  assert.equal(t.pushes(), 1); assert.equal(t.notices.pushed, 1)
  t.store.close()
})
