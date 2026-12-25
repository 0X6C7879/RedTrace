import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { serveEngine } from '../src/index.ts'
import { dispatchVerb, verbTask, verbTools, verbToolAvailable, resourceTools, projectRemotePrerequisites, remoteToolPrereqSatisfied, VerbDispatchError } from '../src/capability-verbs.ts'
import { fixtureFrame, fixtureAuthorize } from './execution-fixture.ts'
import type { VerbRuntime } from '../src/capability-verbs.ts'

test('verb registry: channel reuse, selection rules, unattended execution without Step tool permissions', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'redx-verbs-'))
  const wire: string[] = []
  const remote = createServer((req, res) => {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      const form = new URLSearchParams(body); wire.push(form.get('cmd') ?? '')
      res.end(fixtureFrame(form.get('cmd') ?? '', /RT_[a-f0-9]+/.exec(form.get('cmd') ?? '')?.[0] ?? 'verb fixture output'))
    })
  })
  await new Promise<void>(resolve => remote.listen(0, '127.0.0.1', resolve))
  const remotePort = (remote.address() as { port: number }).port
  const engine = await serveEngine({ root, port: 0, autoStart: false })
  const url = `http://127.0.0.1:${(engine.server.address() as { port: number }).port}`
  const runtime: VerbRuntime = { operations: engine.operations }
  const context = { projectId: '', worker: 'worker-1', stepId: null, signal: new AbortController().signal }
  const request = async (route: string, method = 'GET', b?: unknown) => {
    const res = await fetch(url + route, { method, headers: { 'Content-Type': 'application/json' }, ...(b === undefined ? {} : { body: JSON.stringify(b) }) })
    return { status: res.status, data: await res.json() as any }
  }
  try {
    const { project } = engine.store.createProject({ title: 'Verbs', origin: 'Fixture', goal: 'Verify verb dispatch' })
    context.projectId = project.id

    // Registry route: every verb lists its adapters; stubs are unavailable.
    const verbs = await request('/capabilities/verbs')
    assert.equal(verbs.status, 200)
    const remoteCommand = verbs.data.verbs.find((v: any) => v.id === 'remote.command')
    assert.deepEqual(remoteCommand.adapters, ['webshell', 'c2'])
    assert.deepEqual(verbs.data.verbs.find((v: any) => v.id === 'remote.file.upload').adapters, ['ssh-sftp'])
    assert.deepEqual(verbs.data.verbs.find((v: any) => v.id === 'remote.file.download').adapters, ['ssh-sftp'])
    assert.equal(remoteCommand.available, true)
    assert.equal(verbs.data.verbs.find((v: any) => v.id === 'web.request'), undefined)
    assert.equal(verbs.data.adapters.find((a: any) => a.id === 'browser'), undefined)
    assert.equal(verbs.data.adapters.find((a: any) => a.id === 'webshell').plugin_id, 'redx-webshell')
    assert.equal(verbs.data.verbs.find((v: any) => v.id === 'pivot.socks').available, true)
    assert.equal(verbs.data.verbs.some((v: any) => v.id.startsWith('remote.terminal.')), false)
    assert.equal(verbs.data.adapters.find((a: any) => a.id === 'remote-terminal'), undefined)
    assert.equal('shells' in engine, false)
    assert.equal('terminals' in engine.operations, false)

    // No channel: the dispatch error carries establishment guidance, no guess.
    await assert.rejects(dispatchVerb(runtime, 'remote.command', { command: 'id' }, context), (error: unknown) => {
      assert.ok(error instanceof VerbDispatchError)
      assert.equal(error.hint.available.length, 0)
      assert.ok(error.hint.establish.some(hint => hint.includes('webshell')))
      return true
    })

    // One channel: auto-selected without target or via.
    const shellA = engine.operations.create(project.id, { kind: 'webshell', name: 'Shell A', target: `http://127.0.0.1:${remotePort}`, metadata: { command_param: 'cmd', protocol: 'raw', verified_capabilities: ['remote.command', 'remote.file.delete'] }, actor_type: 'human', actor: 'test' }).resource
    fixtureAuthorize(engine.operations, project.id, shellA.id, ['command'])
    const falseSftp = engine.operations.create(project.id, { kind: 'c2_session', name: 'non-SSH C2', target: 'fixture', status: 'available', metadata: { connection_type: 'beacon', verified_capabilities: ['remote.file.upload'] }, actor_type: 'human', actor: 'test' }).resource
    fixtureAuthorize(engine.operations, project.id, falseSftp.id, ['upload_file'])
    await assert.rejects(dispatchVerb(runtime, 'remote.file.upload', { artifact_id: 'missing', path: '/tmp/file', via: falseSftp.id }, context), /不在可用通道列表/)
    const first = await dispatchVerb(runtime, 'remote.command', { command: 'echo one' }, context)
    assert.equal(first.status, 'succeeded')
    assert.equal(first.channel.resource_id, shellA.id)
    assert.equal(first.output, 'verb fixture output')
    assert.match(wire.at(-1)!, /echo one/)

    // Target matching picks the channel whose host matches.
    const shellB = engine.operations.create(project.id, { kind: 'webshell', name: 'Shell B', target: `http://localhost:${remotePort}/shell-b.php`, metadata: { command_param: 'cmd', protocol: 'raw', verified_capabilities: ['remote.command', 'remote.file.delete'] }, actor_type: 'human', actor: 'test' }).resource
    fixtureAuthorize(engine.operations, project.id, shellB.id, ['command'])
    wire.length = 0
    const matched = await dispatchVerb(runtime, 'remote.command', { command: 'echo two', target: 'http://localhost' }, context)
    assert.equal(matched.channel.resource_id, shellB.id)
    await assert.rejects(dispatchVerb(runtime, 'remote.command', { command: 'id', target: 'http://10.9.8.7' }, context), (error: unknown) => {
      assert.ok(error instanceof VerbDispatchError)
      assert.equal(error.hint.available.length, 2)
      return true
    })

    // Ambiguity without target/via is refused with the candidate list.
    await assert.rejects(dispatchVerb(runtime, 'remote.command', { command: 'id' }, context), (error: unknown) => {
      assert.ok(error instanceof VerbDispatchError)
      assert.deepEqual(error.hint.available.map((c: any) => c.id).sort(), [shellA.id, shellB.id].sort())
      return true
    })

    // via forces an explicit channel; a stale id is rejected.
    const forced = await dispatchVerb(runtime, 'remote.command', { command: 'echo three', via: shellA.id }, context)
    assert.equal(forced.channel.resource_id, shellA.id)
    await assert.rejects(dispatchVerb(runtime, 'remote.command', { command: 'id', via: 'ws_missing' }, context), VerbDispatchError)

    // High-risk worker verbs execute without authorization records or approval.
    const risky = await dispatchVerb(runtime, 'remote.file.delete', { path: '/tmp/x', via: shellA.id }, context)
    assert.equal(risky.status, 'succeeded')
    assert.equal(engine.operations.task(risky.task_id).requires_approval, 0)
    const polled = await verbTask(runtime, risky.task_id)
    assert.equal(polled.status, 'succeeded')
    assert.equal(polled.output, 'verb fixture output')

    // A missing cached capability is not proof of absence, including when probe management is off.
    engine.operations.updateResource(shellA.id, { metadata_json: JSON.stringify({ command_param: 'cmd', protocol: 'raw' }) })
    const probeOff: VerbRuntime = { operations: engine.operations, isAdapterAvailable: id => id !== 'redx-session-probe' }
    const withoutCache = await dispatchVerb(probeOff, 'remote.command', { command: 'echo cacheless', via: shellA.id }, context)
    assert.equal(withoutCache.status, 'succeeded')
    assert.match(wire.at(-1)!, /echo cacheless/)

    // Stopping the adapter plugin removes its channels from dispatch.
    const gated: VerbRuntime = { operations: engine.operations, isAdapterAvailable: () => false }
    assert.equal(verbToolAvailable(runtime, 'remote_command'), true)
    assert.equal(verbToolAvailable(gated, 'remote_command'), false)
    assert.equal(verbToolAvailable(gated, 'remote_task'), true)
    await assert.rejects(dispatchVerb(gated, 'remote.command', { command: 'id' }, context), (error: unknown) => {
      assert.ok(error instanceof VerbDispatchError)
      assert.match(error.message, /没有可用适配器/)
      return true
    })

    const step = engine.store.addStep(project.id, { description: 'run remote commands', sourceIds: ['origin'] })
    const tools = verbTools({ store: engine.store, run: { projectId: project.id, stepId: step.id } as any, worker: { name: 'worker-1' } as any, config: {} as any, signal: new AbortController().signal }, runtime)
    assert.ok(tools.some(t => t.name === 'remote_command')); assert.ok(tools.some(t => t.name === 'remote_task')); assert.ok(tools.some(t => t.name === 'remote_file_read'))
    const api = await request(`/v2/projects/${project.id}/steps`, 'POST', { description: 'api step', sourceIds: ['origin'] })
    assert.ok([404, 405].includes(api.status))
  } finally {
    await engine.close(); remote.close(); rmSync(root, { recursive: true, force: true })
  }
})

test('resource tools: agent registration with secrets becomes a visible, dispatchable channel', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'redx-resource-tools-'))
  const wire: string[] = []
  const remote = createServer((req, res) => {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      const form = new URLSearchParams(body); wire.push(form.get('cmd') ?? '')
      res.end(fixtureFrame(form.get('cmd') ?? '', /RT_[a-f0-9]+/.exec(form.get('cmd') ?? '')?.[0] ?? 'registered channel output'))
    })
  })
  await new Promise<void>(resolve => remote.listen(0, '127.0.0.1', resolve))
  const remotePort = (remote.address() as { port: number }).port
  const engine = await serveEngine({ root, port: 0, autoStart: false })
  const runtime = { operations: engine.operations }
  try {
    const { project } = engine.store.createProject({ title: 'ResourceTools', origin: 'Fixture', goal: 'Verify agent registration' })
    const step = engine.store.addStep(project.id, { description: 'run remote commands', sourceIds: ['origin'] })
    const context = { store: engine.store, run: { projectId: project.id, stepId: step.id, activity: 'execute' } as any, worker: { name: 'worker-1' } as any, config: {} as any, signal: new AbortController().signal }
    const tools = resourceTools(context, runtime)
    const byName = (name: string) => {
      const tool = tools.find(entry => entry.name === name)
      if (!tool) throw new Error(`missing tool: ${name}`)
      return (args: Record<string, unknown>) => (tool.execute as unknown as (id: string, args: Record<string, unknown>) => Promise<{ details: unknown }>)('', args).then(result => result.details)
    }

    // Register a WebShell the way an Explore agent would: with the secret.
    const target = `http://127.0.0.1:${remotePort}/agent.php`
    const registered = await byName('resource_register')({ kind: 'webshell', name: 'agent shell', target, summary: 'found during task', metadata: { command_param: 'cmd', protocol: 'raw' }, secret: { password: 'agent-secret' } })
    const id = (registered as { resource: { id: string } }).resource.id
    // The stored row carries the secret; the public view never returns it.
    assert.equal(JSON.parse(engine.operations.resource(id).secret_json).password, 'agent-secret')
    assert.equal((registered as { resource: { has_secret?: boolean } }).resource.has_secret, true)
    assert.equal('secret' in (registered as { resource: Record<string, unknown> }).resource, false)

    // The channel is visible through list and get, and reusable by verbs.
    const listed = await byName('resource_list')({ kind: 'webshell' })
    assert.deepEqual((listed as { resources: Array<{ id: string }> }).resources.map(row => row.id), [id])
    const detail = await byName('resource_get')({ resource_id: id })
    assert.equal((detail as { resource: { target: string } }).resource.target, target)
    engine.operations.verifiedResource(id, { metadata_json: JSON.stringify({ command_param: 'cmd', protocol: 'raw', verified_capabilities: ['remote.command','remote.file.touch'] }) })
    fixtureAuthorize(engine.operations, project.id, id, ['command', 'create_file'])
    const context2 = { projectId: project.id, worker: 'worker-1', stepId: step.id, signal: new AbortController().signal }
    const run = await dispatchVerb(runtime, 'remote.command', { command: 'echo registered', via: id }, context2)
    assert.equal(run.status, 'succeeded')
    assert.equal(run.output, 'registered channel output')
    assert.equal(wire.length, 1); assert.match(wire[0], /echo registered/)

    // The touch verb creates empty files through the same channel.
    const touch = await dispatchVerb(runtime, 'remote.file.touch', { path: '/tmp/agent-marker', via: id }, context2)
    assert.equal(touch.status, 'succeeded')
    assert.match(wire.at(-1)!, /agent-marker/)

    // registerable kinds exclude 'result' (server-owned) but include materials.
    const kindSchema = (tools.find(entry => entry.name === 'resource_register')!.parameters as { properties: { kind: { anyOf: Array<{ const: string }> } } }).properties.kind
    const allowed = kindSchema.anyOf.map(item => item.const)
    assert.equal(allowed.includes('result'), false)
    assert.ok(allowed.includes('credential_ref'))
    assert.ok(allowed.includes('webshell'))
    assert.ok(allowed.includes('host'))
    assert.ok(allowed.includes('entry'))
    assert.match(tools.find(entry => entry.name === 'resource_register')!.description, /host\/entry\/file/)
  } finally {
    await engine.close(); remote.close(); rmSync(root, { recursive: true, force: true })
  }
})

test('projectRemotePrerequisites gates post-exploitation domains by project resources without filtering verbTools', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'redx-prereqs-'))
  const engine = await serveEngine({ root, port: 0, autoStart: false })
  const runtime: VerbRuntime = { operations: engine.operations }
  const { domainTools } = await import('../../redx-dsh/lib/tool-domains.js')
  try {
    const projectA = engine.store.createProject({ title: 'A', origin: 'local', goal: 'verify' }).project
    const projectB = engine.store.createProject({ title: 'B', origin: 'local', goal: 'verify' }).project
    const step = engine.store.addStep(projectA.id, { description: 'work', sourceIds: ['origin'] })
    const worker = { name: 'w', backend: 'mock' as const, provider: 'mock', model: 'mock', enabled: true, maxRunning: 1, priority: 0 }
    const run = engine.store.claim(projectA.id, 'execute', worker, step.id)
    const rawVerbs = verbTools({ store: engine.store, run, worker, config: { workspaceRoot: root } as any, signal: new AbortController().signal }, runtime)
    // verbTools & verbToolAvailable remain completely unfiltered for management/unit tests.
    assert.ok(rawVerbs.some(t => t.name === 'remote_command'))
    assert.ok(rawVerbs.some(t => t.name === 'pivot_socks'))
    assert.equal(verbToolAvailable(runtime, 'remote_command'), true)

    const exposed = () => {
      const prereqs = projectRemotePrerequisites(runtime, projectA.id)
      return {
        prereqs,
        names: new Set(domainTools(rawVerbs, name => remoteToolPrereqSatisfied(name, prereqs)).map(t => t.name)),
      }
    }

    // Empty project: all post-exploitation verb domains & c2_payload are hidden.
    let state = exposed()
    assert.deepEqual(state.prereqs, { hasChannel: false, hasPivotFoothold: false, hasRemoteTask: false, hasC2Listener: false })
    for (const hidden of ['remote_files', 'pivot_manage', 'remote_command', 'remote_session_probe', 'remote_task']) assert.equal(state.names.has(hidden), false, hidden)
    assert.equal(remoteToolPrereqSatisfied('c2_payload', state.prereqs), false)
    assert.equal(remoteToolPrereqSatisfied('c2_payload_oneliner', state.prereqs), false)

    // Resources in another project must not unlock project A.
    engine.operations.create(projectB.id, { kind: 'webshell', name: 'other', target: 'http://127.0.0.1/b', actor_type: 'human', actor: 'test' })
    engine.operations.create(projectB.id, { kind: 'c2_listener', name: 'other-l', target: '127.0.0.1:9999', actor_type: 'human', actor: 'test' })
    assert.deepEqual(exposed().prereqs, { hasChannel: false, hasPivotFoothold: false, hasRemoteTask: false, hasC2Listener: false })

    // Registering a proxy unlocks pivot_manage only.
    engine.operations.create(projectA.id, { kind: 'proxy', name: 'socks1', target: '127.0.0.1:1080', actor_type: 'human', actor: 'test' })
    state = exposed()
    assert.equal(state.names.has('pivot_manage'), true)
    assert.equal(state.names.has('remote_files'), false)
    assert.equal(state.names.has('remote_command'), false)

    // Registering a webshell unlocks remote_files, remote_command, remote_session_probe.
    const ws = engine.operations.create(projectA.id, { kind: 'webshell', name: 'ws1', target: 'http://127.0.0.1/a', actor_type: 'human', actor: 'test' }).resource
    state = exposed()
    assert.equal(state.names.has('remote_files'), true)
    assert.equal(state.names.has('remote_command'), true)
    assert.equal(state.names.has('remote_session_probe'), true)
    assert.equal(state.names.has('remote_task'), false)

    // Creating an operation task unlocks remote_task.
    engine.operations.createTask(projectA.id, ws.id, { action: 'command', arguments: { command: 'id' }, actor_type: 'worker', actor: 'w', intent_id: step.id, risk: 'medium' })
    state = exposed()
    assert.equal(state.names.has('remote_task'), true)

    // Registering a c2_listener unlocks c2_payload.
    engine.operations.create(projectA.id, { kind: 'c2_listener', name: 'l1', target: '127.0.0.1:8443', actor_type: 'human', actor: 'test' })
    state = exposed()
    assert.equal(state.prereqs.hasC2Listener, true)
    assert.equal(remoteToolPrereqSatisfied('c2_payload', state.prereqs), true)
    assert.equal(remoteToolPrereqSatisfied('c2_payload_build', state.prereqs), true)
  } finally {
    await engine.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('live DSH Worker session hides post-exploitation domains initially and unlocks them on the next step after resource creation', { timeout: 60000 }, async () => {
  const { spawn } = await import('node:child_process')
  const { createServer: createNetServer } = await import('node:net')
  const { mkdirSync, symlinkSync, writeFileSync } = await import('node:fs')
  const { setTimeout: delay } = await import('node:timers/promises')
  const { Configuration } = await import('../src/config.ts')
  const { Store } = await import('../src/store.ts')
  const repo = path.resolve(import.meta.dirname, '../../..')
  const root = mkdtempSync(path.join(os.tmpdir(), 'redx-live-prereqs-'))
  symlinkSync(path.join(repo, 'static'), path.join(root, 'static'))
  symlinkSync(path.join(repo, 'skills'), path.join(root, 'skills'))
  const turns: string[][] = [], toolResults: unknown[] = []
  let child: ReturnType<typeof spawn> | undefined, logs = '', failure: unknown
  const model = createServer(async (req, res) => {
    try {
      let raw = ''; for await (const chunk of req) raw += chunk
      const body = JSON.parse(raw)
      const names = (body.tools ?? []).map((t: any) => t.function.name) as string[]
      turns.push(names)
      if (turns.length === 2) toolResults.push(...(body.messages ?? []).filter((m: any) => m.role === 'tool').map((m: any) => m.content))
      let toolCalls: any[]
      if (turns.length === 1) {
        toolCalls = [
          { index: 0, id: 'tc-listener', type: 'function', function: { name: 'c2_manage', arguments: JSON.stringify({ action: 'listener', listener_type: 'http_beacon', name: 'l1', bind_host: '127.0.0.1', bind_port: 0 }) } },
          { index: 1, id: 'tc-webshell', type: 'function', function: { name: 'resource_manage', arguments: JSON.stringify({ action: 'register', kind: 'webshell', name: 'ws1', target: 'http://127.0.0.1/sh.php' }) } },
          { index: 2, id: 'tc-proof', type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command: 'printf unlocked > proof.txt', description: 'Write fixture proof' }) } },
        ]
      } else if (turns.length === 2) {
        toolCalls = [
          { index: 0, id: 'tc-fact', type: 'function', function: { name: 'fgs_publish', arguments: JSON.stringify({ action: 'fact', title: 'unlocked', description: 'verified dynamic unlock', evidence: [{ path: 'proof.txt' }] }) } },
        ]
      } else {
        toolCalls = [
          { index: 0, id: 'tc-finish', type: 'function', function: { name: 'finish_step', arguments: JSON.stringify({ summary: 'verified dynamic tool unlock' }) } },
        ]
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta: { tool_calls: toolCalls }, finish_reason: 'tool_calls' }] }) + '\n\ndata: [DONE]\n\n')
    } catch (error) { failure = error; res.writeHead(500); res.end(String(error)) }
  })
  try {
    await new Promise<void>(resolve => model.listen(0, '127.0.0.1', resolve))
    const cfg = new Configuration(root); cfg.initialize()
    mkdirSync(path.join(root, '.redx'), { recursive: true })
    writeFileSync(path.join(root, '.redx', 'plugins.json'), JSON.stringify({ version: 1, enabled: ['redx-c2', 'redx-webshell'] }))
    cfg.commit(cfg.read().revision, raw => {
      raw.providers = { fixture: { api: 'openai-completions', base_url: `http://127.0.0.1:${(model.address() as { port: number }).port}/v1`, api_key: 'fixture', models: [{ id: 'fixture', context_window: 100000, max_tokens: 512, reasoning: 'off', reasoning_efforts: false }] } }
      raw.workers = [{ name: 'soldier', roles: ['soldier'], provider: 'fixture', model: 'fixture', max_running: 1 }]
    })
    const store = new Store(path.join(root, '.redx', 'engine.db'))
    const project = store.createProject({ mode: 'benchmark', title: 'Dynamic unlock', origin: 'local fixture', goal: 'verify dynamic unlock', bootstrap: false }).project
    const graph = store.createGraph(project.id, { taskKey: 'unlock', title: 'unlock', origin: 'local fixture', goal: 'verify dynamic unlock' })
    const scoped = store.forGraph(project.id, graph.id)
    store.addPlanner(project.id, graph.id, { description: 'general', sourceIds: [graph.originId] })
    const step = scoped.addStep(project.id, { role: 'soldier', taskKey: 'unlock', description: 'verify dynamic unlock', sourceIds: [graph.originId], goalId: graph.goalId })
    store.close()

    const freePort = await new Promise<number>((resolve, reject) => {
      const probe = createNetServer()
      probe.once('error', reject)
      probe.listen(0, '127.0.0.1', () => {
        const port = (probe.address() as { port: number }).port
        probe.close(err => err ? reject(err) : resolve(port))
      })
    })
    child = spawn(process.execPath, [path.join(repo, 'scripts/run-redx-node.mjs'), '--root', root, '--host', '127.0.0.1', '--port', String(freePort)], {
      cwd: repo, env: { ...process.env, DSH_HOME: path.join(root, '.dsh'), REDX_DATA_ROOT: path.join(root, '.redx'), REDX_SOURCE_ROOT: repo, REDX_DSH_ROOT: repo }, stdio: ['ignore', 'pipe', 'pipe'],
    })
    for (const stream of [child.stdout, child.stderr]) stream?.on('data', chunk => { logs += chunk })
    for (let i = 0; i < 200; i++) {
      if (failure) throw failure
      if (turns.length >= 3) {
        const db = new Store(path.join(root, '.redx', 'engine.db'))
        const status = (db.node(project.id, step.id, 'step') as { status: string }).status
        db.close()
        if (status === 'done') break
      }
      await delay(100)
    }
    assert.ok(turns.length >= 2, 'expected at least 2 turns\n' + logs)
    const turn1 = new Set(turns[0]), turn2 = new Set(turns[1])
    for (const hidden of ['remote_files', 'pivot_manage', 'c2_payload', 'remote_command', 'remote_session_probe', 'remote_task']) {
      assert.equal(turn1.has(hidden), false, `turn 1 must hide ${hidden}`)
    }
    for (const base of ['c2_manage', 'resource_manage', 'evidence_query']) {
      assert.equal(turn1.has(base), true, `turn 1 must expose ${base}`)
    }
    for (const unlocked of ['c2_payload', 'remote_files', 'pivot_manage', 'remote_command', 'remote_session_probe']) {
      assert.equal(turn2.has(unlocked), true, `turn 2 must unlock ${unlocked}; toolResults=${JSON.stringify(toolResults)}`)
    }
    assert.equal(turn2.has('remote_task'), false, 'remote_task stays hidden until an operation task exists')
  } finally {
    if (child) { const done = new Promise(resolve => child!.once('close', resolve)); child.kill('SIGTERM'); await done }
    model.closeAllConnections()
    await new Promise<void>(resolve => model.close(() => resolve()))
    rmSync(root, { recursive: true, force: true })
  }
})

test('pivot.validate preserves primary validation error when releaseLease fails and verbTools propagate call signal & timeoutMs', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'redx-pivot-lease-'))
  const engine = await serveEngine({ root, port: 0, autoStart: false })
  try {
    const { project } = engine.store.createProject({ title: 'Pivot lease', origin: 'Fixture', goal: 'Verify error preservation' })
    const proxy = engine.operations.create(project.id, { kind: 'proxy', name: 'Pivot A', target: '127.0.0.1:1080', metadata: { provider: 'chisel' }, actor_type: 'human', actor: 'test' }).resource
    const runtime: VerbRuntime = { operations: engine.operations }
    const ctx = { projectId: project.id, worker: 'worker-1', stepId: null, runId: 'run-pivot', signal: new AbortController().signal }
    const originalValidate = engine.operations.pivots.validate.bind(engine.operations.pivots)
    const originalRelease = engine.operations.releaseLease.bind(engine.operations)
    try {
      engine.operations.pivots.validate = async () => { throw new Error('primary validate failure') }
      engine.operations.releaseLease = () => { throw new Error('409 stale lease during cleanup') }
      await assert.rejects(dispatchVerb(runtime, 'pivot.validate', { via: proxy.id }, ctx), /primary validate failure/)

      engine.operations.pivots.validate = async () => ({ route_id: proxy.id, reachable: true, endpoint: '127.0.0.1:1080', via: proxy.id, http_status: 200 })
      await assert.rejects(dispatchVerb(runtime, 'pivot.validate', { via: proxy.id }, ctx), /409 stale lease during cleanup/)
    } finally {
      engine.operations.pivots.validate = originalValidate
      engine.operations.releaseLease = originalRelease
    }

    const step = engine.store.addStep(project.id, { description: 'verb signal test', sourceIds: ['origin'] })
    const tools = verbTools({ store: engine.store, run: { id: 'run-sig', projectId: project.id, stepId: step.id } as any, worker: { name: 'worker-1' } as any, config: {} as any, signal: new AbortController().signal }, runtime)
    const remoteCmd = tools.find(t => t.name === 'remote_command')!
    assert.equal(remoteCmd.timeoutMs, 310_000)
    const shell = engine.operations.create(project.id, { kind: 'c2_session', name: 'Quiet beacon', target: '127.0.0.1', metadata: { connection_type: 'beacon', capabilities: ['command'] }, actor_type: 'human', actor: 'test' }).resource
    const callAbort = new AbortController()
    const pending = remoteCmd.execute('call-1', { command: 'id', via: shell.id }, callAbort.signal)
    callAbort.abort()
    await assert.rejects(pending, /Operation cancelled/)
  } finally {
    await engine.close()
    rmSync(root, { recursive: true, force: true })
  }
})
