import test from 'node:test'
import assert from 'node:assert/strict'
import { Store } from '../src/store.ts'
import {
  PROMPT_CONTEXT_ORDERS,
  activityPrompt,
  assemblePromptEnvelope,
  graphTools,
  launchContext,
  livePlan,
  taskPlanningContext,
} from '../src/runner.ts'
import { cacheHitRate, tokenUsage } from '../src/token-usage.ts'
import { readRunTrace } from '../src/run-trace.ts'
import { toolStatistics } from '../src/tool-stats.ts'
import type { EngineConfig, Worker } from '../src/types.ts'

const worker: Worker = {
  name: 'cache-fixture',
  backend: 'mock',
  provider: 'mock',
  model: 'mock',
  enabled: true,
  maxRunning: 4,
  priority: 0,
}

test('O1: prompt prefix (system + tool schemas + static context) is byte-identical across two rounds while volatile frame sits at tail', () => {
  const store = new Store(':memory:')
  try {
    const p = store.createProject({ mode: 'standard', title: 'CacheAlign', origin: 'Authorized scope 10.0.0.5', goal: 'Verify prompt prefix stability', bootstrap: false }).project
    const g = store.projectGraphs(p.id)[0]
    const s = store.forGraph(p.id, g.id)
    const step = s.addStep(p.id, { role: 'worker', taskKey: 'task', description: 'probe service', sourceIds: [g.originId], goalId: g.goalId })
    const run = store.claim(p.id, 'execute', worker, step.id)
    const tools = graphTools({ store: s, run, worker, config: { workspaceRoot: '/tmp/cache-align', maxSteps: 4 } as EngineConfig, signal: new AbortController().signal }, () => {})

    // Verify canonical DSH context order places static task routing ahead of volatile live-plan and after DSH static contexts (<=220)
    assert.ok(PROMPT_CONTEXT_ORDERS.TASK_PLANNING > 220)
    assert.ok(PROMPT_CONTEXT_ORDERS.TASK_PLANNING < PROMPT_CONTEXT_ORDERS.LIVE_PLAN)

    const buildRound = () => {
      const system = activityPrompt(step, 'standard', false)
      const { coordinator, taskPlanner } = taskPlanningContext(s, step)
      const staticContext = JSON.stringify({ coordinator, taskPlanner })
      const volatileFrame = livePlan(s, run.id)
      return assemblePromptEnvelope({
        system,
        toolSchemas: tools,
        staticContext,
        volatileFrame,
      })
    }

    const round1 = buildRound()
    // Mutate per-round volatile state between round 1 and round 2 by adding a peer step
    s.addStep(p.id, { role: 'worker', taskKey: 'task', description: 'parallel peer step', sourceIds: [g.originId], goalId: g.goalId })
    const round2 = buildRound()

    assert.ok(Buffer.from(round1.prefix, 'utf8').equals(Buffer.from(round2.prefix, 'utf8')), 'stable prompt prefix must be byte-identical across rounds')
    assert.ok(round1.full.startsWith(round1.prefix))
    assert.ok(round2.full.startsWith(round2.prefix))
    assert.notEqual(round1.full, round2.full, 'volatile tail frame should reflect per-round peer step change')
    assert.ok(round2.full.slice(round2.prefix.length).includes('parallel peer step'), 'volatile change must appear only in tail')

    // Executor launchContext places static scope ahead of volatile hints/capacity
    s.addInput(p.id, 'hint', 'per-round hint', 'user', step.id)
    const serializedLaunch = JSON.stringify(launchContext(store, run.id, 4))
    assert.ok(serializedLaunch.indexOf('"scope"') < serializedLaunch.indexOf('"hints"'))
  } finally {
    store.close()
  }
})

test('O1: cacheHitRate flows from token-usage to tokenUsage, run summary (readRunTrace & runCosts), and toolStatistics', () => {
  assert.equal(cacheHitRate(0, 0, 0), 0)
  assert.equal(cacheHitRate(200, 800, 0), 0.8)
  assert.equal(cacheHitRate(100, 300, 100), 0.6)

  const store = new Store(':memory:')
  try {
    const p = store.createProject({ mode: 'standard', title: 'CacheMetrics', origin: 'local', goal: 'verify cacheHitRate' }).project
    const g = store.projectGraphs(p.id)[0]
    const s = store.forGraph(p.id, g.id)
    const step = s.addStep(p.id, { role: 'worker', taskKey: 'task', description: 'run check', sourceIds: [g.originId], goalId: g.goalId })
    const run = store.claim(p.id, 'execute', worker, step.id)

    const current = store.run(run.id)
    Object.assign(current, { inputTokens: 200, outputTokens: 50, cacheReadTokens: 600, cacheWriteTokens: 200 })
    store.saveRun(current)
    store.audit(
      { id: run.id, project_id: p.id, graph_id: g.id, task_type: 'worker', input_tokens: 200, output_tokens: 50, cache_read_tokens: 600, cache_write_tokens: 200 },
      [
        { kind: 'tool.started', title: 'bash', call_id: 'c1', timestamp: '2026-12-16T00:00:00Z' },
        { kind: 'tool.completed', title: 'bash', call_id: 'c1', error: false, content: 'ok', timestamp: '2026-12-16T00:00:01Z' },
      ],
    )

    // 600 / (200 + 600 + 200) = 0.6
    const usage = tokenUsage(store, p.id)
    assert.equal(usage.cacheHitRate, 0.6)

    const trace = readRunTrace(store, p.id, run.id)
    assert.equal(trace.run.cacheHitRate, 0.6)

    const costs = store.runCosts(run.id)
    assert.equal(costs.cacheHitRate, 0.6)

    const stats = toolStatistics(store, new URL(`http://fixture/stats?projectId=${p.id}`), ['bash'])
    assert.equal(stats.cacheHitRate, 0.6)
  } finally {
    store.close()
  }
})
