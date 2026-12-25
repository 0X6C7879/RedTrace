import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { serveEngine } from '../src/index.ts'
const { load, mount } = await import(new URL('../../redtrace-dsh/lib/loader.js', import.meta.url).href)
const { inspectToolCatalog } = await import(new URL('../compat/tool-catalog.mjs', import.meta.url).href)
const { runtimeCatalog } = await import(new URL('../compat/console.mjs', import.meta.url).href)

test('idle tool page lists real role/native Schemas, including disabled tools, without starting Agents', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'schema-catalog-test-'))
  const { Context } = await load('vendor/deepseek-harness/vendor/cordis/lib/index.js'), ctx = new Context()
  const stopped = new Set(['redtrace-c2', 'redtrace-web', 'redtrace-knowledge'])
  const manager = { availableForTask: (id: string) => !stopped.has(id), running: (id: string) => !stopped.has(id) }
  const engine = await serveEngine({ root, autoStart: false, port: 0, runtimeCatalog: async () => runtimeCatalog(ctx, engine,
    await inspectToolCatalog(ctx, engine, manager, { skillsDir: root + '/skills' })) })
  try {
    for (const module of ['vendor/deepseek-harness/packages/session/session-data-persisted/lib/index.js', 'vendor/deepseek-harness/packages/session/session-projection/lib/index.js', 'vendor/deepseek-harness/packages/subprocess/subprocess-local/lib/index.js', 'packages/redtrace-dsh/lib/core.js']) await mount(ctx, module)
    const before = ctx.get('redtraceToolRegistry').catalog().map((t: any) => t.name)
    const projects = engine.store.projects().length
    const { ToolStep } = await load('vendor/deepseek-harness/packages/core/tools/lib/pipeline.js')
    const viewer = {}, toolStep = ToolStep.capture(ctx.get('tools'), viewer)
    const assemble = () => ctx.get('systemPrompt').assemble({ scope: viewer, toolStep })
    const original = await assemble(), during: Promise<any>[] = []
    const stop = ctx.on('tools/change', () => { during.push(assemble()) })
    await inspectToolCatalog(ctx, engine, manager, { skillsDir: root + '/skills' })
    stop()
    assert(during.length > 0, 'observe host assembly while inspection registrations are alive')
    for (const assembly of await Promise.all(during)) {
      assert.deepEqual(assembly.tools, original.tools, 'inspection cannot duplicate a captured model step declaration')
      assert.deepEqual(assembly.sections, original.sections, 'inspection cannot inject management prompt sections')
    }
    const get = async () => (await (await fetch('http://127.0.0.1:' + (engine.server.address() as any).port + '/console/tools')).json()) as any
    const first = await get(), find = (name: string) => first.tools.find((tool: any) => tool.name === name)
    for (const name of ['read', 'bash', 'skill', 'terminal_open', 'legion_inspect', 'fgs_publish', 'resource_manage', 'c2_manage']) assert(find(name), name)
    for (const name of ['http_session', 'http_batch', 'http_replay', 'tsecbench_task', 'tsecbench_list', 'tsecbench_start', 'tsecbench_close', 'tsecbench_submit', 'tsecbench_hint']) assert(!find(name), name)
    assert.equal(find('c2_manage').enabled, false)
    assert.equal(find('web_search').enabled, false)
    assert.equal(find('web_fetch').enabled, false)
    assert.equal(find('fgs_publish').enabled, true)
    assert.equal(find('legion_inspect').manageable, true)
    assert.equal(find('read').manageable, true)
    assert.deepEqual(find('read').roles, ['soldier'])
    assert.deepEqual(find('read').roleBindings, ['soldier'])
    const query = find('project_query')
    assert.deepEqual(query.roleBindings, [])
    assert.deepEqual(query.contexts, ['assistant'])
    assert.equal(query.schemas.length, 2)
    for (const schema of query.schemas) {
      const hasPlan = schema.parameters.properties.kind.anyOf.some((k: any) => k.const === 'plan')
      assert.deepEqual(schema.assistants, [hasPlan ? 'global' : 'chief'])
      assert.deepEqual(schema.roles, [])
    }
    assert.deepEqual(find('projects').schemas.map((s: any) => s.assistants), [['chief', 'global']])
    assert(!Object.values(first.roleGroups).flat().includes('scout'))
    for (const tool of first.tools) {
      assert.notEqual(tool.role, 'scout', tool.name)
      assert(![...tool.roles, ...tool.roleBindings, ...tool.schemas.flatMap((schema: any) => schema.roles)].includes('scout'), tool.name)
    }
    assert.equal(find('fgs_publish').scopes.length, 0)
    assert(!find('nmap')); assert(!find('reverse_tools'))
    assert(first.tools.some((t:any)=>t.name==='legion_inspect'&&t.roles.includes('general')))
    assert(first.tools.some((t: any) => t.name === 'legion_inspect' && t.roles.includes('commander')))
    engine.configuration.commit(engine.configuration.read().revision, raw => { raw.tool_settings = { fgs_publish: { enabled: false } } })
    const second = await get()
    assert.equal(second.tools.find((t: any) => t.name === 'fgs_publish').enabled, false)
    assert.equal(second.tools.length, first.tools.length)
    stopped.delete('redtrace-c2')
    assert.equal((await get()).tools.find((t: any) => t.name === 'c2_manage').enabled, true)
    assert.deepEqual(ctx.get('redtraceToolRegistry').catalog().map((t: any) => t.name), before)
    assert.equal(ctx.get('agents').list().length, 0)
    assert.equal(engine.store.projects().length, projects)
    console.log('CATALOG=' + JSON.stringify({ schemas: first.tools.length, enabled: first.tools.filter((t: any) => t.enabled).length, disabled: first.tools.filter((t: any) => !t.enabled).length, agents: 0 }))
  } finally { await ctx.fiber.dispose(); await engine.close(); rmSync(root, { recursive: true, force: true }) }
})
