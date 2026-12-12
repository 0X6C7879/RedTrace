import test from 'node:test'
import assert from 'node:assert/strict'
import {
  parseHandle, draftToObservation, reachDraftToObservation, ProbeRegistry, ProbeRunner, taskOutput, defaultRegistry,
  webContentProbe, webParamProbe, portServiceProbe, reachabilityProbe,
  type Probe, type AtomDraft, type OperationTaskSpec,
} from '../src/probe.ts'
import { projectTopology } from '../src/topology.ts'
import type { Graph, Fact, Project } from '../src/types.ts'

test('parseHandle: web / 内网 / re·crypto·pwn 分类', () => {
  assert.equal(parseHandle('https://h/').kind, 'url')
  assert.equal(parseHandle('https://h/admin?x=1').kind, 'endpoint')
  assert.equal(parseHandle('10.0.0.5:445').kind, 'host')
  assert.equal(parseHandle('intranet.corp:80').kind, 'host')
  assert.equal(parseHandle('user:alice@CORP').kind, 'principal')
  assert.equal(parseHandle('SID:S-1-5-21').kind, 'principal')
  // re / crypto / pwn handles 落 unknown
  assert.equal(parseHandle('sub_401000').kind, 'unknown')
  assert.equal(parseHandle('AES-ECB oracle').kind, 'unknown')
  assert.equal(parseHandle('./chall').kind, 'unknown')
})

test('re·crypto·pwn 的 handle 不配任何探针（自然结果，无特判）', () => {
  const reg = defaultRegistry()
  for (const raw of ['sub_401000', 'AES-ECB oracle', './chall', 'main']) {
    assert.deepEqual(reg.applicableTo(parseHandle(raw)), [])
  }
  // web / 内网 handle 则命中内置探针
  assert.ok(reg.applicableTo(parseHandle('https://h/admin?x=1')).length > 0)
  assert.ok(reg.applicableTo(parseHandle('10.0.0.5')).length > 0)
  assert.ok(reg.applicableTo(parseHandle('user:alice@CORP')).length > 0)
})

test('webContentProbe: 解析 ffuf csv / gobuster / 纯行，过滤 404，产出 GET 端点候选', () => {
  const h = parseHandle('https://h')
  const out = [
    'FUZZ,url,status_code', // 表头跳过
    'admin,https://h/admin,200',
    'secret,https://h/secret,403',
    'nope,https://h/nope,404', // 过滤
    '/dash (Status: 301)', // gobuster
    '200 /plain', // 纯行
  ].join('\n')
  const drafts = webContentProbe.enumerate(h, { output: out })
  const handles = drafts.map(d => d.handle).sort()
  assert.deepEqual(handles, ['https://h/admin', 'https://h/dash', 'https://h/plain', 'https://h/secret'])
  assert.ok(drafts.every(d => d.action === 'GET' && d.hypothesis === 'endpoint'))
})

test('webParamProbe: 只对 endpoint 适用，抽参数名', () => {
  assert.equal(webParamProbe.appliesTo(parseHandle('https://h/')), false)
  const h = parseHandle('https://h/api?a=1')
  const drafts = webParamProbe.enumerate(h, { output: 'Parameters found: id, name, token' })
  assert.deepEqual(drafts.map(d => d.hypothesis).sort(), ['param:id', 'param:name', 'param:token'])
  assert.ok(drafts.every(d => d.action === 'fuzz-param' && d.handle.startsWith('https://h/api?a=1&')))
})

test('portServiceProbe: 解析 nmap greppable 与普通行', () => {
  const h = parseHandle('10.0.0.5')
  const grep = portServiceProbe.enumerate(h, { output: 'Host: 10.0.0.5 ()\tPorts: 22/open/tcp//ssh///, 80/open/tcp//http///, 443/closed/tcp//https///' })
  assert.deepEqual(grep.map(d => d.handle).sort(), ['10.0.0.5:22', '10.0.0.5:80'])
  assert.ok(grep.find(d => d.handle === '10.0.0.5:22')!.hypothesis === 'service:ssh')
  const normal = portServiceProbe.enumerate(h, { output: '22/tcp open ssh\n3306/tcp open mysql' })
  assert.deepEqual(normal.map(d => d.handle).sort(), ['10.0.0.5:22', '10.0.0.5:3306'])
})

test('reachabilityProbe: 抽可达边，draft 带 path，映射后 payloadClass=reachability 供拓扑投影', () => {
  const h = parseHandle('user:attacker')
  const drafts = reachabilityProbe.enumerate(h, { output: 'attacker -> svc01 [via AdminTo]\nsvc01 -> dc01 [via HasSession]' })
  assert.equal(drafts.length, 2)
  const first = drafts[0]
  assert.equal(first.handle, 'attacker'); assert.equal(first.path, 'svc01'); assert.equal(first.action, 'AdminTo'); assert.equal(first.hypothesis, 'reachability')
  const obs = reachDraftToObservation(first)
  assert.equal(obs.condition?.payloadClass, 'reachability')
  assert.equal(obs.condition?.path, 'svc01')
  assert.equal(obs.subject, 'attacker')
  assert.equal(obs.candidate, true)
})

test('draftToObservation: candidate 观察，无 leavesUntested，默认 identity=attacker', () => {
  const d: AtomDraft = { handle: 'https://h/admin', action: 'GET', hypothesis: 'endpoint' }
  const obs = draftToObservation(d)
  assert.equal(obs.candidate, true)
  assert.equal(obs.outcome, 'inconclusive')
  assert.equal(obs.leavesUntested, undefined)
  assert.equal(obs.condition?.identity, 'attacker')
  assert.equal(obs.condition?.method, 'GET')
  assert.equal(obs.condition?.payloadClass, 'endpoint')
})

test('registry.enumerate: 跨探针按 (handle,action,hypothesis) 去重', () => {
  const p1: Probe = { id: 'a', appliesTo: () => true, taskSpec: () => null, enumerate: () => [{ handle: 'x', action: 'GET', hypothesis: 'endpoint' }] }
  const p2: Probe = { id: 'b', appliesTo: () => true, taskSpec: () => null, enumerate: () => [{ handle: 'x', action: 'GET', hypothesis: 'endpoint' }, { handle: 'y', action: 'GET', hypothesis: 'endpoint' }] }
  const reg = new ProbeRegistry().register(p1, p2)
  const drafts = reg.enumerate(parseHandle('https://x/a'), () => ({}))
  assert.deepEqual(drafts.map(d => d.handle).sort(), ['x', 'y'])
})

test('taskOutput: 容忍 result_json 与 public result 两形态', () => {
  assert.equal(taskOutput({ result_json: JSON.stringify({ combined_output: 'hi' }) }), 'hi')
  assert.equal(taskOutput({ result: { combined_output: 'ho' } }), 'ho')
  assert.equal(taskOutput({ result_json: 'not json' }), '')
  assert.equal(taskOutput({}), '')
})

// ── ProbeRunner 端到端：假 ops + 假 store ────────────────────────────────────────────────────────
class FakeOps {
  created: Array<{ project: string | null; resourceId: string; input: OperationTaskSpec }> = []
  outputs: Record<string, string>
  constructor(outputs: Record<string, string>) { this.outputs = outputs }
  createTask(project: string | null, resourceId: string, input: OperationTaskSpec) {
    this.created.push({ project, resourceId, input })
    return { id: `task-${this.created.length}`, status: 'queued' }
  }
  async waitTask(id: string) {
    const idx = Number(id.split('-')[1]) - 1
    const cmd = String(this.created[idx].input.arguments.command ?? '')
    const key = Object.keys(this.outputs).find(k => cmd.includes(k))
    return { status: 'succeeded', result_json: JSON.stringify({ combined_output: key ? this.outputs[key] : '' }) }
  }
}
class FakeStore {
  facts: Array<{ description: string; options: any }> = []
  addFact(_project: string, description: string, options: any) {
    this.facts.push({ description, options }); return { id: `f${this.facts.length}` }
  }
}

test('ProbeRunner: web endpoint → 走 operation_tasks → 落 candidate Fact', async () => {
  const ops = new FakeOps({
    ffuf: 'admin,https://h/admin,200\nnope,https://h/nope,404',
    arjun: 'Parameters found: id, token',
  })
  const store = new FakeStore()
  const runner = new ProbeRunner(ops as any, store as any)
  const ids = await runner.run('proj', 'webshell-1', 'https://h/app?x=1')
  // endpoint 适用 web-content + web-param 两探针，各建一个 task
  assert.equal(ops.created.length, 2)
  assert.ok(ops.created.every(c => c.input.action === 'command' && c.resourceId === 'webshell-1'))
  // 产出：1 个端点 + 2 个参数 = 3 条 candidate Fact
  assert.equal(ids.length, 3)
  assert.equal(store.facts.length, 3)
  assert.ok(store.facts.every(f => f.options.observation.candidate === true && f.options.creator === 'probe'))
})

test('ProbeRunner: re/crypto/pwn handle → 不建任务，返回空', async () => {
  const ops = new FakeOps({})
  const store = new FakeStore()
  const runner = new ProbeRunner(ops as any, store as any)
  const ids = await runner.run('proj', 'webshell-1', 'sub_401000')
  assert.equal(ids.length, 0)
  assert.equal(ops.created.length, 0)
  assert.equal(store.facts.length, 0)
})

test('ProbeRunner: principal → 可达 candidate Fact 喂拓扑投影，projectTopology 认得边', async () => {
  const ops = new FakeOps({ 'redtrace-collect': 'attacker -> svc01 [via AdminTo]' })
  const store = new FakeStore()
  const runner = new ProbeRunner(ops as any, store as any)
  const ids = await runner.run('proj', 'entry-1', 'user:attacker')
  assert.equal(ids.length, 1)
  const obs = store.facts[0].options.observation
  assert.equal(obs.condition.payloadClass, 'reachability')
  // 把它放进一张图，拓扑投影应认出这条 attacker->svc01 候选边（未探索）
  const project: Project = {
    id: 'p', title: 't', mode: 'benchmark', objective: 'o', status: 'active', bootstrap: false, createdAt: '2026-01-01',
    revision: 0, planningRevision: 0, decidedRevision: 0, retryAfter: 0, factSeq: 0, endedSeq: 0,
    acknowledgedFactSeq: 0, acknowledgedEndedSeq: 0, initialPlanningPending: false, planningRetryPending: false,
  }
  const f: Fact = { id: 'f1', projectId: 'p', kind: 'fact', title: 't', description: 'd', stepId: null, evidence: [], creator: 'probe', createdAt: '2026-01-01', observation: obs }
  const g: Graph = { project, facts: [f], goals: [], steps: [], findings: [], hints: [], observations: [] }
  const topo = projectTopology(g)
  assert.ok(topo.edges.find(e => e.from === 'attacker' && e.to === 'svc01' && e.via === 'AdminTo'))
  assert.ok(topo.controlled.includes('attacker'))
})
