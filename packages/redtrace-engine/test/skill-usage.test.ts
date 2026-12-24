import assert from 'node:assert/strict'
import test from 'node:test'
import { Store } from '../src/store.ts'
import { skillStatistics } from '../src/tool-stats.ts'

const worker = { name: 'skill-usage-fixture', backend: 'mock' as const }

test('skill usage counts native skill calls per Skill name, including the capabilities prefix', () => {
  const store = new Store(':memory:')
  try {
    const project = store.createProject({ title: 'Skills', origin: 'local', goal: 'verify' }).project
    const step = store.addStep(project.id, { description: 'execute', sourceIds: ['origin'] })
    const run = store.claim(project.id, 'execute', worker, step.id)
    const metadata = JSON.parse(String(store.db.prepare('SELECT data FROM audit_runs WHERE id=?').get(run.id)!.data))
    store.audit(metadata, [
      { kind: 'tool.started', title: 'skill', call_id: 'a', arguments: { name: 'playwright-skill' } },
      { kind: 'tool.completed', title: 'skill', call_id: 'a', content: 'loaded' },
      { kind: 'tool.started', title: 'skill', call_id: 'b', arguments: { name: 'redtrace-capabilities:playwright-skill' } },
      { kind: 'tool.completed', title: 'skill', call_id: 'b', content: 'loaded' },
      { kind: 'tool.started', title: 'skill', call_id: 'c', arguments: { name: 'exploit-sqli' } },
      { kind: 'tool.started', title: 'bash', call_id: 'd', arguments: { command: 'id' } },
      { kind: 'tool.completed', title: 'bash', call_id: 'd', content: 'uid=0' },
    ])
    const usage = skillStatistics(store)
    assert.deepEqual(usage.map(row => [row.skill, row.calls, row.projects]), [['playwright-skill', 2, 1], ['exploit-sqli', 1, 1]])
  } finally { store.close() }
})
