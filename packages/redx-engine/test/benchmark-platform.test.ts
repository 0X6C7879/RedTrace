import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Store } from '../src/store.ts'
import { LegionStore } from '../src/legion-store.ts'
import { legionTools } from '../src/legion-tools.ts'
import { benchmarkAdapter, benchmarkInstance, finishBenchmarkTask, pendingFinishes, pendingReleases, pendingStarts, registerBenchmarkPlatform, releaseParkedInstance, setBenchmarkTasks, startReactivatedInstance, submitBenchmarkFlag } from '../src/benchmark.ts'
import { launchContext, livePlan } from '../src/runner.ts'
import type { EngineConfig, Fact, Goal, Step } from '../src/types.ts'

const worker = { name: 'fixture', backend: 'mock' as const }

// Fake platform: state in a JSON file beside the script. `quiet` replies and listings carry no counts.
const SCRIPT = `import json,sys,pathlib
here=pathlib.Path(__file__); state=here.with_suffix('.state')
s=json.loads(state.read_text())
cmd=sys.argv[1]
if cmd=='list':
  if s.get('down'): sys.exit(3)
  out=[]
  for key,task in s['tasks'].items():
    item={'unique_code':key,'title':task.get('title',key),'difficulty':task.get('difficulty'),'container_status':task.get('instance','stopped')}
    if not s.get('quiet'):
      item.update(flag_count=len(task['flags']),correct_flag_count=len(task['got']),is_completed=len(task['got'])==len(task['flags']))
    out.append(item)
  print(json.dumps({'challenges':out}))
elif cmd=='submit':
  task=s['tasks'][sys.argv[2]]; flag=sys.argv[3].split('=',1)[1]
  ok=flag in task['flags']
  if ok and flag not in task['got']: task['got'].append(flag); state.write_text(json.dumps(s))
  reply={'correct':ok}
  if not s.get('quiet'): reply.update(correct_flag_count=len(task['got']),total_flag_count=len(task['flags']))
  print(json.dumps(reply))
elif cmd=='start':
  task=s['tasks'][sys.argv[2]]; task['instance']='running'; state.write_text(json.dumps(s))
  print(json.dumps({'unique_code':sys.argv[2],'container_addr':['10.0.0.9:80']}))
elif cmd=='close':
  task=s['tasks'][sys.argv[2]]; task['instance']='stopped'; state.write_text(json.dumps(s))
  print(json.dumps({'closed':True}))
else:
  sys.exit(4)
`

interface Fake { quiet?: boolean; down?: boolean; tasks: Record<string, { title?: string; flags: string[]; got: string[]; difficulty?: string; instance?: string }> }

function fixture(t: TestContext, origin = 'local authorized fixture') {
  const root = mkdtempSync(path.join(os.tmpdir(), 'benchmark-platform-')), store = new Store(':memory:')
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }) })
  const p = store.createProject({ mode: 'benchmark', title: 'board', origin, goal: 'verify' }).project
  const workspace = path.join(root, 'workspaces', p.id); mkdirSync(workspace, { recursive: true })
  const config = { workspaceRoot: path.join(root, 'workspaces'), maxBenchmarkTasks: 1, workers: [{ name: 'w', enabled: true, roles: ['general', 'soldier'] }] } as unknown as EngineConfig
  const legion = new LegionStore(store, p.id)
  const platform = (fake: Fake) => { writeFileSync(path.join(workspace, 'platform.py'), SCRIPT); writeFileSync(path.join(workspace, 'platform.state'), JSON.stringify(fake)) }
  const register = () => registerBenchmarkPlatform(store, config, p.id, { script: 'platform.py' })
  const data = (key: string) => JSON.parse(String(store.db.prepare('SELECT data FROM legion_tasks WHERE project_id=? AND task_key=?').get(p.id, key)!.data))
  const graph = (key: string) => store.projectGraphs(p.id).find(g => g.taskKey === key)!
  const steps = (key?: string) => store.nodes<Step>(p.id, ['step']).filter(s => !key || s.taskKey === key)
  const goal = (key: string) => store.node<Goal>(p.id, graph(key).goalId, 'goal')
  const notices = () => legion.messages(p.id, 'commander').map(m => m.content as string)
  const dispatch = () => legion.dispatchBenchmark(p.id, config)
  const run = (step: Step) => store.forGraph(p.id, step.graphId!).claim(p.id, 'execute', worker, step.id)
  return { root, workspace, store, p, config, legion, platform, register, data, graph, steps, goal, notices, dispatch, run }
}

test('registration requires a working list inside the workspace or skills directory', async t => {
  const f = fixture(t)
  f.platform({ down: true, tasks: {} })
  await assert.rejects(f.register(), /Platform query failed/)
  assert.equal(benchmarkAdapter(f.store, f.p.id).kind, 'manual')

  const outside = path.join(f.root, 'outside.py'); writeFileSync(outside, SCRIPT)
  symlinkSync(outside, path.join(f.workspace, 'escape.py'))
  for (const script of [outside, 'escape.py', '../../outside.py']) await assert.rejects(registerBenchmarkPlatform(f.store, f.config, f.p.id, { script }), /inside the Project workspace/)

  f.platform({ tasks: { A: { flags: ['a'], got: [] } } })
  await f.register()
  assert.deepEqual([benchmarkAdapter(f.store, f.p.id).kind, f.legion.campaign().board, f.graph('A').taskKey], ['script', 'final', 'A'])
  assert.throws(() => setBenchmarkTasks(f.store, f.p.id, [{ taskKey: 'A', title: 'A', description: 'd', completed: true }]), /authoritative/)
})

test('manual entry only updates task information and blocks completion until final', t => {
  const f = fixture(t)
  setBenchmarkTasks(f.store, f.p.id, [{ taskKey: 'A', title: 'A', description: 'first', targets: ['http://fixture.invalid:81/x'] }, { taskKey: 'B', title: 'B', description: 'solved', completed: true }])
  assert.equal(f.data('A').platformMetadata.flag_count, null); assert.equal(f.data('A').platformMetadata.difficulty, null)
  assert.deepEqual(f.store.project(f.p.id).benchmarkHosts?.A, ['fixture.invalid:81'])
  f.dispatch(); const [step] = f.steps('A'); f.legion.park(f.p.id, 'A', 'blocked', 'later')
  f.store.db.prepare("UPDATE legion_tasks SET data=json_set(data,'$.submissionAccepted',json('true'),'$.resumedAt','x','$.flagProgressAt','y') WHERE task_key='A'").run()
  const before = f.data('A'), origin = f.store.node<Fact>(f.p.id, f.graph('A').originId, 'fact').description

  setBenchmarkTasks(f.store, f.p.id, [{ taskKey: 'A', title: 'renamed', description: 'changed', score: 5 }])
  const after = f.data('A')
  for (const key of ['park', 'submissionAccepted', 'resumedAt', 'flagProgressAt']) assert.deepEqual(after[key], before[key], key)
  assert.equal(after.platformMetadata.title, 'renamed'); assert.equal(after.platformMetadata.total_score, 5)
  assert.equal(f.store.node<Step>(f.p.id, step.id, 'step').status, 'parked'); assert.equal(f.graph('A').title, 'A')
  assert.equal(f.store.node<Fact>(f.p.id, f.graph('A').originId, 'fact').description, origin)
  assert.equal(f.data('B').platformCompleted, true, 'omitted tasks are kept')

  f.store.updateGoal(f.p.id, f.graph('A').goalId, { status: 'achieved', evidenceIds: [f.store.forGraph(f.p.id, f.graph('A').id).addFact(f.p.id, 'proof').id] })
  assert.equal(f.legion.completeBenchmark(f.p.id), false, 'the board is still open')
  setBenchmarkTasks(f.store, f.p.id, [], true)
  assert.equal(f.legion.completeBenchmark(f.p.id), true)
})

test('all flags accepted finishes the task by code and dispatches the next one', async t => {
  const f = fixture(t)
  f.platform({ tasks: { A: { flags: ['a', 'b'], got: [], difficulty: 'easy' }, B: { flags: ['c'], got: [], difficulty: 'hard' } } })
  await f.register()
  f.dispatch(); f.dispatch()
  const planner = f.graph('A').planner!
  assert.equal(planner.status, 'pending', 'multi-flag tasks get a General, assigned once'); assert.equal(f.steps().length, 0)
  const scoped = f.store.forGraph(f.p.id, f.graph('A').id)
  const step = scoped.addStep(f.p.id, { role: 'soldier', taskKey: 'A', description: 'chain', sourceIds: [f.graph('A').originId] })
  const sibling = scoped.addStep(f.p.id, { role: 'soldier', taskKey: 'A', description: 'other direction', sourceIds: [f.graph('A').originId] })
  const run = f.run(step)
  const submit = legionTools(scoped, run.id, f.p.id, null, () => {}, f.config).find(tool => tool.name === 'submit_flag')!
  const first = await submit.execute('1', { flag: 'a' })
  assert.equal(first.terminate, undefined); assert.deepEqual(pendingFinishes(f.store, f.p.id), [])
  const second = await submit.execute('2', { flag: 'b' })
  assert.equal(second.terminate, true)
  assert.deepEqual(pendingFinishes(f.store, f.p.id), ['A'])
  f.dispatch(); assert.equal(f.steps('B').length, 0, 'the slot is held until finishing is done')

  await finishBenchmarkTask(f.store, f.config, f.p.id, 'A')
  assert.equal(f.store.node<Step>(f.p.id, sibling.id, 'step').status, 'cancelled')
  assert.equal(f.goal('A').status, 'open', 'the submitting Run has not settled yet')
  f.store.finishRun(run.id, 'succeeded')
  assert.equal(f.store.run(run.id).status, 'succeeded')
  await finishBenchmarkTask(f.store, f.config, f.p.id, 'A')
  assert.equal(f.goal('A').status, 'achieved'); assert.equal(f.graph('A').planner!.status, 'cancelled')
  assert.equal(f.store.node<Fact>(f.p.id, f.goal('A').evidenceIds[0], 'fact').creator, 'platform')
  f.dispatch()
  assert.equal(f.steps('B').length, 1)
})

test('without reply counts distinct flags are counted once and an unknown total never completes', async t => {
  const f = fixture(t)
  f.platform({ tasks: { A: { flags: ['a', 'b'], got: [] } } })
  await f.register()
  const known: Fake = { quiet: true, tasks: { A: { flags: ['a', 'b'], got: [] } } }
  f.platform(known)
  const submit = (flag: string) => submitBenchmarkFlag(f.store, f.config, f.p.id, 'A', flag)
  await submit('a'); await submit('a')
  assert.equal(f.data('A').platformMetadata.correct_flag_count, 1); assert.equal(f.data('A').platformCompleted, false)
  assert(!JSON.stringify(f.data('A').acceptedFlags).includes('"a"'), 'only hashes are stored')
  assert.equal((await submit('b')).completed, true, 'count reached the known total')

  const g = fixture(t)
  g.platform({ quiet: true, tasks: { A: { flags: ['a', 'b'], got: [] } } })
  await g.register()
  for (const flag of ['a', 'b']) assert.equal((await submitBenchmarkFlag(g.store, g.config, g.p.id, 'A', flag)).completed, undefined)
  assert.equal(g.data('A').completionUnknown, true); assert.equal(g.goal('A').status, 'open')
  assert.equal(g.notices().filter(n => n.includes('completion unknown')).length, 1)
  assert.match(g.legion.boardSummary().lines[0], /completion-unknown/)
  g.dispatch(); assert.equal(g.steps().length, 0, 'an unknown task is not redispatched by code')
})

test('a flag board without any submission interface keeps the candidate as evidence only', async t => {
  const f = fixture(t)
  setBenchmarkTasks(f.store, f.p.id, [{ taskKey: 'A', title: 'A', description: 'd', flagCount: 1 }], true)
  f.dispatch()
  const [step] = f.steps('A'), run = f.run(step), scoped = f.store.forGraph(f.p.id, f.graph('A').id)
  const tools = legionTools(scoped, run.id, f.p.id, null, () => {}, f.config)
  assert(!tools.some(tool => tool.name === 'submit_flag'))
  f.store.audit({ id: run.id, project_id: f.p.id, graph_id: f.graph('A').id }, [{ kind: 'tool.completed', call_id: 'c', content: 'flag{candidate}' }])
  const fact = scoped.addFact(f.p.id, 'candidate', { runId: run.id, evidence: [{ description: 'out', runId: run.id, toolCallId: 'c' }] })
  const result = await tools.find(tool => tool.name === 'legion_update_goal')!.execute('accept', { id: f.graph('A').goalId, status: 'achieved', evidenceIds: [fact.id] })
  assert.equal((result.details as { completionUnknown: boolean }).completionUnknown, true)
  assert.equal(f.goal('A').status, 'open'); assert.equal(f.legion.completeBenchmark(f.p.id), false)
  assert.equal(f.notices().length, 1)
})

test('code dispatch follows board order, slots, park rotation, escalation and the deadline', t => {
  const f = fixture(t)
  setBenchmarkTasks(f.store, f.p.id, [{ taskKey: 'hard', title: 'hard', description: 'd', difficulty: 'hard' }, { taskKey: 'easy', title: 'easy', description: 'd', difficulty: 'easy' }], true)
  f.dispatch(); f.dispatch()
  assert.deepEqual(f.steps().map(s => [s.taskKey, s.role]), [['easy', 'soldier']], 'order, slot limit and no double dispatch')

  const run = f.run(f.steps('easy')[0])
  const stall = (minutes: number) => {
    const at = new Date(Date.now() - minutes * 60_000).toISOString()
    f.store.db.prepare("UPDATE runs SET data=json_set(data,'$.startedAt',?) WHERE id=?").run(at, run.id)
    f.store.db.prepare("UPDATE events SET created_at=? WHERE type LIKE 'execute.%'").run(at)
    f.store.db.prepare("UPDATE project_graphs SET data=json_set(data,'$.createdAt',?,'$.updatedAt',?)").run(at, at)
  }
  stall(25)
  f.legion.dispatchBenchmark(f.p.id, f.config, false)
  assert.equal(f.graph('easy').planner, undefined, 'change-driven passes do not escalate')
  f.dispatch()
  assert.equal(f.graph('easy').planner?.role, 'general')

  // A stalled General is parked for the waiting task, and returns once nothing else is unstarted.
  const planner = f.store.forGraph(f.p.id, f.graph('easy').id).claim(f.p.id, 'plan', worker)
  stall(60)
  f.dispatch()
  assert.equal(f.graph('easy').planner!.status, 'parked'); assert.equal(f.steps('hard').length, 1)
  f.store.finishRun(run.id, 'cancelled'); f.store.finishRun(planner.id, 'cancelled')
  f.store.updateGoal(f.p.id, f.graph('hard').goalId, { status: 'cancelled' })
  f.dispatch()
  assert.equal(f.graph('easy').planner!.status, 'pending')

  f.store.updateGoal(f.p.id, f.graph('easy').goalId, { status: 'cancelled' })
  setBenchmarkTasks(f.store, f.p.id, [{ taskKey: 'late', title: 'late', description: 'd' }])
  const campaign = f.legion.campaign(); campaign.deadline = Date.now() - 1; f.legion.saveCampaign(campaign)
  f.dispatch()
  assert.equal(f.steps('late').length, 0)
})

test('a missing route is reported once and Worker HELP goes to the task Planner', t => {
  const f = fixture(t)
  setBenchmarkTasks(f.store, f.p.id, [{ taskKey: 'A', title: 'A', description: 'd', flagCount: 2 }], true)
  const unrouted = { ...f.config, workers: [] }
  f.legion.dispatchBenchmark(f.p.id, unrouted); f.legion.dispatchBenchmark(f.p.id, unrouted)
  assert.equal(f.notices().length, 1); assert.equal(f.graph('A').planner, undefined)
  f.dispatch()
  assert.deepEqual(f.legion.campaign().notices, [], 'the next occurrence is reported again')

  const scoped = f.store.forGraph(f.p.id, f.graph('A').id)
  const plan = scoped.claim(f.p.id, 'plan', worker)
  const run = f.run(scoped.addStep(f.p.id, { role: 'soldier', taskKey: 'A', description: 'work', sourceIds: [f.graph('A').originId] }))
  assert.equal(f.legion.message(f.p.id, run.id, 'commander', 'HELP', 'stuck').receiver, plan.id)
  assert.equal(f.legion.message(f.p.id, run.id, 'commander', 'REPORT', 'note').receiver, 'commander')
})

test('user cancel sticks, and a user request reopens the task ahead of board order', async t => {
  const f = fixture(t)
  setBenchmarkTasks(f.store, f.p.id, [{ taskKey: 'A', title: 'A', description: 'd' }, { taskKey: 'B', title: 'B', description: 'd' }], true)
  f.legion.claimCommand()
  const tools = legionTools(f.store, 'commander', f.p.id, null, () => {}, f.config), use = (name: string, args: object) => tools.find(tool => tool.name === name)!.execute('', args)
  await use('legion_spawn', { taskKey: 'B', role: 'soldier', mission: 'user asked for B first' })
  f.dispatch()
  assert.deepEqual(f.steps().map(s => s.taskKey), ['B'])
  await use('legion_adjust', { taskKey: 'B', cancel: true })
  f.dispatch()
  assert.deepEqual(f.steps().filter(s => s.status === 'pending').map(s => s.taskKey), ['A'])
  f.config.maxBenchmarkTasks = 2
  await use('legion_spawn', { taskKey: 'B', role: 'soldier', mission: 'resume B' })
  assert.equal(f.goal('B').status, 'open')
})

test('one waiting task replaces one stalled task, not every stalled task', t => {
  const f = fixture(t); f.config.maxBenchmarkTasks = 3
  const task = (taskKey: string) => ({ taskKey, title: taskKey, description: 'd', flagCount: 2 })
  setBenchmarkTasks(f.store, f.p.id, ['a', 'b', 'c'].map(task), true)
  f.dispatch()
  for (const key of ['a', 'b', 'c']) {
    const scoped = f.store.forGraph(f.p.id, f.graph(key).id)
    const step = scoped.addStep(f.p.id, { description: 'work ' + key, role: 'soldier', taskKey: key, sourceIds: [f.graph(key).originId], goalId: f.graph(key).goalId })
    scoped.claim(f.p.id, 'plan', worker); f.run(step)
  }
  setBenchmarkTasks(f.store, f.p.id, [task('d')])
  const at = new Date(Date.now() - 60 * 60_000).toISOString()
  f.store.db.prepare("UPDATE runs SET data=json_set(data,'$.startedAt',?)").run(at)
  f.store.db.prepare("UPDATE events SET created_at=? WHERE type LIKE 'execute.%' OR type LIKE 'planner.%'").run(at)
  f.store.db.prepare("UPDATE project_graphs SET data=json_set(data,'$.createdAt',?,'$.updatedAt',?)").run(at, at)
  assert.deepEqual(f.legion.tactics(f.p.id).filter(x => x.recommendation === 'park').map(x => x.taskKey), ['a', 'b', 'c'])
  f.dispatch()
  assert.equal(['a', 'b', 'c'].filter(key => f.graph(key).planner!.status === 'parked').length, 1)
  assert.equal(f.graph('d').planner?.status, 'pending')
})

test('a user verdict settles a completion-unknown task', async t => {
  const f = fixture(t), entry = { title: 'A', description: 'd', flagCount: 1 }
  setBenchmarkTasks(f.store, f.p.id, [{ taskKey: 'A', ...entry }, { taskKey: 'B', ...entry }], true)
  f.store.db.prepare("UPDATE legion_tasks SET data=json_set(data,'$.completionUnknown',json('true')) WHERE project_id=?").run(f.p.id)
  setBenchmarkTasks(f.store, f.p.id, [{ taskKey: 'A', ...entry, completed: true }, { taskKey: 'B', ...entry, completed: false }])
  assert.deepEqual(pendingFinishes(f.store, f.p.id), ['A'])
  await finishBenchmarkTask(f.store, f.config, f.p.id, 'A')
  assert.equal(f.goal('A').status, 'achieved')
  const [receipt] = f.store.nodes<Fact>(f.p.id, ['fact']).filter(x => x.creator === 'platform')
  assert.match(receipt.description, /人工确认/)
  assert.deepEqual([f.data('A').completionUnknown, f.data('B').completionUnknown], [undefined, undefined])
  assert.deepEqual(f.legion.questionCapacity(1).unassignedTaskKeys, ['B'])
})

test('a stalled Soldier wakes Commander once per stall to choose a concrete second angle, and dual Soldiers share direction, facts, and messaging', async t => {
  const f = fixture(t); f.config.maxBenchmarkTasks = 2
  const task = (taskKey: string) => ({ taskKey, title: taskKey, description: 'd' })
  setBenchmarkTasks(f.store, f.p.id, [task('a'), task('b')], true)
  f.dispatch()
  const run = f.run(f.steps('a')[0]); f.run(f.steps('b')[0])
  const scopedA = f.store.forGraph(f.p.id, f.graph('a').id)
  const fact1 = scopedA.addFact(f.p.id, 'login SQLi tested negative', { title: 'POST /login SQLi 实测否定', runId: run.id, evidence: [{ description: 'curl' }] })
  scopedA.upsertSurface(f.p.id, { items: [{ handle: 'endpoint:POST /login', status: 'done' }, { handle: 'endpoint:GET /export', status: 'discovered' }] })
  f.store.audit({ id: run.id, project_id: f.p.id, graph_id: f.graph('a').id }, [{ kind: 'tool.completed', call_id: 'c1', content: 'tested /login payloads' }])
  f.legion.planningTodos(f.p.id).replace(f.graph('a').id, [{ content: 'route one', status: 'in_progress' }])
  const stall = (minutes: number) => f.store.db.prepare("UPDATE events SET created_at=? WHERE type='execute.started' AND json_extract(data,'$.runId')=?").run(new Date(Date.now() - minutes * 60_000).toISOString(), run.id)
  stall(12)
  f.legion.dispatchBenchmark(f.p.id, f.config, false)
  assert.deepEqual([f.steps('a').length, f.notices().length], [1, 0], 'escalate:false skips the timed pass entirely')

  // Code detects the stall threshold and wakes Commander once instead of blindly spawning a generic Step.
  f.dispatch()
  assert.equal(f.steps('a').length, 1, 'code does not spawn a generic second-angle Soldier without Commander direction')
  assert.equal(f.notices().length, 1)
  assert.match(f.notices()[0], /taskKey=a.*runId=.*route one/)
  f.dispatch()
  assert.equal(f.notices().length, 1, 'same stall does not spam Commander')

  // Commander inspects Facts/Surface/Trace/Node, writes a durable hint, and spawns Soldier 2 on a concrete different angle.
  f.legion.claimCommand()
  const cmdTools = legionTools(f.store, 'commander', f.p.id, null, () => {}, f.config)
  const use = (name: string, args: object) => cmdTools.find(tool => tool.name === name)!.execute('', args)
  const boardDetail = (await use('legion_board', { taskKey: 'a', detail: true })).details as any
  assert.equal(boardDetail.details[0].facts[0].title, 'POST /login SQLi 实测否定')
  assert.match(boardDetail.details[0].surface, /endpoint:GET \/export/)
  assert.equal(boardDetail.details[0].todos[0].content, 'route one')
  const trace = (await use('legion_read_run', { runId: run.id })).details as any
  assert.equal(trace.run.id, run.id)
  const node = (await use('legion_read_node', { id: fact1.id })).details as any
  assert.equal(node.id, fact1.id)
  await use('legion_hint', { taskKey: 'a', content: '避开 /login，转向 /export 源码审计' })
  const helper = (await use('legion_spawn', { taskKey: 'a', role: 'soldier', mission: 'w2: 转向 GET /export 路径穿越与源码审计，避开已否定 /login' })).details as Step
  assert.deepEqual([f.steps('a').length, f.steps('b').length, helper.role, helper.priority], [2, 1, 'soldier', -1])
  assert.equal(f.store.run(run.id).status, 'running')

  // Both Soldiers run concurrently: direct messaging works without 403, and livePlan exposes concrete direction + peerFacts.
  const helperRun = f.run(helper)
  const msg = f.legion.message(f.p.id, helperRun.id, run.id, 'MESSAGE', '我负责 /export，你继续看认证链路')
  assert.equal(msg.receiver, run.id)
  const peerFact = scopedA.addFact(f.p.id, 'export leaks /etc/passwd', { title: 'GET /export 存在任意文件读取', runId: helperRun.id, evidence: [{ description: 'curl' }] })
  const plan1 = livePlan(f.store, run.id)
  assert.match(plan1, /w2: 转向 GET \/export/)
  assert.match(plan1, new RegExp(peerFact.id + '.*GET /export 存在任意文件读取'))

  // Cancel helper: still same stall, no repeat notice.
  f.store.finishRun(helperRun.id, 'cancelled')
  scopedA.updateStep(f.p.id, helper.id, { status: 'cancelled' })
  f.dispatch()
  assert.equal(f.notices().length, 1, 'same stall, no second notice')

  // Progress after the first stall, then a new stall earns a fresh notice.
  f.store.db.prepare("UPDATE events SET created_at=? WHERE type='legion.second_angle'").run(new Date(Date.now() - 40 * 60_000).toISOString())
  stall(60)
  f.store.db.prepare("UPDATE legion_tasks SET data=json_set(data,'$.flagProgressAt',?) WHERE task_key='a'").run(new Date(Date.now() - 12 * 60_000).toISOString())
  f.dispatch()
  assert.equal(f.notices().length, 2)

  // Mechanical General upgrade still triggers once past general_minutes.
  stall(60); f.store.db.prepare("UPDATE legion_tasks SET data=json_remove(data,'$.flagProgressAt') WHERE task_key='a'").run()
  f.dispatch()
  assert.equal(f.graph('a').planner?.role, 'general')
})

test('park closes the platform instance and holds the question slot until the close completes', async t => {
  const f = fixture(t)
  f.platform({ tasks: { A: { flags: ['a'], got: [] }, B: { flags: ['b'], got: [] } } })
  await registerBenchmarkPlatform(f.store, f.config, f.p.id, { script: 'platform.py', instances: true })
  f.dispatch()
  assert.deepEqual(f.steps().map(s => s.taskKey), ['A'], 'one slot, A first')
  const run = f.run(f.steps('A')[0])
  await benchmarkInstance(f.store, f.config, f.p.id, 'A', 'start')
  assert.deepEqual(f.store.project(f.p.id).benchmarkHosts?.A, ['10.0.0.9'])

  f.legion.park(f.p.id, 'A', '长时间无进展', '轮到时恢复', ['no_unstarted_tasks'])
  assert.equal(f.data('A').releasePending, true)
  assert.deepEqual(pendingReleases(f.store, f.p.id), ['A'])
  assert.equal(f.legion.questionCapacity(1).activeTasks, 1, 'the parked task still occupies the slot while its instance lives')
  f.dispatch()
  assert.equal(f.steps('B').length, 0, 'no replacement is dispatched into the not-yet-released slot')

  f.store.finishRun(run.id, 'cancelled')
  await releaseParkedInstance(f.store, f.config, f.p.id, 'A')
  assert.equal(f.data('A').releasePending, undefined, 'the close cleared the pending release')
  assert.ok(!f.store.project(f.p.id).benchmarkHosts?.A, 'the platform instance was closed')
  assert.equal(f.legion.questionCapacity(1).activeTasks, 0)
  f.dispatch()
  assert.equal(f.steps('B').length, 1, 'the freed slot now takes the waiting task')
})

test('reactivating a parked task before its close cancels the pending release', async t => {
  const f = fixture(t)
  f.platform({ tasks: { A: { flags: ['a'], got: [] } } })
  await registerBenchmarkPlatform(f.store, f.config, f.p.id, { script: 'platform.py', instances: true })
  f.dispatch()
  const run = f.run(f.steps('A')[0])
  await benchmarkInstance(f.store, f.config, f.p.id, 'A', 'start')
  f.legion.park(f.p.id, 'A', 'blocked', 'resume soon')
  f.store.finishRun(run.id, 'cancelled')
  f.legion.reactivate(f.p.id, 'A', 'user resumed')
  assert.equal(f.data('A').releasePending, undefined)
  assert.equal(f.steps('A')[0].status, 'pending')
})

test('a resume while the parked release is listing keeps the instance and records no close failure', async t => {
  const f = fixture(t)
  f.platform({ tasks: { A: { flags: ['a'], got: [], instance: 'running' }, B: { flags: ['b'], got: [] } } })
  await registerBenchmarkPlatform(f.store, f.config, f.p.id, { script: 'platform.py', instances: true })
  f.legion.dispatchBenchmark(f.p.id, f.config)
  f.legion.park(f.p.id, 'A', 'stalled', 'later', ['no_unstarted_tasks'])
  const release = releaseParkedInstance(f.store, f.config, f.p.id, 'A')
  f.legion.reactivate(f.p.id, 'A', 'resume now')
  await release
  assert.equal(f.data('A').closeFailures, undefined)
  assert.equal(f.data('A').platformInstance.status, 'running')
})

test('a resume while the parked instance is closing schedules a fresh start after the close', async t => {
  const f = fixture(t)
  f.platform({ tasks: { A: { flags: ['a'], got: [], instance: 'running' }, B: { flags: ['b'], got: [] } } })
  const closing = path.join(f.workspace, 'platform.closing')
  writeFileSync(path.join(f.workspace, 'platform.py'), SCRIPT.replace("elif cmd=='close':", "elif cmd=='close':\n  import time; here.with_suffix('.closing').touch(); time.sleep(0.5)"))
  await registerBenchmarkPlatform(f.store, f.config, f.p.id, { script: 'platform.py', instances: true })
  f.legion.dispatchBenchmark(f.p.id, f.config)
  f.legion.park(f.p.id, 'A', 'stalled', 'later', ['no_unstarted_tasks'])
  const release = releaseParkedInstance(f.store, f.config, f.p.id, 'A')
  while (!existsSync(closing)) await new Promise(r => setTimeout(r, 10))
  f.legion.reactivate(f.p.id, 'A', 'resume now')
  await startReactivatedInstance(f.store, f.config, f.p.id, 'A')
  await release
  assert.equal(f.data('A').startPending, true)
  await startReactivatedInstance(f.store, f.config, f.p.id, 'A')
  assert.deepEqual(f.store.project(f.p.id).benchmarkHosts?.['A'], ['10.0.0.9'])
})

test('cancelling a resumed task drops its pending container start', async t => {
  const f = fixture(t)
  f.platform({ tasks: { A: { flags: ['a'], got: [], instance: 'running' }, B: { flags: ['b'], got: [] } } })
  await registerBenchmarkPlatform(f.store, f.config, f.p.id, { script: 'platform.py', instances: true })
  f.legion.dispatchBenchmark(f.p.id, f.config)
  f.legion.park(f.p.id, 'A', 'stalled', 'later', ['no_unstarted_tasks'])
  await releaseParkedInstance(f.store, f.config, f.p.id, 'A')
  f.legion.reactivate(f.p.id, 'A', 'resume')
  assert.deepEqual(pendingStarts(f.store, f.p.id), ['A'])
  f.store.forGraph(f.p.id, f.graph('A').id).updateGoal(f.p.id, f.graph('A').goalId, { status: 'cancelled' })
  assert.deepEqual(pendingStarts(f.store, f.p.id), [])
})

test('a newly accepted flag restores park turns; repeating it does not', async t => {
  const f = fixture(t)
  f.platform({ tasks: { A: { flags: ['a1', 'a2'], got: [], instance: 'running' }, B: { flags: ['b'], got: [] } } })
  await registerBenchmarkPlatform(f.store, f.config, f.p.id, { script: 'platform.py', instances: true }); f.legion.dispatchBenchmark(f.p.id, f.config)
  const rotate = () => { f.legion.park(f.p.id, 'A', 'stalled', 'later'); f.legion.reactivate(f.p.id, 'A', 'resume') }
  rotate(); assert.equal(f.data('A').parkCount, 1)
  await submitBenchmarkFlag(f.store, f.config, f.p.id, 'A', 'a1')
  assert.equal(f.data('A').parkCount, undefined)
  rotate(); await submitBenchmarkFlag(f.store, f.config, f.p.id, 'A', 'a1')
  assert.equal(f.data('A').parkCount, 1)
})

test('a task Graph names only its question while its Worker still learns which benchmark it belongs to', async t => {
  const f = fixture(t, 'evaluation-set, connect via the local fixture')
  f.platform({ tasks: { A: { title: 'Web 1', flags: ['a'], got: [] } } })
  await registerBenchmarkPlatform(f.store, f.config, f.p.id, { script: 'platform.py', instances: true })
  assert.equal((f.store.node(f.p.id, f.graph('A').originId) as Fact).description, 'Web 1')
  assert.equal(f.goal('A').description, '解决“Web 1”')
  f.dispatch()
  const context = launchContext(f.store, f.run(f.steps('A')[0]).id) as { benchmark?: string }
  assert.equal(context.benchmark, 'evaluation-set, connect via the local fixture')
})

test('park rotates up to 3 times per task, stops parking once remaining tasks are exhausted or gone, then resumes them', t => {
  let clock = Date.now()
  t.mock.timers.enable({ apis: ['Date'], now: clock })
  const advance = (minutes: number) => t.mock.timers.setTime(clock += minutes * 60_000)
  const f = fixture(t)
  setBenchmarkTasks(f.store, f.p.id, [
    { taskKey: 'A', title: 'A', description: 'd', flagCount: 2, difficulty: 'easy' },
    { taskKey: 'B', title: 'B', description: 'd', flagCount: 2, difficulty: 'hard' },
  ], true)
  const start = (key: string) => {
    const g = f.graph(key), scoped = f.store.forGraph(f.p.id, g.id)
    const step = f.steps(key).find(s => s.status === 'pending') ?? scoped.addStep(f.p.id, { role: 'soldier', taskKey: key, description: 'work ' + key, sourceIds: [g.originId], goalId: g.goalId })
    return [scoped.claim(f.p.id, 'plan', worker), f.run(step)]
  }
  const stop = (runs: { id: string }[]) => runs.forEach(r => f.store.finishRun(r.id, 'cancelled'))
  const rec = (key: string) => f.legion.tactics(f.p.id).find(x => x.taskKey === key)!.recommendation

  // Round 1: A runs (B unstarted) -> A parks (1), B starts -> B parks (1, A parked < 3), A resumes.
  f.dispatch()
  let active = start('A'); advance(46); f.dispatch(); stop(active)
  assert.equal(f.data('A').parkCount, 1); assert.equal(f.graph('A').planner!.status, 'parked'); assert.equal(f.graph('B').planner!.status, 'pending')

  active = start('B'); advance(46); f.dispatch(); stop(active)
  assert.equal(f.data('B').parkCount, 1); assert.equal(f.graph('B').planner!.status, 'parked'); assert.equal(f.graph('A').planner!.status, 'pending')

  // Round 2 & 3: A -> 2, B -> 2, A -> 3, waking B (parkCount=2).
  for (const [running, expectedCount, next] of [['A', 2, 'B'], ['B', 2, 'A'], ['A', 3, 'B']] as const) {
    active = start(running); advance(46); f.dispatch(); stop(active)
    assert.equal(f.data(running).parkCount, expectedCount)
    assert.equal(f.graph(running).planner!.status, 'parked')
    assert.equal(f.graph(next).planner!.status, 'pending')
  }

  // B resumed with parkCount=2, and the only remaining task A is already at parkCount=3 -> do not park B.
  active = start('B'); advance(60)
  assert.equal(rec('B'), 'working', 'do not park resumed task when all remaining tasks already reached 3 parks')
  f.dispatch()
  assert.equal(f.graph('B').planner!.status, 'running'); assert.equal(f.data('B').parkCount, 2)

  // Once B finishes, A (parkCount=3) wakes up and is never auto-parked again even if a new unstarted task exists.
  stop(active)
  f.store.updateGoal(f.p.id, f.graph('B').goalId, { status: 'achieved', evidenceIds: [f.store.forGraph(f.p.id, f.graph('B').id).addFact(f.p.id, 'done').id] })
  f.dispatch()
  assert.equal(f.graph('A').planner!.status, 'pending', '3-parked task still resumes after the running task finishes')
  setBenchmarkTasks(f.store, f.p.id, [{ taskKey: 'C', title: 'C', description: 'd', flagCount: 2 }])
  active = start('A'); advance(60)
  assert.equal(rec('A'), 'working', 'a task parked 3 times is never auto-parked a 4th time')
  f.dispatch()
  assert.equal(f.graph('A').planner!.status, 'running'); assert.equal(f.data('A').parkCount, 3)

  // Resumed task with no other open tasks behind it is never parked again either.
  const g = fixture(t)
  setBenchmarkTasks(g.store, g.p.id, [
    { taskKey: 'X', title: 'X', description: 'd', flagCount: 2, difficulty: 'easy' },
    { taskKey: 'Y', title: 'Y', description: 'd', flagCount: 2, difficulty: 'hard' },
  ], true)
  g.dispatch()
  const gx = g.graph('X'), sx = g.store.forGraph(g.p.id, gx.id)
  const stepX = sx.addStep(g.p.id, { role: 'soldier', taskKey: 'X', description: 'work', sourceIds: [gx.originId], goalId: gx.goalId })
  const rx = [sx.claim(g.p.id, 'plan', worker), g.run(stepX)]
  advance(46); g.dispatch(); rx.forEach(r => g.store.finishRun(r.id, 'cancelled'))
  g.store.updateGoal(g.p.id, g.graph('Y').goalId, { status: 'cancelled' })
  g.dispatch()
  t.mock.timers.setTime(clock += 1000)
  const rx2 = [sx.claim(g.p.id, 'plan', worker), g.run(g.steps('X')[0])]
  advance(60)
  assert.equal(g.legion.tactics(g.p.id).find(x => x.taskKey === 'X')!.recommendation, 'working', 'no remaining task behind resumed X')
  rx2.forEach(r => g.store.finishRun(r.id, 'cancelled'))

  // Mixed park counts: a parked task with remaining turns (< 3) wakes before an earlier 3-parked task.
  const h = fixture(t)
  setBenchmarkTasks(h.store, h.p.id, ['P3', 'P1', 'RUN'].map(k => ({ taskKey: k, title: k, description: 'd', flagCount: 2 })), true)
  for (const k of ['P3', 'P1', 'RUN']) h.store.addPlanner(h.p.id, h.graph(k).id, { description: 'plan ' + k, sourceIds: [h.graph(k).originId] })
  h.legion.park(h.p.id, 'P3', 'stuck', 'later', ['no_unstarted_tasks'])
  h.store.db.prepare("UPDATE legion_tasks SET data=json_set(data,'$.parkCount',3) WHERE project_id=? AND task_key='P3'").run(h.p.id)
  advance(1)
  h.legion.park(h.p.id, 'P1', 'stuck', 'later', ['no_unstarted_tasks'])
  h.store.forGraph(h.p.id, h.graph('RUN').id).claim(h.p.id, 'plan', worker)
  assert.deepEqual(h.legion.boardSummary().lines.filter(l => l.includes('wake:yes')).map(l => l.split(' ')[0]), ['P1'])
})

test('park settles paused runs (unless pendingTools exist) and keeps a previously reassigned General parked for instance close', async t => {
  const f = fixture(t)
  f.platform({ tasks: { A: { flags: ['a', 'b'], got: [] } } })
  await registerBenchmarkPlatform(f.store, f.config, f.p.id, { script: 'platform.py', instances: true })
  f.dispatch()
  const g = f.graph('A'), scoped = f.store.forGraph(f.p.id, g.id)
  const firstPlan = scoped.claim(f.p.id, 'plan', worker)
  f.legion.requestHandoff(firstPlan.id, 'switch model', 'w2')
  f.store.finishRun(firstPlan.id, 'cancelled')
  assert.equal(f.graph('A').planner!.status, 'pending')
  assert.equal(f.graph('A').planner!.nextWorker, 'w2')

  const plan = scoped.claim(f.p.id, 'plan', { ...worker, name: 'w2' })
  const step = scoped.addStep(f.p.id, { role: 'soldier', taskKey: 'A', description: 'work', sourceIds: [g.originId], goalId: g.goalId })
  const pausedRun = f.run(step)
  f.store.finishRun(pausedRun.id, 'paused')
  await benchmarkInstance(f.store, f.config, f.p.id, 'A', 'start')

  f.legion.park(f.p.id, 'A', '长时间无进展', '轮到时恢复', ['no_unstarted_tasks'])
  assert.equal(f.store.run(pausedRun.id).status, 'cancelled', 'paused run without pendingTools settles on park')
  f.store.finishRun(plan.id, 'cancelled', null, 'Project or Step stopped')
  assert.equal(f.graph('A').planner!.status, 'parked', 'reassigned General must not resurrect to pending on park')
  assert.equal(f.graph('A').planner!.nextWorker, 'w2', 'reassigned route is kept for later reactivation')

  await releaseParkedInstance(f.store, f.config, f.p.id, 'A')
  assert.equal(f.data('A').releasePending, undefined)
  assert.ok(!f.store.project(f.p.id).benchmarkHosts?.A)
  f.legion.reactivate(f.p.id, 'A', 'resume')
  assert.equal(f.graph('A').planner!.status, 'pending')
  assert.equal(f.steps('A')[0].status, 'cancelled', 'stale parked Step is cancelled when General container restarts fresh')

  // A paused run with unconfirmed pendingTools becomes unknown and blocks instance close.
  const step2 = scoped.addStep(f.p.id, { role: 'soldier', taskKey: 'A', description: 'fresh work', sourceIds: [g.originId], goalId: g.goalId })
  const run2 = f.run(step2)
  f.store.toolStarted(run2.id, 'call-1', { name: 'bash' }, false)
  f.store.finishRun(run2.id, 'paused')
  await benchmarkInstance(f.store, f.config, f.p.id, 'A', 'start')
  f.legion.park(f.p.id, 'A', 'blocked', 'later')
  assert.equal(f.store.run(run2.id).status, 'unknown')
  await releaseParkedInstance(f.store, f.config, f.p.id, 'A')
  assert.equal(f.data('A').releasePending, true, 'unknown paused run still blocks instance close')
})

test('park flags releasePending when a CLI execute run started after last platform observation', async t => {
  const f = fixture(t)
  f.platform({ tasks: { A: { flags: ['a'], got: [] }, B: { flags: ['b'], got: [] } } })
  await registerBenchmarkPlatform(f.store, f.config, f.p.id, { script: 'platform.py', instances: true })
  f.dispatch()
  const run = f.run(f.steps('A')[0])
  // Simulate a CLI start after the last list poll (platformInstance still says stopped locally).
  f.store.db.prepare("UPDATE legion_tasks SET data=json_set(data,'$.platformObservedAt',?) WHERE project_id=? AND task_key='A'")
    .run(new Date(Date.parse(run.startedAt) - 5_000).toISOString(), f.p.id)
  f.legion.park(f.p.id, 'A', 'blocked', 'later')
  assert.equal(f.data('A').releasePending, true, 'stale stopped observation still schedules release check')

  // Task with a freshly observed stopped status after no execute run frees slot immediately.
  const gb = f.graph('B')
  f.store.addPlanner(f.p.id, gb.id, { description: 'plan B', sourceIds: [gb.originId] })
  f.legion.park(f.p.id, 'B', 'blocked', 'later')
  assert.equal(f.data('B').releasePending, undefined)
})

test('idle sleeping General with zero live Steps wakes via watchdog and auto-parks instead of deadlocking a slot', async t => {
  const { Scheduler } = await import('../src/scheduler.ts')
  let clock = Date.now()
  t.mock.timers.enable({ apis: ['Date'], now: clock })
  const advance = (minutes: number) => t.mock.timers.setTime(clock += minutes * 60_000)
  const f = fixture(t)
  setBenchmarkTasks(f.store, f.p.id, [
    { taskKey: 'A', title: 'A', description: 'd', flagCount: 2, difficulty: 'easy' },
    { taskKey: 'B', title: 'B', description: 'd', flagCount: 2, difficulty: 'hard' },
  ], true)
  f.dispatch()
  const ga = f.graph('A'), scopedA = f.store.forGraph(f.p.id, ga.id)
  const stepA = scopedA.addStep(f.p.id, { role: 'soldier', taskKey: 'A', description: 'try A', sourceIds: [ga.originId], goalId: ga.goalId })
  const rStep = f.run(stepA)
  f.store.finishRun(rStep.id, 'failed', '409')
  const rPlan = scopedA.claim(f.p.id, 'plan', worker)
  const { cursor: latestCursor } = f.store.plannerEvents(f.graph('A').planner!)
  f.store.completePlanning(rPlan.id, latestCursor, 'waiting')
  f.store.finishRun(rPlan.id, 'succeeded')
  assert.equal(f.store.plannerWakeAt(f.graph('A').planner!), Infinity)

  const scheduler = new Scheduler(f.store, f.config, async () => {})
  t.after(() => scheduler.close())
  advance(11)
  scheduler.start()
  scheduler.watchdog()
  assert(Number.isFinite(f.store.plannerWakeAt(f.graph('A').planner!)), 'watchdog emits planner.stalled for an idle General with no live Steps')
  await scheduler.close()

  // If the General remains idle past park threshold, tactics auto-parks it and frees the slot for B.
  advance(35)
  assert.equal(f.legion.tactics(f.p.id).find(x => x.taskKey === 'A')!.recommendation, 'park')
  f.dispatch()
  assert.equal(f.graph('A').planner!.status, 'parked')
  assert.equal(f.graph('B').planner?.status, 'pending')
})

test('multiple tasks parked on other_tasks_terminal drain in turn order without mutual deadlock', t => {
  let clock = Date.now()
  t.mock.timers.enable({ apis: ['Date'], now: clock })
  const f = fixture(t)
  setBenchmarkTasks(f.store, f.p.id, ['B1', 'B3', 'OTHER'].map(k => ({ taskKey: k, title: k, description: 'd', flagCount: 2 })), true)
  for (const k of ['B1', 'B3']) f.store.addPlanner(f.p.id, f.graph(k).id, { description: 'plan ' + k, sourceIds: [f.graph(k).originId] })
  f.legion.park(f.p.id, 'B1', 'wait', 'later', ['other_tasks_terminal'])
  t.mock.timers.setTime(clock += 1000)
  f.legion.park(f.p.id, 'B3', 'wait', 'later', ['other_tasks_terminal'])

  assert.deepEqual(f.legion.boardSummary().lines.filter(l => l.includes('wake:yes')), [], 'both wait while OTHER is open')
  f.store.updateGoal(f.p.id, f.graph('OTHER').goalId, { status: 'cancelled' })
  assert.deepEqual(f.legion.boardSummary().lines.filter(l => l.includes('wake:yes')).map(l => l.split(' ')[0]), ['B1'], 'oldest peer wakes first')

  f.legion.reactivate(f.p.id, 'B1', 'turn')
  assert.deepEqual(f.legion.boardSummary().lines.filter(l => l.includes('wake:yes')), [], 'B3 waits while B1 runs')
  f.store.updateGoal(f.p.id, f.graph('B1').goalId, { status: 'cancelled' })
  assert.deepEqual(f.legion.boardSummary().lines.filter(l => l.includes('wake:yes')).map(l => l.split(' ')[0]), ['B3'], 'B3 wakes once B1 ends')
})

test('legion_roster puts active runs first, legion_read_changes supports latest/jump, and cancel clears park + planner', async t => {
  const f = fixture(t)
  setBenchmarkTasks(f.store, f.p.id, ['A', 'B'].map(k => ({ taskKey: k, title: k, description: 'd', flagCount: 2 })), true)
  const ga = f.graph('A'), gb = f.graph('B')
  const sa = f.store.forGraph(f.p.id, ga.id).addStep(f.p.id, { role: 'soldier', taskKey: 'A', description: 'old', sourceIds: [ga.originId], goalId: ga.goalId })
  const sb = f.store.forGraph(f.p.id, gb.id).addStep(f.p.id, { role: 'soldier', taskKey: 'B', description: 'live', sourceIds: [gb.originId], goalId: gb.goalId })
  const doneRun = f.run(sa); f.store.finishRun(doneRun.id, 'succeeded')
  const liveRun = f.run(sb)

  f.legion.claimCommand()
  const tools = legionTools(f.store, 'commander', f.p.id, null, () => {}, f.config)
  const roster = tools.find(tool => tool.name === 'legion_roster')!
  const all = (await roster.execute('', {})).details as any[]
  assert.equal(all[0].runId, liveRun.id, 'active runs appear before historical finished runs')
  const filtered = (await roster.execute('', { taskKey: 'B', activeOnly: true })).details as any[]
  assert.deepEqual(filtered.map(w => w.runId), [liveRun.id])

  const changes = tools.find(tool => tool.name === 'legion_read_changes')!
  const latest = (await changes.execute('', { latest: true, limit: 2 })).details as any
  assert.equal(latest.events.length, 2)
  assert.equal(latest.cursor, latest.latestCursor)
  assert.equal(latest.hasMore, false)

  // Cancelling a parked task via legion_adjust accepts reason, cancels its planner, and clears stale park metadata.
  f.store.addPlanner(f.p.id, ga.id, { description: 'plan A', sourceIds: [ga.originId] })
  f.legion.park(f.p.id, 'A', 'stuck', 'later')
  const adjust = tools.find(tool => tool.name === 'legion_adjust')!
  await adjust.execute('', { taskKey: 'A', cancel: true, reason: 'explicitly abandoned' })
  assert.equal(f.goal('A').status, 'cancelled')
  assert.equal(f.graph('A').planner!.status, 'cancelled')
  assert.equal(f.data('A').park, undefined)
})

test('Scheduler holds benchmark slot while releasePending or finishPending closes, and reactivate clears stale park metadata', async t => {
  const { Scheduler } = await import('../src/scheduler.ts')
  const f = fixture(t)
  setBenchmarkTasks(f.store, f.p.id, ['A', 'B'].map(k => ({ taskKey: k, title: k, description: 'd', flagCount: 1 })), true)
  const ga = f.graph('A'), gb = f.graph('B')
  f.store.forGraph(f.p.id, ga.id).addStep(f.p.id, { role: 'soldier', taskKey: 'A', description: 'a', sourceIds: [ga.originId], goalId: ga.goalId })
  const sb = f.store.forGraph(f.p.id, gb.id).addStep(f.p.id, { role: 'soldier', taskKey: 'B', description: 'b', sourceIds: [gb.originId], goalId: gb.goalId })
  // Park A with a live instance so releasePending stays true, then reactivate A after close clears it.
  f.store.db.prepare("UPDATE legion_tasks SET data=json_set(data,'$.platformInstance',json('{\"status\":\"available\",\"hosts\":[\"10.0.0.1:80\"]}')) WHERE project_id=? AND task_key='A'").run(f.p.id)
  f.legion.park(f.p.id, 'A', 'yield', 'later')
  assert.equal(f.data('A').releasePending, true)
  assert.equal(f.data('A').parkCount, 1)

  const started: string[] = []
  const scheduler = new Scheduler(f.store, {
    workers: [{ name: 'fixture', backend: 'mock', enabled: true, roles: ['soldier'], maxRunning: 2, priority: 0 }],
    maxProjectWorkers: 2, maxRunningProjects: 1, maxBenchmarkTasks: 1, workspaceRoot: '/unused',
  } as any, async ({ run }) => {
    started.push(run.stepId!)
  })
  const settle = async () => { for (let i = 0; i < 12; i++) await new Promise(r => setImmediate(r)) }
  try {
    scheduler.start(); await settle()
    assert.deepEqual(started, [], 'B must wait while A has releasePending=true')
    // Clearing releasePending and emitting change immediately lets B start.
    f.store.db.prepare("UPDATE legion_tasks SET data=json_remove(data,'$.releasePending') WHERE project_id=? AND task_key='A'").run(f.p.id)
    f.store.changes.emit('change', f.p.id)
    await settle()
    assert.deepEqual(started, [sb.id])
    // Reactivating A removes stale $.park while preserving $.parkCount.
    f.legion.reactivate(f.p.id, 'A', 'resume')
    assert.equal(f.data('A').park, undefined)
    assert.equal(f.data('A').parkCount, 1)
    assert.ok(f.data('A').resumedAt)
  } finally {
    await scheduler.close()
  }
})

test('submitBenchmarkFlag never hard-blocks a stopped instance: it submits, advises start only on rejection', async t => {
  const f = fixture(t)
  f.platform({ tasks: { A: { flags: ['FLAG{ok}'], got: [], instance: 'stopped' } } })
  await registerBenchmarkPlatform(f.store, f.config, f.p.id, { script: 'platform.py', instances: true })
  f.store.db.prepare("UPDATE legion_tasks SET data=json_set(data,'$.platformInstance',json('{\"status\":\"stopped\",\"hosts\":[]}')) WHERE project_id=? AND task_key='A'").run(f.p.id)
  // A wrong flag while stopped: the submit still goes through (no 409) and carries an advisory to start the instance.
  const rejected = await submitBenchmarkFlag(f.store, f.config, f.p.id, 'A', 'FLAG{nope}')
  assert.equal(rejected.correct, false)
  assert.match(rejected.instanceHint, /未运行/)
  // The correct flag is not pre-blocked by instance state: it submits and is accepted, no advisory.
  const accepted = await submitBenchmarkFlag(f.store, f.config, f.p.id, 'A', 'FLAG{ok}')
  assert.equal(accepted.correct, true)
  assert.equal(accepted.instanceHint, undefined)
})

test('reactivate schedules a fresh container start so a resumed Worker needs no manual start', async t => {
  const f = fixture(t)
  f.platform({ tasks: { A: { flags: ['a'], got: [], instance: 'running' }, B: { flags: ['b'], got: [] } } })
  await registerBenchmarkPlatform(f.store, f.config, f.p.id, { script: 'platform.py', instances: true })
  f.legion.dispatchBenchmark(f.p.id, f.config)
  f.legion.park(f.p.id, 'A', 'stalled', 'later', ['no_unstarted_tasks'])
  await releaseParkedInstance(f.store, f.config, f.p.id, 'A')
  assert.equal(f.data('A').platformInstance.status, 'stopped', 'park released the container')
  f.legion.reactivate(f.p.id, 'A', 'resume')
  assert.equal(f.data('A').startPending, true, 'a released container is scheduled for restart')
  assert.deepEqual(pendingStarts(f.store, f.p.id), ['A'])
  await startReactivatedInstance(f.store, f.config, f.p.id, 'A')
  assert.equal(f.data('A').startPending, undefined, 'the start cleared the pending flag')
  assert.ok((f.store.project(f.p.id).benchmarkHosts?.['A']?.length ?? 0) > 0, 'authorized target restored without a manual start')
})

test('a quick resume that kept its container does not reschedule a start', async t => {
  const f = fixture(t)
  f.platform({ tasks: { A: { flags: ['a'], got: [], instance: 'running' }, B: { flags: ['b'], got: [] } } })
  await registerBenchmarkPlatform(f.store, f.config, f.p.id, { script: 'platform.py', instances: true })
  f.legion.dispatchBenchmark(f.p.id, f.config)
  f.legion.park(f.p.id, 'A', 'stalled', 'later', ['no_unstarted_tasks'])
  // Reactivate before the release runs: the container is still available, so no restart is scheduled.
  f.legion.reactivate(f.p.id, 'A', 'resume')
  assert.equal(f.data('A').startPending, undefined)
})

test('Scheduler holds a reactivated task until its container start clears startPending', async t => {
  const { Scheduler } = await import('../src/scheduler.ts')
  const f = fixture(t)
  f.platform({ tasks: { A: { flags: ['a'], got: [], instance: 'running' }, B: { flags: ['b'], got: [] } } })
  await registerBenchmarkPlatform(f.store, f.config, f.p.id, { script: 'platform.py', instances: true })
  const ga = f.graph('A'), gb = f.graph('B')
  const sa = f.store.forGraph(f.p.id, ga.id).addStep(f.p.id, { role: 'soldier', taskKey: 'A', description: 'a', sourceIds: [ga.originId], goalId: ga.goalId })
  f.store.forGraph(f.p.id, gb.id).addStep(f.p.id, { role: 'soldier', taskKey: 'B', description: 'b', sourceIds: [gb.originId], goalId: gb.goalId })
  f.legion.park(f.p.id, 'A', 'yield', 'later')
  await releaseParkedInstance(f.store, f.config, f.p.id, 'A')
  f.legion.reactivate(f.p.id, 'A', 'resume')
  assert.equal(f.data('A').startPending, true)
  const started: string[] = []
  const scheduler = new Scheduler(f.store, {
    workers: [{ name: 'fixture', backend: 'mock', enabled: true, roles: ['soldier'], maxRunning: 2, priority: 0 }],
    maxProjectWorkers: 2, maxRunningProjects: 1, maxBenchmarkTasks: 1, workspaceRoot: '/unused',
  } as any, async ({ run }) => { started.push(run.stepId!) })
  const settle = async () => { for (let i = 0; i < 12; i++) await new Promise(r => setImmediate(r)) }
  try {
    scheduler.start(); await settle()
    assert.deepEqual(started, [], 'A holds its slot but is not launched while its container start is pending; B waits behind it')
    f.store.db.prepare("UPDATE legion_tasks SET data=json_remove(data,'$.startPending') WHERE project_id=? AND task_key='A'").run(f.p.id)
    f.store.changes.emit('change', f.p.id)
    await settle()
    assert.equal(started[0], sa.id, 'clearing startPending releases A first; the freed slot may then admit B')
  } finally { await scheduler.close() }
})

test('cancelled task with live instance sets releasePending, start syncs platformInstance, startReactivatedInstance reconciles already-running container, and currentTargets reaches launchContext', async t => {
  const f = fixture(t)
  f.platform({ tasks: { A: { flags: ['a'], got: [] }, B: { flags: ['b'], got: [] } } })
  await registerBenchmarkPlatform(f.store, f.config, f.p.id, { script: 'platform.py', instances: true })
  f.dispatch()
  const sa = f.steps('A')[0], ra = f.run(sa)
  await benchmarkInstance(f.store, f.config, f.p.id, 'A', 'start')
  assert.equal(f.data('A').platformInstance.status, 'available', 'start updates persisted platformInstance')
  const ctx = launchContext(f.store, ra.id) as { currentTargets?: string[] }
  assert.deepEqual(ctx.currentTargets, ['10.0.0.9'])

  // Cancelling A while its container is live must hold the slot via releasePending until closed.
  f.store.forGraph(f.p.id, f.graph('A').id).updateGoal(f.p.id, f.graph('A').goalId, { status: 'cancelled' })
  assert.equal(f.data('A').releasePending, true)
  assert.equal(f.legion.questionCapacity(1).activeTasks, 1)
  f.store.finishRun(ra.id, 'cancelled')
  await releaseParkedInstance(f.store, f.config, f.p.id, 'A')
  assert.equal(f.data('A').releasePending, undefined)
  assert.equal(f.legion.questionCapacity(1).activeTasks, 0)

  // If a reactivated start fails after the container is already running remotely, list reconciliation clears startPending instead of deadlocking.
  f.dispatch()
  const sb = f.steps('B')[0], rb = f.run(sb)
  await benchmarkInstance(f.store, f.config, f.p.id, 'B', 'start')
  f.legion.park(f.p.id, 'B', 'stalled', 'later')
  f.store.finishRun(rb.id, 'cancelled')
  await releaseParkedInstance(f.store, f.config, f.p.id, 'B')
  f.legion.reactivate(f.p.id, 'B', 'resume')
  assert.equal(f.data('B').startPending, true)
  // Simulate remote container already running while `start` returns an invalid_state error.
  f.platform({ tasks: { A: { flags: ['a'], got: [] }, B: { flags: ['b'], got: [], instance: 'running' } } })
  writeFileSync(path.join(f.workspace, 'platform.py'), SCRIPT
    .replace("'container_status':task.get('instance','stopped')}", "'container_status':task.get('instance','stopped'),'container_addr':['10.0.0.9:80'] if task.get('instance')=='running' else []}")
    .replace("elif cmd=='start':", "elif cmd=='start':\n  print(json.dumps({'ok':False,'error':'invalid_state','message':'already running'})); sys.exit(5)\nelif False:"))
  await startReactivatedInstance(f.store, f.config, f.p.id, 'B')
  assert.equal(f.data('B').startPending, undefined, 'reconciliation cleared startPending')
  assert.deepEqual(f.store.project(f.p.id).benchmarkHosts?.['B'], ['10.0.0.9'])
})

test('parking a task with an unknown execution releases its slot once the execution is confirmed stopped, even without a container', async t => {
  const f = fixture(t)
  f.platform({ tasks: { A: { flags: ['a'], got: [] }, B: { flags: ['b'], got: [] } } })
  await registerBenchmarkPlatform(f.store, f.config, f.p.id, { script: 'platform.py', instances: true })
  f.dispatch()
  const run = f.run(f.steps('A')[0])
  f.store.toolStarted(run.id, 'call', { name: 'bash' }); f.store.finishRun(run.id, 'unknown', 'unconfirmed tool result')
  f.store.db.prepare("UPDATE legion_tasks SET data=json_set(data,'$.platformObservedAt','2999-01-01T00:00:00Z')").run()
  f.legion.park(f.p.id, 'A', 'unknown execution', 'later')
  await releaseParkedInstance(f.store, f.config, f.p.id, 'A')
  assert.deepEqual(pendingReleases(f.store, f.p.id), ['A'], 'an unsettled execution keeps the release pending')
  f.store.resolveUnknown(run.id, 'native session confirmed stopped')
  await releaseParkedInstance(f.store, f.config, f.p.id, 'A')
  assert.equal(f.legion.questionCapacity(1).activeTasks, 0)
  f.dispatch()
  assert.equal(f.steps('B').length, 1)
})

test('an idle question gives its live container back before another question takes the slot, and keeps it when nothing else waits', async t => {
  const f = fixture(t)
  f.platform({ tasks: { A: { flags: ['a'], got: [] }, B: { flags: ['b'], got: [] } } })
  await registerBenchmarkPlatform(f.store, f.config, f.p.id, { script: 'platform.py', instances: true })
  f.dispatch()
  const run = f.run(f.steps('A')[0])
  await benchmarkInstance(f.store, f.config, f.p.id, 'A', 'start')
  f.store.finishRun(run.id, 'failed', 'ended without a Flag')

  f.dispatch()
  assert.equal(f.steps('B').length, 0, 'B must not start while the container of A still fills the only platform slot')
  assert.deepEqual(pendingReleases(f.store, f.p.id), ['A'])
  assert.equal(f.legion.questionCapacity(1).activeTasks, 1)
  await releaseParkedInstance(f.store, f.config, f.p.id, 'A')
  assert.equal(f.data('A').platformInstance.status, 'stopped')
  f.dispatch(); f.dispatch()
  assert.equal(f.steps('B').length, 1)
  assert.deepEqual(pendingReleases(f.store, f.p.id), [], 'a released question is not released again')

  // With no other question waiting, the retry reuses the running container.
  const rb = f.run(f.steps('B')[0])
  await benchmarkInstance(f.store, f.config, f.p.id, 'B', 'start')
  f.store.updateGoal(f.p.id, f.graph('A').goalId, { status: 'cancelled' })
  await releaseParkedInstance(f.store, f.config, f.p.id, 'A')
  f.store.finishRun(rb.id, 'failed', 'ended without a Flag')
  f.store.db.prepare("UPDATE nodes SET data=json_set(data,'$.endedAt','2000-01-01T00:00:00Z') WHERE task_key='B' AND kind='step'").run()
  f.dispatch()
  assert.equal(f.steps('B').length, 2)
  assert.deepEqual(pendingReleases(f.store, f.p.id), [])
})
