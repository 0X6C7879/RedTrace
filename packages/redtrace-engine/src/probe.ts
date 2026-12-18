import { normalizeSurfaceHandle } from './surface.ts'
import type { SurfaceMarkInput, SurfaceUpsertResult } from './types.ts'

/**
 * 枚举层：对一个 handle 跑适用探针，将结果直接写入攻击面结构图（surface_nodes / surface_edges），
 * 并在 FGS 中只落一条汇总 Fact 锚定，不再伪造大量 Observation candidate Fact。
 *
 * re/crypto/pwn 的 handle 落为 unknown，不匹配任何内置探针，无需特判。
 */

export type HandleKind = 'url' | 'endpoint' | 'host' | 'principal' | 'unknown'
export interface Handle { raw: string; kind: HandleKind }

const IPV4 = /^(\d{1,3}\.){3}\d{1,3}(:\d+)?$/
const HOSTPORT = /^[a-z0-9][a-z0-9.-]*\.[a-z0-9-]+(:\d+)?$/i

/** Pure. Classifies a raw handle just enough to gate the built-in probes. */
export function parseHandle(raw: string): Handle {
  const s = (raw ?? '').trim()
  if (/^https?:\/\//i.test(s)) {
    let pathname = ''
    try { pathname = new URL(s).pathname } catch { pathname = '' }
    return { raw: s, kind: pathname && pathname !== '/' ? 'endpoint' : 'url' }
  }
  if (/@/.test(s) || /^(sid|user|cred|principal):/i.test(s)) return { raw: s, kind: 'principal' }
  if (IPV4.test(s) || HOSTPORT.test(s) || /^(host|ip):/i.test(s) || /^host\s+\S/i.test(s)) return { raw: s, kind: 'host' }
  return { raw: s, kind: 'unknown' }
}

export interface SurfaceDraft {
  handle: string
  edge?: { src: string; dst: string; rel: string }
  detail?: string
  evidence?: string
}

export interface ProbeContext {
  output?: string
}

export interface Probe {
  id: string
  appliesTo(handle: Handle): boolean
  taskSpec(handle: Handle): OperationTaskSpec | null
  enumerate(handle: Handle, ctx: ProbeContext): SurfaceDraft[]
}

export interface OperationTaskSpec { action: string; arguments: Record<string, unknown>; risk?: string }

export class ProbeRegistry {
  private probes: Probe[] = []

  register(...probes: Probe[]): this { this.probes.push(...probes); return this }

  applicableTo(handle: Handle): Probe[] { return this.probes.filter(p => p.appliesTo(handle)) }

  enumerate(handle: Handle, ctxOf: (probe: Probe) => ProbeContext): SurfaceDraft[] {
    const seen = new Set<string>()
    const out: SurfaceDraft[] = []
    for (const probe of this.applicableTo(handle)) {
      for (const d of probe.enumerate(handle, ctxOf(probe))) {
        const key = d.edge
          ? `E:${d.edge.src}\u0000${d.edge.dst}\u0000${d.edge.rel}`
          : `N:${d.handle}\u0000${d.detail ?? ''}`
        if (seen.has(key)) continue
        seen.add(key)
        out.push(d)
      }
    }
    return out
  }
}

function extractStatusPaths(output: string): Array<{ code: number; target: string }> {
  const rows: Array<{ code: number; target: string }> = []
  for (const line of (output ?? '').split(/\r?\n/)) {
    const l = line.trim()
    if (!l) continue
    if (/^FUZZ\s*,/i.test(l) || /^input\.FUZZ/i.test(l)) continue
    if (l.includes(',') && /https?:\/\//i.test(l)) {
      const cells = l.split(',').map(c => c.trim())
      const url = cells.find(c => /^https?:\/\/\S+$/i.test(c))
      const urlIdx = url ? cells.indexOf(url) : -1
      const code = cells.slice(urlIdx + 1).find(c => /^\d{3}$/.test(c)) ?? cells.find(c => /^\d{3}$/.test(c))
      if (url && code) { rows.push({ code: Number(code), target: url }); continue }
    }
    let m = l.match(/^(\/\S*)\s*\(Status:\s*(\d{3})\)/i)
    if (m) { rows.push({ code: Number(m[2]), target: m[1] }); continue }
    m = l.match(/^(\d{3})\s+(\S+)$/)
    if (m) { rows.push({ code: Number(m[1]), target: m[2] }); continue }
  }
  return rows
}

function parseUrlSurface(base: string, target?: string): { service: string; endpoint: string; url: string } {
  const full = !target
    ? base
    : /^https?:\/\//i.test(target)
      ? target
      : (() => {
          try { return new URL(target, base.endsWith('/') ? base : base + '/').toString() }
          catch { return base.replace(/\/$/, '') + '/' + target.replace(/^\//, '') }
        })()
  try {
    const u = new URL(full)
    const proto = u.protocol === 'https:' ? 'https' : 'http'
    const port = u.port || (proto === 'https' ? '443' : '80')
    const host = u.hostname.toLowerCase()
    const svcHost = host.includes(':') ? `[${host}]` : host
    return {
      service: normalizeSurfaceHandle(`service:${svcHost}:${port}(${proto})`),
      endpoint: normalizeSurfaceHandle(`endpoint:GET ${u.pathname}${u.search}`),
      url: u.toString(),
    }
  } catch {
    return {
      service: normalizeSurfaceHandle(`service:${base}`),
      endpoint: normalizeSurfaceHandle(`endpoint:GET ${full}`),
      url: full,
    }
  }
}

/** Web 内容发现：将非 404 路径写为 endpoint:GET <path> 并挂在所属 service: 下。 */
export const webContentProbe: Probe = {
  id: 'web-content',
  appliesTo: h => h.kind === 'url' || h.kind === 'endpoint',
  taskSpec: h => ({
    action: 'command',
    arguments: { command: `ffuf -u ${h.raw.replace(/\/$/, '')}/FUZZ -w /usr/share/seclists/Discovery/Web-Content/common.txt -mc all -fc 404 -of csv -o /dev/stdout -s` },
  }),
  enumerate: (h, ctx) => extractStatusPaths(ctx.output ?? '')
    .filter(r => r.code !== 404)
    .map(r => {
      const parsed = parseUrlSurface(h.raw, r.target)
      return {
        handle: parsed.endpoint,
        edge: { src: parsed.service, dst: parsed.endpoint, rel: 'contains' },
        evidence: `内容发现命中 ${r.code} ${parsed.url}`,
      }
    }),
}

function extractParams(output: string): string[] {
  const names = new Set<string>()
  for (const line of (output ?? '').split(/\r?\n/)) {
    const l = line.trim()
    if (!l) continue
    const j = l.match(/"(?:params|parameters)"\s*:\s*\[([^\]]*)\]/i)
    if (j) { for (const m of j[1].matchAll(/"([^"]+)"/g)) names.add(m[1]); continue }
    const arjun = l.match(/parameters?\s*found\s*:\s*(.+)$/i)
    if (arjun) { for (const p of arjun[1].split(/[,\s]+/)) if (p) names.add(p); continue }
    if (/^[a-z0-9_.-]+(\s*,\s*[a-z0-9_.-]+)+$/i.test(l)) for (const p of l.split(/\s*,\s*/)) names.add(p)
  }
  return [...names]
}

/** Web 参数发现：参数本身不建独立 SurfaceNode（§4.3），挂回所属 endpoint 的汇总 Fact 详情中。 */
export const webParamProbe: Probe = {
  id: 'web-param',
  appliesTo: h => h.kind === 'endpoint',
  taskSpec: h => ({ action: 'command', arguments: { command: `arjun -u ${h.raw} -oT /dev/stdout` } }),
  enumerate: (h, ctx) => {
    const params = extractParams(ctx.output ?? '')
    if (!params.length) return []
    const parsed = parseUrlSurface(h.raw)
    return [{
      handle: parsed.endpoint,
      detail: `params: ${params.join(', ')}`,
      evidence: `发现参数 ${params.join(', ')} @ ${parsed.url}`,
    }]
  },
}

function extractPorts(output: string): Array<{ port: number; service: string }> {
  const rows: Array<{ port: number; service: string }> = []
  const seen = new Set<number>()
  for (const line of (output ?? '').split(/\r?\n/)) {
    const l = line.trim()
    const gm = l.match(/Ports:\s*(.+)$/)
    if (gm) { for (const seg of gm[1].split(',')) { const p = seg.trim().split('/'); if (p[1] === 'open' && !seen.has(+p[0])) { seen.add(+p[0]); rows.push({ port: +p[0], service: (p[4] || 'tcp').trim() || 'tcp' }) } } continue }
    const nm = l.match(/^(\d+)\/tcp\s+open\s+(\S+)/i)
    if (nm && !seen.has(+nm[1])) { seen.add(+nm[1]); rows.push({ port: +nm[1], service: nm[2] }) }
  }
  return rows
}

function normalizeHostTarget(raw: string): { bare: string; handle: string } {
  const bare = raw.replace(/^(?:host|ip):/i, '').replace(/^host\s+/i, '').replace(/:\d+$/, '').trim().toLowerCase()
  const prefix = IPV4.test(bare) ? 'ip' : 'host'
  return { bare, handle: normalizeSurfaceHandle(`${prefix}:${bare}`) }
}

/** 端口/服务发现：对 host 枚举开放端口，写 service:<host>:<port>(<svc>) 及 contains 边。 */
export const portServiceProbe: Probe = {
  id: 'port-service',
  appliesTo: h => h.kind === 'host',
  taskSpec: h => ({ action: 'command', arguments: { command: `nmap -sV -oG - ${normalizeHostTarget(h.raw).bare}` } }),
  enumerate: (h, ctx) => {
    const host = normalizeHostTarget(h.raw)
    return extractPorts(ctx.output ?? '').map(r => {
      const svcHandle = normalizeSurfaceHandle(`service:${host.bare}:${r.port}(${r.service})`)
      return {
        handle: svcHandle,
        edge: { src: host.handle, dst: svcHandle, rel: 'contains' },
        evidence: `开放端口 ${r.port} ${r.service}`,
      }
    })
  },
}

function extractReachEdges(output: string): Array<{ from: string; to: string; via: string }> {
  const edges: Array<{ from: string; to: string; via: string }> = []
  for (const line of (output ?? '').split(/\r?\n/)) {
    const l = line.trim()
    const m = l.match(/^(\S+)\s*->\s*(\S+?)(?:\s*\[(?:via\s*)?([^\]]+)\])?$/)
    if (m) edges.push({ from: m[1], to: m[2], via: (m[3] || 'reaches').trim() || 'reaches' })
  }
  return edges
}

function normalizeReachHandle(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.includes(':')) return normalizeSurfaceHandle(trimmed)
  if (IPV4.test(trimmed)) return normalizeSurfaceHandle(`ip:${trimmed}`)
  if (trimmed.includes('@')) return normalizeSurfaceHandle(`cred:${trimmed}`)
  return normalizeSurfaceHandle(`host:${trimmed}`)
}

/** 内网可达性采集：直接写 surface_nodes + surface_edges（不再向 FGS 注入 Observation 伪造 Fact）。 */
export const reachabilityProbe: Probe = {
  id: 'internal-reachability',
  appliesTo: h => h.kind === 'principal',
  taskSpec: h => ({ action: 'command', arguments: { command: `redtrace-collect --from ${h.raw.replace(/^(sid|user|cred|principal):/i, '')}` } }),
  enumerate: (_h, ctx) => extractReachEdges(ctx.output ?? '').map(e => {
    const src = normalizeReachHandle(e.from)
    const dst = normalizeReachHandle(e.to)
    return {
      handle: dst,
      edge: { src, dst, rel: e.via },
      evidence: `可达边 ${src} --${e.via}--> ${dst}`,
    }
  }),
}

export function defaultRegistry(): ProbeRegistry {
  return new ProbeRegistry().register(webContentProbe, webParamProbe, portServiceProbe, reachabilityProbe)
}

export interface TaskChannel {
  createTask(project: string | null, resourceId: string, input: OperationTaskSpec): { id: string; status?: string }
  waitTask(id: string, timeoutMs: number, signal: AbortSignal): Promise<{ status: string; result_json?: string; result?: { combined_output?: string } }>
}

export interface ProbeStoreSink {
  addFact(project: string, description: string, options: { title?: string; stepId?: string; creator?: string; evidence?: Array<{ description: string }> }): { id: string }
  upsertSurface(project: string, input: SurfaceMarkInput, options?: { graphId?: string; source?: string }): SurfaceUpsertResult
}

export function taskOutput(task: { result_json?: string; result?: { combined_output?: string } }): string {
  if (task.result?.combined_output != null) return task.result.combined_output
  try { return JSON.parse(task.result_json || '{}').combined_output ?? '' } catch { return '' }
}

export interface ProbeRunnerOptions { timeoutMs?: number; stepId?: string; creator?: string; graphId?: string }

export interface ProbeRunResult {
  factId: string | null
  handles: string[]
  edgesCreated: number
  count: number
}

/**
 * 对一个 handle：选适用探针 → 走 operation_tasks 跑枚举命令 → 解析并去重 → 直接写入
 * `surface_nodes`/`surface_edges`，仅在 FGS 中写一条汇总 Fact 并通过 `surface_anchors` 锚定。
 */
export class ProbeRunner {
  private ops: TaskChannel
  private store: ProbeStoreSink
  private registry: ProbeRegistry
  constructor(ops: TaskChannel, store: ProbeStoreSink, registry: ProbeRegistry = defaultRegistry()) {
    this.ops = ops; this.store = store; this.registry = registry
  }

  async run(project: string, resourceId: string, rawHandle: string, opts: ProbeRunnerOptions = {}, signal: AbortSignal = new AbortController().signal): Promise<ProbeRunResult> {
    const handle = parseHandle(rawHandle)
    const probes = this.registry.applicableTo(handle)
    if (!probes.length) return { factId: null, handles: [], edgesCreated: 0, count: 0 }
    const timeout = opts.timeoutMs ?? 120_000
    const ctx = new Map<Probe, ProbeContext>()
    for (const probe of probes) {
      const spec = probe.taskSpec(handle)
      if (!spec) { ctx.set(probe, {}); continue }
      const task = this.ops.createTask(project, resourceId, spec)
      const done = await this.ops.waitTask(task.id, timeout, signal)
      ctx.set(probe, { output: done.status === 'succeeded' ? taskOutput(done) : '' })
    }
    const drafts = this.registry.enumerate(handle, p => ctx.get(p) ?? {})
    if (!drafts.length) return { factId: null, handles: [], edgesCreated: 0, count: 0 }

    const summaryLines = drafts.map(d => d.evidence || d.detail || d.handle)
    const fact = this.store.addFact(project, `Probe ${handle.raw} discovered ${drafts.length} item(s):\n${summaryLines.join('\n')}`, {
      title: `探针枚举汇总 ${handle.raw}`,
      stepId: opts.stepId,
      creator: opts.creator ?? 'probe',
      evidence: [{ description: `probe enumeration on ${handle.raw}` }],
    })

    const itemHandles = new Set<string>()
    const edges: Array<{ src: string; dst: string; rel: string }> = []
    for (const d of drafts) {
      itemHandles.add(d.handle)
      if (d.edge) {
        itemHandles.add(d.edge.src)
        itemHandles.add(d.edge.dst)
        edges.push(d.edge)
      }
    }

    const upserted = this.store.upsertSurface(project, {
      items: [...itemHandles].map(h => ({ handle: h, factIds: [fact.id] })),
      edges,
    }, { graphId: opts.graphId, source: opts.creator ?? 'probe' })

    return {
      factId: fact.id,
      handles: upserted.handles,
      edgesCreated: upserted.edgesCreated,
      count: drafts.length,
    }
  }
}
