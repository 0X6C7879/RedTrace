import { HttpError, SURFACE_STATUSES, type SurfaceGraph, type SurfaceStatus } from './types.ts'

const STATUS_SET = new Set<string>(SURFACE_STATUSES)

export function assertSurfaceStatus(value: unknown, name = 'status'): SurfaceStatus {
  if (typeof value !== 'string' || !STATUS_SET.has(value)) {
    throw new HttpError(422, `${name} must be one of: ${SURFACE_STATUSES.join(', ')}`)
  }
  return value as SurfaceStatus
}

function stripTrailingDot(host: string): string {
  return host.replace(/\.+$/, '')
}

/**
 * Normalizes a surface handle per dual-graph §4.2 & §5.1:
 * - trim and collapse consecutive whitespace
 * - lowercase `<prefix>:`
 * - lowercase domains/hosts/IPs/protocols and strip trailing dots
 * - uppercase HTTP method in `endpoint:` while preserving case-sensitive paths and code identifiers
 */
export function normalizeSurfaceHandle(raw: unknown): string {
  if (typeof raw !== 'string') throw new HttpError(422, 'handle must be a non-empty string')
  const collapsed = raw.trim().replace(/\s+/g, ' ')
  if (!collapsed) throw new HttpError(422, 'handle must be a non-empty string')

  const colon = collapsed.indexOf(':')
  if (colon <= 0) return collapsed

  const prefix = collapsed.slice(0, colon).trim().toLowerCase()
  const rest = collapsed.slice(colon + 1).trim()
  if (!prefix || !rest) throw new HttpError(422, `invalid surface handle: ${raw}`)

  if (prefix === 'root_domain' || prefix === 'subdomain' || prefix === 'host') {
    const cleaned = stripTrailingDot(rest.toLowerCase())
    if (!cleaned) throw new HttpError(422, `invalid surface handle: ${raw}`)
    return `${prefix}:${cleaned}`
  }

  if (prefix === 'ip' || prefix === 'cidr') {
    return `${prefix}:${rest.toLowerCase()}`
  }

  if (prefix === 'service') {
    // Canonical forms: host:port(proto) or [ipv6]:port(proto) or host:port/proto
    const paren = rest.match(/^(\[[^\]]+\]|[^:()\s]+):(\d+)\(([^)]+)\)$/)
    if (paren) {
      const host = paren[1].startsWith('[')
        ? paren[1].toLowerCase()
        : stripTrailingDot(paren[1].toLowerCase())
      return `service:${host}:${paren[2]}(${paren[3].trim().toLowerCase()})`
    }
    const slash = rest.match(/^(\[[^\]]+\]|[^:/\s]+):(\d+)\/([^\s]+)$/)
    if (slash) {
      const host = slash[1].startsWith('[')
        ? slash[1].toLowerCase()
        : stripTrailingDot(slash[1].toLowerCase())
      return `service:${host}:${slash[2]}(${slash[3].trim().toLowerCase()})`
    }
    return `service:${stripTrailingDot(rest.toLowerCase())}`
  }

  if (prefix === 'endpoint') {
    // Canonical: "METHOD /path" or URL; preserve path case sensitivity.
    const methodMatch = rest.match(/^([A-Za-z]+)\s+(.+)$/)
    if (methodMatch) {
      const method = methodMatch[1].toUpperCase()
      const target = normalizeEndpointTarget(methodMatch[2].trim())
      return `endpoint:${method} ${target}`
    }
    return `endpoint:${normalizeEndpointTarget(rest)}`
  }

  if (prefix === 'pivot') {
    // e.g. pivot:socks:10.10.2.15 or pivot:ssh:bastion.corp.local.
    const parts = rest.split(':')
    if (parts.length >= 2) {
      const proto = parts[0].trim().toLowerCase()
      const target = stripTrailingDot(parts.slice(1).join(':').trim().toLowerCase())
      return `pivot:${proto}:${target}`
    }
    return `pivot:${stripTrailingDot(rest.toLowerCase())}`
  }

  // Case-sensitive identifiers (fn:, mod:, bin:, cred:, app:, tool:, sink:, etc.):
  // keep prefix lowercased, preserve identifier case.
  return `${prefix}:${rest}`
}

function normalizeEndpointTarget(target: string): string {
  if (/^https?:\/\//i.test(target)) {
    try {
      const url = new URL(target)
      const host = stripTrailingDot(url.hostname.toLowerCase())
      const port = url.port ? `:${url.port}` : ''
      return `${url.protocol.toLowerCase()}//${host}${port}${url.pathname}${url.search}`
    } catch {
      return target
    }
  }
  return target
}

/** Extracts lowercase prefix before the first ':', or 'other' if unprefixed. */
export function surfacePrefix(handle: string): string {
  const colon = handle.indexOf(':')
  if (colon <= 0) return 'other'
  return handle.slice(0, colon).toLowerCase()
}

/**
 * Formats the Attack Surface Graph as neutral, compact plain text (§5.2).
 * Never folds `done` nodes, never sorts by recommendation, and never emits "next step" hints.
 */
export function formatSurfaceText(surface: SurfaceGraph): string {
  const counts: Record<SurfaceStatus, number> = {
    discovered: 0,
    in_progress: 0,
    done: 0,
    hit: 0,
  }
  for (const node of surface.nodes) counts[node.status]++

  const lines: string[] = [
    `[SURFACE] total=${surface.nodes.length} (discovered=${counts.discovered}, in_progress=${counts.in_progress}, done=${counts.done}, hit=${counts.hit})`,
    '',
    'NODES:',
  ]

  if (!surface.nodes.length) {
    lines.push('(empty)')
  } else {
    for (const node of surface.nodes) {
      const facts = node.facts.length
        ? ` <- ${node.facts.map(f => `${f.id}(${f.title})`).join(', ')}`
        : ''
      lines.push(`- ${node.handle} [${node.status}]${facts}`)
    }
  }

  lines.push('', 'EDGES:')
  if (!surface.edges.length) {
    lines.push('(none)')
  } else {
    for (const edge of surface.edges) {
      lines.push(`- ${edge.src} --${edge.rel}--> ${edge.dst}`)
    }
  }

  return lines.join('\n')
}
