import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Store } from '../src/store.ts'
import { projectFrontier } from '../src/coverage.ts'
import { AutoEnricher, extractEnrichQuery } from '../src/enrich.ts'
import type { EngineConfig } from '../src/types.ts'

test('extractEnrichQuery parses service/endpoint handles and extracts component, version and protocol', () => {
  const q = extractEnrichQuery({
    id: 'f1', projectId: 'p', kind: 'fact', title: 'Discovered http service',
    description: 'service:10.0.0.5:80/tcp running Acme Widget 1.2.3',
    stepId: null, evidence: [], creator: 'worker', createdAt: '2026-01-01',
    observation: { subject: 'service:10.0.0.5:80/tcp', outcome: 'inconclusive', candidate: true },
  })
  assert.ok(q)
  assert.equal(q.handle, 'service:10.0.0.5:80/tcp')
  assert.equal(q.handleKind, 'service')
  assert.equal(q.component, 'Widget')
  assert.equal(q.version, '1.2.3')
  assert.equal(q.protocol, 'http')
})

test('AutoEnricher asynchronously expands seeded service handle via offline nuclei template index without LLM calls', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'redtrace-enrich-workspace-'))
  const sourceRoot = mkdtempSync(path.join(os.tmpdir(), 'redtrace-enrich-nuclei-'))
  const templates = path.join(sourceRoot, 'http', 'cves')
  mkdirSync(templates, { recursive: true })
  const body = `id: acme-widget-rce
info:
  name: Acme Widget RCE
  severity: high
  tags: cve,cve-2025-1234,rce
  classification:
    cve-id: CVE-2025-1234
  metadata:
    vendor: Acme
    product: Widget
    version: 1.2.3
http:
  - method: GET
    path:
      - "{{BaseURL}}/api"
`
  writeFileSync(path.join(templates, 'CVE-2025-1234.yaml'), body)
  writeFileSync(path.join(templates, 'mismatch.yaml'), body.replace('id: acme-widget-rce', 'id: acme-widget-v9').replace('CVE-2025-1234', 'CVE-2025-9999').replace('version: 1.2.3', 'version: 9.0.0'))

  const store = new Store(':memory:')
  const config = {
    workspaceRoot: path.join(root, 'workspaces'),
    commonEnv: { REDTRACE_NUCLEI_TEMPLATES_DIR: sourceRoot },
  } as unknown as EngineConfig
  const enricher = new AutoEnricher(store, () => config)
  enricher.start()
  try {
    const project = store.createProject({ title: 'Enrich test', origin: '10.0.0.5', goal: 'Test auto-enrich' }).project
    const graphId = store.projectGraphs(project.id)[0].id
    const scoped = store.forGraph(project.id, graphId)

    // Seed a service: handle — synchronous addFact returns immediately without blocking.
    scoped.addFact(project.id, 'Discovered Acme Widget 1.2.3 on port 80', {
      title: 'service:10.0.0.5:80/tcp Widget 1.2.3',
      evidence: [{ description: 'service banner' }],
      observation: { subject: 'service:10.0.0.5:80/tcp', outcome: 'inconclusive', candidate: true },
    })

    // Wait for microtask dispatch + async offline index match
    await new Promise(resolve => setImmediate(resolve))
    await enricher.idle()

    const view = projectFrontier(scoped.graph(project.id))
    const svc = view.byHandle.find(h => h.handle === 'service:10.0.0.5:80/tcp')
    assert.ok(svc, 'seeded service handle exists in frontier')
    const enrichedAtom = svc.atoms.find(a => a.hypothesis === 'CVE-2025-1234')
    assert.ok(enrichedAtom, 'projectFrontier automatically gained CVE-2025-1234 candidate atom')
    assert.equal(enrichedAtom.state, 'discovered')
    assert.equal(enrichedAtom.claim, undefined)
    // Version-mismatched template must NOT be expanded
    assert.equal(svc.atoms.find(a => a.hypothesis === 'CVE-2025-9999'), undefined)
    // Enriched candidate facts do not recursively re-trigger enrichment or leak into read_graph context
    assert.equal(scoped.nodes(project.id, ['fact'], { context: true }).filter(f => f.creator === 'enrich').length, 0)
  } finally {
    await enricher.close()
    store.close()
    rmSync(root, { recursive: true, force: true })
    rmSync(sourceRoot, { recursive: true, force: true })
  }
})

test('AutoEnricher deduplicates per handle and ignores non-candidate facts', async () => {
  const store = new Store(':memory:')
  const calls: string[] = []
  const enricher = new AutoEnricher(store, () => ({ workspaceRoot: os.tmpdir() } as EngineConfig), {
    matcher: async query => {
      calls.push(query.handle)
      return [{ id: 'CVE-2026-0001', name: 'Sample Vuln', source: 'nvd', protocol: 'http' }]
    },
  })
  enricher.start()
  try {
    const project = store.createProject({ title: 'Dedupe', origin: '10.0.0.5', goal: 'Test dedupe' }).project
    const graphId = store.projectGraphs(project.id)[0].id
    const scoped = store.forGraph(project.id, graphId)

    // Non-candidate fact must not trigger enrich
    scoped.addFact(project.id, 'Regular observation nginx 1.18.0', {
      evidence: [{ description: 'manual' }],
      observation: { subject: 'service:10.0.0.5:443/tcp', condition: { identity: 'anon', method: 'GET', payloadClass: 'TLS' }, outcome: 'not-applicable' },
    })
    await new Promise(resolve => setImmediate(resolve))
    await enricher.idle()
    assert.deepEqual(calls, [])

    // Duplicate candidate seeds on the same handle trigger enrich only once
    scoped.addFact(project.id, 'nginx 1.18.0 discovered', {
      evidence: [{ description: 'seed 1' }],
      observation: { subject: 'service:10.0.0.5:443/tcp', outcome: 'inconclusive', candidate: true },
    })
    scoped.addFact(project.id, 'nginx 1.18.0 discovered again', {
      evidence: [{ description: 'seed 2' }],
      observation: { subject: 'service:10.0.0.5:443/tcp', outcome: 'inconclusive', candidate: true },
    })
    await new Promise(resolve => setImmediate(resolve))
    await enricher.idle()
    assert.deepEqual(calls, ['service:10.0.0.5:443/tcp'])

    const view = projectFrontier(scoped.graph(project.id))
    const svc = view.byHandle.find(h => h.handle === 'service:10.0.0.5:443/tcp')!
    assert.ok(svc.atoms.some(a => a.hypothesis === 'CVE-2026-0001' && a.state === 'discovered'))
  } finally {
    await enricher.close()
    store.close()
  }
})

test('AutoEnricher bounds concurrent matcher runs via maxConcurrency, queues overflow, and drains on idle()', async () => {
  const store = new Store(':memory:')
  const maxConcurrency = 3
  const totalSeeds = 15
  let active = 0
  let peak = 0
  const processed: string[] = []
  const enricher = new AutoEnricher(store, () => ({ workspaceRoot: os.tmpdir() } as EngineConfig), {
    maxConcurrency,
    matcher: async query => {
      active++
      if (active > peak) peak = active
      await new Promise(resolve => setTimeout(resolve, 10))
      processed.push(query.handle)
      active--
      return [{ id: `CVE-2026-${processed.length}`, name: 'Queued Vuln', source: 'nvd', protocol: 'http' }]
    },
  })
  enricher.start()
  try {
    const project = store.createProject({ title: 'Concurrency', origin: '10.0.0.0/24', goal: 'Test concurrency limit' }).project
    const graphId = store.projectGraphs(project.id)[0].id
    const scoped = store.forGraph(project.id, graphId)

    for (let i = 1; i <= totalSeeds; i++) {
      scoped.addFact(project.id, `nginx 1.18.0 on host ${i}`, {
        evidence: [{ description: `seed ${i}` }],
        observation: { subject: `service:10.0.0.${i}:80/tcp`, outcome: 'inconclusive', candidate: true },
      })
    }

    await new Promise(resolve => setImmediate(resolve))
    await enricher.idle()

    assert.equal(active, 0)
    assert.ok(peak <= maxConcurrency, `peak concurrency ${peak} must not exceed ${maxConcurrency}`)
    assert.equal(peak, maxConcurrency, 'pool should saturate up to maxConcurrency')
    assert.equal(processed.length, totalSeeds, 'all queued handles must be processed without dropping')
  } finally {
    await enricher.close()
    store.close()
  }
})

test('AutoEnricher caps enriched dedupe set with FIFO eviction while retaining recent handles', async () => {
  const store = new Store(':memory:')
  const cap = 5
  const calls: string[] = []
  const enricher = new AutoEnricher(store, () => ({ workspaceRoot: os.tmpdir() } as EngineConfig), {
    maxEnrichedKeys: cap,
    matcher: async query => {
      calls.push(query.handle)
      return []
    },
  })
  enricher.start()
  try {
    const project = store.createProject({ title: 'FIFO Cap', origin: '10.0.0.0/24', goal: 'Test dedupe cap' }).project
    const graphId = store.projectGraphs(project.id)[0].id
    const scoped = store.forGraph(project.id, graphId)

    for (let i = 1; i <= 8; i++) {
      scoped.addFact(project.id, `nginx 1.18.0 on host ${i}`, {
        evidence: [{ description: `seed ${i}` }],
        observation: { subject: `service:10.0.0.${i}:80/tcp`, outcome: 'inconclusive', candidate: true },
      })
    }
    await new Promise(resolve => setImmediate(resolve))
    await enricher.idle()

    assert.equal(enricher.enrichedCount, cap, 'dedupe set must never exceed configured cap')
    assert.equal(calls.length, 8)

    // Most recent handle (#8) is still retained and deduplicated
    scoped.addFact(project.id, 'nginx 1.18.0 on host 8 again', {
      evidence: [{ description: 'dup 8' }],
      observation: { subject: 'service:10.0.0.8:80/tcp', outcome: 'inconclusive', candidate: true },
    })
    await new Promise(resolve => setImmediate(resolve))
    await enricher.idle()
    assert.equal(calls.length, 8, 'recent handle must stay deduplicated')

    // Oldest handle (#1) was evicted in FIFO order, so re-seeding triggers matcher again
    scoped.addFact(project.id, 'nginx 1.18.0 on host 1 again', {
      evidence: [{ description: 'reseed 1' }],
      observation: { subject: 'service:10.0.0.1:80/tcp', outcome: 'inconclusive', candidate: true },
    })
    await new Promise(resolve => setImmediate(resolve))
    await enricher.idle()
    assert.equal(calls.length, 9, 'evicted oldest handle should re-trigger enrichment')
    assert.equal(calls[8], 'service:10.0.0.1:80/tcp')
    assert.equal(enricher.enrichedCount, cap)
  } finally {
    await enricher.close()
    store.close()
  }
})
