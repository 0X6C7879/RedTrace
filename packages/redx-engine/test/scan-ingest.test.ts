import test from 'node:test'
import assert from 'node:assert/strict'
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Store } from '../src/store.ts'
import { graphTools, livePlan } from '../src/runner.ts'
import { INERT_SCAN_CREATOR, SCAN_SUMMARY_CREATOR } from '../src/graph-content.ts'
import { ingestScanFile, isInScope, parseBbotJsonl, parseGhidraJson, parseNmSymbols, parseNmapXml, parseScope, resolveScanFile } from '../src/scan-ingest.ts'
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

test('ingest_scan parses nmap -oX directly into surface_nodes/surface_edges + 1 summary Fact; banners/PTR/out-of-scope stay inert', async () => {
  const work = mkdtempSync(path.join(os.tmpdir(), 'redx-scan-nmap-'))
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

    const planRun = s.claim(p.id, 'plan', worker)
    const planTools = graphTools({ store: s, run: planRun, worker, config: { workspaceRoot: work, maxSteps: null } as EngineConfig, signal: new AbortController().signal }, () => {})
    assert.ok(!planTools.some(t => t.name === 'ingest_scan'), 'planner must not receive ingest_scan')

    const res = (await ingest.execute('scan1', { format: 'nmap-xml', path: 'scans/out.xml' }) as any).details
    assert.equal(res.newHandleCount, 3)
    assert.equal(res.edgesCreated, 2)
    assert.ok(res.summaryFactId, 'writes exactly one summary Fact')
    assert.deepEqual(res.handles.sort(), ['ip:10.0.0.5', 'service:10.0.0.5:443(https)', 'service:10.0.0.5:80(http)'])
    assert.equal(res.outOfScopeCount, 1)
    assert.ok(res.inertFactIds.length >= 1)

    // Verify surface graph directly
    const surface = s.readSurface(p.id)
    assert.deepEqual(surface.nodes.map(n => n.handle).sort(), ['ip:10.0.0.5', 'service:10.0.0.5:443(https)', 'service:10.0.0.5:80(http)'])
    assert.ok(surface.nodes.every(n => n.status === 'discovered'))
    assert.deepEqual(surface.edges.map(e => `${e.src} --${e.rel}--> ${e.dst}`).sort(), [
      'ip:10.0.0.5 --contains--> service:10.0.0.5:443(https)',
      'ip:10.0.0.5 --contains--> service:10.0.0.5:80(http)',
    ])
    assert.ok(!surface.nodes.some(n => n.handle.includes('192.168.99.9') || n.handle.includes('web01.internal.local') || n.handle.includes('banner-xyz')))

    // Only 1 summary Fact (not 3 per-asset candidate Facts) added to FGS alongside origin
    const nonInertFacts = s.nodes<Fact>(p.id, ['fact'], { context: true })
    assert.equal(nonInertFacts.filter(f => f.id === res.summaryFactId).length, 1)

    // Banner and PTR details must be retained in inert fact descriptions
    const inertFacts = res.inertFactIds.map((id: string) => s.node<Fact>(p.id, id, 'fact'))
    const inertText = inertFacts.map((f: Fact) => f.description).join('\n')
    assert.match(inertText, /web01\.internal\.local/)
    assert.match(inertText, /Ubuntu banner-xyz/)
    assert.match(inertText, /Welcome to Admin Panel/)
    assert.match(inertText, /192\.168\.99\.9/)
  } finally {
    store.close()
    rmSync(work, { recursive: true, force: true })
  }
})

test('parseBbotJsonl builds ARTEX-aligned hierarchy + contains edges and counts overlong/invalid lines', () => {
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
  assert.deepEqual([...new Set(parsed.items.map(c => c.handle))].sort(), [
    'endpoint:GET /v1/login',
    'ip:10.0.0.5',
    'service:10.0.0.5:8443(tcp)',
    'service:api.example.com:443(https)',
    'subdomain:api.example.com',
  ])
  assert.ok(parsed.edges.some(e => e.src === 'root_domain:example.com' && e.dst === 'subdomain:api.example.com' && e.rel === 'contains'))
  assert.ok(parsed.edges.some(e => e.src === 'service:api.example.com:443(https)' && e.dst === 'endpoint:GET /v1/login' && e.rel === 'contains'))
  assert.equal(parsed.outOfScopeCount, 1)
  assert.equal(parsed.nonAssetCount, 1)
  assert.equal(parsed.skippedOverlong, 1)
  assert.equal(parsed.skippedInvalid, 2)
  assert.ok(parsed.inertDetails.some(line => line.includes('cdn.other.net')))
  assert.ok(parsed.inertDetails.some(line => line.includes('nginx 1.18')))
})

test('resolveScanFile rejects path traversal, absolute paths, symlinks and hardlinks', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'redx-scan-path-'))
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
  assert.equal(invalid.items.length, 0)
  assert.equal(invalid.skippedInvalid, 1)

  const withOverlong = `${SAMPLE_NMAP_XML}\n<!-- ${'x'.repeat(70_000)} -->`
  const parsed = parseNmapXml(withOverlong, scope)
  assert.equal(parsed.skippedOverlong, 1)
  assert.ok(parsed.items.some(c => c.handle === 'service:10.0.0.5:80(http)'))
})

test('I1: inert scan facts stay folded out of read_graph context unless referenced by an active Step, while summary Fact stays visible', async () => {
  const work = mkdtempSync(path.join(os.tmpdir(), 'redx-scan-i1-'))
  const store = new Store(':memory:')
  try {
    const p = store.createProject({ mode: 'standard', title: 'Inert Folding', origin: 'Authorized scope: 10.0.0.0/24', goal: 'Test folding' }).project
    const g = store.projectGraphs(p.id)[0]
    const s = store.forGraph(p.id, g.id)
    const step = s.addStep(p.id, { description: 'run nmap', sourceIds: [g.originId] })
    const run = store.claim(p.id, 'execute', worker, step.id)
    run.workspaceRoot = work
    store.saveRun(run)

    writeFileSync(path.join(work, 'scan.xml'), SAMPLE_NMAP_XML)
    const tools = graphTools({ store: s, run, worker, config: { workspaceRoot: work, maxSteps: null } as EngineConfig, signal: new AbortController().signal }, () => {})
    const ingest = tools.find(t => t.name === 'ingest_scan')!
    const readGraph = tools.find(t => t.name === 'read_graph')!

    const normalFact = s.addFact(p.id, 'Verified normal application fact', { stepId: step.id, creator: 'worker', evidence: [{ description: 'manual' }] })
    const res = (await ingest.execute('scan1', { format: 'nmap-xml', path: 'scan.xml' }) as any).details
    const inertId: string = res.inertFactIds[0]

    assert.equal(s.node<Fact>(p.id, inertId, 'fact').creator, INERT_SCAN_CREATOR)
    assert.equal(s.node<Fact>(p.id, res.summaryFactId, 'fact').creator, SCAN_SUMMARY_CREATOR)
    assert.equal(s.node<Fact>(p.id, res.summaryFactId, 'fact').producerRunId, run.id)

    const full = (await readGraph.execute('full', {}) as any).details
    const fullIds = new Set(full.facts.map((f: Fact) => f.id))
    assert.ok(fullIds.has(normalFact.id), 'normal fact remains visible')
    assert.ok(fullIds.has(res.summaryFactId), 'single summary fact remains visible')
    assert.ok(!fullIds.has(inertId), 'inert scan fact is folded out of full read_graph')

    const byId = (await readGraph.execute('byId', { id: inertId }) as any).details
    assert.equal(byId.id, inertId)

    s.addStep(p.id, { description: 'inspect inert banner', sourceIds: [inertId] })
    const withActiveRef = (await readGraph.execute('withRef', {}) as any).details
    assert.ok(withActiveRef.facts.some((f: Fact) => f.id === inertId), 'inert fact referenced by active Step remains visible')
  } finally {
    store.close()
    rmSync(work, { recursive: true, force: true })
  }
})

test('I4: ingesting the same scan file twice is idempotent on surface_nodes and creates no duplicate summary Fact', async () => {
  const work = mkdtempSync(path.join(os.tmpdir(), 'redx-scan-i4-'))
  const store = new Store(':memory:')
  try {
    const p = store.createProject({ mode: 'standard', title: 'Dedupe Ingest', origin: 'Authorized scope: 10.0.0.0/24', goal: 'Test dedupe' }).project
    const g = store.projectGraphs(p.id)[0]
    const s = store.forGraph(p.id, g.id)
    const step = s.addStep(p.id, { description: 'run nmap', sourceIds: [g.originId] })
    const run = store.claim(p.id, 'execute', worker, step.id)
    run.workspaceRoot = work
    store.saveRun(run)

    writeFileSync(path.join(work, 'scan.xml'), SAMPLE_NMAP_XML)
    const tools = graphTools({ store: s, run, worker, config: { workspaceRoot: work, maxSteps: null } as EngineConfig, signal: new AbortController().signal }, () => {})
    const ingest = tools.find(t => t.name === 'ingest_scan')!

    const first = (await ingest.execute('scan1', { format: 'nmap-xml', path: 'scan.xml' }) as any).details
    assert.equal(first.newHandleCount, 3)
    assert.ok(first.summaryFactId)

    const second = (await ingest.execute('scan2', { format: 'nmap-xml', path: 'scan.xml' }) as any).details
    assert.equal(second.newHandleCount, 0)
    assert.equal(second.edgesCreated, 0)
    assert.equal(second.summaryFactId, null)

    assert.equal(s.readSurface(p.id).nodes.length, 3, 'surface graph holds no duplicates across repeated ingestion')
  } finally {
    store.close()
    rmSync(work, { recursive: true, force: true })
  }
})

test('I5: parseScope and isInScope support IPv6 literals (compressed/expanded) and IPv6 CIDRs with fail-closed behavior', () => {
  const literalScope = parseScope('Target literal 2001:db8::1 and loopback ::1')
  assert.equal(isInScope('2001:db8::1', literalScope), true)
  assert.equal(isInScope('2001:0db8:0000:0000:0000:0000:0000:0001', literalScope), true)
  assert.equal(isInScope('http://[2001:db8::1]:8443/login', literalScope), true)
  assert.equal(isInScope('::1', literalScope), true)
  assert.equal(isInScope('2001:db8::2', literalScope), false)

  const cidrScope = parseScope('Authorized IPv6 block: 2001:db8:abcd::/48')
  assert.equal(isInScope('2001:db8:abcd::42', cidrScope), true)
  assert.equal(isInScope('2001:db8:abcd:ffff::1', cidrScope), true)
  assert.equal(isInScope('2001:db8:abce::1', cidrScope), false)

  assert.equal(isInScope('2001:db8::1', parseScope('no targets here')), false)
})

test('ingest_scan supports ghidra-json (ExportFunctions & ExportCalls) and nm-symbols for binary/reverse surface ingestion', async () => {
  const ghidraFuncs = JSON.stringify({
    program: 'validator',
    architecture: 'x86',
    functions: [
      { name: '_start', address: '0x1000', isExternal: false, isThunk: false, calls: ['main'] },
      { name: 'printf', address: '0x1010', isExternal: true, isThunk: true, calls: [] },
      { name: 'main', address: '0x1100', isExternal: false, isThunk: false, calls: ['vm_dispatcher', 'printf'] },
      { name: 'vm_dispatcher', address: '0x1200', isExternal: false, isThunk: false, calls: ['check_key'] },
      { name: 'check_key', address: '0x1300', isExternal: false, isThunk: false, calls: [] },
    ],
  })
  const parsedFuncs = parseGhidraJson(ghidraFuncs)
  assert.deepEqual(parsedFuncs.items.map(i => i.handle).sort(), ['bin:validator', 'fn:validator!check_key', 'fn:validator!main', 'fn:validator!vm_dispatcher'])
  assert.deepEqual(parsedFuncs.edges.map(e => `${e.src} --${e.rel}--> ${e.dst}`).sort(), [
    'bin:validator --contains--> fn:validator!check_key',
    'bin:validator --contains--> fn:validator!main',
    'bin:validator --contains--> fn:validator!vm_dispatcher',
    'fn:validator!main --calls--> fn:validator!vm_dispatcher',
    'fn:validator!vm_dispatcher --calls--> fn:validator!check_key',
  ])
  assert.equal(parsedFuncs.nonAssetCount, 2)

  const ghidraCalls = JSON.stringify({
    program: 'gateway_fw',
    callGraph: {
      handle_cmd: { address: '0x401000', calls: ['parse_packet'] },
      parse_packet: { address: '0x401200', calls: [] },
      frame_dummy: { address: '0x400900', calls: [] },
    },
  })
  const parsedCalls = parseGhidraJson(ghidraCalls)
  assert.deepEqual(parsedCalls.items.map(i => i.handle).sort(), ['bin:gateway_fw', 'fn:gateway_fw!handle_cmd', 'fn:gateway_fw!parse_packet'])
  assert.ok(parsedCalls.edges.some(e => e.src === 'fn:gateway_fw!handle_cmd' && e.dst === 'fn:gateway_fw!parse_packet' && e.rel === 'calls'))

  const nmOutput = [
    '                 U system@GLIBC_2.2.5',
    '0000000000401000 T _start',
    '0000000000401120 T handle_put',
    '0000000000401280 t lru_evict',
    '0000000000404010 D global_buf',
  ].join('\n')
  const parsedNm = parseNmSymbols(nmOutput, 'lru_cache')
  assert.deepEqual(parsedNm.items.map(i => i.handle).sort(), ['bin:lru_cache', 'fn:lru_cache!handle_put', 'fn:lru_cache!lru_evict'])
  assert.deepEqual(parsedNm.edges.map(e => `${e.src} --${e.rel}--> ${e.dst}`).sort(), [
    'bin:lru_cache --contains--> fn:lru_cache!handle_put',
    'bin:lru_cache --contains--> fn:lru_cache!lru_evict',
  ])

  const work = mkdtempSync(path.join(os.tmpdir(), 'redx-scan-bin-'))
  const store = new Store(':memory:')
  try {
    const p = store.createProject({ mode: 'standard', title: 'Reverse Ingest', origin: 'Local binary analysis', goal: 'Reverse validator' }).project
    const g = store.projectGraphs(p.id)[0]
    const s = store.forGraph(p.id, g.id)
    const step = s.addStep(p.id, { description: 'export ghidra', sourceIds: [g.originId] })
    const run = store.claim(p.id, 'execute', worker, step.id)
    run.workspaceRoot = work
    store.saveRun(run)

    writeFileSync(path.join(work, 'validator_functions.json'), ghidraFuncs)
    writeFileSync(path.join(work, 'lru.nm'), nmOutput)
    const tools = graphTools({ store: s, run, worker, config: { workspaceRoot: work, maxSteps: null } as EngineConfig, signal: new AbortController().signal }, () => {})
    const ingest = tools.find(t => t.name === 'ingest_scan')!

    const r1 = (await ingest.execute('gh1', { format: 'ghidra-json', path: 'validator_functions.json' }) as any).details
    assert.equal(r1.newHandleCount, 4)
    assert.equal(r1.edgesCreated, 5)
    const r2 = (await ingest.execute('nm1', { format: 'nm-symbols', path: 'lru.nm', target: 'lru_cache' }) as any).details
    assert.equal(r2.newHandleCount, 3)
    assert.equal(r2.edgesCreated, 2)

    const surface = s.readSurface(p.id)
    assert.equal(surface.nodes.length, 7)
    assert.equal(surface.edges.length, 7)

    // Without target the binary is named after the file; the same symbol in another binary is a separate node,
    // and functions past the cap leave one count line that does not hide peer Facts from the live plan.
    s.addStep(p.id, { description: 'peer', sourceIds: [g.originId] })
    s.addFact(p.id, 'peer result', { title: 'PEER FACT', evidence: [{ description: 'log' }] })
    writeFileSync(path.join(work, 'httpd_symbols.txt'), Array.from({ length: 700 }, (_, i) => `00401000 T ${i ? 'fn_' + i : 'handle_put'}`).join('\n'))
    const r3 = (await ingest.execute('nm2', { format: 'nm-symbols', path: 'httpd_symbols.txt' }) as any).details
    assert.ok(r3.handles.includes('bin:httpd') && r3.handles.includes('fn:httpd!handle_put'))
    assert.equal(r3.inertFactIds.length, 1)
    for (let i = 0; i < 15; i++) s.addFact(p.id, `inert ${i}`, { creator: 'ingest_scan_inert', evidence: [{ description: 'log' }] })
    assert.match(livePlan(s, run.id), /PEER FACT/)
  } finally {
    store.close()
    rmSync(work, { recursive: true, force: true })
  }
})

test('ingest_scan writes nodes and its summary Fact without waking the Planner; a Worker Fact still wakes it', () => {
  const work = mkdtempSync(path.join(os.tmpdir(), 'redx-scan-wake-')), store = new Store(':memory:')
  try {
    const p = store.createProject({ mode: 'standard', title: 'Wake', origin: 'Local binary', goal: 'Reverse' }).project
    const s = store.forGraph(p.id, store.projectGraphs(p.id)[0].id)
    const plan = s.claim(p.id, 'plan', worker)
    store.finishRun(plan.id, 'succeeded')
    const wakeAt = () => store.plannerWakeAt(store.projectGraphs(p.id)[0].planner!)
    assert.equal(wakeAt(), Infinity)
    writeFileSync(path.join(work, 'httpd.nm'), '00401000 T main')
    const result = ingestScanFile(s, p.id, { workspaceRoot: work, format: 'nm-symbols', filePath: 'httpd.nm', scopeText: '', creator: worker.name })
    assert.ok(result.summaryFactId)
    assert.equal(wakeAt(), Infinity)
    s.addFact(p.id, 'worker result', { creator: worker.name, evidence: [{ description: 'log' }] })
    assert.notEqual(wakeAt(), Infinity)
  } finally {
    store.close()
    rmSync(work, { recursive: true, force: true })
  }
})
