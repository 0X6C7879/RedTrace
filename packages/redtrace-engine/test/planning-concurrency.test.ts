const {domainFixtureRequest}=await import(new URL('./domain-fixture.mjs',import.meta.url).href)
import {legionMission} from '../src/legion-missions.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createServer } from 'node:http'
import { Store } from '../src/store.ts'
import { LegionStore } from '../src/legion-store.ts'
import { legionTools } from '../src/legion-tools.ts'
import { Configuration } from '../src/config.ts'
import { Scheduler } from '../src/scheduler.ts'
import { serveEngine } from '../src/index.ts'
import { providerProfiles } from '../src/models.ts'
import { load } from '../../redtrace-dsh/lib/loader.js'

const settle = async () => { for (let i = 0; i < 12; i++) await new Promise(resolve => setImmediate(resolve)) }
const mission = (store: Store, projectId: string, taskKey: string, description = taskKey) => {
  const graph = store.projectGraphs(projectId).find(g => g.taskKey === taskKey)!
  return { role: 'soldier' as const, taskKey, description, graphId: graph.id, goalId: graph.goalId, sourceIds: [graph.originId] }
}
const tasks = (store: Store, id: string) => new Set(store.runsByStatus('running', id).map(r => r.graphId)).size

test('question limit round-trips and clears through settings; nonpositive values are rejected', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'question-settings-')), e = await serveEngine({ root, autoStart: false, port: 0 })
  const url = 'http://127.0.0.1:' + (e.server.address() as any).port + '/worker-config/runtime-tasks'
  const save = async (limit: number | undefined) => {
    const value = e.configuration.snapshot()
    return fetch(url, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ expected_revision: value.revision, runtime: value.runtime, tasks: { ...value.tasks, commander: { ...value.tasks.commander, max_benchmark_tasks: limit } } }) })
  }
  try {
    assert.equal(e.configuration.resolvedSnapshot().config.maxBenchmarkTasks, null)
    const response = await save(3); assert.equal(response.status, 200)
    assert.equal((await response.json() as any).tasks.commander.max_benchmark_tasks, 3)
    assert.equal(e.configuration.resolvedSnapshot().config.maxBenchmarkTasks, 3)
    assert.equal((await save(0)).status, 422); assert.equal(e.configuration.resolvedSnapshot().config.maxBenchmarkTasks, 3)
    assert.equal((await save(undefined)).status, 200); assert.equal(e.configuration.resolvedSnapshot().config.maxBenchmarkTasks, null)
  } finally { await e.close(); rmSync(root, { recursive: true, force: true }) }
})

test('resident planning tools enforce live Max Step in both project modes and question capacity independently', async t => {
  const store = new Store(':memory:'), legion = new LegionStore(store), root = mkdtempSync(path.join(os.tmpdir(), 'planning-limits-'))
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }) })
  const c = new Configuration(root); c.initialize(); let config = { ...c.resolvedSnapshot().config, maxSteps: 1, maxBenchmarkTasks: 1 }
  const p = store.createProject({ mode: 'benchmark', title: 'questions', origin: 'local fixture', goal: 'verify' }).project
  for (const taskKey of ['A', 'B']) store.createGraph(p.id, { taskKey, title: taskKey, origin: 'local fixture', goal: 'verify' })
  legion.claimCommand(p.id)
  const tools = legionTools(store, 'commander', p.id, 1, () => {}, config, undefined, () => config)
  const spawn = (taskKey: string, text = taskKey) => tools.find(t => t.name === 'legion_spawn')!.execute('fixture', { taskKey, role: 'soldier', mission: text })
  await spawn('A'); await spawn('A','queued direction'); config = {...config,maxSteps:2}; await spawn('A', 'independent evidence-based reinforcement')
  await assert.rejects(spawn('B'), /Question concurrency limit/)
  assert.equal(new LegionStore(store, p.id).questionCapacity(config.maxBenchmarkTasks).activeTasks, 1)
  config = { ...config, maxBenchmarkTasks: 2 }; await spawn('B')
  assert.equal(new LegionStore(store, p.id).questionCapacity(config.maxBenchmarkTasks).taskSlots, 0)
  const g = store.createProject({ mode: 'standard', title: 'directions', origin: 'local fixture', goal: 'verify' }).project
  config={...config,maxSteps:1}
  const gplan = store.forGraph(g.id, store.projectGraphs(g.id)[0].id).claim(g.id, 'plan', { name: 'fixture', backend: 'mock' })
  const standardTools = legionTools(store, gplan.id, g.id, 1, () => {}, config, undefined, () => config)
  const add = (description: string) => standardTools.find(t => t.name === 'legion_step')!.execute('fixture', { description, sourceIds: ['origin'] })
  await add('direction one'); await add('direction two')
  config = { ...config, maxSteps: 2 }; await add('direction three')
  assert.equal(store.planningCapacity(g.id, config.maxSteps).remainingSteps, 2)
})

test('Scheduler fills question slots first, refills on completion and hot-loads without cancelling running work', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'question-dispatch-')), c = new Configuration(root); c.initialize()
  let config = { ...c.resolvedSnapshot().config, maxProjectWorkers: 10, maxRunningProjects: 5, maxBenchmarkTasks: 2, maxSteps: 2,
    workers: [{ name: 'pool', enabled: true, priority: 0, maxRunning: 20, backend: 'mock' as const, provider: 'mock', model: 'mock', roles: ['soldier' as const, 'soldier' as const] }] }
  const store = new Store(':memory:'), legion = new LegionStore(store), done = new Map<string, () => void>()
  const scheduler = new Scheduler(store, config, async ({ run, signal }) => new Promise<void>(resolve => { done.set(run.id, resolve); signal.addEventListener('abort', () => resolve(), { once: true }) }))
  const p = store.createProject({ mode: 'benchmark', title: 'questions', origin: 'local fixture', goal: 'verify' }).project
  for (const taskKey of ['A', 'B', 'C']) {
    store.createGraph(p.id, { taskKey, title: taskKey, origin: 'local fixture', goal: 'verify' })
    legion.spawn(p.id, mission(store, p.id, taskKey))
  }
  legion.spawn(p.id, mission(store, p.id, 'A', 'different mechanism'))
  try {
    scheduler.start(); await settle(); assert.equal(tasks(store, p.id), 2)
    const order = [...done.keys()].map(id => store.projectGraph(p.id, store.run(id).graphId!).taskKey)
    assert.deepEqual(order.slice(0, 2), ['A', 'B'], 'cover distinct questions before reinforcing A')
    config = { ...config, maxBenchmarkTasks: 3 }; scheduler.update(config); await settle(); assert.equal(tasks(store, p.id), 3)
    config = { ...config, maxBenchmarkTasks: 1 }; scheduler.update(config); await settle(); assert.equal(tasks(store, p.id), 3, 'lowering the cap must not abort work')
    for (const r of store.runsByStatus('running', p.id)) { store.addFact(p.id, 'verified fixture result', { runId: r.id, evidence: [{ description: 'local fixture only' }] }); done.get(r.id)!() }
    await settle(); assert.equal(store.runsByStatus('running', p.id).length, 0)
    const graph = store.createGraph(p.id, { taskKey: 'D', title: 'D', origin: 'local fixture', goal: 'verify' })
    legion.spawn(p.id, mission(store, p.id, 'D')); await settle(); assert.equal(tasks(store, p.id), 1)
    assert.equal(store.runsByStatus('running', p.id)[0].graphId, graph.id)
  } finally { await scheduler.close(); store.close(); rmSync(root, { recursive: true, force: true }) }
})

test('Standard Max Step limits execution of existing queued directions, excludes unmet dependencies and hot-loads upward', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'standard-frontier-')), c = new Configuration(root); c.initialize()
  const config = { ...c.resolvedSnapshot().config, maxProjectWorkers: 10, maxSteps: 2,
    workers: [{ name: 'pool', enabled: true, priority: 0, maxRunning: 20, backend: 'mock' as const, provider: 'mock', model: 'mock', roles: ['worker' as const] }] }
  const store = new Store(':memory:'), done = new Map<string, () => void>()
  const scheduler = new Scheduler(store, config, async ({ run, signal }) => new Promise<void>(resolve => { done.set(run.id, resolve); signal.addEventListener('abort', () => resolve(), { once: true }) }))
  const p = store.createProject({ mode: 'standard', title: 'directions', origin: 'local fixture', goal: 'verify' }).project
  store.stepLimit=()=>null
  const first = store.addStep(p.id, { description: 'independent A', sourceIds: ['origin'] })
  store.addStep(p.id, { description: 'independent B', sourceIds: ['origin'] })
  store.addStep(p.id, { description: 'independent C', sourceIds: ['origin'] })
  const dependent = store.addStep(p.id, { description: 'needs actual A result', sourceIds: ['origin'], dependsOn: [first.id] })
  try {
    scheduler.start(); await settle(); assert.equal(store.runsByStatus('running', p.id).length, 2)
    assert(!store.runsByStatus('running', p.id).some(r => r.stepId === dependent.id))
    scheduler.update({ ...config, maxSteps: 3 }); await settle(); assert.equal(store.runsByStatus('running', p.id).length, 3)
    scheduler.update({ ...config, maxSteps: 1 }); await settle(); assert.equal(store.runsByStatus('running', p.id).length, 3)
    for (const r of store.runsByStatus('running', p.id)) { store.addFact(p.id, 'verified fixture result', { runId: r.id, evidence: [{ description: 'local fixture only' }] }); done.get(r.id)!() }
    await settle(); assert.equal(store.runsByStatus('running', p.id).length, 1)
    assert.equal(store.runsByStatus('running', p.id)[0].stepId, dependent.id)
  } finally { await scheduler.close(); store.close(); rmSync(root, { recursive: true, force: true }) }
})

test('unknown outcomes retain a question slot and are never replayed to fill concurrency', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'unknown-question-')), c = new Configuration(root); c.initialize()
  const config = { ...c.resolvedSnapshot().config, maxBenchmarkTasks: 1, workers: [{ name: 'pool', enabled: true, priority: 0, maxRunning: 4, backend: 'mock' as const, provider: 'mock', model: 'mock', roles: ['soldier' as const] }] }
  const store = new Store(':memory:'), p = store.createProject({ mode: 'benchmark', title: 'unknown', origin: 'local fixture', goal: 'verify' }).project, legion = new LegionStore(store, p.id)
  for (const taskKey of ['A','B']) store.createGraph(p.id, { taskKey, title: taskKey, origin: 'local fixture', goal: 'verify' })
  const first = legion.spawn(p.id, mission(store, p.id, 'A')), run = store.claim(p.id, 'execute', config.workers[0], first.id)
  store.finishRun(run.id, 'unknown', 'external result requires verification')
  assert.equal(legion.questionCapacity(1).activeTasks, 1)
  assert.throws(() => legion.spawn(p.id, mission(store, p.id, 'B'), 1), /Question concurrency limit/)
  legion.spawn(p.id, mission(store, p.id, 'B'))
  let calls = 0
  const scheduler = new Scheduler(store, config, async () => { calls++ })
  try { scheduler.start(); await settle(); assert.equal(calls, 0); assert.equal(store.run(run.id).status, 'unknown') }
  finally { await scheduler.close(); store.close(); rmSync(root, { recursive: true, force: true }) }
})

test('settings and planner contracts retain one Max Step setting for both modes', () => {
  const root = path.resolve(import.meta.dirname, '../../..'), html = readFileSync(root + '/static/index.html', 'utf8')
  assert(html.includes('最大题目并发')); assert(html.includes('每张 Graph 执行 Step 上限'))
  assert(html.includes('max_benchmark_tasks:Number(value.tasks.commander.max_benchmark_tasks)'))
  const standardPlanner = legionMission('planner','standard')
  const benchmark = readFileSync(root + '/packages/redtrace-engine/prompts/benchmark-commander.md', 'utf8')
  assert(standardPlanner.includes('非终身尝试/创建预算/队列目标'))
  assert(benchmark.includes('空槽按序派题、超时升级 General、Park 轮转'))
  assert(legionMission('general').includes('非终身尝试/创建预算/队列目标'))
})

test('native planners fill distinct ready slots and read hot-loaded targets in the same Benchmark Session', { timeout: 30000 }, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'native-planning-capacity-')), configuration = new Configuration(root); configuration.initialize()
  const store = new Store(':memory:'), legion = new LegionStore(store), observed: any[] = []
  const benchmark = store.createProject({ mode: 'benchmark', title: 'questions', origin: 'local fixture', goal: 'verify' }).project
  for (const taskKey of ['A','B','C']) store.createGraph(benchmark.id, { taskKey, title: taskKey, origin: 'local fixture', goal: 'verify' })
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk
    const body = domainFixtureRequest(JSON.parse(raw),res), msgText = (m: any) => typeof m.content === 'string' ? m.content : (m.content ?? []).map((b: any) => b.text ?? '').join('\n'), text = body.messages.map(msgText).join('\n')
    const id = text.match(/分配 Project=(proj_\d+)/)![1]
    const capacity = body.messages.filter((m: any) => m.role === 'user').map((m: any) => { try { return JSON.parse(msgText(m))?.planningCapacity } catch { return undefined } }).filter(Boolean).at(-1)
    assert.ok(capacity, 'turn payload carries planningCapacity while system prompt stays static')
    assert(!body.messages.filter((m: any) => m.role === 'system').map(msgText).join('\n').includes('当前规划容量'), 'dynamic planningCapacity must stay out of static system prompt')
    observed.push({ id, ...capacity })
    // planningCapacity is sent once per cycle, so count this cycle's own spawns instead of expecting per-step refresh.
    const lastUser = body.messages.map((m: any) => m.role).lastIndexOf('user'), spawned = body.messages.slice(lastUser).filter((m: any) => m.role === 'assistant' && m.tool_calls?.some((c: any) => c.function.name === 'legion_spawn')).length
    const available = capacity.taskSlots - spawned
    const name = available > 0 ? 'legion_spawn' : 'legion_wait'
    const args = available > 0 ? { taskKey: capacity.unassignedTaskKeys[spawned], role: 'soldier', mission: 'recon independent question ' + capacity.unassignedTaskKeys[0] } : { through: 0 }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-' + observed.length, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: 'tool_calls' }] }) + '\n\ndata: [DONE]\n\n')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  configuration.commit(configuration.read().revision, raw => {
    raw.runtime = { max_project_workers: 10, max_running_projects: 5 }
    raw.tasks!.commander.max_intents = 2; raw.tasks!.commander.max_benchmark_tasks = 2
    raw.providers = { fixture: { api: 'openai-completions', base_url: 'http://127.0.0.1:' + (server.address() as any).port + '/v1', api_key: 'fixture', models: [{ id: 'fixture', context_window: 100000, max_tokens: 1000, reasoning: 'off', reasoning_efforts: false }] } }
    raw.workers = [{ name: 'general', provider: 'fixture', model: 'fixture', roles: ['commander','general','main','planner','worker'], max_running: 5 }]
  })
  const { Context } = await load('vendor/deepseek-harness/vendor/cordis/lib/index.js'), ctx = new Context()
  const engine: any = { store, legion, configuration, commanderSessions: new Map(), sessionRefresh: new Map() }
  let changedDuringStep=false;const nativeToolErrors:any[]=[]
  try {
    for (const file of ['vendor/deepseek-harness/packages/session/session-data-persisted/lib/index.js','vendor/deepseek-harness/packages/session/session-projection/lib/index.js','packages/redtrace-dsh/lib/core.js']) { const m = await load(file); await ctx.plugin(m.default ?? m).await() }
    const persistence = await load('vendor/deepseek-harness/packages/session/session-persistence-jsonl/lib/index.js'); await ctx.plugin(persistence, { root: root + '/sessions' }).await()
    const llm = await import(new URL('../compat/llm.mjs', import.meta.url).href)
    await ctx.plugin(llm, { providers: providerProfiles(configuration.resolvedSnapshot().config).providers, credentialSource: { root, filename: configuration.filename, revision: configuration.read().revision } }).await()
    ctx.on('agent/pre-step', async (_request:any,next:any)=>{
      if(!changedDuringStep){changedDuringStep=true;configuration.commit(configuration.read().revision,raw=>{raw.tool_settings={web_fetch:{enabled:false}}})}
      return next()
    })
    ctx.on('session/event',(_session:any,event:any)=>{if(event.type==='tool/result'&&event.data.message?.isError)nativeToolErrors.push(event.data)})
    const { runCommander } = await import(new URL('../compat/legion.mjs', import.meta.url).href)
    const cycle = (id: string) => runCommander(ctx, engine, configuration.resolvedSnapshot().config.workers[0], AbortSignal.timeout(10000), id)
    await cycle(benchmark.id)
    assert.equal(legion.questionCapacity.call(new LegionStore(store, benchmark.id), 2).activeTasks, 2)
    const agent = engine.commanderSessions.get(benchmark.id).handle.agent
    configuration.commit(configuration.read().revision, raw => { raw.tasks!.commander.max_intents = 3; raw.tasks!.commander.max_benchmark_tasks = 3 })
    await cycle(benchmark.id)
    assert.equal(engine.commanderSessions.get(benchmark.id).handle.agent, agent)
    assert.equal(new LegionStore(store, benchmark.id).questionCapacity(3).activeTasks, 3)
    configuration.commit(configuration.read().revision, raw => { raw.tasks!.commander.max_benchmark_tasks = 5; raw.tasks!.commander.max_intents = 5 })
    await cycle(benchmark.id)
    assert.equal(store.nodes(benchmark.id, ['step']).length, 3, 'fewer remaining questions: do not invent or duplicate missions')
    assert(observed.some(c => c.id === benchmark.id && c.maxTasks === 5 && c.targetTasks === 3 && c.taskSlots === 0))
    assert(changedDuringStep,'configuration changed after the native step captured its declarations')
    assert.deepEqual(nativeToolErrors,[],'configuration refresh must preserve the current step tool identities')
  } finally {
    for (const resident of engine.commanderSessions.values()) await resident.handle.dispose()
    await ctx.fiber.dispose(); store.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); rmSync(root, { recursive: true, force: true })
  }
})

test('runCommander resolves model-level api/base_url override via modelRouteName', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'redtrace-commander-route-'))
  const store = new Store(path.join(root, 'engine.db')), legion = new LegionStore(store), configuration = new Configuration(root)
  configuration.initialize()
  const project = store.createProject({ mode: 'benchmark', title: 'Route Override', origin: 'local', goal: 'verify route' }).project
  let hits = 0
  const server = createServer(async (req, res) => {
    for await (const _ of req) {}
    hits++
    const delta = { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: 'legion_messages', arguments: JSON.stringify({ action: 'wait', through: 0 }) } }] }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'override-model', choices: [{ index: 0, delta, finish_reason: 'tool_calls' }] }) + '\n\ndata: [DONE]\n\n')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  configuration.commit(configuration.read().revision, raw => {
    raw.providers = {
      gw: {
        api: 'anthropic-messages',
        base_url: 'http://127.0.0.1:1',
        api_key: 'fixture',
        models: [{ id: 'override-model', api: 'openai-completions', base_url: 'http://127.0.0.1:' + (server.address() as any).port + '/v1', context_window: 100000, max_tokens: 1000, reasoning: 'off', reasoning_efforts: false }],
      },
    }
    raw.workers = [{ name: 'commander', provider: 'gw', model: 'override-model', roles: ['commander'], max_running: 1 }]
  })
  const { Context } = await load('vendor/deepseek-harness/vendor/cordis/lib/index.js'), ctx = new Context()
  const engine: any = { store, legion, configuration, commanderSessions: new Map(), sessionRefresh: new Map() }
  try {
    for (const file of ['vendor/deepseek-harness/packages/session/session-data-persisted/lib/index.js', 'vendor/deepseek-harness/packages/session/session-projection/lib/index.js', 'packages/redtrace-dsh/lib/core.js']) { const m = await load(file); await ctx.plugin(m.default ?? m).await() }
    const persistence = await load('vendor/deepseek-harness/packages/session/session-persistence-jsonl/lib/index.js'); await ctx.plugin(persistence, { root: root + '/sessions' }).await()
    const llm = await import(new URL('../compat/llm.mjs', import.meta.url).href)
    await ctx.plugin(llm, { providers: providerProfiles(configuration.resolvedSnapshot().config).providers, credentialSource: { root, filename: configuration.filename, revision: configuration.read().revision } }).await()
    const { runCommander } = await import(new URL('../compat/legion.mjs', import.meta.url).href)
    const campaign = await runCommander(ctx, engine, configuration.resolvedSnapshot().config.workers[0], AbortSignal.timeout(10000), project.id)
    assert.equal(campaign.status, 'idle')
    assert.equal(hits, 1)
  } finally {
    for (const resident of engine.commanderSessions.values()) await resident.handle.dispose()
    await ctx.fiber.dispose(); store.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); rmSync(root, { recursive: true, force: true })
  }
})
