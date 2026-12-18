import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import { Store } from '../src/store.ts'

function createSurfaceApp(surface: { nodes: any[]; edges: any[] }) {
  const context = vm.createContext({ window: {} as any })
  vm.runInContext(readFileSync(new URL('../../../static/fgs-overview.js', import.meta.url), 'utf8'), context)
  return {
    app: {
      ...context.window.redtraceOverview,
      fgs: { surface },
      renderOverview() {},
      highlightOverviewSelection() {},
    },
    helpers: context.window.redtraceSurfaceHelpers,
  }
}

test('3D surface view clones fgs.surface cleanly, encodes 4 statuses, filters by status, and computes focus with anchored facts', () => {
  const store = new Store(':memory:')
  try {
    const id = store.createProject({ title: 'Surface 3D', origin: '10.0.0.0/24', goal: 'Map surface' }).project.id
    const f1 = store.addFact(id, 'Scanned 10.0.0.5', { title: 'Port scan 10.0.0.5', surfaces: [{ handle: 'ip:10.0.0.5', status: 'done' }] })
    const f2 = store.addFact(id, 'Upload webshell', { title: 'Upload RCE', surfaces: [{ handle: 'endpoint:POST /api/upload', status: 'hit' }] })
    store.upsertSurface(id, {
      items: [
        { handle: 'service:10.0.0.5:8080(http)', status: 'in_progress' },
        { handle: 'cred:svc_backup', status: 'discovered' },
      ],
      edges: [
        { src: 'ip:10.0.0.5', dst: 'service:10.0.0.5:8080(http)', rel: 'contains' },
        { src: 'service:10.0.0.5:8080(http)', dst: 'endpoint:POST /api/upload', rel: 'contains' },
      ],
    })

    const surface = store.readSurface(id)
    const before = JSON.stringify(surface)
    const { app } = createSurfaceApp(surface)

    // Non-mutating clone + degree tracking
    const data = app.overviewData()
    assert.equal(data.nodes.length, 4)
    assert.equal(data.links.length, 2)
    assert.equal(data.nodes.find((n: any) => n.handle === 'cred:svc_backup').degree, 0)
    assert.equal(data.nodes.find((n: any) => n.handle === 'service:10.0.0.5:8080(http)').degree, 2)
    assert.equal(data.nodes.find((n: any) => n.handle === 'endpoint:POST /api/upload').radius, 6.8)
    data.nodes[0].x = 42
    data.links[0].source = data.nodes[0]
    assert.equal(JSON.stringify(surface), before, '3D force layout mutations must never leak into fgs.surface')

    // 4-state counts & filtering
    assert.deepEqual({ ...app.surfaceStatusCounts() }, { all: 4, discovered: 1, in_progress: 1, done: 1, hit: 1 })
    app.setSurfaceStatusFilter('hit')
    const hitOnly = app.overviewData()
    assert.deepEqual(hitOnly.nodes.map((n: any) => n.handle), ['endpoint:POST /api/upload'])
    assert.equal(hitOnly.links.length, 0)
    app.setSurfaceStatusFilter('all')

    // Search matches handle, prefix, and anchored fact titles literally
    app.overviewQuery = 'Upload RCE'
    assert.deepEqual(app.overviewSearchResults().map((n: any) => n.handle), ['endpoint:POST /api/upload'])
    app.overviewQuery = 'cred:'
    assert.deepEqual(app.overviewSearchResults().map((n: any) => n.handle), ['cred:svc_backup'])
    app.overviewQuery = '.*'
    assert.equal(app.overviewSearchResults().length, 0)

    // Focus drawer data includes incoming/outgoing edges and anchored facts for 2D FGS drill-down
    const focus = structuredClone(app.surfaceFocusOf('service:10.0.0.5:8080(http)'))
    assert.equal(focus.status, 'in_progress')
    assert.deepEqual(focus.incoming, [{ src: 'ip:10.0.0.5', rel: 'contains' }])
    assert.deepEqual(focus.outgoing, [{ dst: 'endpoint:POST /api/upload', rel: 'contains' }])

    const hitFocus = structuredClone(app.surfaceFocusOf('endpoint:POST /api/upload'))
    assert.deepEqual(hitFocus.facts, [{ id: f2.id, title: 'Upload RCE' }])
    const ipFocus = structuredClone(app.surfaceFocusOf('ip:10.0.0.5'))
    assert.deepEqual(ipFocus.facts, [{ id: f1.id, title: 'Port scan 10.0.0.5' }])
  } finally {
    store.close()
  }
})

test('prefix cluster force pulls isolated nodes toward distinct prefix anchors without disturbing connected nodes', () => {
  const { helpers } = createSurfaceApp({ nodes: [], edges: [] })
  const force = helpers.createPrefixClusterForce(0.1, 100)
  const nodes = [
    { id: 'cred:a', prefix: 'cred', degree: 0, x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0 },
    { id: 'bin:b', prefix: 'bin', degree: 0, x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0 },
    { id: 'ip:10.0.0.1', prefix: 'ip', degree: 2, x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0 },
  ]
  force.initialize(nodes)
  force(1.0)

  // Connected node velocity untouched
  assert.deepEqual([nodes[2].vx, nodes[2].vy, nodes[2].vz], [0, 0, 0])
  // Isolated nodes with different prefixes pulled toward distinct non-zero 3D directions
  assert.notDeepEqual([nodes[0].vx, nodes[0].vy, nodes[0].vz], [nodes[1].vx, nodes[1].vy, nodes[1].vz])
  assert.ok(Math.hypot(nodes[0].vx, nodes[0].vy, nodes[0].vz) > 0)
  assert.ok(Math.hypot(nodes[1].vx, nodes[1].vy, nodes[1].vz) > 0)
})

test('frontend consolidates to 2 Tabs [FGS 图 | 攻击面] and removes legacy fgs-surface/topology dead code', () => {
  assert.equal(existsSync(new URL('../../../static/fgs-surface.js', import.meta.url)), false, 'static/fgs-surface.js must be removed')
  const html = readFileSync(new URL('../../../static/index.html', import.meta.url), 'utf8')
  assert.match(html, /setFgsMode\('graph'\).*FGS 图/)
  assert.match(html, /setFgsMode\('surface'\).*攻击面/)
  assert.match(html, /setFgsMode\('graph'\);selectFgsNode\('fact',fact\.id\)/)
  assert.doesNotMatch(html, /fgs-surface\.js|redtraceSurface|attackSurface|fgs\.topology|cyTopo|cySurface|fgs-surface-meter|setFgsMode\('coverage'\)|setFgsMode\('topology'\)|setFgsMode\('overview'\)/)
})
