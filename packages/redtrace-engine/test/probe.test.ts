import test from 'node:test'
import assert from 'node:assert/strict'
import {
  parseHandle, ProbeRegistry, ProbeRunner, taskOutput, defaultRegistry,
  webContentProbe, webParamProbe, portServiceProbe, reachabilityProbe,
  type Probe, type OperationTaskSpec,
} from '../src/probe.ts'
import { Store } from '../src/store.ts'

test('parseHandle: web / 内网 / re·crypto·pwn 分类', () => {
  assert.equal(parseHandle('https://h/').kind, 'url')
  assert.equal(parseHandle('https://h/admin?x=1').kind, 'endpoint')
  assert.equal(parseHandle('10.0.0.5:445').kind, 'host')
  assert.equal(parseHandle('ip:10.0.0.5').kind, 'host')
  assert.equal(parseHandle('intranet.corp:80').kind, 'host')
  assert.equal(parseHandle('cred:alice@CORP').kind, 'principal')
  assert.equal(parseHandle('SID:S-1-5-21').kind, 'principal')
  assert.equal(parseHandle('sub_401000').kind, 'unknown')
  assert.equal(parseHandle('AES-ECB oracle').kind, 'unknown')
  assert.equal(parseHandle('./chall').kind, 'unknown')
})

test('re·crypto·pwn 的 handle 不配任何探针（自然结果，无特判）', () => {
  const reg = defaultRegistry()
  for (const raw of ['sub_401000', 'AES-ECB oracle', './chall', 'main']) {
    assert.deepEqual(reg.applicableTo(parseHandle(raw)), [])
  }
  assert.ok(reg.applicableTo(parseHandle('https://h/admin?x=1')).length > 0)
  assert.ok(reg.applicableTo(parseHandle('10.0.0.5')).length > 0)
  assert.ok(reg.applicableTo(parseHandle('user:alice@CORP')).length > 0)
})

test('webContentProbe: 解析 ffuf csv / gobuster / 纯行，过滤 404，产出 endpoint:GET 与 contains 边', () => {
  const h = parseHandle('https://h')
  const out = [
    'FUZZ,url,status_code',
    'admin,https://h/admin,200',
    'secret,https://h/secret,403',
    'nope,https://h/nope,404',
    '/dash (Status: 301)',
    '200 /plain',
  ].join('\n')
  const drafts = webContentProbe.enumerate(h, { output: out })
  assert.deepEqual(drafts.map(d => d.handle).sort(), ['endpoint:GET /admin', 'endpoint:GET /dash', 'endpoint:GET /plain', 'endpoint:GET /secret'])
  assert.ok(drafts.every(d => d.edge?.src === 'service:h:443(https)' && d.edge?.rel === 'contains'))
})

test('webParamProbe: 只对 endpoint 适用，参数信息保留在汇总详情而不建 param: 节点', () => {
  assert.equal(webParamProbe.appliesTo(parseHandle('https://h/')), false)
  const h = parseHandle('https://h/api?a=1')
  const drafts = webParamProbe.enumerate(h, { output: 'Parameters found: id, name, token' })
  assert.equal(drafts.length, 1)
  assert.equal(drafts[0].handle, 'endpoint:GET /api?a=1')
  assert.match(drafts[0].detail!, /id.*name.*token/)
})

test('portServiceProbe: 解析 nmap greppable 与普通行，产出 service: 节点与 contains 边', () => {
  const h = parseHandle('10.0.0.5')
  const grep = portServiceProbe.enumerate(h, { output: 'Host: 10.0.0.5 ()\tPorts: 22/open/tcp//ssh///, 80/open/tcp//http///, 443/closed/tcp//https///' })
  assert.deepEqual(grep.map(d => d.handle).sort(), ['service:10.0.0.5:22(ssh)', 'service:10.0.0.5:80(http)'])
  assert.ok(grep.every(d => d.edge?.src === 'ip:10.0.0.5' && d.edge?.rel === 'contains'))
  const normal = portServiceProbe.enumerate(h, { output: '22/tcp open ssh\n3306/tcp open mysql' })
  assert.deepEqual(normal.map(d => d.handle).sort(), ['service:10.0.0.5:22(ssh)', 'service:10.0.0.5:3306(mysql)'])
})

test('reachabilityProbe: 直接产出 surface_edges（不再构造 Observation/payloadClass）', () => {
  const h = parseHandle('user:attacker')
  const drafts = reachabilityProbe.enumerate(h, { output: '10.0.0.5 -> 10.10.2.15 [via reaches]\ncred:svc@corp -> dc01 [via auth_to]' })
  assert.equal(drafts.length, 2)
  assert.deepEqual(drafts[0].edge, { src: 'ip:10.0.0.5', dst: 'ip:10.10.2.15', rel: 'reaches' })
  assert.deepEqual(drafts[1].edge, { src: 'cred:svc@corp', dst: 'host:dc01', rel: 'auth_to' })
})

test('registry.enumerate: 跨探针去重', () => {
  const p1: Probe = { id: 'a', appliesTo: () => true, taskSpec: () => null, enumerate: () => [{ handle: 'endpoint:GET /x' }] }
  const p2: Probe = { id: 'b', appliesTo: () => true, taskSpec: () => null, enumerate: () => [{ handle: 'endpoint:GET /x' }, { handle: 'endpoint:GET /y' }] }
  const reg = new ProbeRegistry().register(p1, p2)
  const drafts = reg.enumerate(parseHandle('https://x/a'), () => ({}))
  assert.deepEqual(drafts.map(d => d.handle).sort(), ['endpoint:GET /x', 'endpoint:GET /y'])
})

test('taskOutput: 容忍 result_json 与 public result 两形态', () => {
  assert.equal(taskOutput({ result_json: JSON.stringify({ combined_output: 'hi' }) }), 'hi')
  assert.equal(taskOutput({ result: { combined_output: 'ho' } }), 'ho')
  assert.equal(taskOutput({ result_json: 'not json' }), '')
  assert.equal(taskOutput({}), '')
})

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

test('ProbeRunner: web endpoint 与 principal 可达边直接落 surface_nodes/surface_edges + 单条汇总 Fact 锚定', async () => {
  const store = new Store(':memory:')
  try {
    const project = store.createProject({ title: 'Probe Surface', origin: 'https://h', goal: 'Enumerate' }).project
    const ops = new FakeOps({
      ffuf: 'admin,https://h/admin,200\nnope,https://h/nope,404',
      arjun: 'Parameters found: id, token',
      'redtrace-collect': '10.0.0.5 -> 10.10.2.15 [via reaches]',
    })
    const runner = new ProbeRunner(ops as any, store)

    const webRes = await runner.run(project.id, 'webshell-1', 'https://h/app?x=1')
    assert.equal(ops.created.length, 2)
    assert.ok(webRes.factId)
    assert.equal(webRes.edgesCreated, 1)

    const reachRes = await runner.run(project.id, 'entry-1', 'cred:alice@corp')
    assert.ok(reachRes.factId)
    assert.equal(reachRes.edgesCreated, 1)

    // Unknown handle creates no tasks and writes nothing
    const unk = await runner.run(project.id, 'webshell-1', 'sub_401000')
    assert.equal(unk.factId, null)
    assert.equal(unk.count, 0)

    const surface = store.readSurface(project.id)
    assert.ok(surface.edges.some(e => e.src === 'service:h:443(https)' && e.dst === 'endpoint:GET /admin' && e.rel === 'contains'))
    assert.ok(surface.edges.some(e => e.src === 'ip:10.0.0.5' && e.dst === 'ip:10.10.2.15' && e.rel === 'reaches'))
    const dstNode = surface.nodes.find(n => n.handle === 'ip:10.10.2.15')!
    assert.equal(dstNode.status, 'discovered')
    assert.ok(dstNode.factIds.includes(reachRes.factId!))
  } finally {
    store.close()
  }
})
