import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import vm from 'node:vm'

const root = process.env.REDTRACE_AUDIT_ROOT ?? path.resolve(import.meta.dirname, '../../..')
const source = (name: string) => readFileSync(path.join(root, name), 'utf8')
const { Store } = await import(pathToFileURL(path.join(root, 'packages/redtrace-engine/src/store.ts')).href)
const { legacyProject, legacySummary } = await import(pathToFileURL(path.join(root, 'packages/redtrace-engine/src/legacy.ts')).href)
const { graphRoutes } = await import(pathToFileURL(path.join(root, 'packages/redtrace-engine/src/graph-api.ts')).href)
const { auditRoutes } = await import(pathToFileURL(path.join(root, 'packages/redtrace-engine/src/audit-api.ts')).href)
const { configRoutes } = await import(pathToFileURL(path.join(root, 'packages/redtrace-engine/src/config-api.ts')).href)
const { Operations } = await import(pathToFileURL(path.join(root, 'packages/redtrace-engine/src/operations.ts')).href)
const routes = () => {
  const handlers = new Map<string, (context?: any) => any>()
  return { handlers, add(method: string, url: string, handle: (context: any) => any) { handlers.set(`${method} ${url}`, c=>handle({...c,url:c?.url??new URL(url,'http://localhost')})) } }
}
function app() {
  const context = vm.createContext({ window: {}, console })
  vm.runInContext(source('static/fgs-view.js'), context)
  const script = [...source('static/index.html').matchAll(/<script>([\s\S]*?)<\/script>/g)].find(item => item[1].includes('function redtraceApp()'))![1]
  vm.runInContext(script, context)
  return vm.runInContext('redtraceApp()', context)
}
function operationsPage() {
  const context = vm.createContext({ console, queueMicrotask })
  vm.runInContext(source('static/operations.js'), context)
  const page = vm.runInContext('operationsPage()', context)
  page.active = true
  page.isDedicatedLedgerPage = () => true
  return page
}
function fixture() {
  const store = new Store(':memory:')
  const { project } = store.createProject({ title: 'Audit regression', origin: 'Local synthetic input', goal: 'Regression only', roles: ['soldier'] })
  return { store, project }
}
const body = (value: unknown) => Object.assign(Readable.from([Buffer.from(JSON.stringify(value))]), { headers: { 'content-type': 'application/json' } })

test('FGS exposes cancellation only, never evidence or Hint deletion', () => {
  const html = source('static/index.html')
  assert.doesNotMatch(html, /releaseSelectedFact|deleteHint|deleteSelectedIntent|evidence\/manage/)
  const page = app()
  assert.equal(typeof page.setFgsStatus, 'function')
  const {store} = fixture()
  try {
    const router = routes(); graphRoutes(router, store)
    assert.ok(![...router.handlers.keys()].some(key => key.startsWith('DELETE ')))
    assert.ok(router.handlers.has('PATCH /v2/projects/:project/steps/:node'))
  } finally { store.close() }
})

test('front-end cancellation changes status without deleting the Mission or its evidence', async () => {
  const {store,project}=fixture()
  try {
    const step=store.addStep(project.id,{description:'Retained Mission',sourceIds:['origin']})
    const page=app();page.fgs=store.graph(project.id);page.project=page.fgs;page.selectedProjectId=project.id
    page.fgsSelection={type:'step',id:step.id}
    page.requestDangerConfirm=async()=>true;page.loadProject=async()=>{};page.updateGraph=()=>{};page.selectFgsNode=()=>{};page.showToast=()=>{}
    const router=routes();graphRoutes(router,store)
    page.api=async(method:string,url:string,value:any)=>{
      assert.equal(method,'PATCH');assert.equal(value.status,'cancelled');assert.equal(value.expectedVersion,step.version)
      return router.handlers.get('PATCH /v2/projects/:project/steps/:node')!({req:body(value),params:{project:project.id,node:step.id}})
    }
    await page.setFgsStatus('cancelled')
    assert.equal(store.node(project.id,step.id,'step').status,'cancelled')
    assert.deepEqual(store.node(project.id,step.id,'step').sourceIds,['origin'])
  } finally {store.close()}
})

test('container entry and healthcheck share a concrete IPv4 host', async () => {
  const { containerHost } = await import(pathToFileURL(path.join(root, 'scripts/container-host.mjs')).href)
  const interfaces = { lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }], eth0: [{ address: '172.18.0.2', family: 'IPv4', internal: false }] }
  assert.equal(containerHost(interfaces), '172.18.0.2')
  assert.throws(() => containerHost({ lo: interfaces.lo }), /IPv4/)
  assert.match(source('Dockerfile'), /container-host\.mjs/)
  assert.doesNotMatch(source('Dockerfile'), /0\.0\.0\.0/)
  assert.match(source('docker-compose.yaml'), /containerHost\(\)/)
})

test('background refresh is single-flight without a foreground spinner', async () => {
  const page = operationsPage(), waiting: Array<(value: any) => void> = []
  page.api = () => new Promise(resolve => waiting.push(resolve))
  const first = page.refresh(false)
  const second = page.refresh(false)
  try { assert.equal(waiting.length, 4); assert.equal(page.loading, false) }
  finally { for (const resolve of waiting) resolve({ resources: [], tasks: [], events: [] }); await Promise.all([first, second]) }
  const next = page.refresh(false)
  assert.equal(waiting.length, 8)
  for (const resolve of waiting.slice(4)) resolve({ resources: [], tasks: [], events: [] })
  await next
})

test('page changes discard old refresh results and retry the current page; errors unlock refresh', async () => {
  const page = operationsPage(), waiting: Array<(value: any) => void> = []
  let calls = 0
  page.api = () => ++calls <= 4 ? new Promise(resolve => waiting.push(resolve)) : Promise.resolve({ resources: [{ id: 'current' }], tasks: [], events: [] })
  const first = page.refresh(false)
  page.selectedProjectId = 'proj_002'; page.pageMode = 'c2-tasks'
  for (const resolve of waiting) resolve({ resources: [{ id: 'stale' }], tasks: [], events: [] })
  await first
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(page.resources[0].id, 'current'); assert.equal(calls, 8)
  page.api = async () => { throw new Error('Fixture transport failed') }
  await page.refresh(false)
  assert.match(page.error, /Fixture transport/)
  page.api = async () => ({ resources: [], tasks: [], events: [] })
  await page.refresh(false)
  assert.equal(page.error, ''); assert.equal(page.loading, false)
})

test('activation does not subscribe the page effect to refresh flags', async () => {
  const page = operationsPage()
  let insideEffect = true, calls = 0
  page.refresh = async () => { assert.equal(insideEffect, false); calls++ }
  page.setActive(true, '', 'webshell')
  assert.equal(calls, 0)
  insideEffect = false
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls, 1)
})

test('a failed batch retains single-flight until all remaining requests settle', async () => {
  const page = operationsPage(), waiting: Array<(value: any) => void> = []
  let calls = 0
  page.api = () => ++calls === 1 ? Promise.reject(new Error('One endpoint failed')) : new Promise(resolve => waiting.push(resolve))
  const first = page.refresh(false)
  await new Promise(resolve => setImmediate(resolve))
  const second = page.refresh(false)
  const observedCalls = calls
  for (const resolve of waiting) resolve({ resources: [], tasks: [], events: [] })
  await Promise.all([first, second])
  assert.equal(observedCalls, 4)
  assert.match(page.error, /One endpoint failed/)
  page.api = async () => ({ resources: [], tasks: [], events: [] })
  await page.refresh(false)
  assert.equal(page.error, '')
})

test('legacy summary uses the listed Project without graph/history reads and preserves all counts', () => {
  const { store, project } = fixture()
  try {
    for (const status of ['pending', 'paused', 'blocked', 'running', 'done', 'cancelled']) {
      const step = store.addStep(project.id, { description: status, sourceIds: ['origin'] })
      step.status = status
      store.db.prepare('UPDATE nodes SET data=? WHERE project_id=? AND id=?').run(JSON.stringify(step), project.id, step.id)
    }
    store.addInput(project.id, 'hint', 'Synthetic hint'); store.addFact(project.id, 'Fact', { creator: 'human' })
    const detail = legacyProject(store.graph(project.id), store.runs(project.id)), listed = store.projects()[0]
    store.graph = () => { throw new Error('Full graph must not be read by summary') }
    store.runs = () => { throw new Error('Run history must not be read by summary') }
    store.project = () => { throw new Error('Listed Project must not be read again by summary') }
    const summary = legacySummary(store, listed)
    assert.deepEqual(summary, { ...detail.project, fact_count: detail.facts.length, intent_count: detail.intents.length, working_intent_count: 1, unclaimed_intent_count: 2, hint_count: 1 })
  } finally { store.close() }
})

test('legacy project matches latest Runs with one history pass', () => {
  const { store, project } = fixture()
  try {
    for (let i = 0; i < 100; i++) store.addStep(project.id, { description: `Synthetic ${i}`, sourceIds: ['origin'] })
    let reads = 0
    const runs = Array.from({ length: 100 }, () => new Proxy({ activity: 'execute', stepId: 'missing' }, { get(target, key) { if (key === 'stepId') reads++; return Reflect.get(target, key) } }))
    assert.equal(legacyProject(store.graph(project.id), runs).intents.length, 100)
    assert.ok(reads <= 200, `Expected one pass, saw ${reads} Run/Step comparisons`)
  } finally { store.close() }
})

test('FGS refresh uses one native graph and reports failures without switching implementations', async () => {
  const { store, project } = fixture()
  try {
    const router = routes(); graphRoutes(router, store)
    const page = app(); page.selectedProjectId = project.id; const errors: string[] = []; page.showToast = (message: string) => errors.push(message)
    const urls: string[] = [], nativeGraph = store.graph.bind(store)
    let reads = 0
    store.graph = (...args: any[]) => { reads++; return nativeGraph(...args) }
    page.api = async (_method: string, url: string) => {
      urls.push(url)
      if (new URL(url,'http://fixture').pathname.endsWith('/usage')) return { total: 0 }
      return router.handlers.get('GET /v2/projects/:project/graph')!({ params: { project: project.id }, url: new URL(url, 'http://fixture') })
    }
    assert.equal(await page.loadProject(project.id), true)
    assert.equal(reads, 1); assert.equal(urls.length, 2)
    assert.equal(page.project.project.reason, undefined)
    assert.equal(page.project, page.fgs)
    const current = page.fgs
    urls.length = 0
    const api = page.api
    page.api = async (method: string, url: string) => { if (url.startsWith('/v2/')) { urls.push(url); throw new Error('FGS unavailable') }; return api(method, url) }
    assert.equal(await page.loadProject(project.id), false)
    assert.equal(urls.length, 2); assert.equal(page.fgs, current); assert.equal(page.project, current)
    assert.deepEqual(errors, ['FGS unavailable'])
    let finish: (value: unknown) => void = () => {}
    page.api = async (_method: string, url: string) => url.startsWith('/v2/') ? new Promise(resolve => { finish = resolve }) : { total: 7 }
    const pending = page.loadProject(project.id)
    page.selectedGraphId = 'another-graph'; finish({ project: { id: 'obsolete' } })
    assert.equal(await pending, false); assert.equal(page.fgs, current); assert.equal(page.project, current)
  } finally { store.close() }
})

test('audit task list preserves statistics, missing timestamps and Token totals', () => {
  const { store, project } = fixture()
  try {
    const [empty, missing, nullTime] = ['Empty', 'Missing', 'Null'].map(title => store.createProject({ title, origin: 'Synthetic', goal: 'Audit', bootstrap: false }).project)
    const audit = { id: 'audit-1', project_id: project.id, task_type: 'explore', input_tokens: 10, output_tokens: 2, cache_read_tokens: 3, cache_write_tokens: 4, status: 'running', started_at: '2026-10-13' }
    store.audit(audit, [])
    for (const p of [missing, nullTime]) store.audit({ ...audit, id: 'dated-' + p.id, project_id: p.id }, [])
    store.audit({ id: 'missing-time', project_id: missing.id, status: 'failed' }, [])
    store.audit({ id: 'null-time', project_id: nullTime.id, status: 'failed', started_at: null }, [])
    const router = routes(); auditRoutes(router, store, '/unused')
    const results = router.handlers.get('GET /audit/tasks')!()
    assert.equal(results.length, 4)
    assert.deepEqual(results.find((row: any) => row.id === project.id), { id: project.id, title: project.title, status: project.status, created_at: project.createdAt, run_count: 1, last_run_at: '2026-10-13', running_count: 1, token_total: 19 })
    const counts = (id: string) => { const r = results.find((row: any) => row.id === id); return [r.run_count, r.last_run_at, r.running_count, r.token_total] }
    assert.deepEqual(counts(empty.id), [0, null, 0, 0])
    for (const p of [missing, nullTime]) assert.deepEqual(counts(p.id), [2, null, 1, 19])
  } finally { store.close() }
})

test('Worker probe and commit use one normalizer and retain the same defaults/explicit fields', async () => {
  assert.equal(source('packages/redtrace-engine/src/config-api.ts').match(/model: b\.model \?\? 'mock'/g)?.length, 1)
  const raw: any = { workers: [] }, revision = '0'.repeat(64), snapshots: any[] = []
  const configuration = {
    read: () => ({ raw: structuredClone(raw), revision }), snapshot: () => ({ raw, revision }),
    resolve(value: any) { snapshots.push(structuredClone(value.workers[0])); return { workers: value.workers.map((worker: any) => ({ ...worker, backend: 'mock' })), providers: {} } },
    commit(_expected: string, update: (value: any) => void) { update(raw); return this.snapshot() },
  }
  const router = routes(); configRoutes(router, configuration)
  const value = { expected_revision: revision, name: 'mock', provider: 'mock', priority: 0, max_running: 2, enabled: false, roles: ['soldier'] }
  await router.handlers.get('POST /worker-config/workers')!({ req: body(value), signal: new AbortController().signal, res: { writeHead() {}, end() {} } })
  assert.deepEqual(raw.workers[0], snapshots[0])
  assert.equal(raw.workers[0].enabled, false); assert.deepEqual(raw.workers[0].roles, ['soldier']); assert.equal(raw.workers[0].reason, undefined); assert.equal(raw.workers[0].explore, undefined)
})

test('unused bindings are removed without dropping Run validation or project/adapter guards', () => {
  assert.doesNotMatch(source('packages/redtrace-engine/src/operations.ts'), /const at = now\(\)\s+this\.store\.transaction/)
  assert.doesNotMatch(source('packages/redtrace-dsh/src/webshell.ts').split('\n').find(line => line.startsWith('import {'))!, /\btext\b/)
  assert.doesNotMatch(source('packages/redtrace-engine/test/knowledge-offline.test.ts'), /\bcopyFileSync\b/)
  assert.doesNotMatch(source('packages/redtrace-engine/test/reason-notify.test.ts'), /agent, step, target/)
  const { store, project } = fixture()
  try {
    assert.throws(() => store.runEvent('nonexistent-run', 'fixture', {}), /Run not found/)
    const results: any[] = []
    const allowed = Operations.prototype.beforeDispatch.call({ isAdapterAvailable: () => true, available: () => {}, store: { project: () => ({ ...project, status: 'stopped' }) }, authorized: () => false, finish(_id: string, result: any) { results.push(result) } },
      { id: 'inert', actor_type: 'worker', project_id: project.id, action: 'command', approved_by: null }, { kind: 'webshell', status: 'available', project_id: project.id })
    assert.equal(allowed, false); assert.equal(results[0].error_code, 'AUTH_FAILED')
    const unattended = Operations.prototype.beforeDispatch.call({ isAdapterAvailable: () => true, available: () => {}, store: { project: () => project }, authorized: () => false, finish() { throw new Error('Unattended task unexpectedly rejected') } }, { id: 'unattended', actor_type: 'worker', project_id: project.id, action: 'command', approved_by: null }, { kind: 'webshell', status: 'available', project_id: project.id })
    assert.equal(unattended, true)
  } finally { store.close() }
})

test('native Step actions read the selected record, persist isolation and conclusion, and keep Park closed', async () => {
  const page=app(),{store,project}=fixture()
  try {
    const step=store.addStep(project.id,{description:'assigned',sourceIds:['origin'],role:'soldier',taskKey:'initial',bootstrap:true})
    page.selectedProjectId=project.id;page.fgsSelection={type:'step',id:step.id}
    page.loadProject=async()=>{page.fgs=store.graph(project.id);page.project=page.fgs};page.updateGraph=()=>{};page.showToast=(message:string,type:string)=>{assert.notEqual(type,'error',message)}
    await page.loadProject();assert.equal(page.selectedOpenStepRecord(),page.fgs.steps[0]);assert.equal(page.selectedEditableStepRecord(),page.fgs.steps[0])
    const router=routes();graphRoutes(router,store)
    page.api=async(method:string,url:string,value:any)=>{
      const node=page.fgsSelection.id
      if(method==='PATCH')assert.equal(url,`/v2/projects/${project.id}/steps/${node}`)
      return router.handlers.get(method==='PATCH'?'PATCH /v2/projects/:project/steps/:node':'POST /projects/:project/intents/:node/conclude')!({req:body(value),params:{project:project.id,node}})
    }
    await page.toggleSelectedStepExecutionProfile();assert.equal(store.node(project.id,step.id,'step').executionProfile,'isolated')
    page.openConcludeStep(page.selectedOpenStepRecord());page.concludeForm.description='Verified native Step output'
    await page.concludeStep();assert.equal(store.node(project.id,step.id,'step').status,'done');assert.equal(store.graph(project.id).facts.at(-1)!.description,'Verified native Step output')
    const paused=store.addStep(project.id,{description:'paused',sourceIds:['origin'],role:'soldier',taskKey:'paused'})
    const run=store.claim(project.id,'execute',{name:'fixture-worker',backend:'mock'},paused.id);store.finishRun(run.id,'paused')
    page.fgsSelection={type:'step',id:paused.id};await page.loadProject()
    await page.toggleSelectedStepExecutionProfile()
    const replaced=store.node(project.id,paused.id,'step'),replacement=store.node(project.id,replaced.replacedBy,'step')
    assert.equal(replaced.status,'cancelled');assert.equal(store.run(run.id).status,'cancelled')
    assert.equal(replacement.executionProfile,'isolated');assert.equal(replacement.status,'pending');assert.equal(page.fgsSelection.id,replacement.id)
    const bootstrap=store.addStep(project.id,{description:'bootstrap',sourceIds:['origin'],bootstrap:true})
    const bootstrapRun=store.claim(project.id,'execute',{name:'bootstrap-worker',backend:'mock'},bootstrap.id);store.finishRun(bootstrapRun.id,'paused')
    page.fgsSelection={type:'step',id:bootstrap.id};await page.loadProject()
    assert.equal(page.selectedEditableStepRecord(),null);await page.toggleSelectedStepExecutionProfile()
    assert.equal(store.node(project.id,bootstrap.id,'step').executionProfile,'direct');assert.equal(store.run(bootstrapRun.id).status,'paused')
    const parked=store.addStep(project.id,{description:'blocked',sourceIds:['origin'],role:'soldier',taskKey:'parked'})
    const{LegionStore}=await import('../src/legion-store.ts');new LegionStore(store).park(project.id,'parked','blocked','new evidence')
    page.fgsSelection={type:'step',id:parked.id};await page.loadProject();assert.equal(page.fgsSelectionRecord().status,'parked');assert.equal(page.selectedOpenStepRecord(),null)
  } finally {store.close()}
})
