import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { ChatStore } from '../src/chat.ts'
import { serveEngine } from '../src/index.ts'
import { Store } from '../src/store.ts'
import { tokenUsage } from '../src/token-usage.ts'
import { toolStatistics } from '../src/tool-stats.ts'

test('on reopen project and tool index modes migrate, leaving Benchmark roles and original records intact', t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'project-mode-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = path.join(root, 'engine.db')
  let store = new Store(file)
  t.after(() => store.close())
  const input = { title: 'general', origin: 'notes', goal: 'proofread' }
  const project = store.createProject(input).project
  const other = store.createProject({ ...input, mode: 'benchmark' }).project
  const chat = new ChatStore(store).chief(project.id)
  const graph = store.projectGraphs(project.id)[0]
  for (const [id, role] of [[project.id, 'planner'], [other.id, 'general']]) {
    store.audit({ id, project_id: id, task_type: role, phase: 'plan', input_tokens: 1 }, [
      { kind: 'tool.started', title: 'notes', call_id: id, arguments: { mode: 'general' } },
    ])
  }
  const original = () => store.db.prepare('SELECT data FROM audit_runs UNION ALL SELECT data FROM audit_events').all()
  const records = original()
  store.db.prepare("UPDATE projects SET data=json_set(data,'$.mode','general') WHERE id=?").run(project.id)
  store.db.prepare("UPDATE tool_calls SET mode='general' WHERE project_id=?").run(project.id)
  for (let i = 0; i < 2; i++) {
    store.close()
    store = new Store(file)
    assert.deepEqual(store.project(project.id), { ...project, mode: 'standard' })
    assert.deepEqual(store.project(other.id), other)
    assert.deepEqual(store.projectGraphs(project.id), [graph])
    assert.deepEqual(new ChatStore(store).chief(project.id), chat)
    assert.deepEqual(original(), records)
    const count = (query: string) => toolStatistics(store, new URL('http://fixture/?' + query), ['notes']).stats.calls
    assert.equal(count('mode=standard&role=planner'), 1)
    assert.equal(count('mode=general&role=planner'), 1)
    assert.equal(count('mode=benchmark&role=general'), 1)
    assert.equal(count('mode=standard&role=general'), 0)
  }
})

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

test('project and model APIs normalize legacy mode input without accepting role names as modes', async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'mode-api-'))
  const engine = await serveEngine({ root, port: 0, autoStart: false })
  t.after(async () => { await engine.close(); rmSync(root, { recursive: true, force: true }) })
  const base = 'http://127.0.0.1:' + (engine.server.address() as { port: number }).port
  for (const mode of ['standard', 'general', 'benchmark', 'planner']) {
    const result = await fetch(base + '/v2/projects', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode, title: 'notes', origin: 'local', goal: 'review' }) })
    assert.equal(result.status, mode === 'planner' ? 422 : 201)
    if (result.ok) {
      const { project } = await result.json() as { project: { mode: string } }
      assert.equal(project.mode, mode === 'general' ? 'standard' : mode)
    }
    const models = await fetch(base + '/v2/chats/models?mode=' + mode)
    assert.equal(models.status, mode === 'planner' ? 422 : 200)
  }
})
