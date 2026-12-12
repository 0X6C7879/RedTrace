import type { Observation } from './types.ts'
import { atomKey } from './coverage.ts'

/**
 * 枚举层（增量 2）。探针批量把攻击面"建表"：对一个 handle 吐出一批"已发现未测"的原子（AtomDraft），
 * 经 operation_tasks 既有通道跑枚举命令，解析输出，落为 candidate 观察（coverage 投影里是 已发现未测
 * discovered，不带 claim、绝不置阳性）。这是三层枚举中的第三层——其余两层是代码维护的结构、worker
 * 顺手吐的原子，各自独立，这里只管批量枚举。
 *
 * 分类盲的核心不变：探针只认 handle 的"种类"来决定是否适用（appliesTo），web/内网 handle 命中内置探针，
 * re/crypto/pwn 的 handle（函数符号、密码学 oracle、二进制）不匹配任何探针，所以"re·crypto·pwn 不配
 * probe"是自然结果，无需特判。
 *
 * 注意：operation-execution.ts 里的 action 'probe'/'probe_info' 是"会话存活探测"，与本文件的枚举
 * Probe 完全无关——别混。枚举命令走的是 'command' action。
 */

// ── handle 解析：只需可靠识别 web(url) 与 内网(host/principal)；其余一律 unknown，不配探针 ──────────
export type HandleKind = 'url' | 'endpoint' | 'host' | 'principal' | 'unknown'
export interface Handle { raw: string; kind: HandleKind }

const IPV4 = /^(\d{1,3}\.){3}\d{1,3}(:\d+)?$/
const HOSTPORT = /^[a-z0-9][a-z0-9.-]*\.[a-z0-9-]+(:\d+)?$/i

/** Pure. Classifies a raw handle just enough to gate the built-in probes. */
export function parseHandle(raw: string): Handle {
  const s = (raw ?? '').trim()
  if (/^https?:\/\//i.test(s)) {
    let path = ''
    try { path = new URL(s).pathname } catch { path = '' }
    return { raw: s, kind: path && path !== '/' ? 'endpoint' : 'url' }
  }
  if (/@/.test(s) || /^(sid|user|cred|principal):/i.test(s)) return { raw: s, kind: 'principal' }
  if (IPV4.test(s) || HOSTPORT.test(s) || /^host\s+\S/i.test(s)) return { raw: s, kind: 'host' }
  return { raw: s, kind: 'unknown' }
}

// ── 枚举产物：一条已发现未测的原子草稿 ───────────────────────────────────────────────────────────
export interface AtomDraft {
  handle: string
  action: string
  hypothesis: string
  identity?: string // 枚举所用身份（默认 attacker），用于覆盖收敛判定
  path?: string
  evidence?: string // 一行人类可读的来源说明（哪条枚举输出得到它）
}

export interface ProbeContext {
  output?: string // operation_tasks 跑出的 combined_output，供解析
}

export interface Probe {
  id: string
  /** 适用判断——决定 re/crypto/pwn 自然不配探针。 */
  appliesTo(handle: Handle): boolean
  /** 走 operation_tasks 的枚举命令规格；null 表示无需执行，enumerate 纯靠 ctx。 */
  taskSpec(handle: Handle): OperationTaskSpec | null
  /** 解析 ctx.output 为草稿；纯函数。 */
  enumerate(handle: Handle, ctx: ProbeContext): AtomDraft[]
}

/** operation_tasks 的入参（走既有通道的 'command' action）。 */
export interface OperationTaskSpec { action: string; arguments: Record<string, unknown>; risk?: string }

// ── draft → candidate 观察 ───────────────────────────────────────────────────────────────────────
/**
 * 把草稿映射为 candidate 观察：落在 coverage 投影里就是 已发现未测 discovered，不带 claim，保留自己的
 * (handle, action, hypothesis)。不设 leavesUntested——那会凭空造出一条 UNK 轴的 lead；candidate 本身
 * 就是"这条轴已发现、尚未实测"。
 */
export function draftToObservation(draft: AtomDraft): Observation {
  return {
    subject: draft.handle,
    condition: {
      identity: draft.identity?.trim() || 'attacker',
      method: draft.action,
      payloadClass: draft.hypothesis,
    },
    outcome: 'inconclusive', // 占位；candidate 为真时 coverage 直接落 discovered，不读 outcome
    candidate: true,
  }
}

// ── 注册表：收集探针、按 handle 选适用者、枚举并去重 ──────────────────────────────────────────────
export class ProbeRegistry {
  private probes: Probe[] = []

  register(...probes: Probe[]): this { this.probes.push(...probes); return this }

  /** 对一个 handle 适用的探针（re/crypto/pwn 返回空）。 */
  applicableTo(handle: Handle): Probe[] { return this.probes.filter(p => p.appliesTo(handle)) }

  /** 跨所有适用探针枚举，按 (handle, action, hypothesis) 去重。纯函数（ctx 已持有输出）。 */
  enumerate(handle: Handle, ctxOf: (probe: Probe) => ProbeContext): AtomDraft[] {
    const seen = new Set<string>()
    const out: AtomDraft[] = []
    for (const probe of this.applicableTo(handle))
      for (const d of probe.enumerate(handle, ctxOf(probe))) {
        const k = atomKey(d.handle, d.action, d.hypothesis)
        if (seen.has(k)) continue
        seen.add(k); out.push(d)
      }
    return out
  }
}

// ── 内置探针 ─────────────────────────────────────────────────────────────────────────────────────
// 解析器一律容错：接受 ffuf csv / gobuster / 纯 "code path" 行。只认 "状态码 + 路径/URL" 两元组。
function extractStatusPaths(output: string): Array<{ code: number; target: string }> {
  const rows: Array<{ code: number; target: string }> = []
  for (const line of (output ?? '').split(/\r?\n/)) {
    const l = line.trim()
    if (!l) continue
    if (/^FUZZ\s*,/i.test(l) || /^input\.FUZZ/i.test(l)) continue // ffuf csv 表头
    if (l.includes(',') && /https?:\/\//i.test(l)) { // ffuf csv：url 在某列，status_code 是某三位列
      const cells = l.split(',').map(c => c.trim())
      const url = cells.find(c => /^https?:\/\/\S+$/i.test(c))
      const urlIdx = url ? cells.indexOf(url) : -1
      const code = cells.slice(urlIdx + 1).find(c => /^\d{3}$/.test(c)) ?? cells.find(c => /^\d{3}$/.test(c))
      if (url && code) { rows.push({ code: Number(code), target: url }); continue }
    }
    let m = l.match(/^(\/\S*)\s*\(Status:\s*(\d{3})\)/i) // gobuster: /admin (Status: 200)
    if (m) { rows.push({ code: Number(m[2]), target: m[1] }); continue }
    m = l.match(/^(\d{3})\s+(\S+)$/) // plain: 200 /admin  或  200 https://h/admin
    if (m) { rows.push({ code: Number(m[1]), target: m[2] }); continue }
  }
  return rows
}

function joinUrl(base: string, target: string): string {
  if (/^https?:\/\//i.test(target)) return target
  try { return new URL(target, base.endsWith('/') ? base : base + '/').toString() } catch { return base.replace(/\/$/, '') + '/' + target.replace(/^\//, '') }
}

/** web 内容发现：对一个 web handle 枚举可达端点（每条非 404 路径 → 一条 GET 候选）。 */
export const webContentProbe: Probe = {
  id: 'web-content',
  appliesTo: h => h.kind === 'url' || h.kind === 'endpoint',
  taskSpec: h => ({
    action: 'command',
    arguments: { command: `ffuf -u ${h.raw.replace(/\/$/, '')}/FUZZ -w /usr/share/seclists/Discovery/Web-Content/common.txt -mc all -fc 404 -of csv -o /dev/stdout -s` },
  }),
  enumerate: (h, ctx) => extractStatusPaths(ctx.output ?? '')
    .filter(r => r.code !== 404)
    .map(r => { const url = joinUrl(h.raw, r.target); return { handle: url, action: 'GET', hypothesis: 'endpoint', evidence: `内容发现命中 ${r.code} ${url}` } }),
}

// web 参数发现：从工具输出里抽参数名（arjun/x8 风格，或逗号/JSON 列表）。
function extractParams(output: string): string[] {
  const names = new Set<string>()
  for (const line of (output ?? '').split(/\r?\n/)) {
    const l = line.trim()
    if (!l) continue
    const j = l.match(/"(?:params|parameters)"\s*:\s*\[([^\]]*)\]/i) // JSON {"params":["a","b"]}
    if (j) { for (const m of j[1].matchAll(/"([^"]+)"/g)) names.add(m[1]); continue }
    const arjun = l.match(/parameters?\s*found\s*:\s*(.+)$/i) // arjun: Parameters found: a, b, c
    if (arjun) { for (const p of arjun[1].split(/[,\s]+/)) if (p) names.add(p); continue }
    if (/^[a-z0-9_.-]+(\s*,\s*[a-z0-9_.-]+)+$/i.test(l)) for (const p of l.split(/\s*,\s*/)) names.add(p) // bare csv list
  }
  return [...names]
}

/** web 参数发现：对一个具体端点枚举可注入参数（每个参数 → 一条候选，弱点轴留给 worker 测）。 */
export const webParamProbe: Probe = {
  id: 'web-param',
  appliesTo: h => h.kind === 'endpoint',
  taskSpec: h => ({ action: 'command', arguments: { command: `arjun -u ${h.raw} -oT /dev/stdout` } }),
  enumerate: (h, ctx) => extractParams(ctx.output ?? '')
    .map(name => ({ handle: `${h.raw}${h.raw.includes('?') ? '&' : '?'}${name}=`, action: 'fuzz-param', hypothesis: `param:${name}`, evidence: `发现参数 ${name}` })),
}

// 端口/服务发现：nmap greppable / 普通行。
function extractPorts(output: string): Array<{ port: number; service: string }> {
  const rows: Array<{ port: number; service: string }> = []
  const seen = new Set<number>()
  for (const line of (output ?? '').split(/\r?\n/)) {
    const l = line.trim()
    // greppable: Ports: 22/open/tcp//ssh///, 80/open/tcp//http///
    const gm = l.match(/Ports:\s*(.+)$/)
    if (gm) { for (const seg of gm[1].split(',')) { const p = seg.trim().split('/'); if (p[1] === 'open' && !seen.has(+p[0])) { seen.add(+p[0]); rows.push({ port: +p[0], service: (p[4] || '—').trim() || '—' }) } } continue }
    // normal: 22/tcp open ssh
    const nm = l.match(/^(\d+)\/tcp\s+open\s+(\S+)/i)
    if (nm && !seen.has(+nm[1])) { seen.add(+nm[1]); rows.push({ port: +nm[1], service: nm[2] }) }
  }
  return rows
}

/** 端口/服务发现：对一个 host handle 枚举开放端口（每个开放端口 → 一条 connect 候选）。 */
export const portServiceProbe: Probe = {
  id: 'port-service',
  appliesTo: h => h.kind === 'host',
  taskSpec: h => ({ action: 'command', arguments: { command: `nmap -sV -oG - ${h.raw.replace(/^host\s+/i, '')}` } }),
  enumerate: (h, ctx) => { const host = h.raw.replace(/^host\s+/i, '').replace(/:\d+$/, ''); return extractPorts(ctx.output ?? '').map(r => ({ handle: `${host}:${r.port}`, action: 'connect', hypothesis: `service:${r.service}`, evidence: `开放端口 ${r.port} ${r.service}` })) },
}

// 内网可达性采集：抽 "SRC -> DST [via EDGE]" 边。payloadClass 必须是 'reachability'，拓扑投影才认。
function extractReachEdges(output: string): Array<{ from: string; to: string; via: string }> {
  const edges: Array<{ from: string; to: string; via: string }> = []
  for (const line of (output ?? '').split(/\r?\n/)) {
    const l = line.trim()
    const m = l.match(/^(\S+)\s*->\s*(\S+?)(?:\s*\[(?:via\s*)?([^\]]+)\])?$/) // a -> b [via EdgeKind]
    if (m) edges.push({ from: m[1], to: m[2], via: (m[3] || '—').trim() || '—' })
  }
  return edges
}

/** 内网可达性采集：对一个 principal handle 采集可达边（BloodHound 风格；喂给拓扑投影）。 */
export const reachabilityProbe: Probe = {
  id: 'internal-reachability',
  appliesTo: h => h.kind === 'principal',
  taskSpec: h => ({ action: 'command', arguments: { command: `redtrace-collect --from ${h.raw.replace(/^(sid|user|cred|principal):/i, '')}` } }),
  enumerate: (h, ctx) => extractReachEdges(ctx.output ?? '').map(e => ({
    handle: e.from, action: e.via, hypothesis: 'reachability', identity: e.from, path: e.to,
    evidence: `可达边 ${e.from} -[${e.via}]-> ${e.to}`,
  })),
}

/** draft → candidate 观察时，internal-reachability 的 path 要带上（拓扑投影读 condition.path 作目标）。 */
export function reachDraftToObservation(draft: AtomDraft): Observation {
  const obs = draftToObservation(draft)
  if (draft.path && obs.condition) obs.condition.path = draft.path
  return obs
}

export function defaultRegistry(): ProbeRegistry {
  return new ProbeRegistry().register(webContentProbe, webParamProbe, portServiceProbe, reachabilityProbe)
}

// ── driver：串起 operation_tasks 执行 + Fact 落库 ────────────────────────────────────────────────
// 鸭子类型最小接口，便于用假实现单测；真身是 Operations 与 Store。
export interface TaskChannel {
  createTask(project: string | null, resourceId: string, input: OperationTaskSpec): { id: string; status?: string }
  waitTask(id: string, timeoutMs: number, signal: AbortSignal): Promise<{ status: string; result_json?: string; result?: { combined_output?: string } }>
}
export interface FactSink {
  addFact(project: string, description: string, options: { title?: string; stepId?: string; creator?: string; evidence?: Array<{ description: string }>; observation?: Observation }): { id: string }
}

/** 从终态 task 行取出 combined_output（容忍 raw result_json 与 public result 两种形态）。 */
export function taskOutput(task: { result_json?: string; result?: { combined_output?: string } }): string {
  if (task.result?.combined_output != null) return task.result.combined_output
  try { return JSON.parse(task.result_json || '{}').combined_output ?? '' } catch { return '' }
}

export interface ProbeRunnerOptions { timeoutMs?: number; stepId?: string; creator?: string }

/**
 * 对一个 handle：选适用探针 → 各自走 operation_tasks 跑枚举命令 → 解析输出成草稿 → 去重 → 落为 candidate
 * Fact。resourceId 是执行落脚点（已建立的 webshell/entry 等），handle 是被枚举的逻辑目标。
 * re/crypto/pwn handle 无适用探针 → 不建任务 → 返回空。
 */
export class ProbeRunner {
  private ops: TaskChannel
  private store: FactSink
  private registry: ProbeRegistry
  constructor(ops: TaskChannel, store: FactSink, registry: ProbeRegistry = defaultRegistry()) {
    this.ops = ops; this.store = store; this.registry = registry
  }

  async run(project: string, resourceId: string, rawHandle: string, opts: ProbeRunnerOptions = {}, signal: AbortSignal = new AbortController().signal): Promise<{ id: string }[]> {
    const handle = parseHandle(rawHandle)
    const probes = this.registry.applicableTo(handle)
    if (!probes.length) return []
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
    return drafts.map(d => this.store.addFact(project, d.evidence || `枚举候选 ${d.handle}`, {
      title: `已发现未测 ${d.action} ${d.hypothesis}`,
      stepId: opts.stepId,
      creator: opts.creator ?? 'probe',
      evidence: [{ description: d.evidence || `probe 枚举 ${d.handle}` }],
      observation: d.hypothesis === 'reachability' ? reachDraftToObservation(d) : draftToObservation(d),
    }))
  }
}
