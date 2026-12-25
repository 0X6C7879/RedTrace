import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createHash, randomUUID } from 'node:crypto'
import { load, repoRoot } from '../lib/loader.js'
import { mountExecutionTools } from '../lib/execution-tools.js'

const VENDOR = 'vendor/deepseek-harness/packages'
const shellName = process.platform === 'win32' ? 'pwsh' : 'bash'
const hash = bytes => createHash('sha256').update(bytes).digest('hex')

async function host() {
  const { Context } = await load('vendor/deepseek-harness/vendor/cordis/lib/index.js')
  const ctx = new Context()
  for (const module of [`${VENDOR}/session/session-data-persisted/lib/index.js`, `${VENDOR}/session/session-projection/lib/index.js`, `${VENDOR}/subprocess/subprocess-local/lib/index.js`, 'packages/redtrace-dsh/lib/core.js']) {
    const p = await load(module)
    await ctx.plugin(p.default ?? p).await()
  }
  return ctx
}

async function session(ctx, available, type = 'soldier') {
  const cwd = mkdtempSync(path.join(tmpdir(), 'redtrace-leanrea-test-'))
  mkdirSync(path.join(cwd, 'skills'))
  const carrier = ctx.plugin({ inject: ['tools', 'systemPrompt'], apply() {} })
  await carrier.await()
  const { createScope } = await load(`${VENDOR}/core/scope/lib/index.js`)
  const agent = { options: {} }
  const scope = createScope(carrier.ctx, agent)
  agent.ctx = scope.ctx
  const { buildSessionHeader, SessionId } = await load(`${VENDOR}/core/session/lib/index.js`)
  const data = await ctx.get('sessionData').create(buildSessionHeader(SessionId(randomUUID()), { cwd }))
  agent.session = ctx.get('sessions').prepare(data, { mode: 'create' })
  ctx.get('sessions').enter(agent.session)
  ctx.get('sessions').announce(agent.session)
  let refresh
  const scoped = await mountExecutionTools(scope.ctx, { cwd, sessionRoot: cwd, skillsDir: path.join(cwd, 'skills'),
    task: { type, executionProfile: 'direct' }, available,
    onRefresh: fn => { refresh = fn } })
  let id = 0
  return { cwd, agent, scope, scoped, refresh: () => refresh(), schemas: () => ctx.tools.getAll(agent),
    call: (name, args, signal = new AbortController().signal) => ctx.tools.execute({ calls: [{ type: 'tool-call', name, arguments: JSON.stringify(args), id: `test-${++id}` }], agent, signal }).then(batch => batch.results[0].result),
    dispose: async () => { await scope.dispose(); await carrier.dispose() },
  }
}

test('vendored official LeanREA Skill and license match the pinned adaptation', () => {
  const root = path.join(repoRoot, 'plugins/reverse')
  const lock = JSON.parse(readFileSync(path.join(root, 'upstream.json')))
  assert.equal(lock.repository, 'https://github.com/aicodeking/leanrea')
  assert.match(lock.commit, /^[a-f0-9]{40}$/)
  assert.equal(hash(readFileSync(path.join(root, 'skills/leanrea/SKILL.md'))), lock.skillSha256)
  assert.equal(hash(readFileSync(path.join(root, 'LICENSE.LeanREA'))), lock.licenseSha256)
})

test('LeanREA loads once through native Skill with no added Schema or system prompt, and can be revoked independently', async t => {
  const ctx = await host(); t.after(() => ctx.fiber.dispose())
  let enabled = false
  const s = await session(ctx, id => id === 'redtrace-reverse' && enabled)
  t.after(async () => { await s.dispose(); rmSync(s.cwd, { recursive: true, force: true }) })
  const schemas = s.schemas()
  const sections = (await ctx.systemPrompt.assemble({ scope: s.agent })).sections
  assert.equal((await s.call('skill', { name: 'leanrea' })).isError, true)
  enabled = true; await s.refresh()
  const other = await session(ctx, () => false)
  t.after(async () => { await other.dispose(); rmSync(other.cwd, { recursive: true, force: true }) })
  assert.equal((await other.call('skill', { name: 'leanrea' })).isError, true, 'another session does not inherit the provider')
  for (let i = 0; i < 2; i++) {
    const result = await s.call('skill', { name: 'leanrea' })
    assert.equal(result.isError, false, JSON.stringify(result))
    assert.match(JSON.stringify(result), /Kali Linux ELF/)
    assert.equal((await s.scoped.get('skills').list({ cwd: s.cwd, scope: s.agent })).filter(x => x.name === 'leanrea').length, 1)
    assert.deepEqual(s.schemas(), schemas, 'loading a Skill adds no tool definitions')
    assert.deepEqual((await ctx.systemPrompt.assemble({ scope: s.agent })).sections, sections, 'no permanent reverse-analysis prompt')
  }
  enabled = false; await s.refresh()
  assert.equal((await s.call('skill', { name: 'leanrea' })).isError, true)
  const shell = await s.call(shellName, { description: 'Non-analysis Shell still works', command: 'echo native-shell-ok' })
  assert.equal(shell.isError, false); assert.equal(shell.value.exitCode, 0); assert.match(JSON.stringify(shell), /native-shell-ok/)
  enabled = true; await s.refresh()
  assert.equal((await s.call('skill', { name: 'leanrea' })).isError, false)
  assert.deepEqual(s.schemas(), schemas)
})

test('authorized offline Electron sample is extracted and searched through DSH native Shell', async t => {
  const ctx = await host(); t.after(() => ctx.fiber.dispose())
  const s = await session(ctx, id => id === 'redtrace-reverse')
  t.after(async () => { await s.dispose(); rmSync(s.cwd, { recursive: true, force: true }) })
  const source = path.join(s.cwd, 'sample')
  mkdirSync(path.join(source, '.webpack'), { recursive: true })
  writeFileSync(path.join(source, 'package.json'), JSON.stringify({ name: 'leanrea-offline', version: '1.0.0', main: '.webpack/main.js' }))
  writeFileSync(path.join(source, '.webpack/main.js'), 'exports.answer = value => value + 42; // LEANREA_OFFLINE_EVIDENCE\n')
  assert.equal((await s.call('skill', { name: 'leanrea' })).isError, false)
  const command = `asar pack sample app.asar; asar extract app.asar extracted; node -e "const fs=require('node:fs'); const p=JSON.parse(fs.readFileSync('extracted/package.json')); const source=fs.readFileSync('extracted/.webpack/main.js','utf8'); if(p.main!=='.webpack/main.js'||!source.includes('LEANREA_OFFLINE_EVIDENCE'))process.exit(1); console.log(p.name,require('./extracted/.webpack/main.js').answer(8));"`
  const result = await s.call(shellName, { description: 'Offline Electron artifact analysis', command })
  assert.equal(result.isError, false, JSON.stringify(result))
  assert.equal(result.value.exitCode, 0, JSON.stringify(result))
  assert.match(JSON.stringify(result), /leanrea-offline 50/)
  assert.equal(hash(readFileSync(path.join(source, '.webpack/main.js'))), hash(readFileSync(path.join(s.cwd, 'extracted/.webpack/main.js'))))
})

test('authorized local native sample exposes symbols, evidence strings and disassembly through DSH Shell', { skip: process.platform === 'win32' && 'C compiler is not part of the Windows runtime' }, async t => {
  const ctx = await host(); t.after(() => ctx.fiber.dispose())
  const s = await session(ctx, id => id === 'redtrace-reverse')
  t.after(async () => { await s.dispose(); rmSync(s.cwd, { recursive: true, force: true }) })
  writeFileSync(path.join(s.cwd, 'sample.c'), '#include <stdio.h>\nint leanrea_answer(int x) { return x + 42; }\nint main(void) { puts("LEANREA_OFFLINE_EVIDENCE"); return leanrea_answer(0) == 42 ? 0 : 1; }\n')
  execFileSync('cc', ['-O0', '-o', 'sample', 'sample.c'], { cwd: s.cwd })
  const result = await s.call(shellName, { description: 'Offline native artifact analysis', command: 'file sample; nm sample; strings -a sample; objdump -d sample' })
  assert.equal(result.isError, false, JSON.stringify(result))
  assert.equal(result.value.exitCode, 0, JSON.stringify(result))
  assert.match(JSON.stringify(result), /leanrea_answer/)
  assert.match(JSON.stringify(result), /LEANREA_OFFLINE_EVIDENCE/)
})
