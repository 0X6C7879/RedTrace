import test from 'node:test'
import assert from 'node:assert/strict'
import {
  OracleRegistry, GateRunner, defaultOracles, verdictToObservation, fillNonce,
  oobOracle, flagOracle, lfiOracle, authOracle, pwnOracle,
  type GateRecipe,
} from '../src/gate.ts'
import type { OperationTaskSpec } from '../src/probe.ts'
import { projectFrontier } from '../src/coverage.ts'
import type { Graph, Fact, Project, Observation } from '../src/types.ts'

// ── oracle 选择：按 hypothesis 归类，未知/纯信息泄露无 oracle ─────────────────────────────────────
test('OracleRegistry.select: oob / flag / LFI / auth / pwn 归类，未知→无', () => {
  const reg = defaultOracles()
  assert.equal(reg.select('RCE via command injection')?.id, 'oob-nonce')
  assert.equal(reg.select('blind SSRF')?.id, 'oob-nonce')
  assert.equal(reg.select('盲注 SQLi')?.id, 'oob-nonce')
  assert.equal(reg.select('capture the flag')?.id, 'flag-match')
  assert.equal(reg.select('LFI path traversal')?.id, 'lfi-secret')
  assert.equal(reg.select('SSH key reuse → session')?.id, 'auth-identity')
  assert.equal(reg.select('ret2libc pwn')?.id, 'pwn-state')
  // 纯信息泄露 / 未知 → 无 oracle（将降级未决）
  assert.equal(reg.select('verbose error info leak'), undefined)
  assert.equal(reg.select('something novel'), undefined)
  // 显式 id 覆盖自动选择
  assert.equal(reg.select('anything', 'flag-match')?.id, 'flag-match')
  assert.equal(reg.select('RCE', 'no-such'), undefined)
})

// ── oracle.judge 纯函数 ──────────────────────────────────────────────────────────────────────────
test('oobOracle.judge: verifier nonce 在重放输出里回显才算复现', () => {
  const r: GateRecipe = { handle: 'h', action: 'a', hypothesis: 'rce' }
  assert.equal(oobOracle.judge('... token=abc123 ...', r, 'abc123'), 'reproduced')
  assert.equal(oobOracle.judge('nothing here', r, 'abc123'), 'not_reproduced')
})

test('对照类 oracle.judge: 有 expected 才判，缺 expected→未决', () => {
  const r = (expected?: string): GateRecipe => ({ handle: 'h', action: 'a', hypothesis: 'x', expected })
  for (const o of [flagOracle, lfiOracle, authOracle, pwnOracle]) {
    assert.equal(o.judge('got FLAG{win}', r('FLAG{win}'), 'n'), 'reproduced')
    assert.equal(o.judge('nope', r('FLAG{win}'), 'n'), 'not_reproduced')
    assert.equal(o.judge('got FLAG{win}', r(undefined), 'n'), 'inconclusive') // 无独立真值，不给绿
  }
})

// ── verdictToObservation：判决→verified 观察 ────────────────────────────────────────────────────
test('verdictToObservation: 带 verified:true，映射 outcome，默认 identity，带 path', () => {
  const r: GateRecipe = { handle: 'https://h/x', action: 'POST', hypothesis: 'rce', path: '/etc/passwd' }
  const won = verdictToObservation(r, 'reproduced')
  assert.equal(won.verified, true)
  assert.equal(won.outcome, 'confirmed')
  assert.equal(won.subject, 'https://h/x')
  assert.equal(won.condition?.identity, 'attacker')
  assert.equal(won.condition?.method, 'POST')
  assert.equal(won.condition?.payloadClass, 'rce')
  assert.equal(won.condition?.path, '/etc/passwd')
  assert.equal(verdictToObservation(r, 'not_reproduced').outcome, 'denied-for-identity')
  assert.equal(verdictToObservation(r, 'inconclusive').outcome, 'inconclusive')
  assert.equal(verdictToObservation({ handle: 'h', action: 'a', hypothesis: 'x', identity: 'svc01' }, 'reproduced').condition?.identity, 'svc01')
})

test('fillNonce: 只替换 {{nonce}} 占位，其余不动', () => {
  const spec: OperationTaskSpec = { action: 'command', arguments: { command: 'curl h/?cb={{nonce}}', flag: 'x' } }
  const filled = fillNonce(spec, 'N1')
  assert.equal(filled.arguments.command, 'curl h/?cb=N1')
  assert.equal(filled.arguments.flag, 'x')
  assert.equal(spec.arguments.command, 'curl h/?cb={{nonce}}') // 原 spec 不被改
})

// ── GateRunner 端到端：假 ops + 假 store ─────────────────────────────────────────────────────────
class FakeOps {
  created: Array<{ project: string | null; resourceId: string; input: OperationTaskSpec }> = []
  out: (cmd: string) => string
  status: string
  constructor(out: (cmd: string) => string, status = 'succeeded') { this.out = out; this.status = status }
  createTask(project: string | null, resourceId: string, input: OperationTaskSpec) {
    this.created.push({ project, resourceId, input })
    return { id: `task-${this.created.length}`, status: 'queued' }
  }
  async waitTask(id: string) {
    const idx = Number(id.split('-')[1]) - 1
    const cmd = String(this.created[idx].input.arguments.command ?? '')
    return { status: this.status, result_json: JSON.stringify({ combined_output: this.out(cmd) }) }
  }
}
class FakeStore {
  facts: Array<{ description: string; options: any }> = []
  addFact(_project: string, description: string, options: any) { this.facts.push({ description, options }); return { id: `f${this.facts.length}` } }
}
const echo = (cmd: string) => cmd // 把注入后的命令当输出回显，让 verifier 的 nonce 浮现
const empty = () => ''

test('GateRunner: oob 重放注入 nonce，输出含之→阳性 verified 事实', async () => {
  const ops = new FakeOps(echo), store = new FakeStore()
  const recipe: GateRecipe = { handle: 'https://h/x', action: 'POST', hypothesis: 'blind RCE', replay: { action: 'command', arguments: { command: 'curl https://collab/?t={{nonce}}' } } }
  const res = await new GateRunner(ops as any, store as any).run('proj', 'clean-sbx', recipe, { nonce: 'NB' })
  assert.equal(res.verdict, 'reproduced')
  assert.equal(res.oracle, 'oob-nonce')
  assert.equal(ops.created.length, 1)
  assert.equal(ops.created[0].resourceId, 'clean-sbx') // 干净沙箱落脚点
  assert.equal(String(ops.created[0].input.arguments.command), 'curl https://collab/?t=NB') // nonce 已注入，无残留占位
  assert.equal(store.facts.length, 1)
  assert.equal(store.facts[0].options.observation.verified, true)
  assert.equal(store.facts[0].options.observation.outcome, 'confirmed')
  assert.equal(store.facts[0].options.creator, 'gate')
})

test('GateRunner: oob 重放未回显 nonce→否定', async () => {
  const ops = new FakeOps(empty), store = new FakeStore()
  const recipe: GateRecipe = { handle: 'h', action: 'a', hypothesis: 'SSRF', replay: { action: 'command', arguments: { command: 'curl x?cb={{nonce}}' } } }
  const res = await new GateRunner(ops as any, store as any).run('proj', 'sbx', recipe)
  assert.equal(res.verdict, 'not_reproduced')
  assert.equal(store.facts[0].options.observation.outcome, 'denied-for-identity')
})

test('GateRunner: oob 重放无 {{nonce}} 注入点→未决，不跑任务', async () => {
  const ops = new FakeOps(echo), store = new FakeStore()
  const recipe: GateRecipe = { handle: 'h', action: 'a', hypothesis: 'RCE', replay: { action: 'command', arguments: { command: 'curl x' } } }
  const res = await new GateRunner(ops as any, store as any).run('proj', 'sbx', recipe)
  assert.equal(res.verdict, 'inconclusive')
  assert.equal(ops.created.length, 0)
  assert.equal(store.facts[0].options.observation.outcome, 'inconclusive')
})

test('GateRunner: 无 oracle / 无重放→未决，不跑任务，但仍落 verified 未决事实', async () => {
  const ops = new FakeOps(echo), store = new FakeStore()
  const noOracle = await new GateRunner(ops as any, store as any).run('proj', 'sbx', { handle: 'h', action: 'a', hypothesis: 'pure info leak', replay: { action: 'command', arguments: { command: 'x' } } })
  assert.equal(noOracle.verdict, 'inconclusive')
  assert.equal(noOracle.oracle, null)
  const noReplay = await new GateRunner(ops as any, store as any).run('proj', 'sbx', { handle: 'h', action: 'a', hypothesis: 'RCE' })
  assert.equal(noReplay.verdict, 'inconclusive')
  assert.equal(ops.created.length, 0)
  assert.ok(store.facts.every(f => f.options.observation.verified === true && f.options.observation.outcome === 'inconclusive'))
})

test('GateRunner: 重放任务未成功→未决（不误判否定）', async () => {
  const ops = new FakeOps(echo, 'failed'), store = new FakeStore()
  const res = await new GateRunner(ops as any, store as any).run('proj', 'sbx', { handle: 'h', action: 'a', hypothesis: 'RCE', replay: { action: 'command', arguments: { command: 'curl x?t={{nonce}}' } } })
  assert.equal(res.verdict, 'inconclusive')
  assert.equal(ops.created.length, 1) // 任务建了，但没成功→未决
})

test('GateRunner: flag 对照——重放产出含已知答案→阳性', async () => {
  const ops = new FakeOps(() => 'the output is FLAG{pwned} done'), store = new FakeStore()
  const res = await new GateRunner(ops as any, store as any).run('proj', 'sbx', { handle: 'chall', action: 'exploit', hypothesis: 'flag', expected: 'FLAG{pwned}', replay: { action: 'command', arguments: { command: './sploit' } } })
  assert.equal(res.verdict, 'reproduced')
  assert.equal(store.facts[0].options.observation.outcome, 'confirmed')
})

// ── 投影不变量：阳性只由验收门置 ─────────────────────────────────────────────────────────────────
const project: Project = {
  id: 'p', title: 't', mode: 'benchmark', objective: 'o', status: 'active', bootstrap: false, createdAt: '2026-01-01',
  revision: 0, planningRevision: 0, decidedRevision: 0, retryAfter: 0, factSeq: 0, endedSeq: 0,
  acknowledgedFactSeq: 0, acknowledgedEndedSeq: 0, initialPlanningPending: false, planningRetryPending: false,
}
let seq = 0
const fact = (observation: Observation): Fact => ({ id: `f${++seq}`, projectId: 'p', kind: 'fact', title: 't', description: 'd', stepId: null, evidence: [], creator: 'x', createdAt: '2026-01-01', observation })
const graph = (facts: Fact[]): Graph => ({ project, facts, goals: [], steps: [], findings: [], hints: [], observations: [] })
// 同一 (handle, action, hypothesis) 的 worker claim 与 gate 判决
const claimObs: Observation = { subject: 'https://h/x', condition: { identity: 'attacker', method: 'POST', payloadClass: 'rce' }, outcome: 'confirmed' }
const recipe: GateRecipe = { handle: 'https://h/x', action: 'POST', hypothesis: 'rce', identity: 'attacker' }

test('worker 的 confirmed 只是 claim：testing + claim，绝不 positive/verified', () => {
  const v = projectFrontier(graph([fact(claimObs)]))
  assert.equal(v.counts.positive, 0)
  assert.equal(v.counts.testing, 1)
  assert.equal(v.claims, 1)
  assert.equal(v.hit, true) // claim 也算 ∃ 命中（待验）
  assert.equal(v.converged, false) // 但 testing 非终态，未收敛
})

test('gate reproduced→positive+verified，终态、命中、无 claim', () => {
  const v = projectFrontier(graph([fact(verdictToObservation(recipe, 'reproduced'))]))
  assert.equal(v.counts.positive, 1)
  assert.equal(v.claims, 0)
  assert.equal(v.hit, true)
  assert.equal(v.converged, true)
})

test('gate inconclusive→testing+verified，非命中、无 claim（不强行给绿）', () => {
  const v = projectFrontier(graph([fact(verdictToObservation(recipe, 'inconclusive'))]))
  assert.equal(v.counts.positive, 0)
  assert.equal(v.counts.testing, 1)
  assert.equal(v.claims, 0)
  assert.equal(v.hit, false)
})

test('gate 判决权威覆盖 worker claim，与事实顺序无关，并清掉 claim', () => {
  for (const order of [[fact(claimObs), fact(verdictToObservation(recipe, 'reproduced'))], [fact(verdictToObservation(recipe, 'reproduced')), fact(claimObs)]]) {
    const v = projectFrontier(graph(order))
    assert.equal(v.counts.positive, 1)
    assert.equal(v.counts.testing, 0) // claim 的 testing 被门判决覆盖
    assert.equal(v.claims, 0) // claim 已清
    assert.equal(v.hit, true)
    assert.equal(v.converged, true)
  }
})

test('gate 否定覆盖 worker claim：negative、非命中', () => {
  const v = projectFrontier(graph([fact(claimObs), fact(verdictToObservation(recipe, 'not_reproduced'))]))
  assert.equal(v.counts.positive, 0)
  assert.equal(v.counts.negative, 1)
  assert.equal(v.claims, 0)
  assert.equal(v.hit, false)
  assert.equal(v.converged, true) // negative 是终态
})
