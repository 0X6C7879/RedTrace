import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Store } from '../src/store.ts'
import { Scheduler } from '../src/scheduler.ts'
import { graphUpdate } from '../src/runner.ts'
import type { EngineConfig, Worker } from '../src/types.ts'

const worker: Worker = { name: 'hot-path', backend: 'mock', provider: 'mock', model: '', enabled: true, roles: ['soldier','worker'], reason: true, explore: true, bootstrap: false, maxRunning: 8, priority: 0 }
const config: EngineConfig = { workers: [worker], providers: {}, maxProjectWorkers: 8, maxRunningProjects: 2, maxSteps: null,
  decideTimeout: 30, executeTimeout: 30, concludeTimeout: 5, bootstrapTimeout: 30, bootstrapConcludeTimeout: 5, workspaceRoot: os.tmpdir() }
const turn = () => new Promise<void>(resolve => setImmediate(resolve))
async function until(predicate: () => boolean) { for (let i = 0; i < 200; i++) { if (predicate()) return; await turn() } assert.fail('Condition did not settle') }

test('schema 2 rejects an old engine database instead of migrating it implicitly', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'redtrace-schema-')), filename = path.join(root, 'engine.db')
  try {
    const db = new DatabaseSync(filename); db.exec("CREATE TABLE metadata(key TEXT PRIMARY KEY,value TEXT NOT NULL); INSERT INTO metadata VALUES ('schema','1')"); db.close()
    assert.throws(() => new Store(filename), /Unsupported engine schema 1.*remove the old engine database/)
    const unchanged = new DatabaseSync(filename, { readOnly: true })
    assert.equal(unchanged.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='nodes_project_kind'").get(), undefined); unchanged.close()
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('opening an up-to-date database leaves its audit indexes and history unchanged', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'redtrace-reopen-')), filename = path.join(root, 'engine.db')
  let store: Store | undefined
  try {
    store = new Store(filename)
    const project = store.createProject({ title: 'Reopen', origin: 'Local fixture', goal: 'Retain history' }).project
    store.audit({ id: 'historical', project_id: project.id }, [{ kind: 'assistant.message', content: 'retained' }])
    const version = store.db.prepare('PRAGMA schema_version').get()!.schema_version
    store.close(); store = new Store(filename)
    assert.equal(store.db.prepare('PRAGMA schema_version').get()!.schema_version, version)
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM audit_events').get()!.n, 1)
    store.db.exec('DROP INDEX audit_events_run; CREATE INDEX audit_events_run ON audit_events(run_id,id)')
    store.close(); store = new Store(filename)
    assert.deepEqual(store.db.prepare('PRAGMA index_info(audit_events_run)').all().map(row => row.name), ['run_id', 'id', 'kind'])
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM audit_events').get()!.n, 1)
  } finally { store?.close(); rmSync(root, { recursive: true, force: true }) }
})

test('Step and Goal selection uses the project-kind index', () => {
  const store = new Store(':memory:')
  try {
    const plan = store.db.prepare("EXPLAIN QUERY PLAN SELECT data FROM nodes WHERE project_id=? AND kind IN ('step','goal') ORDER BY rowid").all('proj_001')
    assert.ok(plan.some(row => String(row.detail).includes('nodes_project_kind')), JSON.stringify(plan))
  } finally { store.close() }
})

test('DSH shared notification scan drains more than 500 events without reading the graph', () => {
  const store = new Store(':memory:'), id = store.createProject({ title: 'Events', origin: 'Scope', goal: 'Goal' }).project.id
  try {
    for (let i = 0; i < 501; i++) store.addInput(id, 'observation', `noise ${i}`)
    store.addInput(id, 'hint', 'relevant update')
    ;(store as Store & { graph: Store['graph'] }).graph = (() => { throw new Error('full graph must not be read') }) as Store['graph']
    const update = graphUpdate(store, id, 0, null)
    assert.equal(update.relevant, true)
    assert.equal(store.events(id, update.cursor).length, 0)
  } finally { store.close() }
})

test('dispatch health and scheduling never load the full graph with 20,083 nodes', async () => {
  const store = new Store(':memory:'), id = store.createProject({ title: 'Large', origin: 'Scope', goal: 'Goal' }).project.id
  const initial = store.claim(id,'execute',worker,store.addStep(id,{description:'Legion read-only fixture',sourceIds:['origin'],role:'worker',taskKey:'fixture'}).id); store.finishRun(initial.id, 'succeeded')
  store.addStep(id, { description: 'Wait for shutdown', sourceIds: ['origin'] })
  const insert = store.db.prepare('INSERT INTO nodes(project_id,id,kind,data,graph_id) VALUES (?,?,?,?,?)')
  store.db.exec('BEGIN')
  for (let i = 0; i < 20_080; i++) insert.run(id, `bulk-${i}`, 'fact', JSON.stringify({ id: `bulk-${i}`, projectId: id, kind: 'fact', description: 'bulk', stepId: null, evidence: [], creator: 'test', createdAt: '',graphId:'main-'+id }), 'main-'+id)
  store.db.exec('COMMIT')
  let graphCalls = 0
  const graph = store.graph.bind(store)
  ;(store as Store & { graph: Store['graph'] }).graph = ((...args: Parameters<Store['graph']>) => { graphCalls++; return graph(...args) }) as Store['graph']
  const scheduler = new Scheduler(store, config, async ({ run, signal }) => {
    if (run.activity === 'execute') await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
  })
  try {
    scheduler.start(); await until(() => scheduler.activeRuns.some(run => run.activity === 'execute'))
    store.addInput(id, 'hint', 'Trigger another dispatch'); await turn(); await turn()
    assert.equal(graphCalls, 0)
  } finally { await scheduler.close(); assert.equal(graphCalls, 0); store.close() }
})

test('Scheduler.launch reuses a frozen config snapshot across runs and isolates in-flight runs across update()', async () => {
  const store = new Store(':memory:'), id = store.createProject({ title: 'Snapshot', origin: 'Scope', goal: 'Goal' }).project.id
  store.addStep(id, { description: 'run 1', sourceIds: ['origin'] })
  store.addStep(id, { description: 'run 2', sourceIds: ['origin'] })
  const seen: Array<{ config: EngineConfig; worker: Worker; maxSteps: () => number | null }> = []
  let releaseFirst: (() => void) | undefined
  const scheduler = new Scheduler(store, { ...config, maxSteps: 5 }, async ({ config: runConfig, worker: runWorker, currentMaxSteps }) => {
    seen.push({ config: runConfig, worker: runWorker, maxSteps: currentMaxSteps! })
    if (seen.length === 1) await new Promise<void>(resolve => { releaseFirst = resolve })
  })
  try {
    scheduler.start()
    await until(() => seen.length === 2)
    assert.strictEqual(seen[0].config, seen[1].config, 'launches within the same config generation share one snapshot')
    assert.strictEqual(seen[0].worker, seen[1].worker)
    assert.equal(Object.isFrozen(seen[0].config), true)
    assert.equal(Object.isFrozen(seen[0].worker), true)
    assert.equal(seen[0].config.maxSteps, 5)
    assert.equal(seen[0].maxSteps(), 5)
    scheduler.update({ ...config, maxSteps: 12 })
    assert.equal(seen[0].config.maxSteps, 5, 'in-flight run retains its frozen config snapshot')
    assert.equal(seen[0].maxSteps(), 12, 'currentMaxSteps dynamically reads the updated config')
    store.addStep(id, { description: 'run 3', sourceIds: ['origin'] })
    await until(() => seen.length === 3)
    assert.notStrictEqual(seen[2].config, seen[0].config)
    assert.equal(seen[2].config.maxSteps, 12)
    releaseFirst?.()
  } finally { releaseFirst?.(); await scheduler.close(); store.close() }
})

test('Scheduler.dispatch continuously claims multiple ready steps in one scan without per-step rescanning', async () => {
  const store = new Store(':memory:'), id = store.createProject({ title: 'Batch dispatch', origin: 'Scope', goal: 'Goal' }).project.id
  for (let i = 0; i < 4; i++) store.addStep(id, { description: `ready-${i}`, sourceIds: ['origin'] })
  const originalNodes = store.nodes.bind(store)
  let stepQueryCount = 0
  ;(store as any).nodes = ((projectId: string, kinds: any[], page?: any) => {
    if (kinds.includes('step') && page?.statuses?.includes('pending')) stepQueryCount++
    return originalNodes(projectId, kinds, page)
  }) as Store['nodes']
  const started: string[] = []
  const releases: Array<() => void> = []
  const scheduler = new Scheduler(store, { ...config, maxProjectWorkers: 4, maxRunningProjects: 1, workers: [{ ...worker, maxRunning: 4 }] }, async ({ run }) => {
    started.push(run.stepId!)
    await new Promise<void>(resolve => { releases.push(resolve) })
  })
  try {
    scheduler.start()
    await until(() => started.length === 4)
    assert.equal(started.length, 4)
    assert.equal(stepQueryCount, 1, 'all 4 ready steps must be claimed within a single project queue scan')
  } finally {
    for (const release of releases) release()
    await scheduler.close()
    store.close()
  }
})

test('convergenceGatedScheduling dispatches lower-convergence handle steps first when enabled, and preserves baseline order when off', async () => {
  const runCase = async (convergenceGatedScheduling: boolean) => {
    const store = new Store(':memory:'), id = store.createProject({ title: 'Conv gate', origin: '10.0.0.0/24', goal: 'Cover handles' }).project.id
    // High-convergence handle (1/1 terminal = 1.0)
    const highSeed = store.addFact(id, 'service 443 tested', {
      evidence: [{ description: 'test' }],
      observation: { subject: 'service:10.0.0.5:443/tcp', condition: { identity: 'anon', method: 'GET', payloadClass: 'TLS' }, outcome: 'not-applicable' },
    })
    // Mid-convergence handle (1/2 terminal = 0.5)
    const midSeed = store.addFact(id, 'service 8080 seed', {
      evidence: [{ description: 'seed' }],
      observation: { subject: 'service:10.0.0.5:8080/tcp', outcome: 'inconclusive', candidate: true },
    })
    store.addFact(id, 'service 8080 checked', {
      evidence: [{ description: 'test' }],
      observation: { subject: 'service:10.0.0.5:8080/tcp', condition: { identity: 'anon', method: 'GET', payloadClass: 'XSS' }, outcome: 'not-applicable' },
    })
    // Low-convergence handle (0/1 terminal = 0.0)
    const lowSeed = store.addFact(id, 'service 80 seed', {
      evidence: [{ description: 'seed' }],
      observation: { subject: 'service:10.0.0.5:80/tcp', outcome: 'inconclusive', candidate: true },
    })

    // Enqueue high-convergence step first (higher priority) and low-convergence step last
    const sHigh = store.addStep(id, { description: 'check 443', sourceIds: [highSeed.id], priority: 10 })
    const sMid = store.addStep(id, { description: 'check 8080', sourceIds: [midSeed.id], priority: 5 })
    const sLow = store.addStep(id, { description: 'check 80', sourceIds: [lowSeed.id], priority: 1 })

    const order: string[] = []
    const serialWorker: Worker = { ...worker, maxRunning: 1 }
    const scheduler = new Scheduler(store, { ...config, convergenceGatedScheduling, maxProjectWorkers: 1, workers: [serialWorker] }, async ({ run }) => {
      order.push(run.stepId!)
    })
    try {
      scheduler.start()
      await until(() => order.length === 3)
      return { order, ids: { high: sHigh.id, mid: sMid.id, low: sLow.id } }
    } finally {
      await scheduler.close()
      store.close()
    }
  }

  // Default OFF: strictly priority order (high -> mid -> low)
  const off = await runCase(false)
  assert.deepEqual(off.order, [off.ids.high, off.ids.mid, off.ids.low])

  // Switch ON: lowest byHandle convergence dispatched first (0.0 -> 0.5 -> 1.0)
  const on = await runCase(true)
  assert.deepEqual(on.order, [on.ids.low, on.ids.mid, on.ids.high])
})
