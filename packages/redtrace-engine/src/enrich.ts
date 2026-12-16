import { existsSync } from 'node:fs'
import type { EngineConfig, Fact } from './types.ts'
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

/** Pure. Extracts handle-level knowledge query hints (component, version, protocol, query) from a candidate Fact. */
export function extractEnrichQuery(fact: Fact): EnrichQuery | null {
  const obs = fact.observation
  if (!obs?.candidate) return null
  const subject = typeof obs.subject === 'string' ? obs.subject.trim() : ''
  if (!subject) return null
  const pathPart = obs.condition?.path?.trim()
  const handle = pathPart ? `${subject} ${pathPart}` : subject

  const colon = subject.indexOf(':')
  const handleKind = colon > 0 ? subject.slice(0, colon).toLowerCase() : undefined
  const body = colon > 0 ? subject.slice(colon + 1) : subject

  let protocol: string | undefined
  if (handleKind === 'endpoint' || /^https?:\/\//i.test(body)) {
    protocol = 'http'
  } else if (handleKind === 'service') {
    const m = body.match(/:(\d+)(?:\/([a-z0-9_-]+))?$/i)
    const port = m ? Number(m[1]) : NaN
    const proto = m?.[2]?.toLowerCase()
    if (proto && proto !== 'tcp' && proto !== 'udp') protocol = proto
    else if (Number.isFinite(port) && PORT_PROTOCOLS[port]) protocol = PORT_PROTOCOLS[port]
    else if (proto) protocol = proto
  }

  const rawText = [obs.vector, obs.condition?.payloadClass, fact.title, fact.description]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .join(' ')
  if (!protocol && /\bhttps?\b/i.test(rawText)) protocol = 'http'

  // Extract product/component + dotted version (e.g. "Widget 1.2.3", "nginx/1.18.0", "OpenSSH 8.2").
  const withoutHandles = rawText.replace(/\b(?:host|service|endpoint|cred):\S+/gi, ' ').replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?(?:\/[a-z]+)?\b/gi, ' ')
  const verMatch = withoutHandles.match(/\b([A-Za-z][A-Za-z0-9_-]{1,40})(?:\/|\s+v?)(\d+\.\d+(?:\.\d+){0,3})\b/)
  const component = verMatch?.[1]
  const version = verMatch?.[2]
  const query = withoutHandles.replace(/\s+/g, ' ').trim()
  if (!query && !component) return null

  return { handle, ...(handleKind ? { handleKind } : {}), query: query || component!, ...(component ? { component } : {}), ...(version ? { version } : {}), ...(protocol ? { protocol } : {}) }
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
 * Engine-side auto-enrich: listens for newly seeded candidate Facts (handles) and asynchronously runs
 * offline knowledge_match, expanding matched CVEs/templates into discovered candidate atoms on the same
 * handle without blocking the main turn or invoking an LLM.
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
  private readonly onFact = (fact: Fact) => { this.schedule(fact) }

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
    this.store.changes.on('fact.added', this.onFact)
  }

  async idle() {
    while (this.inflight.size) await Promise.all([...this.inflight])
  }

  async close() {
    this.closed = true
    this.store.changes.off('fact.added', this.onFact)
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

  private schedule(fact: Fact) {
    if (this.closed || fact.creator === 'enrich' || !fact.observation?.candidate) return
    const query = extractEnrichQuery(fact)
    if (!query) return
    const dedupeKey = `${fact.projectId}\u0000${fact.graphId ?? ''}\u0000${query.handle}`
    if (this.enriched.has(dedupeKey)) return
    this.rememberEnriched(dedupeKey)
    const task = this.enqueue(() => this.run(fact, query))
      .catch(() => {})
      .finally(() => { this.inflight.delete(task) })
    this.inflight.add(task)
  }

  private async run(fact: Fact, query: EnrichQuery) {
    if (this.closed || this.abort.signal.aborted) return
    const matches = this.matcher
      ? await this.matcher(query, this.abort.signal)
      : await matchKnowledgeForHandle(this.store, this.getConfig(), this.abort.signal, query, this.maxMatches)
    if (this.closed || this.abort.signal.aborted || !matches.length) return
    const identity = fact.observation?.condition?.identity || 'attacker'
    const scoped = fact.graphId ? this.store.forGraph(fact.projectId, fact.graphId) : this.store.forProject(fact.projectId)
    for (const match of matches.slice(0, this.maxMatches)) {
      if (this.closed || this.abort.signal.aborted) return
      try {
        scoped.addFact(fact.projectId, `Offline knowledge_match (${match.source}): ${match.id} — ${match.name} [unverified candidate for ${query.handle}]`, {
          title: `知识候选 ${match.id} @ ${query.handle}`,
          creator: 'enrich',
          evidence: [{ description: `offline ${match.source} match for ${query.handle} (seed ${fact.id}); not verified` }],
          observation: {
            subject: query.handle,
            vector: match.name,
            condition: {
              identity,
              ...(match.protocol ? { method: match.protocol } : {}),
              payloadClass: match.id,
            },
            outcome: 'inconclusive',
            candidate: true,
          },
        })
      } catch (error) {
        if (error instanceof HttpError && [403, 404, 409].includes(error.status)) return
        throw error
      }
    }
  }
}
