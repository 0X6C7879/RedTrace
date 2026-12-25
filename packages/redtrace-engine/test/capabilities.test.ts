import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { Capabilities } from '../src/capabilities.ts'
import { serveEngine } from '../src/index.ts'

const content = (text: string) => `---\nname: sample\ndescription: Test helper\n---\n${text}\n`
test('capabilities use the project root directly, nested entries, revisions and MCP configurations', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'redtrace-capabilities-'))
  mkdirSync(path.join(root, 'skills/sample'), { recursive: true }); writeFileSync(path.join(root, 'skills/sample/SKILL.md'), content('original'))
  const engine = await serveEngine({ root, port: 0, autoStart: false })
  const url = `http://127.0.0.1:${(engine.server.address() as { port: number }).port}`
  const request = async (route: string, method = 'GET', data?: unknown) => {
    const response = await fetch(url + route, { method, ...(data === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) }) })
    return { status: response.status, data: response.status === 204 ? null : await response.json() as any }
  }
  try {
    const c = engine.capabilities, first = c.skill('sample')
    const second = c.write('sample', content('edited'), true, first.revision)
    assert.equal(readFileSync(path.join(root, 'skills/sample/SKILL.md'), 'utf8'), content('edited')); assert.equal(c.skillsDir, path.join(root, 'skills')); assert.equal(existsSync(path.join(root, '.redtrace/skills')), false)
    assert.throws(() => c.write('sample', content('stale'), true, first.revision), /revision conflict/)
    assert.equal(second.version, 2)
    mkdirSync(path.join(c.directory('sample'), 'modules/deep'), { recursive: true }); writeFileSync(path.join(c.directory('sample'), 'modules/deep/SKILL.md'), '---\nname: nested\ndescription: Nested helper\n---\nNested text')
    assert.equal((await request('/capabilities/skills/sample/entries/modules/deep/SKILL.md')).data.name, 'nested')
    assert.equal((await request('/capabilities/skills/sample/enabled', 'PATCH', { enabled: false, expected_revision: second.revision })).status, 200)
    assert.equal((await request('/capabilities/skills/sample/rollback/1', 'POST', { expected_revision: c.skill('sample').revision })).data.content, content('original'))
    const created = await request('/capabilities/mcp', 'POST', { name: 'echo', config: { agents: { dsh: { command: process.execPath, args: ['echo.mjs'] } } } })
    assert.equal(created.status, 201); assert.equal(c.mcpConfigs()[0].command, process.execPath)
    assert.equal((await request('/capabilities/mcp/echo/enabled', 'PATCH', { enabled: false })).status, 200); assert.equal(c.mcpConfigs().length, 0)
    assert.equal((await request('/capabilities/mcp/echo', 'DELETE')).status, 204)
    assert.equal((await request('/capabilities/mcp', 'POST', { name: 'broken', config: {} })).status, 400)
    const restored = new Capabilities(c.root, root); restored.initialize(root)
    assert.equal(restored.skill('sample').version, 4)
  } finally { await engine.close(); rmSync(root, { recursive: true, force: true }) }
})


test('setEnabled relocates plugin-gated skills between roots without version churn', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'redtrace-capability-toggle-'))
  try {
    const c = new Capabilities(root)
    c.write('gated', '---\nname: gated\ndescription: Plugin gated\n---\nBody\n', true)
    const before = c.skill('gated')
    c.setEnabled('gated', false)
    assert.ok(existsSync(path.join(root, 'skills/.disabled/gated/SKILL.md')))
    assert.ok(!existsSync(path.join(root, 'skills/gated')))
    assert.equal(c.skill('gated').enabled, false)
    assert.equal(c.skill('gated').version, before.version)
    assert.equal(c.skill('gated').revision, before.revision)
    assert.ok(readFileSync(path.join(root, 'skills/.redtrace/audit.jsonl'), 'utf8').includes('"action":"disable"'))
    c.setEnabled('gated', false)
    c.setEnabled('missing', true)
    c.setEnabled('gated', true)
    assert.equal(c.skill('gated').enabled, true)
    assert.equal(c.skill('gated').version, before.version)
    // A skill present in both roots stays untouched: the enabled copy wins.
    c.setEnabled('gated', false)
    mkdirSync(path.join(root, 'skills/gated'), { recursive: true }); writeFileSync(path.join(root, 'skills/gated/SKILL.md'), '---\nname: gated\ndescription: Duplicate\n---\nDuplicate\n')
    c.setEnabled('gated', true)
    assert.ok(existsSync(path.join(root, 'skills/.disabled/gated/SKILL.md')))
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('plugin-owned skills appear read-only, reflect plugin state and block catalog mutations', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'redtrace-plugin-skills-'))
  const skillDir = path.join(root, 'plugins/reverse/skills/leanrea')
  mkdirSync(skillDir, { recursive: true })
  writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: leanrea\ndescription: Reverse helper\n---\nPlugin body\n')
  let running = true
  const engine = await serveEngine({ root, port: 0, autoStart: false, adapterAvailability: () => id => id === 'redtrace-reverse' && running })
  const url = `http://127.0.0.1:${(engine.server.address() as { port: number }).port}`
  const request = async (route: string, method = 'GET', data?: unknown) => {
    const response = await fetch(url + route, { method, ...(data === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) }) })
    return { status: response.status, data: response.status === 204 ? null : await response.json() as any }
  }
  try {
    const entries = (await request('/capabilities/skill-entries')).data
    const entry = entries.find((item: any) => item.name === 'leanrea')
    assert.equal(entry.readonly, true); assert.equal(entry.plugin, 'redtrace-reverse'); assert.equal(entry.enabled, true)
    assert.equal((await request('/capabilities')).data.skills.enabled, 1)
    assert.equal((await request('/capabilities/skills/leanrea')).data.content, '---\nname: leanrea\ndescription: Reverse helper\n---\nPlugin body\n')
    assert.deepEqual((await request('/capabilities/skills/leanrea/versions')).data, [])
    running = false
    assert.equal((await request('/capabilities/skills/leanrea')).data.enabled, false)
    assert.equal((await request('/capabilities')).data.skills.enabled, 0)
    assert.equal((await request('/capabilities/skills', 'POST', { name: 'leanrea', content: content('shadow') })).status, 409)
    assert.equal((await request('/capabilities/skills/leanrea', 'PUT', { content: content('edited') })).status, 403)
    assert.equal((await request('/capabilities/skills/leanrea/enabled', 'PATCH', { enabled: true })).status, 403)
    assert.equal((await request('/capabilities/skills/leanrea', 'DELETE')).status, 403)
    assert.equal(existsSync(path.join(skillDir, '.redtrace.json')), false)
    assert.equal(existsSync(path.join(root, 'skills/leanrea')), false)
    assert.equal(readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8'), '---\nname: leanrea\ndescription: Reverse helper\n---\nPlugin body\n')
    // A root catalog Skill with the same name keeps writable precedence over a plugin directory.
    mkdirSync(path.join(root, 'skills/leanrea'), { recursive: true })
    writeFileSync(path.join(root, 'skills/leanrea/SKILL.md'), '---\nname: leanrea\ndescription: Root override\n---\nroot override\n')
    assert.equal(engine.capabilities.entries().filter(item => item.name === 'leanrea').length, 1)
    assert.equal(engine.capabilities.skill('leanrea').readonly, false)
  } finally { await engine.close(); rmSync(root, { recursive: true, force: true }) }
})
