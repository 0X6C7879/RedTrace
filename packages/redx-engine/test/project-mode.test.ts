import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { serveEngine } from '../src/index.ts'
import { Store } from '../src/store.ts'
import { tokenUsage } from '../src/token-usage.ts'
import { toolStatistics } from '../src/tool-stats.ts'

test('tool and token reports agree on historical Standard roles on ingest, upgrade and index rebuild', t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'audit-roles-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = path.join(root, 'engine.db')
  let store = new Store(file)
  t.after(() => store.close())
  const input = { title: 'Copy', origin: 'notes', goal: 'review' }
  const standard = store.createProject(input).project.id
  const benchmark = store.createProject({ ...input, mode: 'benchmark' }).project.id
  for (const project_id of [standard, benchmark]) {
    for (const [task_type, phase] of [['general', 'decide'], ['soldier', 'execute'], ['general', 'plan']]) {
      const run = { id: project_id + phase, project_id, task_type, input_tokens: 1 }
      store.audit(run, [{ kind: 'tool.started', title: 'notes', call_id: phase }])
      store.audit({ ...run, phase }, [])
    }
  }
  const original = () => store.db.prepare('SELECT data FROM audit_runs UNION ALL SELECT data FROM audit_events').all()
  const records = original()
  const check = () => {
    for (const id of [standard, benchmark]) {
      const query = new URL('http://fixture/?tool=notes&projectId=' + id)
      const calls = toolStatistics(store, query, ['notes']).history
      const expected = id === standard ? ['main', 'worker', 'general'] : ['general', 'soldier', 'general']
      assert.deepEqual(calls.map(row => row.role).sort(), expected.sort())
      for (const row of calls) {
        const { breakdown } = tokenUsage(store, id, undefined, String(row.run_id))
        assert.equal(breakdown[String(row.role)].input, 1)
      }
    }
    assert.deepEqual(original(), records)
  }
  check()
  store.db.exec(`UPDATE tool_calls SET role=CASE call_id WHEN 'execute' THEN 'soldier' ELSE 'general' END;
    UPDATE metadata SET value='1' WHERE key='tool_calls_backfilled'`)
  store.close(); store = new Store(file)
  check()
  store.db.exec("DELETE FROM tool_calls; DELETE FROM metadata WHERE key='tool_calls_backfilled'")
  store.close(); store = new Store(file)
  check()
})

test('project and model APIs accept only Project modes, never role names', async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'mode-api-'))
  const engine = await serveEngine({ root, port: 0, autoStart: false })
  t.after(async () => { await engine.close(); rmSync(root, { recursive: true, force: true }) })
  const base = 'http://127.0.0.1:' + (engine.server.address() as { port: number }).port
  for (const mode of ['standard', 'benchmark', 'general', 'planner']) {
    const result = await fetch(base + '/v2/projects', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode, title: 'notes', origin: 'local', goal: 'review' }) })
    assert.equal(result.status, ['general', 'planner'].includes(mode) ? 422 : 201)
    if (result.ok) {
      const { project } = await result.json() as { project: { mode: string } }
      assert.equal(project.mode, mode)
    }
    const models = await fetch(base + '/v2/chats/models?mode=' + mode)
    assert.equal(models.status, ['general', 'planner'].includes(mode) ? 422 : 200)
  }
})
