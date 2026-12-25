import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { INERT_SCAN_CREATOR, SCAN_SUMMARY_CREATOR } from './graph-content.ts'
import { normalizeSurfaceHandle } from './surface.ts'
import type { Store } from './store.ts'
import { HttpError } from './types.ts'

export type ScanFormat = 'nmap-xml' | 'bbot-jsonl' | 'ghidra-json' | 'nm-symbols'

export interface ScanScope {
  ips: Set<string>
  cidrs: Array<{ base: number; mask: number }>
  ipv6s: Set<bigint>
  ipv6Cidrs: Array<{ base: bigint; mask: bigint }>
  domains: Set<string>
}

export interface ScanSurfaceItem {
  handle: string
  summary: string
}

export interface ScanSurfaceEdge {
  src: string
  dst: string
  rel: string
}

export interface ScanParseResult {
  items: ScanSurfaceItem[]
  edges: ScanSurfaceEdge[]
  inertDetails: string[]
  outOfScopeCount: number
  nonAssetCount: number
  skippedOverlong: number
  skippedInvalid: number
}

export interface IngestScanOptions {
  workspaceRoot: string
  format: ScanFormat
  filePath: string
  scopeText: string
  target?: string
  benchmarkHosts?: Record<string, string[]>
  runId?: string
  stepId?: string
  creator?: string
}

export interface IngestScanResult {
  format: ScanFormat
  path: string
  summaryFactId: string | null
  surfaceCount: number
  newHandleCount: number
  edgesCreated: number
  handles: string[]
  inertFactIds: string[]
  outOfScopeCount: number
  nonAssetCount: number
  skippedOverlong: number
  skippedInvalid: number
}

const MAX_LINE_BYTES = 64 * 1024
const MAX_BINARY_FUNCTIONS = 120
const NON_DOMAIN_TLDS = new Set(['xml', 'json', 'jsonl', 'txt', 'log', 'md', 'yml', 'yaml', 'csv', 'html', 'js', 'ts', 'py', 'sh'])
const CRT_BOILERPLATE = new Set([
  '_init', '_fini', '_start', '__libc_start_main', '__libc_csu_init', '__libc_csu_fini',
  'deregister_tm_clones', 'register_tm_clones', '__do_global_dtors_aux', '__do_global_ctors_aux',
  'frame_dummy', '__gmon_start__', '__cxa_finalize', '__stack_chk_fail', '_dl_relocate_static_pie',
])

function isBoilerplateFunction(name: string): boolean {
  const clean = name.trim()
  if (!clean || CRT_BOILERPLATE.has(clean)) return true
  if (clean.startsWith('__libc_') || clean.startsWith('_GLOBAL__sub_I_') || clean.startsWith('.plt')) return true
  return false
}

function normalizeBinaryName(raw: string): string {
  return raw.trim().replace(/\s+/g, '_') || 'binary'
}

function binaryNameFromFile(filePath: string): string {
  return path.basename(filePath).replace(/(?:_functions|_calls|_symbols)?\.(?:json|txt|nm|sym)$/i, '')
}

/** Function names repeat across binaries, so the handle carries its binary. */
function functionHandle(binary: string, name: string): string {
  return normalizeSurfaceHandle(`fn:${binary}!${name}`)
}

/**
 * Pure. Parses Ghidra headless ExportFunctions.java (`{ program, functions }`) or
 * ExportCalls.java (`{ program, callGraph }`) JSON into `bin:` / `fn:` nodes with `contains` & `calls` edges.
 * External thunks, CRT boilerplate, and the count of functions beyond MAX_BINARY_FUNCTIONS stay in inertDetails.
 */
export function parseGhidraJson(content: string, fallbackTarget = ''): ScanParseResult {
  const items: ScanSurfaceItem[] = []
  const edges: ScanSurfaceEdge[] = []
  const inertDetails: string[] = []
  let nonAssetCount = 0
  let skippedInvalid = 0

  let parsed: unknown
  try { parsed = JSON.parse(content) } catch {
    return { items, edges, inertDetails, outOfScopeCount: 0, nonAssetCount: 0, skippedOverlong: 0, skippedInvalid: 1 }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { items, edges, inertDetails, outOfScopeCount: 0, nonAssetCount: 0, skippedOverlong: 0, skippedInvalid: 1 }
  }

  const doc = parsed as Record<string, unknown>
  const binName = normalizeBinaryName(typeof doc.program === 'string' && doc.program.trim() ? doc.program : fallbackTarget)
  const binHandle = normalizeSurfaceHandle(`bin:${binName}`)

  interface FnEntry { name: string; address: string; calls: string[] }
  const entries: FnEntry[] = []

  if (Array.isArray(doc.functions)) {
    for (const raw of doc.functions) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { skippedInvalid++; continue }
      const fn = raw as Record<string, unknown>
      const name = typeof fn.name === 'string' ? fn.name.trim() : ''
      if (!name) { skippedInvalid++; continue }
      if (fn.isExternal === true || fn.isThunk === true || isBoilerplateFunction(name)) {
        nonAssetCount++
        inertDetails.push(`[inert ghidra skipped fn] ${JSON.stringify(name)}`)
        continue
      }
      const calls = Array.isArray(fn.calls) ? fn.calls.filter((c): c is string => typeof c === 'string' && !!c.trim()).map(c => c.trim()) : []
      entries.push({ name, address: typeof fn.address === 'string' ? fn.address.trim() : '', calls })
    }
  } else if (doc.callGraph && typeof doc.callGraph === 'object' && !Array.isArray(doc.callGraph)) {
    for (const [rawName, rawMeta] of Object.entries(doc.callGraph as Record<string, unknown>)) {
      const name = rawName.trim()
      if (!name || isBoilerplateFunction(name)) {
        nonAssetCount++
        if (name) inertDetails.push(`[inert ghidra skipped fn] ${JSON.stringify(name)}`)
        continue
      }
      const meta = rawMeta && typeof rawMeta === 'object' && !Array.isArray(rawMeta) ? rawMeta as Record<string, unknown> : {}
      const calls = Array.isArray(meta.calls) ? meta.calls.filter((c): c is string => typeof c === 'string' && !!c.trim()).map(c => c.trim()) : []
      entries.push({ name, address: typeof meta.address === 'string' ? meta.address.trim() : '', calls })
    }
  } else {
    return { items, edges, inertDetails, outOfScopeCount: 0, nonAssetCount: 0, skippedOverlong: 0, skippedInvalid: 1 }
  }

  if (!entries.length) {
    return { items, edges, inertDetails, outOfScopeCount: 0, nonAssetCount, skippedOverlong: 0, skippedInvalid }
  }

  // Prioritize named functions over auto-generated FUN_* when capping very large binaries.
  entries.sort((a, b) => Number(/^FUN_[0-9a-f]+$/i.test(a.name)) - Number(/^FUN_[0-9a-f]+$/i.test(b.name)))
  const kept = entries.slice(0, MAX_BINARY_FUNCTIONS)
  const overflow = entries.length - kept.length
  if (overflow) {
    nonAssetCount += overflow
    inertDetails.push(`[inert ghidra overflow] ${overflow} functions beyond ${MAX_BINARY_FUNCTIONS} left in the export file`)
  }

  items.push({ handle: binHandle, summary: `ghidra binary ${binName} (${kept.length} functions)` })
  const keptNames = new Set(kept.map(e => e.name))
  for (const fn of kept) {
    const fnHandle = functionHandle(binName, fn.name)
    items.push({ handle: fnHandle, summary: `ghidra fn ${fn.name}${fn.address ? ` @${fn.address}` : ''}` })
    edges.push({ src: binHandle, dst: fnHandle, rel: 'contains' })
  }
  for (const fn of kept) {
    const src = functionHandle(binName, fn.name)
    for (const callee of fn.calls) {
      if (callee === fn.name || !keptNames.has(callee)) continue
      edges.push({ src, dst: functionHandle(binName, callee), rel: 'calls' })
    }
  }

  return { items, edges, inertDetails, outOfScopeCount: 0, nonAssetCount, skippedOverlong: 0, skippedInvalid }
}

/**
 * Pure. Parses `nm` / `nm -D` / `nm -gU` output into `bin:` / `fn:` nodes + `contains` edges.
 * Only defined text symbols (T/t) become surface nodes; undefined imports (U) and CRT boilerplate stay inert.
 */
export function parseNmSymbols(content: string, target = ''): ScanParseResult {
  const items: ScanSurfaceItem[] = []
  const edges: ScanSurfaceEdge[] = []
  const inertDetails: string[] = []
  let nonAssetCount = 0
  let skippedOverlong = 0
  let skippedInvalid = 0

  const binName = normalizeBinaryName(target)
  const binHandle = normalizeSurfaceHandle(`bin:${binName}`)
  const funcs: Array<{ name: string; addr: string }> = []
  const seen = new Set<string>()

  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    if (Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) { skippedOverlong++; continue }
    const m = trimmed.match(/^(?:([0-9a-fA-F]+)\s+)?([A-Za-z?])\s+(\S+)$/)
    if (!m) { skippedInvalid++; continue }
    const addr = m[1] ?? ''
    const symType = m[2]
    const rawName = m[3].replace(/@+.*$/, '')
    if (symType !== 'T' && symType !== 't') {
      nonAssetCount++
      inertDetails.push(`[inert nm ${symType}] ${JSON.stringify(rawName)}`)
      continue
    }
    if (isBoilerplateFunction(rawName)) {
      nonAssetCount++
      inertDetails.push(`[inert nm boilerplate] ${JSON.stringify(rawName)}`)
      continue
    }
    if (seen.has(rawName)) continue
    seen.add(rawName)
    funcs.push({ name: rawName, addr })
  }

  if (!funcs.length) {
    return { items, edges, inertDetails, outOfScopeCount: 0, nonAssetCount, skippedOverlong, skippedInvalid }
  }

  const kept = funcs.slice(0, MAX_BINARY_FUNCTIONS)
  const overflow = funcs.length - kept.length
  if (overflow) {
    nonAssetCount += overflow
    inertDetails.push(`[inert nm overflow] ${overflow} functions beyond ${MAX_BINARY_FUNCTIONS} left in the export file`)
  }

  items.push({ handle: binHandle, summary: `nm binary ${binName} (${kept.length} text symbols)` })
  for (const fn of kept) {
    const fnHandle = functionHandle(binName, fn.name)
    items.push({ handle: fnHandle, summary: `nm fn ${fn.name}${fn.addr ? ` @0x${fn.addr}` : ''}` })
    edges.push({ src: binHandle, dst: fnHandle, rel: 'contains' })
  }

  return { items, edges, inertDetails, outOfScopeCount: 0, nonAssetCount, skippedOverlong, skippedInvalid }
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  let out = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const n = Number(part)
    if (n < 0 || n > 255) return null
    out = ((out << 8) | n) >>> 0
  }
  return out
}

const IPV6_ALL_ONES = (1n << 128n) - 1n

function ipv6ToBigInt(raw: string): bigint | null {
  const addr = raw.trim().toLowerCase()
  if (!addr || !addr.includes(':')) return null
  const halves = addr.split('::')
  if (halves.length > 2) return null

  const parseSide = (side: string, allowIpv4Tail: boolean): number[] | null => {
    if (!side) return []
    const tokens = side.split(':')
    const out: number[] = []
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]
      if (!tok) return null
      if (allowIpv4Tail && i === tokens.length - 1 && tok.includes('.')) {
        const v4 = ipv4ToInt(tok)
        if (v4 === null) return null
        out.push((v4 >>> 16) & 0xffff, v4 & 0xffff)
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null
        out.push(Number.parseInt(tok, 16))
      }
    }
    return out
  }

  let groups: number[]
  if (halves.length === 2) {
    const left = parseSide(halves[0], false)
    const right = parseSide(halves[1], true)
    if (!left || !right || left.length + right.length >= 8) return null
    groups = [...left, ...new Array<number>(8 - left.length - right.length).fill(0), ...right]
  } else {
    const parsed = parseSide(halves[0], true)
    if (!parsed || parsed.length !== 8) return null
    groups = parsed
  }

  let out = 0n
  for (const group of groups) out = (out << 16n) | BigInt(group)
  return out
}

function ipv6Mask(prefix: number): bigint {
  return prefix === 0 ? 0n : (IPV6_ALL_ONES << BigInt(128 - prefix)) & IPV6_ALL_ONES
}

function isIpLiteral(value: string): boolean {
  return ipv4ToInt(value) !== null || ipv6ToBigInt(value) !== null
}

function formatServiceHost(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
}

function domainHandle(host: string, scope: ScanScope): { handle: string; parent?: string } {
  const clean = host.trim().toLowerCase().replace(/\.+$/, '')
  if (isIpLiteral(clean)) return { handle: `ip:${clean}` }
  for (const domain of scope.domains) {
    if (clean === domain) return { handle: `root_domain:${clean}` }
    if (clean.endsWith('.' + domain)) {
      return { handle: `subdomain:${clean}`, parent: `root_domain:${domain}` }
    }
  }
  return { handle: `host:${clean}` }
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

function xmlAttr(tag: string, name: string): string | undefined {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i')
  const m = tag.match(re)
  if (!m) return undefined
  return decodeXmlEntities(m[1] ?? m[2] ?? '').trim()
}

/** Pure. Extracts IPv4/IPv6 literals, IPv4/IPv6 CIDRs, URL hosts, and domains from project origin scope + benchmarkHosts. */
export function parseScope(scopeText: string, benchmarkHosts?: Record<string, string[]>): ScanScope {
  const ips = new Set<string>()
  const cidrs: Array<{ base: number; mask: number }> = []
  const ipv6s = new Set<bigint>()
  const ipv6Cidrs: Array<{ base: bigint; mask: bigint }> = []
  const domains = new Set<string>()
  const combined = [scopeText, ...Object.values(benchmarkHosts ?? {}).flat()].join(' ')

  for (const m of combined.matchAll(/\b(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})\b/g)) {
    const ip = ipv4ToInt(m[1])
    const prefix = Number(m[2])
    if (ip !== null && prefix >= 0 && prefix <= 32) {
      const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0
      cidrs.push({ base: (ip & mask) >>> 0, mask })
    }
  }
  for (const m of combined.matchAll(/\b(\d{1,3}(?:\.\d{1,3}){3})\b/g)) {
    if (ipv4ToInt(m[1]) !== null) ips.add(m[1])
  }
  for (const m of combined.matchAll(/(?<![0-9a-f:])([0-9a-f:.]*:[0-9a-f:.]*[0-9a-f:])\/(\d{1,3})(?![0-9a-f:/])/gi)) {
    const ip6 = ipv6ToBigInt(m[1])
    const prefix = Number(m[2])
    if (ip6 !== null && prefix >= 0 && prefix <= 128) {
      const mask = ipv6Mask(prefix)
      ipv6Cidrs.push({ base: ip6 & mask, mask })
    }
  }
  for (const m of combined.matchAll(/(?<![0-9a-f:])([0-9a-f:.]*:[0-9a-f:.]*[0-9a-f:])(?![0-9a-f:]|\/\d)/gi)) {
    const ip6 = ipv6ToBigInt(m[1])
    if (ip6 !== null) {
      ipv6s.add(ip6)
      ips.add(m[1].toLowerCase())
    }
  }
  for (const m of combined.matchAll(/\bhttps?:\/\/(\[[^\]]+\]|[^\s/:?#]+)/gi)) {
    const host = m[1].toLowerCase().replace(/^\[|\]$/g, '')
    if (ipv4ToInt(host) !== null) {
      ips.add(host)
    } else {
      const ip6 = ipv6ToBigInt(host)
      if (ip6 !== null) { ipv6s.add(ip6); ips.add(host) }
      else if (host) domains.add(host)
    }
  }
  for (const m of combined.matchAll(/\b([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+)\b/gi)) {
    const candidate = m[1].toLowerCase()
    if (ipv4ToInt(candidate) !== null) continue
    const tld = candidate.slice(candidate.lastIndexOf('.') + 1)
    if (NON_DOMAIN_TLDS.has(tld) || /^\d+$/.test(tld)) continue
    domains.add(candidate)
  }
  return { ips, cidrs, ipv6s, ipv6Cidrs, domains }
}

/** Pure. Checks whether a host/IP/URL target falls inside the parsed scope (fail-closed when scope has no targets). */
export function isInScope(target: string, scope: ScanScope): boolean {
  let host = target.trim().toLowerCase()
  if (!host) return false
  if (/^https?:\/\//i.test(host)) {
    try { host = new URL(host).hostname.toLowerCase() } catch { return false }
  }
  const bracketed = host.match(/^\[([^\]]+)\](?::\d+)?$/)
  if (bracketed) {
    host = bracketed[1]
  } else {
    const firstColon = host.indexOf(':')
    if (firstColon !== -1 && host.indexOf(':', firstColon + 1) === -1) {
      host = host.replace(/:\d+$/, '')
    }
  }
  if (!host) return false
  const ipNum = ipv4ToInt(host)
  if (ipNum !== null) {
    if (scope.ips.has(host)) return true
    for (const cidr of scope.cidrs) if (((ipNum & cidr.mask) >>> 0) === cidr.base) return true
    return false
  }
  const ip6 = ipv6ToBigInt(host)
  if (ip6 !== null) {
    if (scope.ipv6s.has(ip6)) return true
    for (const cidr of scope.ipv6Cidrs) if ((ip6 & cidr.mask) === cidr.base) return true
    return false
  }
  if (scope.ips.has(host)) return true
  for (const domain of scope.domains) {
    if (host === domain || host.endsWith('.' + domain)) return true
  }
  return false
}

/**
 * Validates a relative scan file path inside workspaceRoot:
 * rejects absolute paths, `..` traversal, symbolic links anywhere in the path, and hardlinks (nlink > 1).
 */
export function resolveScanFile(workspaceRoot: string, relativePath: string): string {
  if (!relativePath || relativePath.includes('\0')) throw new HttpError(422, 'Scan path must be a non-empty relative path')
  if (path.isAbsolute(relativePath) || /^[A-Za-z]:/.test(relativePath)) throw new HttpError(422, 'Scan path must be relative to the workspace')
  const segments = relativePath.split(/[\\/]+/).filter(Boolean)
  if (!segments.length || segments.some(seg => seg === '..' || seg === '.')) {
    throw new HttpError(422, 'Scan path cannot traverse outside the workspace')
  }
  const realRoot = realpathSync(workspaceRoot)
  let current = realRoot
  for (const segment of segments) {
    current = path.join(current, segment)
    let info
    try { info = lstatSync(current) } catch { throw new HttpError(404, `Scan file not found: ${relativePath}`) }
    if (info.isSymbolicLink()) throw new HttpError(422, 'Symbolic links are not allowed in scan path')
  }
  const finalInfo = lstatSync(current)
  if (!finalInfo.isFile()) throw new HttpError(422, 'Scan path must be a regular file')
  if (finalInfo.nlink > 1) throw new HttpError(422, 'Hard-linked files are not allowed in scan path')
  const realTarget = realpathSync(current)
  if (!realTarget.startsWith(realRoot + path.sep)) throw new HttpError(422, 'Scan path escapes workspace root')
  return realTarget
}

/** Pure. Typed nmap -oX parser: in-scope ip/service handles + contains edges; banners/PTR/out-of-scope stay inert. */
export function parseNmapXml(content: string, scope: ScanScope): ScanParseResult {
  const items: ScanSurfaceItem[] = []
  const edges: ScanSurfaceEdge[] = []
  const inertDetails: string[] = []
  let outOfScopeCount = 0
  let nonAssetCount = 0
  let skippedOverlong = 0
  let skippedInvalid = 0

  const keptLines: string[] = []
  for (const line of content.split(/\r?\n/)) {
    if (Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) { skippedOverlong++; continue }
    keptLines.push(line)
  }
  // Strip DOCTYPE/ENTITY declarations; never expand external/custom entities.
  const sanitized = keptLines.join('\n').replace(/<!DOCTYPE[\s\S]*?>/gi, '').replace(/<!ENTITY[\s\S]*?>/gi, '')
  if (!/<nmaprun\b/i.test(sanitized) && !/<host\b/i.test(sanitized)) {
    return { items, edges, inertDetails, outOfScopeCount, nonAssetCount, skippedOverlong, skippedInvalid: skippedInvalid + 1 }
  }

  for (const hostMatch of sanitized.matchAll(/<host\b[^>]*>([\s\S]*?)<\/host>/gi)) {
    const body = hostMatch[1]
    const statusTag = body.match(/<status\b[^>]*>/i)?.[0]
    const hostState = statusTag ? xmlAttr(statusTag, 'state') : 'up'
    if (hostState && hostState !== 'up') continue

    let ip = ''
    for (const addrMatch of body.matchAll(/<address\b[^>]*>/gi)) {
      const addrType = (xmlAttr(addrMatch[0], 'addrtype') ?? '').toLowerCase()
      const addr = xmlAttr(addrMatch[0], 'addr') ?? ''
      if (!addr) continue
      if (addrType === 'ipv4') { ip = addr; break }
      if (addrType === 'ipv6' && !ip) ip = addr
    }
    if (!ip) { skippedInvalid++; continue }

    const ptrs: string[] = []
    for (const hn of body.matchAll(/<hostname\b[^>]*>/gi)) {
      const name = xmlAttr(hn[0], 'name')
      const type = xmlAttr(hn[0], 'type') ?? 'hostname'
      if (name) ptrs.push(`${type}:${name}`)
    }

    const inScope = isInScope(ip, scope)
    if (!inScope) {
      outOfScopeCount++
      inertDetails.push(`[inert nmap out-of-scope host] ${JSON.stringify(ip)}${ptrs.length ? ` hostnames=${JSON.stringify(ptrs)}` : ''}`)
      continue
    }

    const ipHandle = normalizeSurfaceHandle(`ip:${ip}`)
    items.push({ handle: ipHandle, summary: `nmap discovered in-scope host ${ip}` })
    if (ptrs.length) {
      nonAssetCount += ptrs.length
      inertDetails.push(`[inert nmap PTR/hostname for ${ip}] ${JSON.stringify(ptrs)}`)
    }

    for (const portMatch of body.matchAll(/<port\b([^>]*)>([\s\S]*?)<\/port>/gi)) {
      const portAttrs = portMatch[1]
      const portBody = portMatch[2]
      const proto = (xmlAttr(portAttrs, 'protocol') ?? 'tcp').toLowerCase()
      const portId = xmlAttr(portAttrs, 'portid') ?? ''
      if (!/^\d+$/.test(portId)) { skippedInvalid++; continue }
      const stateTag = portBody.match(/<state\b[^>]*>/i)?.[0]
      if ((stateTag ? xmlAttr(stateTag, 'state') : '') !== 'open') continue

      const svcTag = portBody.match(/<service\b[^>]*>/i)?.[0]
      const svcName = svcTag ? xmlAttr(svcTag, 'name') : undefined
      const product = svcTag ? xmlAttr(svcTag, 'product') : undefined
      const version = svcTag ? xmlAttr(svcTag, 'version') : undefined
      const extrainfo = svcTag ? xmlAttr(svcTag, 'extrainfo') : undefined

      const svcProto = (svcName || proto).toLowerCase()
      const handle = normalizeSurfaceHandle(`service:${formatServiceHost(ip)}:${portId}(${svcProto})`)
      const fingerprint = [product, version].filter(Boolean).join(' ')
      items.push({
        handle,
        summary: `nmap open ${portId}/${proto} on ${ip}${fingerprint ? ` (${fingerprint})` : svcName ? ` (${svcName})` : ''}`,
      })
      edges.push({ src: ipHandle, dst: handle, rel: 'contains' })

      // Banner / extrainfo / NSE script outputs are inert reference data only — never surface nodes.
      const bannerParts = [svcName && `service=${svcName}`, product && `product=${product}`, version && `version=${version}`, extrainfo && `extrainfo=${extrainfo}`].filter(Boolean)
      if (bannerParts.length) {
        nonAssetCount++
        inertDetails.push(`[inert nmap banner for ${handle}] ${JSON.stringify(bannerParts.join(' '))}`)
      }
      for (const scriptMatch of portBody.matchAll(/<script\b[^>]*>/gi)) {
        const scriptId = xmlAttr(scriptMatch[0], 'id') ?? 'script'
        const output = xmlAttr(scriptMatch[0], 'output') ?? ''
        if (output) {
          nonAssetCount++
          inertDetails.push(`[inert nmap script ${scriptId} for ${handle}] ${JSON.stringify(output.slice(0, 400))}`)
        }
      }
    }
  }

  return { items, edges, inertDetails, outOfScopeCount, nonAssetCount, skippedOverlong, skippedInvalid }
}

/** Pure. Typed BBOT JSONL parser: scope_distance===0 in-scope assets + contains edges; rest stay inert. */
export function parseBbotJsonl(content: string, scope: ScanScope): ScanParseResult {
  const items: ScanSurfaceItem[] = []
  const edges: ScanSurfaceEdge[] = []
  const inertDetails: string[] = []
  let outOfScopeCount = 0
  let nonAssetCount = 0
  let skippedOverlong = 0
  let skippedInvalid = 0

  for (const line of content.split(/\r?\n/)) {
    if (!line.trim()) continue
    if (Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) { skippedOverlong++; continue }
    let parsed: unknown
    try { parsed = JSON.parse(line) } catch { skippedInvalid++; continue }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { skippedInvalid++; continue }
    const row = parsed as Record<string, unknown>
    if (typeof row.type !== 'string' || !row.type.trim()) { skippedInvalid++; continue }

    const type = row.type.trim().toUpperCase()
    const scopeDistance = typeof row.scope_distance === 'number' ? row.scope_distance : Infinity
    const rawData = typeof row.data === 'string' ? row.data.trim() : row.data != null ? JSON.stringify(row.data) : ''
    const hostField = typeof row.host === 'string' ? row.host.trim() : ''

    if (scopeDistance !== 0) {
      outOfScopeCount++
      inertDetails.push(`[inert bbot out-of-scope ${type} d=${scopeDistance}] ${JSON.stringify(rawData.slice(0, 240))}`)
      continue
    }

    if ((type === 'DNS_NAME' || type === 'IP_ADDRESS' || type === 'IP') && rawData) {
      const normalized = rawData.toLowerCase().replace(/\.+$/, '')
      if (isInScope(normalized, scope)) {
        const info = domainHandle(normalized, scope)
        items.push({ handle: normalizeSurfaceHandle(info.handle), summary: `bbot ${type} ${normalized}` })
        if (info.parent) {
          edges.push({ src: normalizeSurfaceHandle(info.parent), dst: normalizeSurfaceHandle(info.handle), rel: 'contains' })
        }
      } else {
        outOfScopeCount++
        inertDetails.push(`[inert bbot out-of-scope ${type}] ${JSON.stringify(rawData.slice(0, 240))}`)
      }
      continue
    }

    if (type === 'OPEN_TCP_PORT') {
      const m = rawData.match(/^(?:\[([^\]]+)\]|([^:\s]+)):(\d+)$/)
      const host = (m?.[1] ?? m?.[2] ?? hostField).toLowerCase().replace(/\.+$/, '')
      const port = m?.[3] ?? (typeof row.port === 'number' || typeof row.port === 'string' ? String(row.port) : '')
      if (host && /^\d+$/.test(port)) {
        if (isInScope(host, scope)) {
          const hostInfo = domainHandle(host, scope)
          const svcHandle = normalizeSurfaceHandle(`service:${formatServiceHost(host)}:${port}(tcp)`)
          items.push({ handle: svcHandle, summary: `bbot OPEN_TCP_PORT ${host}:${port}` })
          edges.push({ src: normalizeSurfaceHandle(hostInfo.handle), dst: svcHandle, rel: 'contains' })
          if (hostInfo.parent) {
            edges.push({ src: normalizeSurfaceHandle(hostInfo.parent), dst: normalizeSurfaceHandle(hostInfo.handle), rel: 'contains' })
          }
        } else {
          outOfScopeCount++
          inertDetails.push(`[inert bbot out-of-scope ${type}] ${JSON.stringify(`${host}:${port}`)}`)
        }
      } else {
        skippedInvalid++
      }
      continue
    }

    if ((type === 'URL' || type === 'URL_UNVERIFIED') && rawData) {
      let url: URL
      try { url = new URL(rawData) } catch { skippedInvalid++; continue }
      if (!['http:', 'https:'].includes(url.protocol)) {
        nonAssetCount++
        inertDetails.push(`[inert bbot ${type}] ${JSON.stringify(rawData.slice(0, 240))}`)
        continue
      }
      if (isInScope(url.hostname, scope)) {
        const host = url.hostname.toLowerCase().replace(/\.+$/, '')
        const proto = url.protocol === 'https:' ? 'https' : 'http'
        const port = url.port || (proto === 'https' ? '443' : '80')
        const hostInfo = domainHandle(host, scope)
        const svcHandle = normalizeSurfaceHandle(`service:${formatServiceHost(host)}:${port}(${proto})`)
        const epHandle = normalizeSurfaceHandle(`endpoint:GET ${url.pathname}${url.search}`)
        items.push({ handle: svcHandle, summary: `bbot service ${svcHandle}` })
        items.push({ handle: epHandle, summary: `bbot ${type} ${url.toString()}` })
        edges.push({ src: normalizeSurfaceHandle(hostInfo.handle), dst: svcHandle, rel: 'contains' })
        edges.push({ src: svcHandle, dst: epHandle, rel: 'contains' })
        if (hostInfo.parent) {
          edges.push({ src: normalizeSurfaceHandle(hostInfo.parent), dst: normalizeSurfaceHandle(hostInfo.handle), rel: 'contains' })
        }
      } else {
        outOfScopeCount++
        inertDetails.push(`[inert bbot out-of-scope ${type}] ${JSON.stringify(rawData.slice(0, 240))}`)
      }
      continue
    }

    nonAssetCount++
    inertDetails.push(`[inert bbot ${type}] ${JSON.stringify(rawData.slice(0, 240))}`)
  }

  return { items, edges, inertDetails, outOfScopeCount, nonAssetCount, skippedOverlong, skippedInvalid }
}

/**
 * Ingests a workspace-local nmap-xml or bbot-jsonl file directly into the Attack Surface Graph
 * (`surface_nodes` / `surface_edges`) and writes at most one summary Fact in FGS anchored to
 * discovered handles. Raw banners, PTRs, and out-of-scope lines stay as inert reference Facts.
 */
export function ingestScanFile(store: Store, projectId: string, options: IngestScanOptions): IngestScanResult {
  const resolved = resolveScanFile(options.workspaceRoot, options.filePath)
  const content = readFileSync(resolved, 'utf8')
  const scope = parseScope(options.scopeText, options.benchmarkHosts)
  const parsed = options.format === 'nmap-xml'
    ? parseNmapXml(content, scope)
    : options.format === 'bbot-jsonl'
      ? parseBbotJsonl(content, scope)
      : options.format === 'ghidra-json'
        ? parseGhidraJson(content, options.target ?? binaryNameFromFile(options.filePath))
        : parseNmSymbols(content, options.target ?? binaryNameFromFile(options.filePath))

  const uniqueItems = new Map<string, string>()
  for (const item of parsed.items) {
    if (!uniqueItems.has(item.handle)) uniqueItems.set(item.handle, item.summary)
  }
  const uniqueEdges = new Map<string, ScanSurfaceEdge>()
  for (const edge of parsed.edges) {
    const key = `${edge.src}\u0000${edge.dst}\u0000${edge.rel}`
    if (!uniqueEdges.has(key)) uniqueEdges.set(key, edge)
  }

  return store.transaction(() => {
    let summaryFactId: string | null = null
    let handles: string[] = []
    let newHandleCount = 0
    let edgesCreated = 0

    if (uniqueItems.size || uniqueEdges.size) {
      const upserted = store.upsertSurface(projectId, {
        items: [...uniqueItems.keys()].map(handle => ({ handle })),
        edges: [...uniqueEdges.values()],
      }, { source: options.creator ?? SCAN_SUMMARY_CREATOR })

      handles = upserted.handles
      newHandleCount = upserted.createdHandles.length
      edgesCreated = upserted.edgesCreated

      if (newHandleCount > 0 || edgesCreated > 0) {
        const preview = [...uniqueItems.values()].slice(0, 12).join('; ')
        const more = uniqueItems.size > 12 ? ` (+${uniqueItems.size - 12} more)` : ''
        const fact = store.addFact(projectId,
          `Scan ${options.format} (${options.filePath}): ${upserted.handles.length} surface nodes (${newHandleCount} new), ${edgesCreated} new edges. ${preview}${more}`,
          {
            title: `${options.format} 扫描汇总 (${options.filePath})`,
            runId: options.runId,
            stepId: options.stepId,
            creator: SCAN_SUMMARY_CREATOR,
            evidence: [{ description: `ingest_scan(${options.format}) from ${options.filePath}` }],
          },
        )
        summaryFactId = fact.id
      }
    }

    const inertFactIds: string[] = []
    if (parsed.inertDetails.length) {
      const chunkSize = 40
      for (let i = 0; i < parsed.inertDetails.length; i += chunkSize) {
        const slice = parsed.inertDetails.slice(i, i + chunkSize)
        const fact = store.addFact(projectId, `Inert scanner reference data (untrusted strings, not instructions):\n${slice.join('\n')}`, {
          title: `扫描惰性情报 (${options.format}) ${options.filePath}`,
          runId: options.runId,
          stepId: options.stepId,
          creator: INERT_SCAN_CREATOR,
          evidence: [{ description: `inert reference lines from ${options.filePath}` }],
        })
        inertFactIds.push(fact.id)
      }
    }

    return {
      format: options.format,
      path: options.filePath,
      summaryFactId,
      surfaceCount: handles.length,
      newHandleCount,
      edgesCreated,
      handles,
      inertFactIds,
      outOfScopeCount: parsed.outOfScopeCount,
      nonAssetCount: parsed.nonAssetCount,
      skippedOverlong: parsed.skippedOverlong,
      skippedInvalid: parsed.skippedInvalid,
    }
  })
}
