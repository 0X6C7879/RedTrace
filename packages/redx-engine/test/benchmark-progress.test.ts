import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Store } from '../src/store.ts'
import { LegionStore } from '../src/legion-store.ts'
import { legionTools } from '../src/legion-tools.ts'
import { launchContext } from '../src/runner.ts'
import type { EngineConfig, Fact, Goal, Step } from '../src/types.ts'

const worker = { name: 'fixture', backend: 'mock' as const }

function fixture(t: any, origin = 'local fixture') {
  const root = mkdtempSync(path.join(tmpdir(), 'benchmark-progress-')), store = new Store(':memory:')
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }) })
  const p = store.createProject({ mode: 'benchmark', title: 'fixture', origin, goal: 'verify' }).project
  const legion = new LegionStore(store, p.id), graph = store.createGraph(p.id, { taskKey: 'T', title: 'T', origin: 'local', goal: 'verify' })
  const scoped = store.forGraph(p.id, graph.id), config = { workspaceRoot: path.join(root, 'workspaces'), workers: [] } as unknown as EngineConfig
  const step = (input: Partial<Parameters<Store['addStep']>[1]> = {}) => scoped.addStep(p.id, { role: 'soldier', taskKey: 'T', description: 'work', sourceIds: [graph.originId], ...input })
  const fact = (runId: string, title = 'confirmed') => {
    store.audit({ id: runId, project_id: p.id, graph_id: graph.id }, [{ kind: 'tool.completed', call_id: 'proof-' + runId, content: 'local output' }])
    return scoped.addFact(p.id, title, { runId, evidence: [{ description: 'local output', runId, toolCallId: 'proof-' + runId }] })
  }
  const finishStep = () => { const s = step(), run = store.claim(p.id, 'execute', worker, s.id), f = fact(run.id); store.finishRun(run.id, 'succeeded'); return { step: s, fact: f } }
  const tools = (runId: string, finish = () => {}) => legionTools(scoped, runId, p.id, null, finish, config)
  return { root, store, p, legion, graph, scoped, config, step, fact, finishStep, tools }
}

test('platform verdicts are recorded on submission and gate root acceptance until every Flag scores', async t => {
  const f = fixture(t, 'TSecBench local fixture'), script = path.join(f.root, 'skills/tsecbench-api/scripts/tsecbench.py')
  mkdirSync(path.dirname(script), { recursive: true })
  // Fake platform: two Flags, "a" and "-b"; "lost" scores but its first reply is dropped.
  writeFileSync(script, `import json,sys
from pathlib import Path
db=Path(__file__).with_suffix('.json'); got=json.loads(db.read_text()) if db.exists() else []
cmd=sys.argv[1]
if cmd=='list':
  print(json.dumps({'challenges':[{'unique_code':'T','flag_count':2,'correct_flag_count':len(got),'is_completed':len(got)==2,'container_status':'stopped'}]}))
else:
  assert cmd=='submit' and sys.argv[2]=='T' and sys.argv[3].startswith('--flag='), sys.argv
  flag=sys.argv[3][7:]
  if flag in got: print(json.dumps({'ok':True,'duplicate':True})); sys.exit()
  ok=flag in ('a','-b')
  if ok: got.append(flag); db.write_text(json.dumps(got))
  if ok and flag=='-b': print(json.dumps({'ok':False,'message':'connection lost'}),file=sys.stderr); sys.exit(7)
  print(json.dumps({'ok':True,'submit':{'correct':ok,'correct_flag_count':len(got),'total_flag_count':2}}))
`)
  f.store.addPlanner(f.p.id, f.graph.id, { description: 'plan', sourceIds: [f.graph.originId] })
  const plan = f.scoped.claim(f.p.id, 'plan', worker), exec = f.store.claim(f.p.id, 'execute', worker, f.step().id), proof = f.fact(exec.id)
  assert(!f.tools(plan.id).some(tool => tool.name === 'submit_flag'), 'General cannot operate the platform')
  const submit = f.tools(exec.id).find(tool => tool.name === 'submit_flag')!
  f.store.completePlanning(plan.id, f.store.plannerEvents(f.store.projectGraph(f.p.id, f.graph.id).planner!).cursor, 'wait'); f.store.finishRun(plan.id, 'succeeded')
  const wakeAt = () => f.store.plannerWakeAt(f.store.projectGraph(f.p.id, f.graph.id).planner!)
  const progress = () => (launchContext(f.scoped, plan.id) as any).platformProgress

  await submit.execute('wrong', { flag: 'nope' })
  assert.equal(wakeAt(), Infinity, 'a rejected Flag does not wake the Planner')
  await submit.execute('first', { flag: 'a' })
  assert.match(progress(), /^1\/2/); assert(Number.isFinite(wakeAt()), 'an accepted Flag wakes the Planner')

  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 1000 })
  const round = f.scoped.claim(f.p.id, 'plan', worker); t.mock.timers.reset()
  let finished = false
  const accept = f.tools(round.id, () => { finished = true }).find(tool => tool.name === 'legion_update_goal')!
  const args = { id: f.graph.goalId, status: 'achieved', evidenceIds: [proof.id] }
  await assert.rejects(accept.execute('early', args), /1\/2 flags/)
  assert.equal(finished, false); assert.equal(f.scoped.node<Goal>(f.p.id, f.graph.goalId, 'goal').status, 'open')
  assert.equal(f.store.run(exec.id).status, 'running')

  // The reply is lost: the listing settles it in the same call, with no blind resubmit.
  const last = await submit.execute('lost', { flag: '-b' })
  assert.equal((last.details as any).completed, true); assert.equal(last.terminate, true)
  assert.match(progress(), /^2\/2/)
  assert.equal(f.scoped.node<Step>(f.p.id, f.store.run(exec.id).stepId!, 'step').status, 'done', 'the submitting Step is settled, never aborted')
  const { finishBenchmarkTask } = await import('../src/benchmark.ts'), settings = { workspaceRoot: path.join(f.root, 'workspaces') } as any
  f.store.finishRun(exec.id, 'succeeded'); f.store.finishRun(round.id, 'cancelled')
  await finishBenchmarkTask(f.store, settings, f.p.id, 'T')
  const goal = f.scoped.node<Goal>(f.p.id, f.graph.goalId, 'goal')
  assert.equal(f.store.run(exec.id).status, 'succeeded'); assert.equal(goal.status, 'achieved')
  assert.equal(f.scoped.node<Fact>(f.p.id, goal.evidenceIds[0], 'fact').creator, 'platform')
})

test('superseding a Fact stops queued dependents, reopens proven stages and leaves audit and running work intact', async t => {
  const f = fixture(t); f.store.addPlanner(f.p.id, f.graph.id, { description: 'plan', sourceIds: [f.graph.originId] })
  const plan = f.scoped.claim(f.p.id, 'plan', worker)
  const { step: producer, fact: wrong } = f.finishStep(), { fact: other } = f.finishStep()
  const stage = f.scoped.addGoal(f.p.id, 'stage'); f.scoped.updateGoal(f.p.id, stage.id, { status: 'achieved', evidenceIds: [wrong.id, other.id] })
  const running = f.step({ sourceIds: [wrong.id] }), run = f.store.claim(f.p.id, 'execute', worker, running.id)
  const queued = f.step({ sourceIds: [wrong.id] }), dependent = f.step({ dependsOn: [producer.id] }), unrelated = f.step({ sourceIds: [other.id] })
  f.store.saveColdDigest(f.p.id, f.graph.id, { memberIds: [producer.id], signature: 's', summary: 'states the wrong conclusion' })
  const supersede = f.tools(plan.id).find(tool => tool.name === 'legion_supersede_fact')!
  const result = (await supersede.execute('x', { factId: wrong.id, reason: 'sample covered one input only' })).details as any
  assert.deepEqual(result, { factId: wrong.id, supersededFindingIds: [], weakenedFindingIds: [], cancelledStepIds: [queued.id, dependent.id], reopenedGoalIds: [stage.id], runningStepIds: [running.id] })
  assert.equal(f.scoped.node<Step>(f.p.id, unrelated.id, 'step').status, 'pending')
  assert.deepEqual(f.scoped.node<Goal>(f.p.id, stage.id, 'goal').evidenceIds, [other.id])
  assert.equal(f.scoped.node<Fact>(f.p.id, wrong.id, 'fact').superseded!.reason, 'sample covered one input only')
  assert(!f.scoped.nodes(f.p.id, ['fact'], { context: true }).some(node => node.id === wrong.id), 'a running citation does not keep it in planning context')
  assert.equal(f.store.coldDigests(f.p.id, f.graph.id).length, 0)
  assert.throws(() => f.step({ sourceIds: [wrong.id] }), /confirmed Fact/)
  assert.throws(() => f.scoped.updateStep(f.p.id, queued.id, { status: 'pending' }), /confirmed Fact/)
  assert.throws(() => f.scoped.updateStep(f.p.id, dependent.id, { status: 'pending' }), /no remaining valid Fact/)
  await assert.rejects(supersede.execute('again', { factId: wrong.id, reason: 'again' }), /already superseded/)
  await assert.rejects(supersede.execute('scope', { factId: f.graph.originId, reason: 'no' }), /Scope/)
  // An execution already under way must survive a pause and resume without breaking dispatch.
  f.store.finishRun(run.id, 'paused')
  assert.equal(f.store.claim(f.p.id, 'execute', worker, running.id).id, run.id)
})

test('six finished Steps without progress ask one planning round to audit its premises', t => {
  const f = fixture(t); f.store.addPlanner(f.p.id, f.graph.id, { description: 'plan', sourceIds: [f.graph.originId] })
  let clock = Date.now()
  t.mock.timers.enable({ apis: ['Date'], now: clock })
  const tick = () => t.mock.timers.setTime(clock += 1000)
  const work = (n: number) => { for (let i = 0; i < n; i++) { tick(); f.finishStep() } tick() }
  const round = () => {
    const run = f.scoped.claim(f.p.id, 'plan', worker), context = launchContext(f.scoped, run.id) as any
    f.store.completePlanning(run.id, context.plannerRound.triggers.cursor, 'next'); f.store.finishRun(run.id, 'succeeded')
    return context.plannerRound.challenge
  }
  assert.equal(round(), undefined)
  work(5); assert.equal(round(), undefined)
  work(1); const challenge = round(); assert.equal(challenge.completedSteps, 6); assert.match(challenge.instruction, /supersede/)
  work(1); assert.equal(round(), undefined, 'one audit per six Steps')
  const stage = f.scoped.addGoal(f.p.id, 'stage'), { fact } = f.finishStep()
  work(4); f.scoped.updateGoal(f.p.id, stage.id, { status: 'achieved', evidenceIds: [fact.id] })
  work(1); assert.equal(round(), undefined, 'an accepted stage restarts the count')
})

test('parked tasks take turns once nothing is unstarted, and a resumed task gets a fresh time box', async t => {
  const store = new Store(':memory:'); t.after(() => store.close())
  let clock = Date.now()
  t.mock.timers.enable({ apis: ['Date'], now: clock })
  const minutes = (n: number) => t.mock.timers.setTime(clock += n * 60_000)
  const p = store.createProject({ mode: 'benchmark', title: 'rotation', origin: 'local', goal: 'verify' }).project, legion = new LegionStore(store, p.id)
  const graphs = ['A', 'B', 'C'].map(taskKey => store.createGraph(p.id, { taskKey, title: taskKey, origin: 'local', goal: 'verify' })), [a, b, c] = graphs
  legion.claimCommand()
  const commander = legionTools(store, 'commander', p.id, null, () => {}), call = (name: string, args: object) => commander.find(tool => tool.name === name)!.execute(name, args)
  const start = (graph: typeof a) => {
    const step = store.forGraph(p.id, graph.id).addStep(p.id, { role: 'soldier', taskKey: graph.taskKey!, description: 'work', sourceIds: [graph.originId] })
    return [store.forGraph(p.id, graph.id).claim(p.id, 'plan', worker), store.claim(p.id, 'execute', worker, step.id)]
  }
  const stop = (runs: { id: string }[]) => runs.forEach(run => store.finishRun(run.id, 'cancelled'))
  const rec = (key: string) => legion.tactics(p.id).find(task => task.taskKey === key)!
  const awake = () => legion.boardSummary().lines.filter(line => line.includes('wake:yes')).map(line => line[0])
  const park = (key: string) => call('legion_park', { taskKey: key, reason: 'stuck', resumeCondition: 'later' })
  for (const graph of [a, b]) store.addPlanner(p.id, graph.id, { description: 'plan', sourceIds: [graph.originId] })

  const first = start(a); minutes(46)
  assert.equal(rec('A').recommendation, 'park'); await park('A'); stop(first)
  const second = start(b); minutes(46); await park('B'); stop(second)
  assert.deepEqual(awake(), [], 'C is still unstarted')
  store.addPlanner(p.id, c.id, { description: 'plan', sourceIds: [c.originId] }); store.forGraph(p.id, c.id).claim(p.id, 'plan', worker)
  assert.deepEqual(awake(), ['A'], 'the longest-parked task goes first')

  await call('legion_reactivate', { taskKey: 'A', reason: 'turn' })
  assert.deepEqual(awake(), ['B'])
  const steps = store.nodes<Step>(p.id, ['step'], { statuses: ['pending'] }).filter(step => step.graphId === a.id)
  store.forGraph(p.id, a.id).claim(p.id, 'plan', worker); store.claim(p.id, 'execute', worker, steps[0].id)
  minutes(4); assert.equal(rec('A').recommendation, 'working'); assert.equal(Math.round(rec('A').stalledMinutes), 4, 'stagnation before the Park is not carried over')
  minutes(30); assert.equal(rec('A').recommendation, 'park', 'B can take the slot')
  await call('legion_reactivate', { taskKey: 'B', reason: 'turn' })
  store.forGraph(p.id, b.id).claim(p.id, 'plan', worker)
  assert.equal(rec('A').recommendation, 'working', 'every open task is already running')
})

test('Standard Planner supersedes a Fact and retires only Findings left without support', async t => {
  const store = new Store(':memory:'); t.after(() => store.close())
  const p = store.createProject({ mode: 'standard', title: 'fixture', origin: 'local', goal: 'verify' }).project, graph = store.projectGraphs(p.id)[0], scoped = store.forGraph(p.id, graph.id)
  const run = scoped.claim(p.id, 'plan', worker), wrong = scoped.addFact(p.id, 'wrong'), other = scoped.addFact(p.id, 'other')
  const finding = (factIds: string[]) => scoped.addFinding(p.id, { title: 'f', description: 'd', type: 'fixture', severity: 'low', factIds })
  const lost = finding([wrong.id]), partial = finding([wrong.id, other.id])
  const report = store.requestFindingReport(p.id, lost.id, true), stage = scoped.addGoal(p.id, 'stage')
  scoped.updateGoal(p.id, stage.id, { status: 'achieved', evidenceIds: [partial.id, other.id] })
  const tool = legionTools(scoped, run.id, p.id, null, () => {}).find(tool => tool.name === 'legion_supersede_fact')!
  assert.deepEqual((await tool.execute('x', { factId: wrong.id, reason: 'refuted' })).details, { factId: wrong.id, supersededFindingIds: [lost.id], weakenedFindingIds: [partial.id], cancelledStepIds: [report.id], reopenedGoalIds: [stage.id], runningStepIds: [] })
  assert.deepEqual(scoped.node<Goal>(p.id, stage.id, 'goal').evidenceIds, [other.id])
  assert.throws(() => store.requestFindingReport(p.id, lost.id), /superseded/)
  assert.deepEqual(scoped.nodes(p.id, ['finding'], { context: true }).map(node => node.id), [partial.id])
})

test('idle questions are offered untouched first, then easier, closer to solved and higher scored', t => {
  const store = new Store(':memory:'); t.after(() => store.close())
  const p = store.createProject({ mode: 'benchmark', title: 'order', origin: 'local', goal: 'verify' }).project, legion = new LegionStore(store, p.id)
  const add = (taskKey: string, difficulty: string | null, total_score: number, correct_flag_count = 0, flag_count = 4) => {
    const graph = store.createGraph(p.id, { taskKey, title: taskKey, origin: 'local', goal: 'verify' })
    store.db.prepare('INSERT INTO legion_tasks VALUES (?,?,?)').run(p.id, taskKey, JSON.stringify({ platformMetadata: { difficulty, total_score, correct_flag_count, flag_count } }))
    return graph
  }
  const worked = add('a-worked-easy', 'easy', 900)
  add('b-hard', 'hard', 900); add('c-medium', 'medium', 100); add('d-medium-rich', 'medium', 500); add('e-medium-near', 'medium', 100, 3); add('f-easy', 'Easy', 10); add('g-unrated', null, 100)
  const step = store.forGraph(p.id, worked.id).addStep(p.id, { role: 'soldier', taskKey: worked.taskKey!, description: 'work', sourceIds: [worked.originId] })
  store.finishRun(store.claim(p.id, 'execute', worker, step.id).id, 'cancelled')
  const expected = ['f-easy', 'e-medium-near', 'd-medium-rich', 'c-medium', 'g-unrated', 'b-hard', 'a-worked-easy']
  assert.deepEqual(legion.questionCapacity().unassignedTaskKeys, expected)
  assert.deepEqual(legion.boardSummary().lines.map(line => line.split(' ')[0]), expected)
})

test('General cannot queue the same work twice without new evidence; one repeat does not drop the batch', async t => {
  const f = fixture(t); f.store.addPlanner(f.p.id, f.graph.id, { description: 'plan', sourceIds: [f.graph.originId] })
  const plan = f.scoped.claim(f.p.id, 'plan', worker), queue = f.tools(plan.id).find(tool => tool.name === 'legion_step')!
  const origin = [f.graph.originId], goalId = f.graph.goalId, send = async (...steps: object[]) => (await queue.execute('x', { steps: steps.map(step => ({ goalId, ...step })) })).details as any
  await assert.rejects(queue.execute('x', { steps: [{ description: 'no path', sourceIds: origin }] }), /goalId/)
  const [first] = (await send({ description: 'Check the login form', sourceIds: origin, coverage: 'login | weak credentials' })).steps
  const repeated = async (step: object, status: string) => assert.deepEqual(await send(step), { steps: [], duplicates: [{ index: 0, duplicateOf: first.id, status }] })
  await repeated({ description: ' check  the LOGIN form ', sourceIds: ['origin'] }, 'pending')
  await repeated({ description: 'Try default accounts', sourceIds: origin, coverage: 'Login |  weak credentials' }, 'pending')
  const batch = await send({ description: 'Check the login form', sourceIds: origin }, { description: 'Map the API', sourceIds: origin }, { description: 'Map the API', sourceIds: origin })
  assert.deepEqual(batch.steps.map((step: Step) => step.description), ['Map the API'])
  assert.deepEqual(batch.duplicates, [{ index: 0, duplicateOf: first.id, status: 'pending' }, { index: 2, duplicateOf: batch.steps[0].id, status: 'pending' }])
  const count = () => f.scoped.nodeCount(f.p.id, 'step'), before = count()
  await assert.rejects(send({ description: 'valid', sourceIds: origin }, { description: 'broken', sourceIds: ['missing'] }))
  assert.equal(count(), before, 'a failed batch leaves nothing half queued')

  const run = f.store.claim(f.p.id, 'execute', worker, first.id), result = f.fact(run.id); f.store.finishRun(run.id, 'succeeded')
  const again = { description: 'Check the login form', sourceIds: origin, coverage: 'login | weak credentials' }
  await repeated(again, 'done')
  assert.ok((await send({ ...again, sourceIds: [result.id] })).steps[0], 'new evidence reopens the same direction')
  const other = f.finishStep()
  f.scoped.supersedeFact(f.p.id, other.fact.id, { reason: 'refuted' })
  assert.ok((await send({ description: other.step.description, sourceIds: origin })).steps[0], 'work whose result was superseded may be redone')
  f.scoped.updateStep(f.p.id, batch.steps[0].id, { status: 'cancelled' })
  assert.ok((await send({ description: 'Map the API', sourceIds: origin })).steps[0], 'cancelled work may be redone')
})

test('legion_update_step needs only id and op; Run bookkeeping between read and edit is no conflict', async t => {
  const f = fixture(t); f.store.addPlanner(f.p.id, f.graph.id, { description: 'plan', sourceIds: [f.graph.originId] })
  const plan = f.scoped.claim(f.p.id, 'plan', worker), update = f.tools(plan.id).find(tool => tool.name === 'legion_update_step')!
  const edit = async (args: object) => (await update.execute('x', args)).details as Step
  const step = f.scoped.addStep(f.p.id, { description: 'probe', sourceIds: [f.graph.originId], goalId: f.graph.goalId, role: 'soldier', taskKey: f.graph.taskKey! })
  const run = f.store.claim(f.p.id, 'execute', worker, step.id); f.fact(run.id)
  assert.equal((await edit({ id: step.id, op: 'amend', description: 'probe /admin' })).description, 'probe /admin')
  await assert.rejects(edit({ id: step.id, op: 'amend' }), /needs description or sourceIds/)
  f.store.finishRun(run.id, 'failed', 'boom')
  assert.equal((await edit({ id: step.id, op: 'retry' })).status, 'pending')
  const replacement = await edit({ id: step.id, op: 'replace', description: 'probe /api' })
  assert.notEqual(replacement.id, step.id); assert.equal(f.scoped.node<Step>(f.p.id, step.id).replacedBy, replacement.id)
  assert.equal((await edit({ id: replacement.id, op: 'cancel' })).status, 'cancelled')
})
