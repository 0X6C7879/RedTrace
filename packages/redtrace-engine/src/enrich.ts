import { existsSync } from 'node:fs'
import type { EngineConfig } from './types.ts'
import { HttpError } from './types.ts'
import type { Store } from './store.ts'
import { knowledgeData, vulnerabilitySearch } from './knowledge-vuln.ts'
import { matchOfflineTemplates } from './knowledge.ts'

export interface EnrichQuery {
  handle: string
  handleKind?: string
  query: string
  component?: string
  version?: string
  protocol?: string
}

export interface EnrichMatch {
  id: string
  name: string
  source: string
  protocol?: string
  severity?: string
}

export type KnowledgeMatcher = (query: EnrichQuery, signal: AbortSignal) => Promise<EnrichMatch[]>

const PORT_PROTOCOLS: Record<number, string> = {
  21: 'tcp', 22: 'tcp', 25: 'tcp', 53: 'dns', 80: 'http', 443: 'http',
  8000: 'http', 8080: 'http', 8443: 'http', 8888: 'http', 9000: 'http',
}

/** Pure. Extracts handle-level knowledge query hints (component, version, protocol, query) from a surface handle + anchored fact text. */
export function extractEnrichQuery(handleRaw: string, contextText: string): EnrichQuery | null {
  const handle = (handleRaw ?? '').trim()
  if (!handle) return null

  const colon = handle.indexOf(':')
  const handleKind = colon > 0 ? handle.slice(0, colon).toLowerCase() : undefined
  const body = colon > 0 ? handle.slice(colon + 1) : handle

  let protocol: string | undefined
  if (handleKind === 'endpoint' || /^https?:\/\//i.test(body)) {
    protocol = 'http'
  } else if (handleKind === 'service') {
    const paren = body.match(/:(\d+)\(([^)]+)\)$/i)
    const slash = !paren ? body.match(/:(\d+)(?:\/([a-z0-9_-]+))?$/i) : null
    const m = paren ?? slash
    const port = m ? Number(m[1]) : NaN
    const proto = m?.[2]?.toLowerCase()
    if (proto && proto !== 'tcp' && proto !== 'udp') protocol = proto === 'https' ? 'http' : proto
    else if (Number.isFinite(port) && PORT_PROTOCOLS[port]) protocol = PORT_PROTOCOLS[port]
    else if (proto) protocol = proto
  }

  const rawText = (contextText ?? '').trim()
  if (!protocol && /\bhttps?\b/i.test(rawText)) protocol = 'http'

  // Extract product/component + dotted version (e.g. "Widget 1.2.3", "nginx/1.18.0", "OpenSSH 8.2").
  const withoutHandles = rawText
    .replace(/\b(?:root_domain|subdomain|cidr|ip|host|app|service|endpoint|cred|pivot):\S+/gi, ' ')
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?(?:\([a-z0-9_-]+\)|\/[a-z]+)?\b/gi, ' ')
  const verMatch = withoutHandles.match(/\b([A-Za-z][A-Za-z0-9_-]{1,40})(?:\/|\s+v?)(\d+\.\d+(?:\.\d+){0,3})\b/)
  const component = verMatch?.[1]
  const version = verMatch?.[2]
  const query = withoutHandles.replace(/\s+/g, ' ').trim()
  if (!query && !component) return null

  return {
    handle,
    ...(handleKind ? { handleKind } : {}),
    query: query || component!,
    ...(component ? { component } : {}),
    ...(version ? { version } : {}),
    ...(protocol ? { protocol } : {}),
  }
}

/** Offline knowledge_match across local NVD SQLite and local Nuclei template metadata; never executes templates. */
export async function matchKnowledgeForHandle(store: Store, config: EngineConfig, signal: AbortSignal, query: EnrichQuery, maxMatches = 10): Promise<EnrichMatch[]> {
  const matches: EnrichMatch[] = []
  const seen = new Set<string>()
  const push = (item: EnrichMatch) => {
    const key = item.id.toUpperCase()
    if (!key || seen.has(key) || matches.length >= maxMatches) return
    seen.add(key)
    matches.push(item)
  }

  let hasVulnDb = false
  try {
    const data = knowledgeData(config)
    hasVulnDb = Boolean(data.database && existsSync(data.database))
  } catch { hasVulnDb = false }

  if (hasVulnDb && !signal.aborted) {
    const page = await vulnerabilitySearch('', { store, config, signal }, {
      ...(query.component ? { component: query.component } : { query: query.query }),
      ...(query.version ? { version: query.version } : {}),
      limit: maxMatches,
    })
    for (const item of page.results) {
      if (item.status === 'not_applicable') continue
      push({ id: item.candidateId, name: item.name || item.candidateId, source: 'nvd', ...(query.protocol ? { protocol: query.protocol } : {}) })
    }
  }

  if (matches.length < maxMatches && !signal.aborted) {
    const templates = await matchOfflineTemplates(config, {
      query: query.query, component: query.component, version: query.version, protocol: query.protocol, limit: maxMatches - matches.length,
    })
    for (const tpl of templates) {
      push({ id: tpl.id, name: tpl.name, source: 'nuclei-template', ...(tpl.protocol ? { protocol: tpl.protocol } : {}), ...(tpl.severity ? { severity: tpl.severity } : {}) })
    }
  }

  return matches
}

/**
 * Engine-side auto-enrich: listens for `surface.updated` events, reads anchored Fact text for newly
 * updated handles, runs offline knowledge_match, and writes at most ONE concise summary Fact anchored
 * to the handle in `surface_anchors` (never injecting fake Observation candidate Facts).
 */
export class AutoEnricher {
  private readonly store: Store
  private readonly getConfig: () => EngineConfig
  private readonly matcher?: KnowledgeMatcher
  private readonly maxMatches: number
  private readonly maxConcurrency: number
  private readonly maxEnrichedKeys: number
  private readonly enriched = new Set<string>()
  private readonly inflight = new Set<Promise<void>>()
  private readonly queue: Array<() => void> = []
  private readonly abort = new AbortController()
  private running = 0
  private started = false
  private closed = false
  private readonly onSurface = (event: { projectId: string; graphId: string; handles: string[]; source?: string }) => {
    this.schedule(event)
  }

  constructor(store: Store, getConfig: () => EngineConfig, options: { matcher?: KnowledgeMatcher; maxMatches?: number; maxConcurrency?: number; maxEnrichedKeys?: number } = {}) {
    this.store = store
    this.getConfig = getConfig
    this.matcher = options.matcher
    this.maxMatches = options.maxMatches ?? 10
    this.maxConcurrency = Math.max(1, Math.floor(options.maxConcurrency ?? 6))
    this.maxEnrichedKeys = Math.max(1, Math.floor(options.maxEnrichedKeys ?? 10_000))
  }

  get enrichedCount(): number {
    return this.enriched.size
  }

  start() {
    if (this.started || this.closed) return
    this.started = true
    this.store.changes.on('surface.updated', this.onSurface)
  }

  async idle() {
    while (this.inflight.size) await Promise.all([...this.inflight])
  }

  async close() {
    this.closed = true
    this.store.changes.off('surface.updated', this.onSurface)
    this.abort.abort('AutoEnricher closed')
    await this.idle()
  }

  private rememberEnriched(key: string) {
    this.enriched.add(key)
    while (this.enriched.size > this.maxEnrichedKeys) {
      const oldest = this.enriched.values().next().value
      if (oldest === undefined) break
      this.enriched.delete(oldest)
    }
  }

  private enqueue(work: () => Promise<void>): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const start = () => {
        this.running++
        Promise.resolve()
          .then(() => {
            if (this.closed || this.abort.signal.aborted) return
            return work()
          })
          .then(resolve, reject)
          .finally(() => {
            this.running--
            this.drain()
          })
      }
      if (this.running < this.maxConcurrency) start()
      else this.queue.push(start)
    })
  }

  private drain() {
    while (this.running < this.maxConcurrency && this.queue.length > 0) {
      const next = this.queue.shift()!
      next()
    }
  }

  private readHandleContext(projectId: string, graphId: string, handle: string): string {
    const rows = this.store.db.prepare(`SELECT json_extract(n.data,'$.title') AS title, json_extract(n.data,'$.description') AS description
      FROM surface_anchors a
      JOIN nodes n ON n.project_id=a.project_id AND n.id=a.fact_id
      WHERE a.project_id=? AND a.graph_id=? AND a.surface_handle=?
        AND COALESCE(json_extract(n.data,'$.deleted'),0)=0
        AND COALESCE(json_extract(n.data,'$.creator'),'')!='enrich'
      ORDER BY a.created_at ASC`).all(projectId, graphId, handle) as Array<{ title: unknown; description: unknown }>
    return rows
      .flatMap(r => [typeof r.title === 'string' ? r.title : '', typeof r.description === 'string' ? r.description : ''])
      .filter(Boolean)
      .join(' ')
  }

  private schedule(event: { projectId: string; graphId: string; handles: string[]; source?: string }) {
    if (this.closed || event.source === 'enrich' || !event.handles.length) return
    for (const handle of event.handles) {
      const dedupeKey = `${event.projectId}\u0000${event.graphId}\u0000${handle}`
      if (this.enriched.has(dedupeKey)) continue
      let contextText = ''
      try { contextText = this.readHandleContext(event.projectId, event.graphId, handle) } catch { continue }
      const query = extractEnrichQuery(handle, contextText)
      if (!query || !query.component) continue
      this.rememberEnriched(dedupeKey)
      const task = this.enqueue(() => this.run(event.projectId, event.graphId, query))
        .catch(() => {})
        .finally(() => { this.inflight.delete(task) })
      this.inflight.add(task)
    }
  }

  private async run(projectId: string, graphId: string, query: EnrichQuery) {
    if (this.closed || this.abort.signal.aborted) return
    const matches = this.matcher
      ? await this.matcher(query, this.abort.signal)
      : await matchKnowledgeForHandle(this.store, this.getConfig(), this.abort.signal, query, this.maxMatches)
    if (this.closed || this.abort.signal.aborted || !matches.length) return
    const scoped = this.store.forGraph(projectId, graphId)
    const slice = matches.slice(0, this.maxMatches)
    const ids = slice.map(m => m.id).join(', ')
    const lines = slice.map(m => `- ${m.id} (${m.source}): ${m.name}`).join('\n')
    try {
      scoped.transaction(() => {
        const fact = scoped.addFact(projectId, `Offline knowledge_match for ${query.handle} (unverified candidates):\n${lines}`, {
          title: `知识匹配 ${ids} @ ${query.handle}`,
          creator: 'enrich',
          evidence: [{ description: `offline knowledge_match for ${query.handle}; unverified` }],
        })
        scoped.upsertSurface(projectId, {
          items: [{ handle: query.handle, factIds: [fact.id] }],
        }, { graphId, source: 'enrich' })
      })
    } catch (error) {
      if (error instanceof HttpError && [403, 404, 409].includes(error.status)) return
      throw error
    }
  }
}
