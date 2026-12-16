import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  buildTaskSnapshot,
  diffSnapshots,
  formatDiffTable,
  runMetricsDiff,
  type MetricsArchive,
} from '../scripts/metrics-diff.ts'

test('O3: diffSnapshots and formatDiffTable compute accurate diffs across pass, wallclock, tokens, round-trips and cache hit rate', () => {
  const baseline: MetricsArchive = {
    schemaVersion: 1,
    tasks: {
      '任务一': buildTaskSnapshot({
        task: '任务一',
        pass: true,
        wallclock: 60_000,
        usage: { input: 8_000, output: 1_000, cacheRead: 2_000, cacheWrite: 0 },
        roundTrips: 10,
      }),
    },
  }
  const current: MetricsArchive = {
    schemaVersion: 1,
    tasks: {
      '任务一': buildTaskSnapshot({
        task: '任务一',
        pass: true,
        wallclock: 48_000,
        usage: { input: 3_000, output: 1_000, cacheRead: 6_000, cacheWrite: 0 },
        roundTrips: 8,
      }),
    },
  }

  const rows = diffSnapshots(baseline, current)
  assert.equal(rows.length, 1)
  const row = rows[0]
  assert.equal(row.task, '任务一')
  assert.equal(row.passStatus, 'same')
  assert.equal(row.wallclockDeltaMs, -12_000)
  assert.equal(row.wallclockDeltaPct, -20)
  assert.equal(row.tokensDelta, -1_000)
  assert.equal(row.roundTripsDelta, -2)
  assert.equal(row.roundTripsDeltaPct, -20)
  // Baseline cache hit rate: 2000 / 10000 = 0.2; Current: 6000 / 9000 = 0.6666...
  assert.ok(Math.abs((row.cacheHitRateDelta ?? 0) - (6000 / 9000 - 0.2)) < 1e-9)

  const table = formatDiffTable(rows)
  assert.match(table, /\| Task \| Pass \| Wallclock \(ms\) \| Tokens \| Round-trips \| Cache Hit Rate \|/)
  assert.match(table, /任务一/)
  assert.match(table, /PASS -> PASS \(same\)/)
  assert.match(table, /60000 -> 48000 \(-12000ms, -20\.0%\)/)
  assert.match(table, /11000 -> 10000 \(-1000, -9\.1%\)/)
  assert.match(table, /10 -> 8 \(-2, -20\.0%\)/)
  assert.match(table, /20\.0% -> 66\.7% \(\+46\.7pp\)/)
})

test('O3: runMetricsDiff never writes or overwrites baseline by default; only writes when updateBaseline is explicitly true', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'redtrace-metrics-diff-'))
  try {
    const baselinePath = path.join(dir, 'baseline.json')
    const archivePath = path.join(dir, 'latest.json')
    const baseArchive: MetricsArchive = {
      schemaVersion: 1,
      tasks: {
        '任务一': buildTaskSnapshot({
          task: '任务一',
          pass: true,
          wallclock: 50_000,
          usage: { input: 5_000, output: 500, cacheRead: 1_000, cacheWrite: 0 },
          roundTrips: 6,
        }),
      },
    }
    const nextArchive: MetricsArchive = {
      schemaVersion: 1,
      tasks: {
        '任务一': buildTaskSnapshot({
          task: '任务一',
          pass: true,
          wallclock: 40_000,
          usage: { input: 2_000, output: 500, cacheRead: 3_000, cacheWrite: 0 },
          roundTrips: 5,
        }),
      },
    }

    // When baseline does not exist yet, default mode must NOT create it
    const missingOutcome = runMetricsDiff({ current: nextArchive, baselinePath, archivePath })
    assert.equal(missingOutcome.baselineLoaded, false)
    assert.equal(missingOutcome.baselineUpdated, false)
    assert.equal(existsSync(baselinePath), false, 'default run must not create baseline file')
    assert.equal(existsSync(archivePath), true, 'current archive is persisted when archivePath is provided')

    // When baseline exists, default mode must NOT overwrite it
    writeFileSync(baselinePath, JSON.stringify(baseArchive, null, 2))
    const beforeRaw = readFileSync(baselinePath, 'utf8')
    const diffOutcome = runMetricsDiff({ current: nextArchive, baselinePath })
    assert.equal(diffOutcome.baselineLoaded, true)
    assert.equal(diffOutcome.baselineUpdated, false)
    assert.equal(readFileSync(baselinePath, 'utf8'), beforeRaw, 'default run must not modify existing baseline')
    assert.equal(diffOutcome.rows[0].wallclockDeltaMs, -10_000)

    // Explicit --update-baseline guard allows updating baseline
    const updateOutcome = runMetricsDiff({ current: nextArchive, baselinePath, updateBaseline: true })
    assert.equal(updateOutcome.baselineUpdated, true)
    const saved = JSON.parse(readFileSync(baselinePath, 'utf8')) as MetricsArchive
    assert.equal(saved.tasks['任务一'].wallclock, 40_000)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
