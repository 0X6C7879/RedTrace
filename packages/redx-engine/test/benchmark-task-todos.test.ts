import {spawnTask} from './task-fixture.ts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Store } from '../src/store.ts'
import { LegionStore } from '../src/legion-store.ts'
import { taskTodoOwner } from '../src/legion-todos.ts'
import { legionTools } from '../src/legion-tools.ts'
import { launchContext } from '../src/runner.ts'
import type { Step, TaskAssignment } from '../src/types.ts'

const worker = { name: 'fixture', backend: 'mock' as const }
const progress = [{ content: 'verified entry', status: 'in_progress' as const }, { content: 'verify result', status: 'pending' as const }]

test('resolving a confirmed-stopped Unknown retires its blocked Step and transfers planning to the live successor',()=>{
 const store=new Store(':memory:');try{
  const p=store.createProject({mode:'benchmark',title:'Unknown owner',origin:'fixture',goal:'verify'}).project,g=store.createGraph(p.id,{taskKey:'T',title:'T',origin:'fixture',goal:'verify'}),scoped=store.forGraph(p.id,g.id)
  const first=scoped.addStep(p.id,{role:'soldier',taskKey:'T',description:'old owner',sourceIds:[g.originId]}),old=store.claim(p.id,'execute',worker,first.id)
  store.finishRun(old.id,'unknown','native flush failure')
  const next=scoped.addStep(p.id,{role:'soldier',taskKey:'T',description:'successor',sourceIds:[g.originId]})
  assert(taskTodoOwner(first,store),'an unconfirmed Unknown must retain ownership')
  store.resolveUnknown(old.id,'native session exclusively opened, every tool and job settled; cancellation confirmed')
  assert.equal(store.node<Step>(p.id,first.id,'step').status,'cancelled')
  assert(taskTodoOwner(next,store));assert.equal(store.run(old.id).status,'cancelled')
 }finally{store.close()}
})
function fixture(t: any, filename = ':memory:') {
  const store = new Store(filename), legion = new LegionStore(store)
  const p = store.createProject({ mode: 'benchmark', title: 'fixture', origin: 'local', goal: 'verify' }).project
  const graph = store.createGraph(p.id, { taskKey: 'A', title: 'A', origin: 'local', goal: 'verify A' })
  t.after(() => store.close())
  const add = (role: 'general' | 'soldier' | 'scout') => spawnTask(legion,p.id, { graphId: graph.id, taskKey: 'A', role:role as never, description: role + ' ' + store.nodes(p.id, ['step']).length, sourceIds: [graph.originId] })
  const tools = (step: TaskAssignment) => { const run = step.role==='general'?store.forGraph(p.id,graph.id).claim(p.id,'plan',worker):store.claim(p.id, 'execute', worker, step.id); return { run, tools: legionTools(store.forGraph(p.id,graph.id), run.id, p.id, null, () => {}) } }
  const todos = () => legion.planningTodos(p.id).list(graph.id)
  const owners = () => [...store.projectGraphs(p.id).flatMap(g=>g.planner?[g.planner]:[]),...store.nodes<Step>(p.id, ['step'])].filter(s => taskTodoOwner(s, store))
  const row = () => store.db.prepare('SELECT data FROM commander_todos WHERE project_id=? AND graph_id=?').get(p.id, graph.id)
  return { store, legion, p, graph, add, tools, todos, owners, row }
}

for (const roles of [['general', 'soldier'], ['soldier', 'soldier'], ['soldier', 'soldier', 'general']] as const) {
  test('only a General brings and maintains the task TodoList: ' + roles.join('+'), async t => {
    const f = fixture(t), steps = roles.map(role => f.add(role)), general = steps.find(s => s.role === 'general')
    assert.equal(Boolean(f.row()), Boolean(general))
    const owner = f.owners(); assert.equal(owner.length, 1); assert.equal(owner[0].role, general ? 'general' : 'soldier')
    for (const step of steps) {
      const { run, tools } = f.tools(step), planner = step.id === general?.id
      assert.equal(tools.some(t => t.name === 'TodoWrite'), planner)
      if (planner) { assert.deepEqual(launchContext(f.store, run.id).planningTodos, f.todos()); await tools.find(t => t.name === 'TodoWrite')!.execute('progress', { todos: progress }) }
      else assert(!('planningTodos' in launchContext(f.store, run.id)))
    }
    assert.deepEqual(f.todos(), general ? progress : [])
  })
}

test('Scout is rejected; a directly created Soldier owns the task without a TodoList', t => {
  const f = fixture(t); assert.throws(()=>f.add('scout'),/Scout is retired/); assert.deepEqual(f.owners(), [])
  const step = f.store.forGraph(f.p.id, f.graph.id).addStep(f.p.id, { taskKey: 'A', role: 'soldier', description: 'direct API', sourceIds: [f.graph.originId] })
  assert.equal(f.row(), undefined); assert.deepEqual(f.owners().map(s => s.id), [step.id])
})

test('General takes ownership; stale Soldier planning calls fail, even while General is parked or recovering', async t => {
  const f = fixture(t), soldier = f.add('soldier'), stop = f.tools(soldier).tools.find(t => t.name === 'legion_task_stop')!
  const stale = () => assert.rejects(async () => stop.execute('stale', { reason: 'stale', state: 'stale' }), /ownership transferred/)
  const general = f.add('general'); assert.deepEqual(f.owners().map(s => s.id), [general.id]); await stale()
  for (const status of ['blocked', 'parked', 'paused'] as const) {
    general.status = status; f.store.savePlanner(general as import('../src/types.ts').GraphPlanner)
    assert.deepEqual(f.owners().map(s => s.id), [general.id]); await stale()
  }
})

test('parallel questions, database reopen, native handoff and replacement keep one owner per task and separate plans', t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'task-todos-')); t.after(() => rmSync(root, { recursive: true, force: true }))
  const f = fixture(t, root + '/engine.db'), soldier = f.add('soldier'), first = f.tools(soldier)
  const b = f.store.createGraph(f.p.id, { taskKey: 'B', title: 'B', origin: 'local', goal: 'verify B' })
  spawnTask(f.legion,f.p.id, { graphId: b.id, taskKey: 'B', role: 'general', description: 'B task', sourceIds: [b.originId] })
  f.legion.planningTodos(f.p.id).replace(b.id, progress); assert.deepEqual(f.todos(), [])
  f.legion.requestHandoff(first.run.id, 'verified entry; continue result'); f.store.finishRun(first.run.id, 'cancelled'); f.legion.completeHandoff(f.p.id, soldier.id)
  const next = f.tools(f.store.node<Step>(f.p.id, soldier.id, 'step'))
  assert.equal(next.run.predecessorRunId, first.run.id)
  const reopened = new Store(root + '/engine.db')
  try {
    reopened.recover(); const resumed = new LegionStore(reopened)
    assert.deepEqual(resumed.planningTodos(f.p.id).list(b.id), progress); assert.deepEqual(resumed.planningTodos(f.p.id).list(f.graph.id), [])
    assert(taskTodoOwner(reopened.node<Step>(f.p.id, soldier.id, 'step'), reopened), 'unknown-result recovery must retain owner')
  } finally { reopened.close() }
  const replacement = f.store.updateStep(f.p.id, soldier.id, { description: 'replacement strategy', mode: 'replace', expectedVersion: f.store.node<Step>(f.p.id, soldier.id, 'step').version })
  assert.throws(() => f.store.claim(f.p.id, 'execute', worker, replacement.id), /not claimable/)
  f.store.resolveUnknown(next.run.id, 'fixture confirmed the old execution stopped without outstanding tools')
  f.tools(f.store.node<Step>(f.p.id, replacement.id, 'step')); assert(taskTodoOwner(replacement, f.store))
})

test('Commander change event with finite question capacity does not throw LegionStore ReferenceError', async t => {
  const f = fixture(t), { createCommanderController } = await import(new URL('../compat/legion.mjs', import.meta.url).href)
  const engine = { store: f.store, legion: f.legion, configuration: { resolvedSnapshot: () => ({ config: { maxBenchmarkTasks: 2, workers: [] } }) }, scheduler: { maintenance: false, wake() {} } }
  const controller = createCommanderController({ logger: { warn() {} }, get() { throw Error('No native session required') } }, engine, () => false)
  try { controller.start(); assert.doesNotThrow(() => f.store.changes.emit('change', f.p.id)) }
  finally { await controller.close() }
})


test('running Agent prompt follows planning ownership transfers', async t => {
  const f = fixture(t), first = f.add('soldier'), second = f.add('soldier')
  const a = f.tools(first), b = f.tools(second)
  const { mountActivityPrompt } = await import(new URL('../compat/cordis.mjs', import.meta.url).href)
  let prompt!: () => string
  mountActivityPrompt({ systemPrompt: { section(section: any) { prompt = section.text } } }, f.store, b.run, second)
  assert.match(prompt(), /只执行分配的 Step/)
  f.store.addFact(f.p.id, 'confirmed assigned result', { runId: a.run.id }); f.store.finishRun(a.run.id, 'succeeded')
  assert.match(prompt(), /不拆 SubGoal、不维护 TodoList/)
  f.add('general'); assert.match(prompt(), /只执行分配的 Step/)
})


test('General delegated Soldier Executors execute and report but never maintain the task list', t => {
  const f = fixture(t), general = f.add('general'), parent = f.tools(general)
  for (const angle of ['first', 'second']) {
    const child = spawnTask(f.legion,f.p.id, { graphId: f.graph.id, taskKey: 'A', role: 'soldier', description: 'delegated ' + angle, sourceIds: [f.graph.originId], parentRunId: parent.run.id })
    assert(!f.tools(child).tools.some(t => t.name === 'TodoWrite'))
  }
  assert.deepEqual(f.owners().map(s => s.id), [general.id])
})


test('retiring General never silently returns task planning authority to a Soldier', async t => {
  const f = fixture(t), general = f.add('general'), parent = f.tools(general)
  await parent.tools.find(t => t.name === 'TodoWrite')!.execute('progress', { todos: progress })
  const executor=f.tools(f.add('soldier'))
  f.store.savePlanner({...f.store.projectGraph(f.p.id,f.graph.id).planner!,status:'cancelled'})
  assert(!executor.tools.some(t => t.name === 'TodoWrite'));assert.deepEqual(f.todos(),progress)
  f.store.finishRun(parent.run.id,'cancelled');const replacement=f.add('general');assert.equal(replacement.id,general.id);assert.deepEqual(f.owners().map(s=>s.id),[replacement.id]);assert.deepEqual(f.todos(),progress)
})


test('completed planning round retains the same General owner and never transfers the plan to a Worker', async t => {
  const f = fixture(t), general = f.add('general'), soldier = f.add('soldier'), leader = f.tools(general), executor = f.tools(soldier)
  await leader.tools.find(t => t.name === 'TodoWrite')!.execute('progress', { todos: progress })
  f.store.finishRun(leader.run.id, 'succeeded')
  assert.deepEqual(f.owners().map(s => s.id), [general.id]); assert(!('planningTodos' in launchContext(f.store, executor.run.id)))
  assert(!legionTools(f.store, executor.run.id, f.p.id, null, () => {}).some(t => t.name === 'TodoWrite')); assert.deepEqual(f.todos(), progress)
})
