import type { Graph } from './types.ts'

/**
 * Internal-asset topology (BloodHound-style, OS-agnostic). A VIEW TRANSFORM on top of the FGS, not
 * projectFgs() output and not a second store: FGS native edges are causal / derived_from, NOT
 * reachability, so this reconnects reachability relation-atoms into a principal→principal graph and
 * runs shortest paths from controlled principals toward targets.
 *
 * AD (ACL · trust · session · SPN · delegation) is just one instance; a domainless Linux intranet
 * uses the same graph (SSH key reuse, sudo config, password/hash reuse, NFS no_root_squash, container
 * escape). So the edge mechanism (`via`) is free-text and the core stays category-blind.
 *
 * Reachability atoms are carried on Facts the internal-asset probe (增量 2) records, via a stable
 * convention so no schema change is needed:
 *   observation.condition.payloadClass === 'reachability'   marks the atom as a reach edge
 *   observation.subject                 = source principal
 *   observation.condition.path          = target principal
 *   observation.vector | condition.method = the edge mechanism (via)
 *   outcome 'confirmed'                 = edge已验证 (explored/usable); anything else = candidate/未探
 * A source principal literally 'attacker' / 'origin' seeds the controlled set (web→内网 handoff drops
 * a shell principal here; this increment there is simply no reachability data yet, so the view is a
 * valid empty graph that 增量 2 fills).
 */
export interface ReachEdge { id: string; from: string; to: string; via: string; explored: boolean; factIds: string[] }
export interface ReachNode { id: string; controlled: boolean; target: boolean }
export interface ReachChain { target: string; hops: ReachEdge[]; length: number; unexplored: number }
export interface TopologyView {
  nodes: ReachNode[]
  edges: ReachEdge[]
  controlled: string[]
  targets: string[]
  chains: ReachChain[] // shortest controlled→target paths, most-explored (fewest unexplored hops) first
}

const SEED_PRINCIPALS = new Set(['attacker', 'origin', 'self'])
const TOP_CHAINS = 20

export function projectTopology(graph: Graph): TopologyView {
  const edges = new Map<string, ReachEdge>()
  const nodeSet = new Set<string>()
  const controlled = new Set<string>()
  const targets = new Set<string>()

  for (const fact of graph.facts) {
    const obs = fact.observation
    if (!obs) continue
    if ((obs.condition?.payloadClass?.trim() || '').toLowerCase() !== 'reachability') continue
    const from = obs.subject.trim()
    const to = obs.condition?.path?.trim()
    if (!from || !to) continue
    const via = obs.vector?.trim() || obs.condition?.method?.trim() || '—'
    const explored = obs.outcome === 'confirmed'
    const id = JSON.stringify([from, to, via])
    const edge = edges.get(id) ?? { id, from, to, via, explored: false, factIds: [] }
    edge.explored ||= explored
    if (!edge.factIds.includes(fact.id)) edge.factIds.push(fact.id)
    edges.set(id, edge)
    nodeSet.add(from); nodeSet.add(to)
    if (SEED_PRINCIPALS.has(from.toLowerCase())) controlled.add(from)
  }
  // a principal reachable over an already-explored edge from a controlled one is itself controlled
  for (let changed = true; changed; ) {
    changed = false
    for (const e of edges.values()) if (e.explored && controlled.has(e.from) && !controlled.has(e.to)) { controlled.add(e.to); changed = true }
  }
  // targets = sinks (no outgoing edge) that we do not yet control — the places worth reaching
  const hasOut = new Set([...edges.values()].map(e => e.from))
  for (const n of nodeSet) if (!hasOut.has(n) && !controlled.has(n)) targets.add(n)

  // BFS shortest path (fewest hops) from each controlled principal to each target, over all edges
  const adj = new Map<string, ReachEdge[]>()
  for (const e of edges.values()) { const a = adj.get(e.from) ?? []; a.push(e); adj.set(e.from, a) }
  const chains: ReachChain[] = []
  for (const target of targets) {
    let best: ReachEdge[] | null = null
    for (const start of controlled) {
      const path = bfs(adj, start, target)
      if (path && (!best || path.length < best.length)) best = path
    }
    if (best) chains.push({ target, hops: best, length: best.length, unexplored: best.filter(h => !h.explored).length })
  }
  chains.sort((a, b) => a.unexplored - b.unexplored || a.length - b.length || a.target.localeCompare(b.target))

  return {
    nodes: [...nodeSet].sort().map(id => ({ id, controlled: controlled.has(id), target: targets.has(id) })),
    edges: [...edges.values()],
    controlled: [...controlled].sort(),
    targets: [...targets].sort(),
    chains: chains.slice(0, TOP_CHAINS),
  }
}

function bfs(adj: Map<string, ReachEdge[]>, start: string, target: string): ReachEdge[] | null {
  if (start === target) return []
  const queue: string[] = [start]
  const prev = new Map<string, ReachEdge>()
  const seen = new Set<string>([start])
  while (queue.length) {
    const node = queue.shift()!
    for (const e of adj.get(node) ?? []) {
      if (seen.has(e.to)) continue
      seen.add(e.to); prev.set(e.to, e)
      if (e.to === target) {
        const hops: ReachEdge[] = []
        for (let at: string | undefined = target; at && prev.has(at); at = prev.get(at)!.from) hops.unshift(prev.get(at)!)
        return hops
      }
      queue.push(e.to)
    }
  }
  return null
}
