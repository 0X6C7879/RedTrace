import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createServer as createTcpServer, createConnection } from 'node:net'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { serveEngine } from '../src/index.ts'
import { executionResult } from '../src/execution-result.ts'
import { fixtureFrame } from './execution-fixture.ts'

test('local resource ownership and Unicode downloads', async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'redtrace-ownership-'))
  const engine = await serveEngine({ root, port: 0, autoStart: false })
  t.after(async () => { await engine.close(); rmSync(root, { recursive: true, force: true }) })
  const url = `http://127.0.0.1:${(engine.server.address() as { port: number }).port}`
  const project = engine.store.createProject({ title: 'File owner', origin: 'Fixture', goal: 'Verify storage' }).project
  const other = engine.store.createProject({ title: 'Separate owner', origin: 'Fixture', goal: 'Verify isolation' }).project
  const credential = (scope: string) => engine.operations.create(scope === '_global' ? null : scope, { kind: 'credential_ref', name: 'Fixture credential', metadata: { username: 'fixture-user' } }).resource.id
  const attach = (scope: string, credential_id: string) => fetch(`${url}/projects/${scope}/resources`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'c2_session', name: 'Local fixture reference', metadata: { connection_type: 'direct', credential_id } }) })
  const scoped = credential(project.id), shared = credential('_global')
  for (const [scope, id, expected] of [[project.id, scoped, 201], [other.id, shared, 201], [other.id, scoped, 404], ['_global', scoped, 404]] as const) {
    const response = await attach(scope, id)
    assert.equal(response.status, expected)
    await response.json()
  }
  assert.equal(engine.store.db.prepare("SELECT COUNT(*) AS count FROM shared_resources WHERE kind='c2_session'").get()!.count, 2)

  for (const filename of ['fixture.bin', "证据'附件.bin"]) {
    const upload = await fetch(`${url}/projects/${project.id}/c2/payloads/upload?filename=${encodeURIComponent(filename)}`, { method: 'POST', body: 'fixture bytes' })
    assert.equal(upload.status, 201)
    const { payload } = await upload.json() as { payload: { target: string } }
    const download = await fetch(url + payload.target)
    assert.equal(download.status, 200)
    const header = download.headers.get('content-disposition')!
    assert.match(header, /^attachment; filename\*=UTF-8''[^']+$/)
    assert.equal(decodeURIComponent(header.split("''")[1]), filename)
    assert.equal(await download.text(), 'fixture bytes')
  }
})

test('resource operations use real HTTP, keep global provenance and enforce existing ownership contracts', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'redtrace-operations-')), wire: string[] = []
  let releaseSerialCommand!: () => void, serialCommandStarted!: () => void
  const serialGate = new Promise<void>(resolve => { releaseSerialCommand = resolve }), serialStarted = new Promise<void>(resolve => { serialCommandStarted = resolve })
  const remote = createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c)
    if (req.url?.startsWith('/sessions')) { res.setHeader('Content-Type', 'application/json'); return res.end(JSON.stringify({ sessions: [{ id: 'ext-1', hostname: 'external-host' }] })) }
    if (req.url === '/payloads') { res.setHeader('Content-Type', 'application/json'); return res.end(JSON.stringify({ target: 'https://adapter.test/payload', name: 'external.bin' })) }
    if (req.url === '/execute') { res.setHeader('Content-Type', 'application/json'); return res.end(JSON.stringify(executionResult('external adapter verified', 0))) }
    const form = new URLSearchParams(Buffer.concat(chunks).toString()); wire.push(form.get('cmd') ?? '')
    if (form.get('cmd')?.includes("eval 'wait'")) return
    if (form.get('cmd')?.includes('serial-a')) { serialCommandStarted(); await serialGate }
    res.end(fixtureFrame(form.get('cmd') ?? '', /RT_[a-f0-9]+/.exec(form.get('cmd') ?? '')?.[0] ?? 'local adapter verified'))
  })
  await new Promise<void>(resolve => remote.listen(0, '127.0.0.1', resolve))
  const engine = await serveEngine({ root, port: 0, autoStart: false }), url = `http://127.0.0.1:${(engine.server.address() as { port: number }).port}`
  // Every call takes a fresh socket. The suite runs its files concurrently, so
  // a loaded runner can stretch the gap between requests past the Node default
  // 5s keep-alive timeout; a pooled client that then reuses the socket the
  // engine has just closed reports a bare ECONNRESET — the failure this test
  // hit on the Windows runners.
  const request = async (route: string, method = 'GET', b?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(url + route, { method, headers: { 'Content-Type': 'application/json', Connection: 'close', ...headers }, ...(b === undefined ? {} : { body: JSON.stringify(b) }) })
      .catch(error => { (error as Error).message = `${method} ${route}: ${(error as Error).message}`; throw error })
    return { status: res.status, data: res.status === 204 ? null : res.headers.get('content-type')?.includes('application/json') ? await res.json() as any : await res.text() }
  }
  const waitFor = async (id: string, status: string) => {
    for (let i = 0; i < 100 && engine.operations.task(id).status !== status; i++) await new Promise(r => setTimeout(r, 10))
    assert.equal(engine.operations.task(id).status, status)
  }
  try {
    const { project } = engine.store.createProject({ title: 'Resources', origin: 'Fixture', goal: 'Verify adapter' }), base = `/projects/${project.id}`
    const tested = await request(base + '/webshell/test', 'POST', { target: `http://127.0.0.1:${(remote.address() as { port: number }).port}`, shell_type: 'custom', protocol: 'raw', command_param: 'cmd' })
    assert.equal(tested.status, 200); assert.equal(tested.data.ok, true); wire.length = 0
    const created = await request(base + '/resources', 'POST', { kind: 'webshell', name: 'Local fixture', target: `http://127.0.0.1:${(remote.address() as { port: number }).port}`, metadata: { command_param: 'cmd', protocol: 'raw' }, secret: { password: 'private' } })
    assert.equal(created.status, 201); const id = created.data.resource.id
    assert.equal(created.data.resource.has_secret, true); assert.equal(created.data.resource.secret, undefined)
    assert.equal((await request('/projects/_global/resources')).data.resources[0].source.project_id, project.id)
    const run = await request(`${base}/resources/${id}/tasks`, 'POST', { action: 'command', arguments: { command: 'echo fixture', publish_result: true } })
    assert.equal(run.status, 202); await waitFor(run.data.task.id, 'succeeded')
    assert.equal(wire.length, 1); assert.match(wire[0], /echo fixture/)
    const task = engine.operations.task(run.data.task.id), output = await request(task.result_ref)
    assert.equal(output.data, 'local adapter verified'); assert.equal(engine.store.graph(project.id).facts.length, 1)
    const firstSerial = engine.operations.createTask(project.id, id, { action: 'command', arguments: { command: 'serial-a' } })
    let secondSerial: any, serialTimeout!: NodeJS.Timeout
    try {
      const started = await Promise.race([serialStarted.then(() => true), new Promise<boolean>(resolve => { serialTimeout = setTimeout(() => resolve(false), 1000) })])
      assert.ok(started, 'first operation must reach the remote command handler')
      secondSerial = engine.operations.createTask(project.id, id, { action: 'command', arguments: { command: 'serial-b' } })
      await new Promise<void>(resolve => setImmediate(resolve))
      assert.equal(engine.operations.task(secondSerial.id).status, 'queued')
    } finally { clearTimeout(serialTimeout); releaseSerialCommand() }
    await Promise.all([firstSerial, secondSerial].map(task => waitFor(task.id, 'succeeded')))
    const worker = { 'X-RedTrace-Worker': 'worker-1' }
    assert.equal((await request(`${base}/resources/${id}/worker-control`, 'POST', { paused: true })).status, 200)
    assert.equal((await request(`${base}/resources/${id}/tasks`, 'POST', { action: 'command', arguments: { command: 'blocked' } }, worker)).status, 423)
    await request(`${base}/resources/${id}/worker-control`, 'POST', { paused: false })
    const approval = await request(`${base}/resources/${id}/tasks`, 'POST', { action: 'command', risk: 'high', arguments: { command: 'approved' } }, worker)
    assert.equal(approval.data.task.status, 'queued')
    assert.equal(approval.data.task.requires_approval, false)
    await waitFor(approval.data.task.id, 'succeeded')
    const slow = await request(`${base}/resources/${id}/tasks`, 'POST', { action: 'command', arguments: { command: 'wait' } })
    await waitFor(slow.data.task.id, 'running')
    await request(`${base}/operations/tasks/${slow.data.task.id}/cancel`, 'POST', {}); await waitFor(slow.data.task.id, 'cancelled')
    assert.ok((await request(`${base}/operations/audit`)).data.events.some((e: any) => e.action === 'operation.command' && e.status === 'succeeded'))

    const listener = await request(base + '/resources', 'POST', { kind: 'c2_listener', name: 'Beacon fixture', metadata: { listener_type: 'http_beacon' } })
    const checkin = await request(`/c2/checkin/${listener.data.resource.id}`, 'POST', { external_id: 'agent-1', hostname: 'host', os: 'linux', capabilities: ['command'] }, { 'X-RedTrace-Listener-Token': listener.data.secret_once })
    assert.equal(checkin.status, 200)
    assert.equal(engine.store.db.prepare("SELECT COUNT(*) AS n FROM resource_audit_events WHERE resource_id=? AND action='c2.session_online'").get(checkin.data.session_id)!.n, 1)
    const beaconTask = await request(`${base}/resources/${checkin.data.session_id}/tasks`, 'POST', { action: 'command', arguments: { command: 'id' } })
    const polled = await request(checkin.data.poll_path, 'POST', undefined, { 'X-RedTrace-Session-Token': checkin.data.session_token })
    assert.deepEqual(polled.data.tasks.map((t: any) => t.id), [beaconTask.data.task.id])
    const beaconResult = await request(`/c2/sessions/${checkin.data.session_id}/results/${beaconTask.data.task.id}`, 'POST', { ...executionResult('uid=1000', 0), attempt_id: beaconTask.data.task.attempt_id }, { 'X-RedTrace-Session-Token': checkin.data.session_token })
    assert.equal(beaconResult.data.task.status, 'succeeded')
    const longTask = await request(`${base}/resources/${checkin.data.session_id}/tasks`, 'POST', { action: 'command', arguments: { command: 'long output' } })
    const longPolled = await request(checkin.data.poll_path, 'POST', undefined, { 'X-RedTrace-Session-Token': checkin.data.session_token })
    assert.deepEqual(longPolled.data.tasks.map((t: any) => t.id), [longTask.data.task.id])
    const longOutput = 'A'.repeat(1101)
    const longResult = await request(`/c2/sessions/${checkin.data.session_id}/results/${longTask.data.task.id}`, 'POST', { ...executionResult(longOutput, 0), summary: longOutput.slice(0,1000), attempt_id: longTask.data.task.attempt_id }, { 'X-RedTrace-Session-Token': checkin.data.session_token })
    assert.equal(longResult.status, 200)
    assert.equal(longResult.data.task.status, 'succeeded')
    assert.equal(longResult.data.task.output_summary.length, 1000)
    assert.equal((await request(engine.operations.task(longTask.data.task.id).result_ref)).data, longOutput)
    assert.equal((await request(checkin.data.poll_path, 'POST', undefined, { 'X-RedTrace-Session-Token': 'wrong' })).status, 404)
    const recheckin = await request(`/c2/checkin/${listener.data.resource.id}`, 'POST', { external_id: 'agent-1', hostname: 'host', os: 'linux' }, { 'X-RedTrace-Listener-Token': listener.data.secret_once })
    assert.equal(engine.store.db.prepare("SELECT COUNT(*) AS n FROM resource_audit_events WHERE resource_id=? AND action='c2.session_checkin'").get(checkin.data.session_id)!.n, 1)

    const kinds = await request(`${base}/c2/listeners/${listener.data.resource.id}/oneliner-kinds`)
    assert.deepEqual(kinds.data.kinds, ['curl_beacon'])
    const generated = await request(`${base}/c2/payloads/oneliner`, 'POST', { listener_id: listener.data.resource.id, kind: 'curl_beacon' })
    assert.match(generated.data.oneliner, new RegExp(`/c2/checkin/${listener.data.resource.id}`)); assert.match(generated.data.oneliner, new RegExp(listener.data.secret_once.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    const uploaded = await fetch(`${url}${base}/c2/payloads/upload?filename=fixture.bin&platform=linux&arch=amd64`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', Connection: 'close' }, body: 'payload-fixture' }), uploadedData: any = await uploaded.json()
    assert.equal(uploaded.status, 201); assert.equal(await (await fetch(url + uploadedData.payload.target, { headers: { Connection: 'close' } })).text(), 'payload-fixture')
    const uploadedArtifact = JSON.parse(engine.operations.resource(uploadedData.payload.id).secret_json).artifact_path
    assert.equal((await request(`${base}/resources/${uploadedData.payload.id}`, 'DELETE')).status, 204); assert.equal(existsSync(uploadedArtifact), false)

    const staleRunning = await request(`${base}/resources/${checkin.data.session_id}/tasks`, 'POST', { action: 'command', arguments: { command: 'stale running' } })
    const staleRunningPoll = await request(recheckin.data.poll_path, 'POST', undefined, { 'X-RedTrace-Session-Token': recheckin.data.session_token })
    assert.deepEqual(staleRunningPoll.data.tasks.map((t: any) => t.id), [staleRunning.data.task.id])
    const staleQueued = await request(`${base}/resources/${checkin.data.session_id}/tasks`, 'POST', { action: 'command', arguments: { command: 'stale queued' } })
    engine.store.db.prepare("UPDATE shared_resources SET last_seen_at='2000-01-01T00:00:00.000Z' WHERE id=?").run(checkin.data.session_id)
    assert.equal((await request(`${base}/resources/${checkin.data.session_id}`)).data.resource.status, 'offline')
    assert.equal(engine.operations.task(staleRunning.data.task.id).status, 'failed')
    assert.equal(engine.operations.task(staleQueued.data.task.id).status, 'failed')
    const offlineTask = await request(`${base}/resources/${checkin.data.session_id}/tasks`, 'POST', { action: 'command', arguments: { command: 'must not queue' } })
    assert.equal(offlineTask.status, 409)
    assert.equal(engine.store.db.prepare("SELECT COUNT(*) AS n FROM resource_audit_events WHERE resource_id=? AND action='c2.session_offline'").get(checkin.data.session_id)!.n, 1)

    // External C2 discovery belongs to the Agent: nothing polls the adapter
    // endpoint on its behalf, so the Agent reads it and registers what it finds.
    const adapter = `http://127.0.0.1:${(remote.address() as { port: number }).port}`
    const external = await request(base + '/resources', 'POST', { kind: 'c2_listener', name: 'External fixture', metadata: { listener_type: 'external_c2', adapter_endpoint: adapter, sync_interval: 1 } })
    const advertised = await (await fetch(`${adapter}/sessions?framework=external_c2`)).json() as { sessions: { id: string; hostname: string }[] }
    assert.deepEqual(advertised.sessions.map(session => session.id), ['ext-1'])
    const externalSession = (await request(base + '/resources', 'POST', {
      kind: 'c2_session', name: advertised.sessions[0].hostname, target: advertised.sessions[0].id, parent_resource_id: external.data.resource.id,
      metadata: { connection_type: 'external_c2', framework: 'external_c2', external_session_id: advertised.sessions[0].id },
      secret: { endpoint: `${adapter}/execute`, token: '' } })).data.resource
    assert.equal(externalSession.target, 'ext-1')
    const externalTask = await request(`${base}/resources/${externalSession.id}/tasks`, 'POST', { action: 'command', arguments: { command: 'id' } }); await waitFor(externalTask.data.task.id, 'succeeded')
    assert.match(engine.operations.task(externalTask.data.task.id).output_summary, /external adapter verified/)
    const externalPayload = await request(`${base}/c2/payloads/external`, 'POST', { listener_id: external.data.resource.id, format: 'exe' })
    assert.equal(externalPayload.status, 201); assert.equal(externalPayload.data.payload.target, 'https://adapter.test/payload')

    const reserve = createTcpServer(); await new Promise<void>(resolve => reserve.listen(0, '127.0.0.1', resolve)); const port = (reserve.address() as { port: number }).port; await new Promise<void>(resolve => reserve.close(() => resolve()))
    const reverse = await request(base + '/resources', 'POST', { kind: 'c2_listener', name: 'TCP fixture', metadata: { listener_type: 'tcp_reverse', bind_host: '127.0.0.1', bind_port: port } })
    await new Promise(r => setTimeout(r, 20)); const channel = createConnection(port, '127.0.0.1'); await new Promise<void>((resolve, reject) => { channel.once('connect', resolve); channel.once('error', reject) }); channel.on('data', chunk => channel.write(fixtureFrame(chunk.toString(), 'raw channel verified')))
    let rawSession: any
    for (let i = 0; i < 100 && !rawSession; i++) { rawSession = engine.store.db.prepare("SELECT * FROM shared_resources WHERE parent_resource_id=? AND kind='c2_session'").get(reverse.data.resource.id); if (!rawSession) await new Promise(r => setTimeout(r, 10)) }
    const rawTask = await request(`${base}/resources/${rawSession.id}/tasks`, 'POST', { action: 'command', arguments: { command: 'whoami', timeout: 2 } }); await waitFor(rawTask.data.task.id, 'succeeded')
    assert.match(engine.operations.task(rawTask.data.task.id).output_summary, /raw channel verified/); channel.destroy()

    if (spawnSync('go', ['version']).status === 0) {
      const built = await request(`${base}/c2/payloads/build`, 'POST', { listener_id: listener.data.resource.id, callback_url: url, os: process.platform === 'win32' ? 'windows' : 'linux', arch: process.arch === 'arm64' ? 'arm64' : 'amd64' })
      assert.equal(built.status, 201); const binary = await fetch(url + built.data.payload.target, { headers: { Connection: 'close' } }); assert.equal((await binary.arrayBuffer()).byteLength, built.data.payload.metadata.size_bytes)
    }
    const exported = await (await fetch(`${url}${base}/export?format=yaml`, { headers: { Connection: 'close' } })).text()
    assert.match(exported, /shared_resources:/); assert.match(exported, /operation_tasks:/); assert.doesNotMatch(exported, new RegExp(listener.data.secret_once.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    assert.equal((await fetch(`${url}${base}/export?format=json`, { headers: { Connection: 'close' } })).status, 400)
  } finally {
    await engine.close(); remote.closeAllConnections(); await new Promise<void>(resolve => remote.close(() => resolve())); rmSync(root, { recursive: true, force: true })
  }
})
