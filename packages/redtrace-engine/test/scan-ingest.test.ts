import test from 'node:test'
import assert from 'node:assert/strict'
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Store } from '../src/store.ts'
import { projectFrontier } from '../src/coverage.ts'
import { graphTools } from '../src/runner.ts'
import { parseBbotJsonl, parseNmapXml, parseScope, resolveScanFile } from '../src/scan-ingest.ts'
import type { EngineConfig, Fact, Worker } from '../src/types.ts'

const worker: Worker = { name: 'scanner-worker', backend: 'mock', provider: 'mock', model: 'mock', enabled: true, maxRunning: 2, priority: 0 }

const SAMPLE_NMAP_XML = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE nmaprun>
<nmaprun scanner="nmap">
  <host>
    <status state="up"/>
    <address addr="10.0.0.5" addrtype="ipv4"/>
    <hostnames><hostname name="web01.internal.local" type="PTR"/></hostnames>
    <ports>
      <port protocol="tcp" portid="80">
        <state state="open"/>
        <service name="http" product="nginx" version="1.18.0" extrainfo="Ubuntu banner-xyz"/>
        <script id="http-title" output="Welcome to Admin Panel"/>
      </port>
      <port protocol="tcp" portid="443">
        <state state="open"/>
        <service name="https" product="nginx" version="1.18.0"/>
      </port>
      <port protocol="tcp" portid="22">
        <state state="closed"/>
        <service name="ssh"/>
      </port>
    </ports>
  </host>
  <host>
    <status state="up"/>
    <address addr="192.168.99.9" addrtype="ipv4"/>
    <hostnames><hostname name="outside.example.org" type="PTR"/></hostnames>
    <ports>
      <port protocol="tcp" portid="8080"><state state="open"/><service name="http"/></port>
    </ports>
  </host>
</nmaprun>
`

test('ingest_scan parses nmap -oX: in-scope service/host handles become candidate atoms, banner/PTR and out-of-scope stay inert', async () => {
  const work = mkdtempSync(path.join(os.tmpdir(), 'redtrace-scan-nmap-'))
  const store = new Store(':memory:')
  try {
    const p = store.createProject({ mode: 'standard', title: 'Scan', origin: 'Authorized scope: 10.0.0.0/24', goal: 'Enumerate target' }).project
    const g = store.projectGraphs(p.id)[0]
    const s = store.forGraph(p.id, g.id)
    const step = s.addStep(p.id, { description: 'run nmap', sourceIds: [g.originId] })
    const run = store.claim(p.id, 'execute', worker, step.id)
    run.workspaceRoot = work
    store.saveRun(run)

    mkdirSync(path.join(work, 'scans'), { recursive: true })
    writeFileSync(path.join(work, 'scans', 'out.xml'), SAMPLE_NMAP_XML)

    const tools = graphTools({ store: s, run, worker, config: { workspaceRoot: work, maxSteps: null } as EngineConfig, signal: new AbortController().signal }, () => {})
    const ingest = tools.find(t => t.name === 'ingest_scan')!
    assert.ok(ingest, 'executor has ingest_scan tool')

    // Planner must NOT have ingest_scan
    const planRun = s.claim(p.id, 'plan', worker)
    const planTools = graphTools({ store: s, run: planRun, worker, config: { workspaceRoot: work, maxSteps: null } as EngineConfig, signal: new AbortController().signal }, () => {})
    assert.ok(!planTools.some(t => t.name === 'ingest_scan'), 'planner must not receive ingest_scan')

    const res = (await ingest.execute('scan1', { format: 'nmap-xml', path: 'scans/out.xml' }) as any).details
    assert.equal(res.candidateCount, 3)
    assert.deepEqual(res.handles.sort(), ['host:10.0.0.5', 'service:10.0.0.5:443/tcp', 'service:10.0.0.5:80/tcp'])
    assert.equal(res.outOfScopeCount, 1)
    assert.ok(res.inertFactIds.length >= 1)

    // Verify frontier atoms: only in-scope host/service handles, all discovered with empty action
    const view = projectFrontier(s.graph(p.id))
    assert.deepEqual(view.byHandle.map(h => h.handle).sort(), ['host:10.0.0.5', 'service:10.0.0.5:443/tcp', 'service:10.0.0.5:80/tcp'])
    assert.ok(view.byHandle.every(h => h.counts.discovered === 1 && h.atoms[0].action === ''))
    // Out-of-scope host, PTR, and banners must NOT appear as atoms
    assert.ok(!view.byHandle.some(h => h.handle.includes('192.168.99.9') || h.handle.includes('web01.internal.local') || h.handle.includes('banner-xyz')))

    // Banner and PTR details must be retained in inert fact descriptions
    const inertFacts = res.inertFactIds.map((id: string) => s.node<Fact>(p.id, id, 'fact'))
    const inertText = inertFacts.map((f: Fact) => f.description).join('\n')
    assert.match(inertText, /web01\.internal\.local/)
    assert.match(inertText, /Ubuntu banner-xyz/)
    assert.match(inertText, /Welcome to Admin Panel/)
    assert.match(inertText, /192\.168\.99\.9/)
    assert.ok(inertFacts.every((f: Fact) => f.observation === undefined), 'inert facts have no observation')
  } finally {
    store.close()
    rmSync(work, { recursive: true, force: true })
  }
})

test('parseBbotJsonl separates scope_distance===0 assets from inert intel and counts overlong/invalid lines', () => {
  const scope = parseScope('Target example.com and 10.0.0.5')
  const overlong = JSON.stringify({ type: 'URL', scope_distance: 0, data: 'https://example.com/' + 'a'.repeat(70_000) })
  const jsonl = [
    JSON.stringify({ type: 'DNS_NAME', scope_distance: 0, data: 'api.example.com' }),
    JSON.stringify({ type: 'IP_ADDRESS', scope_distance: 0, data: '10.0.0.5' }),
    JSON.stringify({ type: 'OPEN_TCP_PORT', scope_distance: 0, data: '10.0.0.5:8443' }),
    JSON.stringify({ type: 'URL', scope_distance: 0, data: 'https://api.example.com/v1/login' }),
    JSON.stringify({ type: 'DNS_NAME', scope_distance: 1, data: 'cdn.other.net' }),
    JSON.stringify({ type: 'TECHNOLOGY', scope_distance: 0, data: 'nginx 1.18' }),
    overlong,
    'not valid json {',
    '42',
  ].join('\n')

  const parsed = parseBbotJsonl(jsonl, scope)
  assert.deepEqual(parsed.candidates.map(c => c.handle).sort(), [
    'endpoint:https://api.example.com/v1/login',
    'host:10.0.0.5',
    'host:api.example.com',
    'service:10.0.0.5:8443/tcp',
  ])
  assert.equal(parsed.outOfScopeCount, 1)
  assert.equal(parsed.nonAssetCount, 1)
  assert.equal(parsed.skippedOverlong, 1)
  assert.equal(parsed.skippedInvalid, 2)
  assert.ok(parsed.inertDetails.some(line => line.includes('cdn.other.net')))
  assert.ok(parsed.inertDetails.some(line => line.includes('nginx 1.18')))
})

test('resolveScanFile rejects path traversal, absolute paths, symlinks and hardlinks', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'redtrace-scan-path-'))
  const work = path.join(root, 'work')
  mkdirSync(work, { recursive: true })
  const outside = path.join(root, 'outside.xml')
  writeFileSync(outside, SAMPLE_NMAP_XML)
  const regular = path.join(work, 'ok.xml')
  writeFileSync(regular, SAMPLE_NMAP_XML)
  const sym = path.join(work, 'sym.xml')
  symlinkSync(regular, sym)
  const hard = path.join(work, 'hard.xml')
  linkSync(outside, hard)

  try {
    assert.equal(resolveScanFile(work, 'ok.xml'), path.join(path.dirname(resolveScanFile(work, 'ok.xml')), 'ok.xml'))
    assert.throws(() => resolveScanFile(work, '../outside.xml'), /traverse outside/)
    assert.throws(() => resolveScanFile(work, outside), /must be relative/)
    assert.throws(() => resolveScanFile(work, 'sym.xml'), /Symbolic links are not allowed/)
    assert.throws(() => resolveScanFile(work, 'hard.xml'), /Hard-linked files are not allowed/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('parseNmapXml skips overlong lines and rejects non-nmap payload', () => {
  const scope = parseScope('10.0.0.5')
  const invalid = parseNmapXml('plain text without xml', scope)
  assert.equal(invalid.candidates.length, 0)
  assert.equal(invalid.skippedInvalid, 1)

  const withOverlong = `${SAMPLE_NMAP_XML}\n<!-- ${'x'.repeat(70_000)} -->`
  const parsed = parseNmapXml(withOverlong, scope)
  assert.equal(parsed.skippedOverlong, 1)
  assert.ok(parsed.candidates.some(c => c.handle === 'service:10.0.0.5:80/tcp'))
})
