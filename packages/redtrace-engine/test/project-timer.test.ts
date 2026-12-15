import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { LegionStore } from '../src/legion-store.ts'
import { Store } from '../src/store.ts'
import { DEFAULT_TACTICS } from '../src/types.ts'

test('Project run time counts only active segments and the submission window follows the configured minutes', t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'project-timer-')), file = path.join(root, 'engine.db')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  let store = new Store(file)
  const id = store.createProject({ title: 'Timer', origin: 'o', goal: 'g', mode: 'benchmark' }).project.id
  store.db.prepare("UPDATE projects SET data=json_set(data,'$.segmentStartedAt',?) WHERE id=?").run(new Date(Date.now() - 300_000).toISOString(), id)

  const stopped = store.setStatus(id, 'stopped')
  assert.ok(stopped.activeMs! >= 300_000 && stopped.activeMs! < 310_000)
  assert.equal(stopped.segmentStartedAt, undefined)
  const resumed = store.setStatus(id, 'active')
  assert.equal(resumed.activeMs, stopped.activeMs)
  assert.ok(resumed.segmentStartedAt)

  const legion = new LegionStore(store, id)
  assert.equal(legion.setDeadline(Date.now() + 30 * 60_000).phase, 'campaign')
  store.tactics = () => ({ ...DEFAULT_TACTICS, submission: 60 })
  assert.equal(legion.budget().phase, 'submission')

  store.db.close(); store = new Store(file)
  const reopened = store.project(id)
  assert.ok(reopened.activeMs! >= stopped.activeMs!)
  assert.ok(reopened.segmentStartedAt)
  store.db.close()
})
