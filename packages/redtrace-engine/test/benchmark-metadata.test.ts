import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { benchmarkInstance, discoverBenchmarkTasks, recordBenchmarkSubmission } from '../src/benchmark.ts'
import { Configuration } from '../src/config.ts'
import { LegionStore } from '../src/legion-store.ts'
import { Store } from '../src/store.ts'
import type { EngineConfig, Fact } from '../src/types.ts'

test('TSecBench list persists only display metadata and leaves scheduling unchanged on metadata-only refresh', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'redtrace-benchmark-metadata-'))
  const script = path.join(root, 'skills/tsecbench-api/scripts/tsecbench.py')
  mkdirSync(path.dirname(script), { recursive: true })
  writeFileSync(script, 'import pathlib, sys\nassert sys.argv[1:] == ["list"]\nprint(pathlib.Path(__file__).with_suffix(".json").read_text())\n')
  const store = new Store(':memory:')
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }) })
  const p = store.createProject({ mode: 'benchmark', title: 'Fixture', origin: 'TSecBench fixture', goal: 'Verify' }).project
  const legion = new LegionStore(store, p.id)
  const live = { unique_code: 'active', title: 'Active', description: 'Fixture statement', flag_count: 3, correct_flag_count: 0, is_completed: false, difficulty: 'medium', total_score: 90, extra: 'RAW_LIST_FIELD' }
  const completed = { unique_code: 'done', title: 'Done without a Graph', is_completed: true, flag_count: 1, correct_flag_count: 1 }
  const partial = { unique_code: 'partial', correct_flag_count: 0 }
  const refresh = async () => {
    writeFileSync(script.replace(/\.py$/, '.json'), JSON.stringify({ ok: true, challenges: [live, completed, partial] }))
    await discoverBenchmarkTasks(store, { workspaceRoot: path.join(root, 'workspaces') } as EngineConfig, p.id)
  }
  await refresh()
  const view = () => legion.board().projects[0].platform
  assert.deepEqual(view().active, { title: 'Active', flag_count: 3, correct_flag_count: 0, is_completed: false, difficulty: 'medium', total_score: 90, submitted: false, accepted: false })
  assert.deepEqual(view().partial, { title: 'partial', flag_count: null, correct_flag_count: 0, is_completed: null, difficulty: null, total_score: null, submitted: false, accepted: false })
  assert.equal(view().done.is_completed, true)
  const graph = store.projectGraphs(p.id).find(g => g.taskKey === 'active')!
  assert.ok(!store.projectGraphs(p.id).some(g => g.taskKey === 'done'), 'platform-only completion does not create a Graph')
  const completions = () => store.events(p.id).filter(event => event.type === 'task.completed').map(event => event.payload as Record<string, unknown>)
  assert.equal(completions().length, 1)
  assert.deepEqual(completions()[0], { projectId: p.id, graphId: null, taskKey: 'done', accepted: true, observedAt: completions()[0].observedAt })
  assert.match(String(completions()[0].observedAt), /^\d{4}-\d\d-\d\dT[\d:.]+Z$/)
  const origin = store.node<Fact>(p.id, graph.originId, 'fact').description
  assert.match(origin, /Fixture statement/)
  assert.doesNotMatch(origin, /RAW_LIST_FIELD|correct_flag_count/)

  const snapshot = () => {
    const { lines, ...board } = legion.boardSummary()
    return {
      capacity: legion.questionCapacity(2), board,
      graphs: store.projectGraphs(p.id), steps: store.nodes(p.id, ['step']), runs: store.runs(p.id),
    }
  }
  const before = snapshot()
  assert(legion.boardSummary().lines.some(line=>line.startsWith('active pending · 0/3 · wake:no')))
  live.correct_flag_count = 2
  live.difficulty = 'hard'
  await refresh()
  assert.equal(view().active.correct_flag_count, 2)
  assert.equal(view().active.difficulty, 'hard')
  assert(legion.boardSummary().lines.some(line=>line.startsWith('active pending · 2/3 · wake:no')))
  assert.deepEqual(snapshot(), before, 'platform display progress and difficulty do not change existing scheduling state')
  assert.equal(completions().length, 1, 'unchanged platform completion does not manufacture another observation')

  recordBenchmarkSubmission(store, p.id, 'active', { correct: false })
  recordBenchmarkSubmission(store, p.id, 'active', { correct: true, total_flag_count: 3, correct_flag_count: 2 })
  assert.equal(completions().length, 1, 'rejected or partially accepted flags do not complete the task')
  recordBenchmarkSubmission(store, p.id, 'active', { correct: true, total_flag_count: 3, correct_flag_count: 3 })
  assert.deepEqual(completions()[1], { projectId: p.id, graphId: graph.id, taskKey: 'active', accepted: true, observedAt: completions()[1].observedAt })
  assert.equal(store.events(p.id).find(event => event.type === 'task.completed' && (event.payload as any).taskKey === 'active')?.graphId, graph.id)
  recordBenchmarkSubmission(store, p.id, 'active', { correct: true, total_flag_count: 3, correct_flag_count: 3 })
  assert.equal(completions().length, 2, 'repeated accepted submission does not duplicate task completion')
  assert.equal(view().active.accepted, true)
  assert.equal(view().active.is_completed, false, 'submission does not supersede the list observation')
  live.is_completed = true
  await refresh()
  assert.equal(view().active.is_completed, true)
  live.is_completed = false
  await refresh()
  assert.equal(view().active.is_completed, false, 'the newest list observation is authoritative in the UI')
  live.is_completed = true
  await refresh()
  assert.equal(completions().length, 3, 'a new false-to-true platform transition is observed')
  assert.doesNotMatch(JSON.stringify(completions()), /Fixture statement|RAW_LIST_FIELD|container_addr|hosts/)
})

test('TPCTF completed observations retain task identity and do not repeat unchanged platform state', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'redtrace-tpctf-observation-'))
  const script = path.join(root, 'skills/tpctf-api/scripts/tpctf.py')
  mkdirSync(path.dirname(script), { recursive: true })
  writeFileSync(script, 'import pathlib\nprint(pathlib.Path(__file__).with_suffix(".json").read_text())\n')
  const store = new Store(':memory:')
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }) })
  const p = store.createProject({ mode: 'benchmark', title: 'Fixture', origin: 'TPCTF fixture', goal: 'Verify' }).project
  new LegionStore(store, p.id)
  const challenge = { id: 'task', title: 'Task', scoring: 'scored', my_team_fully_solved: false }
  const config = new Configuration(root).resolve({ workers: [], common_env: { CTFY_COMPETITION_ID: 'fixture' } })
  const refresh = async () => {
    writeFileSync(script.replace(/\.py$/, '.json'), JSON.stringify({ items: [challenge] }))
    await discoverBenchmarkTasks(store, config, p.id)
  }
  await refresh()
  const graph = store.projectGraphs(p.id)[0]
  assert.equal(store.events(p.id).filter(event => event.type === 'task.completed').length, 0)
  challenge.my_team_fully_solved = true
  await refresh()
  await refresh()
  const completions = store.events(p.id).filter(event => event.type === 'task.completed')
  assert.equal(completions.length, 1)
  const observedAt = JSON.parse(String(store.db.prepare('SELECT data FROM legion_tasks WHERE project_id=? AND task_key=?').get(p.id, 'task')!.data)).platformObservedAt
  assert.deepEqual(completions[0].payload, { projectId: p.id, graphId: graph.id, taskKey: 'task', accepted: true, observedAt: (completions[0].payload as any).observedAt })
  assert.equal(completions[0].graphId, graph.id)
  assert(Date.parse(observedAt) >= Date.parse(String((completions[0].payload as any).observedAt)))
  const standard = store.createProject({ mode: 'standard', title: 'Standard', origin: 'TPCTF fixture', goal: 'Verify' }).project
  await discoverBenchmarkTasks(store, config, standard.id)
  recordBenchmarkSubmission(store, standard.id, 'submission', { correct: true, total_flag_count: 1, correct_flag_count: 1 })
  assert.equal(store.events(standard.id).filter(event => event.type === 'task.completed').length, 0, 'platform metadata in Standard mode does not manufacture Benchmark task events')
})

test('confirmed platform start observes each Benchmark task once before its first Run', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'redtrace-task-start-'))
  const script = path.join(root, 'skills/tsecbench-api/scripts/tsecbench.py')
  mkdirSync(path.dirname(script), { recursive: true })
  writeFileSync(script, 'import json,sys\nprint(json.dumps({"start":{"unique_code":sys.argv[2],"container_addr":["127.0.0.1:9090"]}}))\n')
  const store = new Store(':memory:')
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }) })
  const p = store.createProject({ mode: 'benchmark', title: 'Fixture', origin: 'TSecBench fixture', goal: 'Verify' }).project
  new LegionStore(store, p.id)
  const config = new Configuration(root).resolve({ workers: [] })
  const taskKey = 'start-with-graph'
  const graph = store.createGraph(p.id, { taskKey, title: taskKey, origin: 'Fixture', goal: 'Verify' })
  await benchmarkInstance(store, config, p.id, taskKey, 'start')
  const started = () => store.events(p.id).filter(event => event.type === 'task.started' && (event.payload as any).taskKey === taskKey)
  assert.equal(started().length, 1)
  const payload = started()[0].payload as Record<string, unknown>
  assert.deepEqual(payload, { projectId: p.id, graphId: graph.id, taskKey, accepted: null, observedAt: payload.observedAt })
  assert.match(String(payload.observedAt), /^\d{4}-\d\d-\d\dT[\d:.]+Z$/)
  assert.doesNotMatch(JSON.stringify(payload), /127\.0\.0\.1|container_addr|hosts/)
  await benchmarkInstance(store, config, p.id, taskKey, 'start')
  const step = store.forGraph(p.id, graph.id).addStep(p.id, { role: 'soldier', taskKey, description: 'Observe', sourceIds: [graph.originId] })
  store.claim(p.id, 'execute', { name: 'fixture', backend: 'mock' }, step.id)
  assert.equal(started().length, 1, 'duplicate platform start and later Run claim preserve the first observation')
})
