import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

export interface TokenSnapshot {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  total: number
}

export interface TaskMetricsSnapshot {
  task: string
  pass: boolean
  /** Elapsed wall-clock duration in milliseconds. */
  wallclock: number
  tokens: TokenSnapshot
  roundTrips: number
  /** Prompt cache hit ratio in [0, 1]: cacheRead / (input + cacheRead + cacheWrite). */
  cacheHitRate: number
  toolCalls?: number
  capturedAt?: string
}

export interface MetricsArchive {
  schemaVersion: 1
  tasks: Record<string, TaskMetricsSnapshot>
}

export interface MetricsDiffRow {
  task: string
  baseline: TaskMetricsSnapshot | null
  current: TaskMetricsSnapshot | null
  passStatus: 'same' | 'improved' | 'regressed' | 'added' | 'removed'
  wallclockDeltaMs: number | null
  wallclockDeltaPct: number | null
  tokensDelta: number | null
  tokensDeltaPct: number | null
  roundTripsDelta: number | null
  roundTripsDeltaPct: number | null
  /** Percentage-point delta in [ -1, 1 ] (current - baseline). */
  cacheHitRateDelta: number | null
}

export function computeCacheHitRate(input: number, cacheRead: number, cacheWrite = 0): number {
  const promptTokens = input + cacheRead + cacheWrite
  return promptTokens > 0 ? cacheRead / promptTokens : 0
}

export function buildTaskSnapshot(input: {
  task: string
  pass: boolean
  wallclock: number
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number; total?: number }
  roundTrips: number
  toolCalls?: number
  capturedAt?: string
}): TaskMetricsSnapshot {
  const tokens: TokenSnapshot = {
    input: input.usage.input,
    output: input.usage.output,
    cacheRead: input.usage.cacheRead,
    cacheWrite: input.usage.cacheWrite,
    total: input.usage.total ?? (input.usage.input + input.usage.output + input.usage.cacheRead + input.usage.cacheWrite),
  }
  return {
    task: input.task,
    pass: input.pass,
    wallclock: Math.max(0, Math.round(input.wallclock)),
    tokens,
    roundTrips: Math.max(0, Math.round(input.roundTrips)),
    cacheHitRate: computeCacheHitRate(tokens.input, tokens.cacheRead, tokens.cacheWrite),
    ...(input.toolCalls !== undefined ? { toolCalls: input.toolCalls } : {}),
    ...(input.capturedAt ? { capturedAt: input.capturedAt } : {}),
  }
}

function pctDelta(base: number, cur: number): number | null {
  if (base === 0) return cur === 0 ? 0 : null
  return ((cur - base) / base) * 100
}

export function diffSnapshots(baseline: MetricsArchive, current: MetricsArchive): MetricsDiffRow[] {
  const taskNames = [...new Set([...Object.keys(baseline.tasks), ...Object.keys(current.tasks)])].sort()
  return taskNames.map(task => {
    const base = baseline.tasks[task] ?? null
    const cur = current.tasks[task] ?? null
    let passStatus: MetricsDiffRow['passStatus'] = 'same'
    if (!base && cur) passStatus = 'added'
    else if (base && !cur) passStatus = 'removed'
    else if (base && cur && base.pass !== cur.pass) passStatus = cur.pass ? 'improved' : 'regressed'

    return {
      task,
      baseline: base,
      current: cur,
      passStatus,
      wallclockDeltaMs: base && cur ? cur.wallclock - base.wallclock : null,
      wallclockDeltaPct: base && cur ? pctDelta(base.wallclock, cur.wallclock) : null,
      tokensDelta: base && cur ? cur.tokens.total - base.tokens.total : null,
      tokensDeltaPct: base && cur ? pctDelta(base.tokens.total, cur.tokens.total) : null,
      roundTripsDelta: base && cur ? cur.roundTrips - base.roundTrips : null,
      roundTripsDeltaPct: base && cur ? pctDelta(base.roundTrips, cur.roundTrips) : null,
      cacheHitRateDelta: base && cur ? cur.cacheHitRate - base.cacheHitRate : null,
    }
  })
}

function fmtSigned(value: number | null, suffix = ''): string {
  if (value === null) return 'n/a'
  return `${value > 0 ? '+' : ''}${value}${suffix}`
}

function fmtPct(value: number | null): string {
  if (value === null) return 'n/a'
  return `${value > 0 ? '+' : ''}${value.toFixed(1)}%`
}

function fmtRate(rate: number | null | undefined): string {
  if (rate === null || rate === undefined) return 'n/a'
  return `${(rate * 100).toFixed(1)}%`
}

function fmtRateDelta(delta: number | null): string {
  if (delta === null) return 'n/a'
  const pp = delta * 100
  return `${pp > 0 ? '+' : ''}${pp.toFixed(1)}pp`
}

export function formatDiffTable(rows: MetricsDiffRow[]): string {
  const header = '| Task | Pass | Wallclock (ms) | Tokens | Round-trips | Cache Hit Rate |'
  const sep = '| --- | --- | --- | --- | --- | --- |'
  const body = rows.map(row => {
    const b = row.baseline
    const c = row.current
    const passCell = b && c
      ? `${b.pass ? 'PASS' : 'FAIL'} -> ${c.pass ? 'PASS' : 'FAIL'} (${row.passStatus})`
      : c
        ? `${c.pass ? 'PASS' : 'FAIL'} (new)`
        : `${b?.pass ? 'PASS' : 'FAIL'} (missing)`
    const wallCell = b && c
      ? `${b.wallclock} -> ${c.wallclock} (${fmtSigned(row.wallclockDeltaMs, 'ms')}, ${fmtPct(row.wallclockDeltaPct)})`
      : String(c?.wallclock ?? b?.wallclock ?? 'n/a')
    const tokenCell = b && c
      ? `${b.tokens.total} -> ${c.tokens.total} (${fmtSigned(row.tokensDelta)}, ${fmtPct(row.tokensDeltaPct)})`
      : String(c?.tokens.total ?? b?.tokens.total ?? 'n/a')
    const rtCell = b && c
      ? `${b.roundTrips} -> ${c.roundTrips} (${fmtSigned(row.roundTripsDelta)}, ${fmtPct(row.roundTripsDeltaPct)})`
      : String(c?.roundTrips ?? b?.roundTrips ?? 'n/a')
    const cacheCell = b && c
      ? `${fmtRate(b.cacheHitRate)} -> ${fmtRate(c.cacheHitRate)} (${fmtRateDelta(row.cacheHitRateDelta)})`
      : fmtRate(c?.cacheHitRate ?? b?.cacheHitRate)
    return `| ${row.task} | ${passCell} | ${wallCell} | ${tokenCell} | ${rtCell} | ${cacheCell} |`
  })
  return [header, sep, ...body].join('\n')
}

export function loadArchive(filePath: string): MetricsArchive | null {
  if (!existsSync(filePath)) return null
  const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<MetricsArchive>
  if (!parsed || typeof parsed !== 'object' || !parsed.tasks || typeof parsed.tasks !== 'object') {
    throw new Error(`Invalid metrics archive: ${filePath}`)
  }
  return { schemaVersion: 1, tasks: parsed.tasks as Record<string, TaskMetricsSnapshot> }
}

export function saveArchive(filePath: string, archive: MetricsArchive): void {
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, JSON.stringify(archive, null, 2) + '\n', 'utf8')
}

/**
 * Diffs a current metrics archive against a persisted baseline file.
 * By default (`updateBaseline: false`), never creates or modifies the baseline file.
 */
export function runMetricsDiff(options: {
  current: MetricsArchive
  baselinePath: string
  archivePath?: string
  updateBaseline?: boolean
}): { rows: MetricsDiffRow[]; table: string; baselineLoaded: boolean; baselineUpdated: boolean } {
  const loaded = loadArchive(options.baselinePath)
  const baseline: MetricsArchive = loaded ?? { schemaVersion: 1, tasks: {} }
  const rows = diffSnapshots(baseline, options.current)
  const table = formatDiffTable(rows)

  if (options.archivePath) saveArchive(options.archivePath, options.current)

  let baselineUpdated = false
  if (options.updateBaseline === true) {
    saveArchive(options.baselinePath, options.current)
    baselineUpdated = true
  }

  return { rows, table, baselineLoaded: loaded !== null, baselineUpdated }
}

/**
 * Consumes existing persisted artifacts from token-usage.ts, run-trace.ts, and tool-stats.ts
 * for tasks recorded in an engine SQLite store without re-running benchmarks.
 */
export async function captureArchiveFromStore(
  dbPath: string,
  options: { projectId?: string; taskName?: string } = {},
): Promise<MetricsArchive> {
  const [{ Store }, { tokenUsage }, { readRunTrace }, { toolStatistics }] = await Promise.all([
    import('../src/store.ts'),
    import('../src/token-usage.ts'),
    import('../src/run-trace.ts'),
    import('../src/tool-stats.ts'),
  ])

  const store = new Store(dbPath)
  try {
    const projects = options.projectId
      ? [store.project(options.projectId)]
      : store.projects()
    const tasks: Record<string, TaskMetricsSnapshot> = {}
    const allToolNames = (store.db.prepare('SELECT DISTINCT name FROM tool_calls').all() as Array<{ name: string }>).map(r => r.name)

    for (const project of projects) {
      const graphs = store.projectGraphs(project.id)
      const targets = graphs.length ? graphs : [null]
      for (const graph of targets) {
        const taskKey = options.taskName ?? (graph?.taskKey || graph?.title || project.title || project.id)
        if (options.taskName && graph && graph.taskKey !== options.taskName && graph.title !== options.taskName && project.title !== options.taskName) {
          continue
        }
        const scoped = graph ? store.forGraph(project.id, graph.id) : store.forProject(project.id)
        const state = scoped.graph(project.id)
        const rootGoal = state.goals.find(g => !g.parentId)
        const pass = rootGoal?.status === 'achieved' || project.status === 'completed'

        const usage = tokenUsage(store, project.id, graph?.id)
        let input = 0, output = 0, cacheRead = 0, cacheWrite = 0
        for (const bucket of Object.values(usage.breakdown)) {
          input += bucket.input
          output += bucket.output
          cacheRead += bucket.cacheRead
          cacheWrite += bucket.cacheWrite
        }

        const runs = scoped.runs(project.id)
        let minStart = Infinity, maxEnd = 0, fallbackWall = 0, roundTrips = 0
        for (const run of runs) {
          const s = Date.parse(run.startedAt)
          const e = run.endedAt ? Date.parse(run.endedAt) : Date.now()
          if (Number.isFinite(s)) minStart = Math.min(minStart, s)
          if (Number.isFinite(e)) maxEnd = Math.max(maxEnd, e)
          fallbackWall += store.runCosts(run.id).wallMs

          let after = 0
          for (;;) {
            const page = readRunTrace(store, project.id, run.id, { after, limit: 200 }, graph?.id)
            for (const ev of page.events ?? []) {
              if (ev.kind === 'assistant.message') roundTrips++
            }
            if (!page.hasMore || page.nextAfter == null) break
            after = page.nextAfter
          }
        }
        const wallclock = Number.isFinite(minStart) && maxEnd >= minStart ? maxEnd - minStart : fallbackWall

        const statsUrl = new URL(`http://metrics.local/tool-stats?projectId=${encodeURIComponent(project.id)}`)
        const toolCalls = allToolNames.length ? toolStatistics(store, statsUrl, allToolNames).stats.calls : 0

        tasks[taskKey] = buildTaskSnapshot({
          task: taskKey,
          pass,
          wallclock,
          usage: { input, output, cacheRead, cacheWrite, total: usage.total },
          roundTrips,
          toolCalls,
          capturedAt: new Date().toISOString(),
        })
      }
    }

    return { schemaVersion: 1, tasks }
  } finally {
    store.close()
  }
}

function parseArgs(argv: string[]) {
  const flag = (name: string): string | undefined => {
    const idx = argv.indexOf(name)
    return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : undefined
  }
  return {
    baselinePath: flag('--baseline') ?? path.resolve(import.meta.dirname, 'metrics-baseline.json'),
    currentPath: flag('--current'),
    dbPath: flag('--db'),
    projectId: flag('--project'),
    taskName: flag('--task'),
    archivePath: flag('--archive') ?? flag('--out'),
    updateBaseline: argv.includes('--update-baseline'),
    json: argv.includes('--json'),
  }
}

async function main(argv: string[]) {
  const args = parseArgs(argv)
  let current: MetricsArchive | null = null
  if (args.currentPath) {
    current = loadArchive(args.currentPath)
    if (!current) throw new Error(`Current snapshot not found: ${args.currentPath}`)
  } else if (args.dbPath) {
    current = await captureArchiveFromStore(args.dbPath, { projectId: args.projectId, taskName: args.taskName })
  } else {
    throw new Error('Provide --current <snapshot.json> or --db <engine.db>')
  }

  const outcome = runMetricsDiff({
    current,
    baselinePath: args.baselinePath,
    archivePath: args.archivePath,
    updateBaseline: args.updateBaseline,
  })

  if (args.json) {
    console.log(JSON.stringify(outcome, null, 2))
  } else {
    if (!outcome.baselineLoaded) console.error(`[metrics-diff] Baseline not found at ${args.baselinePath}; diffing against empty baseline.`)
    console.log(outcome.table)
    if (outcome.baselineUpdated) console.error(`[metrics-diff] Baseline updated at ${args.baselinePath}`)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch(err => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exitCode = 1
  })
}
