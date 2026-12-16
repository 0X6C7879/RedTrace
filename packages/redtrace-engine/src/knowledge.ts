import { Worker } from 'node:worker_threads'
import { createRequire } from 'node:module'
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Type } from 'typebox'
import { parse as parseYaml } from 'yaml'
import type { AgentTool } from './tool-types.ts'
import type { EngineConfig } from './types.ts'
import type { TaskContext } from './scheduler.ts'
import { knowledgeData, knowledgeEnvironment, readVulnerability, vulnerabilitySearch } from './knowledge-vuln.ts'
import type { VulnerabilityQuery } from './knowledge-vuln.ts'

const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const tokenize = (query: string) => [...new Set(query.toLowerCase().match(/[\p{L}\p{N}_-]{2,}/gu) ?? [])].slice(0, 16)
const nucleiProtocols = new Set(['http', 'dns', 'tcp', 'ssl', 'headless', 'code', 'file', 'websocket', 'network', 'whois', 'javascript'])
const nucleiPathPrefix = '@nuclei-templates/'
type KnowledgeMetadata = { kind: string; templateId?: string; name?: string; severity?: string; vendor?: string; component?: string; version?: string; protocols: string[]; tags: string[]; cves: string[]; cwes: string[]; references: string[]; prerequisites: string[]; fingerprintIndicators: string[]; parseError?: boolean }
const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
function strings(value: unknown): string[] {
  const values = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : value === undefined || value === null ? [] : [value]
  return [...new Set(values.map(item => String(item).trim()).filter(Boolean))].slice(0, 20)
}
function fingerprintIndicators(value: unknown): string[] {
  const output: string[] = []
  const visit = (node: unknown, depth: number) => {
    if (depth > 10 || output.length >= 20 || node === null || typeof node !== 'object') return
    if (Array.isArray(node)) { for (const child of node) visit(child, depth + 1); return }
    const row = node as Record<string, unknown>
    if (Array.isArray(row.matchers)) for (const item of row.matchers) {
      const matcher = object(item)
      for (const key of ['words', 'regex', 'dsl', 'status']) for (const indicator of strings(matcher[key])) if (output.length < 20) output.push(`${key}: ${indicator.slice(0, 180)}`)
    }
    for (const [key, child] of Object.entries(row)) if (key !== 'matchers') visit(child, depth + 1)
  }
  visit(value, 0)
  return output
}
function metadataFor(file: string, body: string, nucleiRoot: string): KnowledgeMetadata {
  const relative = path.relative(nucleiRoot, file)
  if (path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`) || !/\.ya?ml$/i.test(file)) return { kind: 'document', protocols: [], tags: [], cves: [], cwes: [], references: [], prerequisites: [], fingerprintIndicators: [] }
  try {
    const template = object(parseYaml(body)), info = object(template.info), metadata = object(info.metadata), classification = object(info.classification)
    const cves = new Set<string>(), cwes = new Set<string>()
    for (const value of [String(template.id ?? ''), ...strings(classification['cve-id']), ...body.match(/\bCVE-\d{4}-\d{4,}\b/gi) ?? []]) for (const id of value.match(/\bCVE-\d{4}-\d{4,}\b/gi) ?? []) cves.add(id.toUpperCase())
    for (const value of [...strings(classification['cwe-id']), ...body.match(/\bCWE-\d+\b/gi) ?? []]) for (const id of value.match(/\bCWE-\d+\b/gi) ?? []) cwes.add(id.toUpperCase())
    return {
      kind: 'nuclei-template', templateId: String(template.id ?? path.basename(file, path.extname(file))).slice(0, 200),
      name: typeof info.name === 'string' ? info.name.slice(0, 300) : undefined,
      severity: typeof info.severity === 'string' ? info.severity.slice(0, 40).toLowerCase() : undefined,
      vendor: strings(metadata.vendor)[0]?.slice(0, 200), component: strings(metadata.product ?? metadata.component ?? metadata.technology)[0]?.slice(0, 200),
      version: strings(metadata.version ?? metadata.versions)[0]?.match(/^\d+(?:\.\d+){0,4}$/)?.[0],
      protocols: Object.keys(template).filter(key => nucleiProtocols.has(key.toLowerCase())), tags: strings(info.tags).map(value => value.toLowerCase()),
      cves: [...cves].slice(0, 20), cwes: [...cwes].slice(0, 20), references: strings(info.reference ?? info.references).slice(0, 10).map(value => value.slice(0, 500)),
      prerequisites: strings(metadata.prerequisites ?? info.prerequisites).slice(0, 10).map(value => value.slice(0, 300)), fingerprintIndicators: fingerprintIndicators(template),
    }
  } catch { return { kind: 'nuclei-template', protocols: [], tags: [], cves: [], cwes: [], references: [], prerequisites: [], fingerprintIndicators: [], parseError: true } }
}
function sourceFile(repository: string, relative: string, nucleiRoot: string) {
  return relative.startsWith(nucleiPathPrefix) ? path.join(nucleiRoot, relative.slice(nucleiPathPrefix.length)) : path.join(repository, relative)
}
const normalized = (value: string) => value.trim().toLowerCase()
function localDirectory(repository: string, name: string, env: string, candidates: string[], envChild?: string, environment: NodeJS.ProcessEnv = process.env) {
  const explicit = environment[env]
  const explicitPath = explicit ? path.resolve(explicit) : undefined
  const paths = explicit ? [explicitChild(explicitPath!, envChild)] : candidates.map(value => path.resolve(repository, value))
  const found = paths.find(value => { try { return statSync(value).isDirectory() } catch { return false } })
  return { name, path: found ?? null, status: found ? 'available' : 'missing', ...(found ? {} : { reason: explicit ? `${env} points to a missing directory` : 'No supported local installation path exists', checked: paths }) }
}
function explicitChild(directory: string, child?: string) {
  return child && path.basename(directory).toLowerCase() !== child.toLowerCase() ? path.join(directory, child) : directory
}

const METADATA_CACHE_LIMIT = 512
const metadataCache = new Map<string, { key: string; metadata: KnowledgeMetadata }>()
function cachedMetadataFor(file: string, body: string, nucleiRoot: string, contentId?: string): KnowledgeMetadata {
  let mtimeMs = -1
  try { mtimeMs = statSync(file).mtimeMs } catch {}
  const fingerprint = `${mtimeMs}:${contentId ?? digest(body)}`
  const cacheKey = `${file}\0${nucleiRoot}`
  const hit = metadataCache.get(cacheKey)
  if (hit?.key === fingerprint) {
    metadataCache.delete(cacheKey)
    metadataCache.set(cacheKey, hit)
    return hit.metadata
  }
  const metadata = metadataFor(file, body, nucleiRoot)
  metadataCache.set(cacheKey, { key: fingerprint, metadata })
  if (metadataCache.size > METADATA_CACHE_LIMIT) metadataCache.delete(metadataCache.keys().next().value!)
  return metadata
}

const READONLY_INDEX_CACHE_LIMIT = 16
const readOnlyIndexes = new Map<string, { db: DatabaseSync; size: number; mtimeMs: number; updated: number }>()
function evictReadOnlyIndex(filename: string) {
  const existing = readOnlyIndexes.get(filename)
  if (!existing) return
  readOnlyIndexes.delete(filename)
  try { existing.db.close() } catch {}
}
function openReadOnlyIndex(filename: string): { db: DatabaseSync; updated: number } | undefined {
  let info: { size: number; mtimeMs: number }
  try { info = statSync(filename) } catch { evictReadOnlyIndex(filename); return undefined }
  const cached = readOnlyIndexes.get(filename)
  if (cached && cached.size === info.size && cached.mtimeMs === info.mtimeMs && cached.db.isOpen) {
    readOnlyIndexes.delete(filename)
    readOnlyIndexes.set(filename, cached)
    return { db: cached.db, updated: cached.updated }
  }
  evictReadOnlyIndex(filename)
  const db = new DatabaseSync(filename, { readOnly: true })
  let updated = 0
  try {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='index_state'").get()) {
      updated = Number(db.prepare("SELECT value FROM index_state WHERE key='updated'").get()?.value ?? 0)
    }
  } catch (error) {
    try { db.close() } catch {}
    throw error
  }
  readOnlyIndexes.set(filename, { db, size: info.size, mtimeMs: info.mtimeMs, updated })
  if (readOnlyIndexes.size > READONLY_INDEX_CACHE_LIMIT) {
    const oldest = readOnlyIndexes.keys().next().value!
    evictReadOnlyIndex(oldest)
  }
  return { db, updated }
}
function invalidateIndexTimestamp(filename: string) {
  evictReadOnlyIndex(filename)
  const db = new DatabaseSync(filename)
  try { db.prepare("DELETE FROM index_state WHERE key='updated'").run() }
  finally { db.close() }
}

const require = createRequire(import.meta.url)
export function openIndex(root: string, filename: string, sources: string[], wordlists: string[], nucleiRoot: string) {
  evictReadOnlyIndex(filename)
  mkdirSync(path.dirname(filename), { recursive: true })
  const native = require('./native/redtrace_native.node') as { rebuildKnowledgeIndex(root: string, filename: string, sources: string[], wordlists: string[], nucleiRoot: string): void }
  native.rebuildKnowledgeIndex(root, filename, sources, wordlists, nucleiRoot)
  return new DatabaseSync(filename)
}

const indexing = new Map<string, Promise<void>>()
async function readyIndex(root: string, filename: string, sources: string[], wordlists: string[], nucleiRoot: string) {
  let refresh = indexing.get(filename)
  if (!refresh) {
    const opened = openReadOnlyIndex(filename)
    if (opened && Date.now() - opened.updated <= 15 * 60_000) return opened.db
    evictReadOnlyIndex(filename)
    mkdirSync(path.dirname(filename), { recursive: true })
    refresh = new Promise<void>((resolve, reject) => {
      const worker = new Worker(new URL('./knowledge-index-worker.ts', import.meta.url), { workerData: [root, filename, sources, wordlists, nucleiRoot] })
      worker.once('error', reject); worker.once('exit', code => code === 0 ? resolve() : reject(new Error(`Knowledge indexing worker exited ${code}`)))
    }).finally(() => { indexing.delete(filename) })
    indexing.set(filename, refresh)
  }
  await refresh
  evictReadOnlyIndex(filename)
  const opened = openReadOnlyIndex(filename)
  if (!opened) throw new Error('Knowledge index is unavailable after rebuild')
  return opened.db
}

function resolveKnowledgeLayout(config: EngineConfig, fallbackId = 'engine') {
  const repository = config.workspaceRoot ? path.resolve(config.workspaceRoot, '..') : path.join(os.tmpdir(), 'redtrace-knowledge-test', fallbackId)
  const environment = knowledgeEnvironment(config)
  let generation: string | undefined
  try { const data = knowledgeData(config); if (data.database) generation = path.dirname(data.database) } catch {}
  const dataRoot = environment.REDTRACE_DATA_DIR ?? '/opt/redtrace/data'
  const nucleiPaths = [generation && path.join(generation, 'nuclei-templates'), path.join(dataRoot, 'nuclei-templates'), 'tools/wordlists/nuclei-templates', 'tools/poc/nuclei-templates', '/opt/redtrace/data/nuclei-templates', path.join(os.homedir(), 'nuclei-templates'), path.join(os.homedir(), '.nuclei-templates')].filter((value): value is string => !!value)
  for (const cfg of [path.join(repository, '.redtrace/config/nuclei/.templates-config.json'), path.join(os.homedir(), 'Library/Application Support/nuclei/.templates-config.json'), path.join(environment.XDG_STATE_HOME ?? path.join(os.homedir(), '.local/state'), 'nuclei/templates.json'), path.join(os.homedir(), '.config/nuclei/.templates-config.json')]) {
    try { const state = JSON.parse(readFileSync(cfg, 'utf8')); const root = state['nuclei-templates-directory'] ?? state.templatesDirectory; if (typeof root === 'string') nucleiPaths.push(root) } catch {}
  }
  const directory = (name: string, variable: string, paths: string[], child?: string) => localDirectory(repository, name, variable, paths, child, environment)
  const resources = [
    directory('project-skills', 'REDTRACE_SKILLS_DIR', ['skills']),
    directory('agent-skills', 'REDTRACE_AGENT_SKILLS_DIR', ['.agents/skills']),
    directory('vulhub', 'REDTRACE_VULHUB_DIR', ['tools/poc/vulhub', 'tools/vulhub', 'tools/poc/Vulhub']),
    directory('vulhub-skills', 'REDTRACE_VULHUB_SKILLS_DIR', ['tools/poc/vulhub/.claude/skills']),
    directory('payloads-all-the-things', 'REDTRACE_PAYLOADS_DIR', ['tools/payloads/PayloadsAllTheThings', 'tools/payloads/payloads-all-the-things'], 'PayloadsAllTheThings'),
    directory('exploitdb', 'REDTRACE_EXPLOITDB_DIR', [generation && path.join(generation, 'exploitdb'), path.join(dataRoot, 'exploitdb'), 'tools/poc/exploitdb', 'tools/exploitdb', '/usr/share/exploitdb', '/opt/homebrew/opt/exploitdb/share/exploitdb', '/usr/local/opt/exploitdb/share/exploitdb'].filter((value): value is string => !!value)),
    directory('nuclei-templates', 'REDTRACE_NUCLEI_TEMPLATES_DIR', nucleiPaths),
    directory('seclists', 'REDTRACE_WORDLISTS_DIR', ['tools/wordlists/SecLists', '/usr/share/seclists'], 'SecLists'),
  ]
  const nucleiRoot = resources.find(item => item.name === 'nuclei-templates')!.path ?? path.resolve(repository, 'tools/poc/nuclei-templates')
  const sources = [...new Set(resources.filter(item => item.path && item.name !== 'seclists' && item.name !== 'exploitdb' && !(generation && item.name === 'nuclei-templates')).map(item => item.path!))]
  const wordlists = resources.filter(item => item.name === 'seclists' && item.path).map(item => item.path!)
  const index = path.join(repository, '.redtrace', 'knowledge.sqlite')
  return { repository, generation, dataRoot, resources, nucleiRoot, sources, wordlists, index }
}

export interface OfflineTemplateMatch {
  id: string
  name: string
  templateId?: string
  cves: string[]
  protocol?: string
  severity?: string
  path: string
}

/** Offline-only template metadata match for engine-side auto-enrich; never executes nuclei templates. */
export async function matchOfflineTemplates(config: EngineConfig, query: { query: string; component?: string; version?: string; protocol?: string; limit?: number }): Promise<OfflineTemplateMatch[]> {
  const layout = resolveKnowledgeLayout(config)
  if (!layout.sources.length) return []
  const terms = tokenize([query.component, query.version, query.query].filter(Boolean).join(' '))
  if (!terms.length) return []
  const db = await readyIndex(layout.repository, layout.index, layout.sources, layout.wordlists, layout.nucleiRoot)
  const expression = terms.map(term => `"${term.replaceAll('"', '""')}"`).join(' OR ')
  const limit = Math.min(20, Math.max(1, query.limit ?? 10))
  const rows = db.prepare('SELECT id,path,body FROM docs WHERE docs MATCH ? ORDER BY bm25(docs),path LIMIT ?').all(expression, limit * 3) as { id: string; path: string; body: string }[]
  const matches: OfflineTemplateMatch[] = []
  const seen = new Set<string>()
  for (const row of rows) {
    if (matches.length >= limit) break
    const metadata = cachedMetadataFor(sourceFile(layout.repository, row.path, layout.nucleiRoot), row.body, layout.nucleiRoot, row.id)
    if (metadata.kind !== 'nuclei-template' || metadata.parseError) continue
    // Same conservative field mismatch guard as knowledge_match: reject known mismatches.
    if (query.component && metadata.component && normalized(metadata.component) !== normalized(query.component)) continue
    if (query.version && metadata.version && normalized(metadata.version) !== normalized(query.version)) continue
    if (query.protocol && metadata.protocols.length && !metadata.protocols.some(p => normalized(p) === normalized(query.protocol!))) continue
    const primaryId = metadata.cves[0] ?? metadata.templateId
    if (!primaryId || seen.has(primaryId)) continue
    seen.add(primaryId)
    matches.push({
      id: primaryId,
      name: metadata.name ?? primaryId,
      templateId: metadata.templateId,
      cves: metadata.cves,
      protocol: metadata.protocols[0],
      severity: metadata.severity,
      path: row.path,
    })
  }
  return matches
}

export function knowledgeTools(_evidenceRoot: string, context: TaskContext): AgentTool[] {
  const { repository, generation, dataRoot, resources, nucleiRoot, sources, wordlists, index } = resolveKnowledgeLayout(context.config, context.run.projectId)
  return [
    { name: 'knowledge_search', label: 'knowledge_search', description: `离线查 CVE/组件/版本情报；vendor/cpe 区分产品。目录 ${dataRoot}；SQLite ${generation ? path.join(generation, 'vuln.sqlite') : '缺失，先导入'}。无需目标/证据；不下载、扫描或自动执行 PoC。offset/limit 分页，knowledge_read 读 CVE/源 ID 原文；匹配不是漏洞证据。`, parameters: Type.Object({ query: Type.Optional(Type.String({ minLength: 2, maxLength: 300 })), component: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })), version: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })), vendor: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })), cpe: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })), version_scheme: Type.Optional(Type.Union(['intdot', 'openssl', 'semver', 'pypi', 'maven', 'debian', 'rpm'].map(value => Type.Literal(value)))), offset: Type.Optional(Type.Integer({ minimum: 0 })), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })), include_excluded: Type.Optional(Type.Boolean()) }), executionMode: 'sequential', isConcurrencySafe: () => true, execute: async (_id: string, args: VulnerabilityQuery) => {
      const vulnerabilities = await vulnerabilitySearch(_evidenceRoot, context, args)
      const terms = tokenize(args.query ?? '')
      if (vulnerabilities.total || !terms.length || args.component || args.cpe || (vulnerabilities.database && /CVE-\d{4}-\d{4,}/i.test(args.query ?? ''))) {
        const value = { ...vulnerabilities, resources, note: '候选未验证，未执行模板/PoC' }
        return { content: [{ type: 'text', text: JSON.stringify(value) }], details: value }
      }
      const db = await readyIndex(repository, index, sources, wordlists, nucleiRoot)
      const expression = terms.map(term => `"${term.replaceAll('"', '""')}"`).join(' OR ')
      const rows = db.prepare('SELECT id,path,body,substr(body,max(1,instr(lower(body),lower(?))-160),360) AS snippet FROM docs WHERE docs MATCH ? ORDER BY bm25(docs),path LIMIT ? OFFSET ?').all(terms[0], expression, args.limit ?? 5, args.offset ?? 0) as { id: string; path: string; body: string; snippet: string }[]
      const results = rows.map(row => { const metadata = cachedMetadataFor(sourceFile(repository,row.path,nucleiRoot),row.body,nucleiRoot,row.id); return { id: row.id, path: row.path, sha256: row.id, snippet: row.snippet, kind: metadata.kind, templateId: metadata.templateId ?? null, name: metadata.name ?? null, severity: metadata.severity ?? 'unknown', vendor: metadata.vendor ?? 'unknown', component: metadata.component ?? 'unknown', version: metadata.version ?? 'unknown', protocols: metadata.protocols, tags: metadata.tags, cves: metadata.cves, cwes: metadata.cwes, references: metadata.references, prerequisites: metadata.prerequisites.length ? metadata.prerequisites : 'unknown', fingerprintIndicators: metadata.fingerprintIndicators, metadataParseError: metadata.parseError ?? false } })
      const indexWarnings = (db.prepare("SELECT value FROM index_state WHERE key='warnings'").get() as { value: string } | undefined)?.value
      const documentTotal = (db.prepare('SELECT COUNT(*) AS count FROM docs WHERE docs MATCH ?').get(expression) as { count: number }).count
      const value = { ...vulnerabilities, results: vulnerabilities.total ? vulnerabilities.results : results, documents: vulnerabilities.total ? results : [], documentTotal, nextDocumentOffset: (args.offset ?? 0) + rows.length < documentTotal ? (args.offset ?? 0) + rows.length : null, total: vulnerabilities.total || documentTotal, nextOffset: vulnerabilities.total ? vulnerabilities.nextOffset : (args.offset ?? 0) + rows.length < documentTotal ? (args.offset ?? 0) + rows.length : null, indexedSources: (db.prepare('SELECT COUNT(*) AS count FROM docs').get() as { count: number }).count, resources, indexWarnings: indexWarnings ? JSON.parse(indexWarnings) : [] }
      return { content: [{ type: 'text', text: JSON.stringify(value) }], details: value }
    } },
    { name: 'knowledge_match', label: 'knowledge_match', description: "以 component/version/vendor/cpe 核对离线 NVD CVE 版本范围；旧 source-hash ID 比对模板元数据。不扫描、不确认漏洞。", parameters: Type.Object({ id: Type.Optional(Type.String({ minLength: 1, maxLength: 64, pattern: '^(?:CVE-[0-9]{4}-[0-9]{4,}|[a-f0-9]{64})$' })), candidate_id: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })), component: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })), vendor: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })), version: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })), cpe: Type.Optional(Type.String({ maxLength: 4096 })), version_scheme: Type.Optional(Type.String({ maxLength: 32 })), protocol: Type.Optional(Type.String({ minLength: 1, maxLength: 32 })), confirmed_prerequisites: Type.Optional(Type.Array(Type.String({ maxLength: 300 }), { maxItems: 10 })) }), executionMode: 'sequential', isConcurrencySafe: () => true, execute: async (_id: string, args: VulnerabilityQuery & { id?: string; candidate_id?: string; component?: string; version?: string; protocol?: string; confirmed_prerequisites?: string[] }) => {
      if (args.candidate_id || args.id?.startsWith('CVE-')) {
        const candidateId = args.candidate_id ?? args.id!
        const value = await vulnerabilitySearch(_evidenceRoot, context, { ...args, query: candidateId, candidate_id: candidateId, include_excluded: true, limit: 50 })
        const candidate = value.results.find(item => item.candidateId === candidateId)
        const details = candidate ?? { status: 'unknown', diagnostics: value.diagnostics, reason: 'Candidate not found in this offline generation' }
        return { content: [{ type: 'text', text: JSON.stringify(details) }], details }
      }
      if (!args.id) throw new Error('Provide id or candidate_id')
      const db = await readyIndex(repository, index, sources, wordlists, nucleiRoot)
      const source = await readVulnerability(context.config, args.id)
      const row = source ? { path: source.path, body: readFileSync(source.path, 'utf8') } : db.prepare('SELECT path,body FROM docs WHERE id=?').get(args.id) as { path: string; body: string } | undefined
      if (!row) throw new Error('Knowledge entry not found; search again after rebuilding the local index')
      const metadata = cachedMetadataFor(source ? source.path : sourceFile(repository,row.path,nucleiRoot),row.body,nucleiRoot,args.id)
      // shortcut: exact dotted versions only; add range parsing if local templates encode ranges.
      const checks = (['component', 'version', 'protocol'] as const).flatMap(field => {
        const expected = args[field]
        if (!expected) return []
        const actual = field === 'protocol' ? metadata.protocols.length ? metadata.protocols.join(', ') : undefined : metadata[field]
        const matches = field === 'protocol' ? metadata.protocols.length ? metadata.protocols.some(value => normalized(value) === normalized(expected)) : undefined : actual ? normalized(actual) === normalized(expected) : undefined
        return [{ field, expected, actual, matches }]
      })
      const required = ['component', 'version', 'protocol'] as const
      const knownMismatch = checks.some(check => check.matches === false), unknown = [...new Set([...checks.filter(check => check.matches === undefined).map(check => check.field), ...required.filter(field => !args[field])])]
      const confirmed = new Set((args.confirmed_prerequisites ?? []).map(normalized)), unconfirmedPrerequisites = metadata.prerequisites.filter(value => !confirmed.has(normalized(value)))
      const completeMatch = required.every(field => checks.some(check => check.field === field && check.matches === true))
      const status = knownMismatch ? 'not_applicable' : completeMatch && !unknown.length && !unconfirmedPrerequisites.length ? 'candidate' : 'unknown'
      const value = { id: args.id, path: row.path, status, checks, unconfirmedPrerequisites, unresolved: unknown, note: '匹配不等于漏洞证据；须验证模板前提和目标响应。' }
      return { content: [{ type: 'text', text: JSON.stringify(value) }], details: value }
    } },
    { name: 'knowledge_read', label: 'knowledge_read', description: "分页读 NVD CVE 详情/配置或本地源文件，每页≤8 KiB；id 为 CVE 或 knowledge_search 的源 hash，offset/length 分页。", parameters: Type.Object({ id: Type.String({ minLength: 1, maxLength: 64, pattern: '^(?:CVE-[0-9]{4}-[0-9]{4,}|[a-f0-9]{64})$' }), offset: Type.Optional(Type.Integer({ minimum: 0 })), length: Type.Optional(Type.Integer({ minimum: 1, maximum: 8192 })) }), executionMode: 'sequential', isConcurrencySafe: () => true, execute: async (_id: string, args: { id: string; offset?: number; length?: number }) => {
      const local = await readVulnerability(context.config, args.id, args.offset, args.length)
      if (local) return { content: [{ type: 'text', text: JSON.stringify(local) }], details: local }
      const db = await readyIndex(repository, index, sources, wordlists, nucleiRoot)
      const row = db.prepare('SELECT path,body FROM docs WHERE id=?').get(args.id) as { path: string; body: string } | undefined
      if (!row) throw new Error('Knowledge entry not found; search again after rebuilding the local index')
      if (!row.path.endsWith(' (catalog)') && digest(readFileSync(sourceFile(repository,row.path,nucleiRoot))) !== args.id) { invalidateIndexTimestamp(index); throw new Error('Knowledge source changed; search again to rebuild the index') }
      const body = Buffer.from(row.body), offset = args.offset ?? 0, length = args.length ?? 8192
      const value = { id: args.id, path: row.path, offset, totalBytes: body.length, text: body.subarray(offset, offset + length).toString('utf8'), nextOffset: offset + length < body.length ? offset + length : null }
      return { content: [{ type: 'text', text: JSON.stringify(value) }], details: value }
    } },
  ] as unknown as AgentTool[]
}
