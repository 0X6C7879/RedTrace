import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Store } from '../src/store.ts'
import { normalizeSurfaceHandle, surfacePrefix, formatSurfaceText } from '../src/surface.ts'
import { graphTools } from '../src/runner.ts'
import { serveEngine } from '../src/index.ts'
import { legionMission } from '../src/legion-missions.ts'
import type { EngineConfig, Worker } from '../src/types.ts'

const worker: Worker = {
  name: 'surface-fixture',
  provider: 'mock',
  model: 'mock',
  enabled: true,
  maxRunning: 4,
  priority: 0,
  backend: 'mock',
  roles: ['planner', 'worker', 'general', 'soldier'],
}

test('normalizeSurfaceHandle normalizes ARTEX prefixes while preserving case-sensitive paths & code symbols', () => {
  assert.equal(normalizeSurfaceHandle('  ROOT_DOMAIN:Corp.COM.  '), 'root_domain:corp.com')
  assert.equal(normalizeSurfaceHandle('SubDomain:API.Corp.Com.'), 'subdomain:api.corp.com')
  assert.equal(normalizeSurfaceHandle('IP:2001:DB8::1'), 'ip:2001:db8::1')
  assert.equal(normalizeSurfaceHandle('CIDR:10.10.2.0/24'), 'cidr:10.10.2.0/24')
  assert.equal(normalizeSurfaceHandle('Service:API.Corp.Com.:8080(HTTP)'), 'service:api.corp.com:8080(http)')
  assert.equal(normalizeSurfaceHandle('service:10.0.0.5:445/SMB'), 'service:10.0.0.5:445(smb)')
  assert.equal(normalizeSurfaceHandle('endpoint:post   /api/Auth/Login'), 'endpoint:POST /api/Auth/Login')
  assert.equal(normalizeSurfaceHandle('pivot:SOCKS:Bastion.Corp.Local.'), 'pivot:socks:bastion.corp.local')
  assert.equal(normalizeSurfaceHandle('FN:FileController.download'), 'fn:FileController.download')
  assert.equal(normalizeSurfaceHandle('cred:Svc_Backup@corp.local'), 'cred:Svc_Backup@corp.local')
  assert.equal(surfacePrefix('endpoint:POST /api/login'), 'endpoint')
  assert.equal(surfacePrefix('bare-handle'), 'other')
})

test('surface CRUD: idempotent upsert, auto-create edge endpoints, cascade delete, and zero planningRevision bump', () => {
  const store = new Store(':memory:')
  try {
    const project = store.createProject({ title: 'Dual Graph', origin: '10.10.0.0/16', goal: 'Map & test surface' }).project
    const graphId = store.projectGraphs(project.id)[0].id
    const scoped = store.forGraph(project.id, graphId)

    const revBefore = store.project(project.id).planningRevision
    const graphRevBefore = store.projectGraph(project.id, graphId).revision
    let changeEmits = 0
    store.changes.on('change', () => { changeEmits++ })

    const f1 = scoped.addFact(project.id, 'Port scan found 8080 open', { title: 'Port scan 10.0.0.5' })
    const revAfterFact = store.project(project.id).planningRevision
    assert.equal(revAfterFact, revBefore + 1)

    // First upsert sets status='in_progress' and anchors f1
    const r1 = scoped.upsertSurface(project.id, {
      items: [{ handle: 'ip:10.0.0.5', status: 'in_progress', factIds: [f1.id] }],
      edges: [{ src: 'ip:10.0.0.5', dst: 'service:10.0.0.5:8080(HTTP)', rel: 'contains' }],
    })
    assert.deepEqual(r1.createdHandles.sort(), ['ip:10.0.0.5', 'service:10.0.0.5:8080(http)'])
    assert.equal(r1.edgesCreated, 1)

    // Writing surface MUST NOT bump planningRevision or graph.revision
    assert.equal(store.project(project.id).planningRevision, revAfterFact)
    assert.equal(store.projectGraph(project.id, graphId).revision, graphRevBefore + 1)
    const planner = store.projectGraph(project.id, graphId).planner!
    const eventsBeforeAck = store.events(project.id, 0, 500, undefined, true)
    assert.ok(!eventsBeforeAck.some(e => e.type === 'surface.updated'), 'surface.updated stays excluded from STATE_EVENT_SQL')
    assert.ok(store.events(project.id, 0, 500, undefined, false).some(e => e.type === 'surface.updated'), 'surface.updated is recorded in events table')

    // Re-upserting without status preserves existing status ('in_progress') and does not duplicate node/edge/anchor
    const r2 = scoped.upsertSurface(project.id, {
      items: [{ handle: '  IP:10.0.0.5 ', factIds: [f1.id] }],
      edges: [{ src: 'ip:10.0.0.5', dst: 'service:10.0.0.5:8080(http)', rel: 'contains' }],
    })
    assert.deepEqual(r2.createdHandles, [])
    assert.equal(r2.edgesCreated, 0)

    const surface = scoped.readSurface(project.id)
    assert.equal(surface.nodes.length, 2)
    assert.equal(surface.edges.length, 1)
    const ipNode = surface.nodes.find(n => n.handle === 'ip:10.0.0.5')!
    const svcNode = surface.nodes.find(n => n.handle === 'service:10.0.0.5:8080(http)')!
    assert.equal(ipNode.status, 'in_progress')
    assert.deepEqual(ipNode.facts, [{ id: f1.id, title: 'Port scan 10.0.0.5' }])
    assert.equal(svcNode.status, 'discovered', 'auto-created edge endpoint defaults to discovered')

    // Deleting a Fact cascades its surface_anchors row while keeping the surface node intact
    store.db.prepare('DELETE FROM nodes WHERE project_id=? AND id=?').run(project.id, f1.id)
    const afterFactDelete = scoped.readSurface(project.id)
    assert.equal(afterFactDelete.nodes.find(n => n.handle === 'ip:10.0.0.5')!.facts.length, 0)

    // Deleting the Project cascades surface_nodes, surface_edges, and surface_anchors
    store.db.prepare('DELETE FROM projects WHERE id=?').run(project.id)
    assert.equal((store.db.prepare('SELECT COUNT(*) AS n FROM surface_nodes').get() as { n: number }).n, 0)
    assert.equal((store.db.prepare('SELECT COUNT(*) AS n FROM surface_edges').get() as { n: number }).n, 0)
    assert.equal((store.db.prepare('SELECT COUNT(*) AS n FROM surface_anchors').get() as { n: number }).n, 0)
    assert.equal(store.db.prepare('PRAGMA foreign_key_check').all().length, 0)
    void planner; void changeEmits
  } finally {
    store.close()
  }
})

test('mark_surface & read_surface are shared by Planner and Worker; read_surface is neutral and never folds done', async () => {
  const store = new Store(':memory:')
  const config = { workspaceRoot: os.tmpdir(), maxSteps: 4 } as EngineConfig
  try {
    const project = store.createProject({ mode: 'standard', title: 'Shared Surface', origin: '10.0.0.5', goal: 'Explore' }).project
    const graph = store.projectGraphs(project.id)[0]
    const scoped = store.forGraph(project.id, graph.id)

    const planRun = scoped.claim(project.id, 'plan', worker)
    const planTools = graphTools({ store: scoped, run: planRun, worker, config, signal: new AbortController().signal }, () => {})
    const step = scoped.addStep(project.id, { description: 'probe', sourceIds: [graph.originId] })
    const execRun = store.claim(project.id, 'execute', worker, step.id)
    const execTools = graphTools({ store: scoped, run: execRun, worker, config, signal: new AbortController().signal }, () => {})

    // Both Planner and Worker get mark_surface and read_surface; neither gets read_frontier
    for (const tools of [planTools, execTools]) {
      assert.ok(tools.some(t => t.name === 'mark_surface'))
      assert.ok(tools.some(t => t.name === 'read_surface'))
      assert.ok(!tools.some(t => t.name === 'read_frontier'))
    }

    // Worker submits a Fact with surfaces[] atomic anchoring
    const submitFact = execTools.find(t => t.name === 'submit_fact')!
    const f1 = (await submitFact.execute('c1', {
      title: 'Auth login negative',
      description: 'Tested SQLi & brute force on /api/login, negative',
      evidence: [{ description: 'http log' }],
      surfaces: [{ handle: 'endpoint:post /api/login', status: 'done' }],
    }) as any).details
    const f2 = (await submitFact.execute('c2', {
      title: 'Upload RCE confirmed',
      description: 'Unrestricted upload -> webshell',
      evidence: [{ description: 'webshell proof' }],
      surfaces: [{ handle: 'endpoint:POST /api/upload', status: 'hit' }],
    }) as any).details

    // Planner marks additional nodes and edges via mark_surface
    const planMark = planTools.find(t => t.name === 'mark_surface')!
    await planMark.execute('m1', {
      items: [
        { handle: 'ip:10.0.0.5', status: 'done' },
        { handle: 'ip:10.10.2.15', status: 'in_progress' },
        { handle: 'cred:svc_backup', status: 'discovered' },
      ],
      edges: [
        { src: 'ip:10.0.0.5', dst: 'service:10.0.0.5:8080(http)', rel: 'contains' },
        { src: 'service:10.0.0.5:8080(http)', dst: 'endpoint:POST /api/login', rel: 'contains' },
        { src: 'service:10.0.0.5:8080(http)', dst: 'endpoint:POST /api/upload', rel: 'contains' },
        { src: 'ip:10.0.0.5', dst: 'ip:10.10.2.15', rel: 'reaches' },
      ],
    })

    const readSurface = planTools.find(t => t.name === 'read_surface')!
    const full = await readSurface.execute('r1', {}) as any
    const text: string = full.content[0].text
    assert.match(text, /\[SURFACE\] total=6 \(discovered=2, in_progress=1, done=2, hit=1\)/)
    assert.match(text, /- endpoint:POST \/api\/login \[done\] <- f\d+\(Auth login negative\)/)
    assert.match(text, /- endpoint:POST \/api\/upload \[hit\] <- f\d+\(Upload RCE confirmed\)/)
    assert.match(text, /- ip:10\.0\.0\.5 \[done\]/)
    assert.match(text, /- ip:10\.0\.0\.5 --reaches--> ip:10\.10\.2\.15/)
    assert.doesNotMatch(text, /建议|推荐|next step|converg/i)

    // Filter by status and prefix
    const onlyEndpoints = (await readSurface.execute('r2', { prefix: 'endpoint:' }) as any).details
    assert.deepEqual(onlyEndpoints.nodes.map((n: any) => n.handle).sort(), ['endpoint:POST /api/login', 'endpoint:POST /api/upload'])
    const onlyDone = (await readSurface.execute('r3', { status: ['done'] }) as any).details
    assert.ok(onlyDone.nodes.every((n: any) => n.status === 'done'))
    assert.equal(onlyDone.nodes.length, 2)
    void f1; void f2
    assert.equal(typeof formatSurfaceText(onlyDone), 'string')
  } finally {
    store.close()
  }
})

test('GET /v2/projects/:project/graph returns symmetric dual-graph { fgs, surface } without attackSurface or topology', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'redtrace-dual-api-'))
  const engine = await serveEngine({ root, port: 0, autoStart: false })
  const base = 'http://127.0.0.1:' + (engine.server.address() as any).port
  try {
    const created = await (await fetch(`${base}/v2/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'standard', title: 'Dual API', origin: '10.0.0.5', goal: 'Verify API' }),
    })).json() as any
    const projectId = created.project.id
    const fact = engine.store.addFact(projectId, 'HTTP service on 8080', {
      title: 'HTTP 8080 fingerprint',
      surfaces: [{ handle: 'service:10.0.0.5:8080(http)', status: 'in_progress' }],
    })
    engine.store.upsertSurface(projectId, {
      edges: [{ src: 'ip:10.0.0.5', dst: 'service:10.0.0.5:8080(http)', rel: 'contains' }],
    })

    const res = await fetch(`${base}/v2/projects/${projectId}/graph`)
    assert.equal(res.status, 200)
    const data = await res.json() as any

    assert.equal(data.attackSurface, undefined, 'legacy attackSurface must be removed')
    assert.equal(data.topology, undefined, 'legacy topology must be removed')
    assert.ok(Array.isArray(data.fgs.nodes) && data.fgs.nodes.length >= 2)
    assert.ok(Array.isArray(data.fgs.edges))
    assert.equal(data.surface.nodes.length, 2)
    assert.deepEqual(data.surface.edges, [{ src: 'ip:10.0.0.5', dst: 'service:10.0.0.5:8080(http)', rel: 'contains' }])
    const svc = data.surface.nodes.find((n: any) => n.handle === 'service:10.0.0.5:8080(http)')
    assert.equal(svc.prefix, 'service')
    assert.equal(svc.status, 'in_progress')
    assert.deepEqual(svc.factIds, [fact.id])
    assert.deepEqual(svc.facts, [{ id: fact.id, title: 'HTTP 8080 fingerprint' }])
    assert.equal(typeof svc.updatedAt, 'number')
  } finally {
    await engine.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('Planner and Worker System Prompts include §4.1-§4.4 surface guidance without legacy observation rules', () => {
  for (const [role, mode] of [['planner', 'standard'], ['worker', 'standard'], ['general', 'benchmark'], ['soldier', 'benchmark']] as const) {
    const prompt = legionMission(role, mode)
    assert.match(prompt, /攻击面结构图/)
    assert.match(prompt, /独立入口、资产、能力或信任边界/)
    assert.match(prompt, /root_domain:/)
    assert.match(prompt, /endpoint:POST \/api\/auth\/login/)
    assert.match(prompt, /fn:FileController\.download/)
    assert.match(prompt, /--contains-->/)
    assert.doesNotMatch(prompt, /leavesUntested|payloadClass="reachability"|subjectKind|read_frontier/)
  }
})
