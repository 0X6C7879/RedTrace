import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Store } from '../src/store.ts'
import { AutoEnricher, extractEnrichQuery } from '../src/enrich.ts'
import type { EngineConfig } from '../src/types.ts'

test('extractEnrichQuery parses service/endpoint handles and extracts component, version and protocol', () => {
  const q = extractEnrichQuery('service:10.0.0.5:80(http)', 'Discovered Acme Widget 1.2.3 on port 80')
  assert.ok(q)
  assert.equal(q.handle, 'service:10.0.0.5:80(http)')
  assert.equal(q.handleKind, 'service')
  assert.equal(q.component, 'Widget')
  assert.equal(q.version, '1.2.3')
  assert.equal(q.protocol, 'http')
})

test('AutoEnricher listens to surface.updated and writes one anchored summary Fact per matched handle', async () => {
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

    scoped.addFact(project.id, 'Discovered Acme Widget 1.2.3 on port 80', {
      title: 'HTTP banner Widget 1.2.3',
      evidence: [{ description: 'service banner' }],
      surfaces: [{ handle: 'service:10.0.0.5:80(http)', status: 'discovered' }],
    })

    await new Promise(resolve => setImmediate(resolve))
    await enricher.idle()

    const surface = scoped.readSurface(project.id)
    const svc = surface.nodes.find(n => n.handle === 'service:10.0.0.5:80(http)')!
    assert.ok(svc, 'seeded service handle exists in surface graph')
    const enrichedRef = svc.facts.find(f => f.title.includes('CVE-2025-1234'))
    assert.ok(enrichedRef, 'surface node anchored to enriched CVE summary Fact')
    assert.ok(!svc.facts.some(f => f.title.includes('CVE-2025-9999')), 'version-mismatched template excluded')
    assert.equal(scoped.nodes(project.id, ['fact']).filter(f => f.creator === 'enrich').length, 1, 'at most one summary Fact per handle, no recursion')
  } finally {
    await enricher.close()
    store.close()
    rmSync(root, { recursive: true, force: true })
    rmSync(sourceRoot, { recursive: true, force: true })
  }
})

test('AutoEnricher deduplicates per handle and ignores handles without versioned component context', async () => {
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

    // Unanchored bare handle without version text must not trigger enrich
    scoped.upsertSurface(project.id, { items: [{ handle: 'ip:10.0.0.5' }] })
    await new Promise(resolve => setImmediate(resolve))
    await enricher.idle()
    assert.deepEqual(calls, [])

    // Repeated updates on same versioned handle trigger enrich only once
    scoped.addFact(project.id, 'nginx 1.18.0 discovered', {
      evidence: [{ description: 'seed 1' }],
      surfaces: [{ handle: 'service:10.0.0.5:443(https)' }],
    })
    scoped.addFact(project.id, 'nginx 1.18.0 discovered again', {
      evidence: [{ description: 'seed 2' }],
      surfaces: [{ handle: 'service:10.0.0.5:443(https)' }],
    })
    await new Promise(resolve => setImmediate(resolve))
    await enricher.idle()
    assert.deepEqual(calls, ['service:10.0.0.5:443(https)'])

    const svc = scoped.readSurface(project.id).nodes.find(n => n.handle === 'service:10.0.0.5:443(https)')!
    assert.ok(svc.facts.some(f => f.title.includes('CVE-2026-0001')))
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
        surfaces: [{ handle: `service:10.0.0.${i}:80(http)` }],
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
        surfaces: [{ handle: `service:10.0.0.${i}:80(http)` }],
      })
    }
    await new Promise(resolve => setImmediate(resolve))
    await enricher.idle()

    assert.equal(enricher.enrichedCount, cap, 'dedupe set must never exceed configured cap')
    assert.equal(calls.length, 8)

    scoped.addFact(project.id, 'nginx 1.18.0 on host 8 again', {
      evidence: [{ description: 'dup 8' }],
      surfaces: [{ handle: 'service:10.0.0.8:80(http)' }],
    })
    await new Promise(resolve => setImmediate(resolve))
    await enricher.idle()
    assert.equal(calls.length, 8, 'recent handle must stay deduplicated')

    scoped.addFact(project.id, 'nginx 1.18.0 on host 1 again', {
      evidence: [{ description: 'reseed 1' }],
      surfaces: [{ handle: 'service:10.0.0.1:80(http)' }],
    })
    await new Promise(resolve => setImmediate(resolve))
    await enricher.idle()
    assert.equal(calls.length, 9, 'evicted oldest handle should re-trigger enrichment')
    assert.equal(calls[8], 'service:10.0.0.1:80(http)')
    assert.equal(enricher.enrichedCount, cap)
  } finally {
    await enricher.close()
    store.close()
  }
})
