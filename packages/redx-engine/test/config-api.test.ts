import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { serveEngine } from '../src/index.ts'
import { Configuration } from '../src/config.ts'
import { MODE_ROLES } from '../../redx-dsh/src/roles.ts'
import { resolveReasoningEffort } from '../../redx-dsh/lib/agent.js'

test('Worker reasoning overrides the model policy and otherwise inherits it', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'redx-worker-reasoning-'))
  try {
    const config = new Configuration(root).resolve({ role_version: 4, providers: { magpie: { api: 'anthropic-messages', base_url: 'http://127.0.0.1:3425', models: [{ id: 'venus/deepseek-flash', reasoning: 'auto_max', reasoning_efforts: { off: null, low: 'low', high: 'high', max: 'max' } }] } }, workers: [
      { name: 'benchmark-general', provider: 'magpie', model: 'venus/deepseek-flash', roles: ['general'], reasoning: 'max' },
      { name: 'benchmark-soldier', provider: 'magpie', model: 'venus/deepseek-flash', roles: ['soldier'], reasoning: 'high' },
      { name: 'benchmark-commander', provider: 'magpie', model: 'venus/deepseek-flash', roles: ['commander'], reasoning: 'high' },
      { name: 'standard-planner', provider: 'magpie', model: 'venus/deepseek-flash', roles: ['planner'] },
      { name: 'standard-worker', provider: 'magpie', model: 'venus/deepseek-flash', roles: ['worker'], reasoning: 'high' },
    ] })
    assert.deepEqual(config.workers.map(worker => worker.reasoning), ['max', 'high', 'high', 'auto_max', 'high'])
    const llm = { async resolveModelInfo(provider: string, model: string) { return { provider, id: model, name: model, reasoning: { efforts: ['off', 'low', 'high', 'max'].map(id => ({ id, name: id })) } } } }
    assert.deepEqual(await Promise.all(config.workers.map(worker => resolveReasoningEffort(llm, { provider: worker.provider, model: worker.model, reasoning: worker.reasoning! }))), ['max', 'high', 'high', 'max', 'high'])
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('initialization copies seed configuration into the managed root and encrypts its secrets in place', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'redx-config-copy-')), source = path.join(root, 'legacy.yaml')
  const plaintext = 'providers: {}\nworkers: []\ncommon_env:\n  API_TOKEN: legacy-secret\n'
  writeFileSync(source, plaintext)
  try {
    const config = new Configuration(root)
    config.initialize(source)
    assert.equal(readFileSync(source, 'utf8'), plaintext)
    assert.doesNotMatch(readFileSync(config.filename, 'utf8'), /legacy-secret/)
    assert.deepEqual(config.snapshot().common_env, [{ name: 'API_TOKEN', value: 'legacy-secret' }])
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('worker mutations probe the live model before commit and retain the old snapshot contract', async () => {
  let probes = 0
  const model = createServer(async (req, res) => {
    for await (const _ of req) {}
    probes++; res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end('data: {"id":"probe","object":"chat.completion.chunk","created":1,"model":"fixture","choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
  })
  await new Promise<void>(resolve => model.listen(0, '127.0.0.1', resolve))
  const root = mkdtempSync(path.join(os.tmpdir(), 'redx-config-api-'))
  const { Context } = await import(new URL('../../../vendor/deepseek-harness/vendor/cordis/lib/index.js', import.meta.url).href)
  const { mount } = await import('../../redx-dsh/lib/loader.js')
  const { probeModel } = await import(new URL('../compat/llm.mjs', import.meta.url).href)
  const ctx = new Context(), configuration = new Configuration(root)
  const engine = await serveEngine({ root, port: 0, autoStart: false, probeModel: (config, worker, signal) => probeModel(ctx, configuration, config, worker, signal) })
  const url = `http://127.0.0.1:${(engine.server.address() as { port: number }).port}`
  const call = async (route: string, method = 'GET', data?: unknown) => { const response = await fetch(url + route, { method, ...(data === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) }) }); return { status: response.status, data: await response.json() as any } }
  try {
    await mount(ctx, 'vendor/deepseek-harness/packages/llm/llm/lib/index.js')
    await mount(ctx, 'packages/redx-engine/compat/llm.mjs', { providers: {} })
    let snapshot = (await call('/worker-config')).data
    assert.deepEqual(snapshot.role_groups, MODE_ROLES)
    assert.equal((await call('/worker-config/common-env', 'PUT', { expected_revision: snapshot.revision, entries: [{ name: 'bad-name', value: 'x' }] })).status, 422)
    snapshot = (await call('/worker-config/common-env', 'PUT', { expected_revision: snapshot.revision, entries: [{ name: 'API_TOKEN', value: 'token-at-rest' }, { name: 'PUBLIC_URL', value: 'https://example.test' }] })).data
    assert.deepEqual(snapshot.role_groups, MODE_ROLES)
    const persistedEnvironment = readFileSync(path.join(root, '.redx/redx.yaml'), 'utf8')
    assert.doesNotMatch(persistedEnvironment, /token-at-rest/); assert.match(persistedEnvironment, /REDX_SECRET/)
    assert.deepEqual(snapshot.common_env, [{ name: 'API_TOKEN', value: 'token-at-rest' }, { name: 'PUBLIC_URL', value: 'https://example.test' }])
    // The entry list keeps the submitted order (the settings page reorders by
    // drag); it is never re-sorted alphabetically on save or reload.
    snapshot = (await call('/worker-config/common-env', 'PUT', { expected_revision: snapshot.revision, entries: [{ name: 'ZULU_VAR', value: 'first' }, { name: 'ALPHA_VAR', value: 'second' }] })).data
    assert.deepEqual(snapshot.common_env.map((entry: { name: string }) => entry.name), ['ZULU_VAR', 'ALPHA_VAR'])
    assert.deepEqual((await call('/worker-config')).data.common_env.map((entry: { name: string }) => entry.name), ['ZULU_VAR', 'ALPHA_VAR'])
    snapshot = (await call('/worker-config/providers', 'POST', { expected_revision: snapshot.revision, name: 'fixture', api: 'openai-completions', base_url: `http://127.0.0.1:${(model.address() as { port: number }).port}/v1`, api_key: 'fixture-key', models: [{ id: 'fixture', context_window: 10000, max_tokens: 1000, reasoning_efforts: { low: 'low', high: 'high' } }] })).data
    assert.doesNotMatch(readFileSync(path.join(root, '.redx/redx.yaml'), 'utf8'), /fixture-key/)
    const staleRevision = snapshot.revision
    snapshot = (await call('/worker-config/common-env', 'PUT', { expected_revision: snapshot.revision, entries: [{ name: 'PROBE_REVISION', value: 'fresh' }] })).data
    const worker = { expected_revision: snapshot.revision, name: 'soldier', provider: 'fixture', model: 'fixture', reasoning: 'high', priority: 0, max_running: 1 }
    assert.equal((await call('/worker-config/workers', 'POST', { ...worker, expected_revision: staleRevision })).status, 409)
    assert.equal(probes, 0)
    const tested = await call('/worker-config/test', 'POST', worker)
    assert.equal(tested.status, 200, JSON.stringify(tested.data))
    assert.equal(tested.data.cached, false)
    assert.equal(probes, 1)
    const saved = await call('/worker-config/workers', 'POST', worker)
    assert.equal(saved.status, 201); assert.equal(probes, 1); assert.equal(saved.data.engine, 'dsh'); assert.equal(saved.data.workers[0].type, 'dsh'); assert.equal(saved.data.workers[0].reasoning, 'high')
    snapshot = (await call('/worker-config/providers', 'POST', { expected_revision: saved.data.revision, name: 'offline', api: 'openai-completions', base_url: 'http://127.0.0.1:1/v1', api_key: 'x', models: [{ id: 'offline' }] })).data
    assert.equal((await call('/worker-config/workers', 'POST', { ...worker, expected_revision: snapshot.revision, name: 'bad', provider: 'offline', model: 'offline' })).status, 422)
    assert.equal((await call('/worker-config')).data.workers.some((item: any) => item.name === 'bad'), false)
  } finally { await engine.close(); await ctx.fiber.dispose(); model.closeAllConnections(); await new Promise<void>(resolve => model.close(() => resolve())); rmSync(root, { recursive: true, force: true }) }
})

test('omitted context_window and max_tokens inherit DSH catalog capacities and fall back to conservative defaults', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'redx-model-window-'))
  const { Context } = await import(new URL('../../../vendor/deepseek-harness/vendor/cordis/lib/index.js', import.meta.url).href)
  const { mount } = await import('../../redx-dsh/lib/loader.js')
  const { providerProfiles } = await import('../src/models.ts')
  const ctx = new Context()
  try {
    const config = new Configuration(root).resolve({
      role_version: 5,
      providers: {
        openai: {
          api: 'openai-completions',
          base_url: 'http://127.0.0.1:9/v1',
          api_key: 'fixture',
          models: [
            { id: 'gpt-4o' },
            { id: 'custom-unknown-model' },
            { id: 'explicit-model', context_window: 64000, max_tokens: 4096 },
          ],
        },
      },
      workers: [],
    })
    const [catalogModel, unknownModel, explicitModel] = config.providers.openai.models
    assert.equal(catalogModel.contextWindow, undefined)
    assert.equal(catalogModel.maxTokens, undefined)
    assert.equal(unknownModel.contextWindow, undefined)
    assert.equal(unknownModel.maxTokens, undefined)
    assert.equal(explicitModel.contextWindow, 64000)
    assert.equal(explicitModel.maxTokens, 4096)

    const { providers } = providerProfiles(config) as { providers: Record<string, any> }
    assert.equal(providers.openai.defaultContextWindow, 200_000)
    assert.equal(providers.openai.defaultMaxTokens, 32_768)
    assert.equal('contextWindow' in providers.openai.models[0], false)
    assert.equal('maxTokens' in providers.openai.models[0], false)

    await mount(ctx, 'vendor/deepseek-harness/packages/llm/llm/lib/index.js')
    await mount(ctx, 'packages/redx-engine/compat/llm.mjs', { providers })
    const llm = ctx.get('llm')
    const knownInfo = await llm.resolveModelInfo('openai', 'gpt-4o')
    assert.equal(knownInfo.context.contextWindow, 128000)
    assert.equal(knownInfo.defaultMaxTokens, undefined)

    const unknownInfo = await llm.resolveModelInfo('openai', 'custom-unknown-model')
    assert.equal(unknownInfo.context.contextWindow, 200_000)
    assert.equal(unknownInfo.defaultMaxTokens, undefined)

    const explicitInfo = await llm.resolveModelInfo('openai', 'explicit-model')
    assert.equal(explicitInfo.context.contextWindow, 64000)
    assert.equal(explicitInfo.defaultMaxTokens, 4096)
  } finally {
    await ctx.fiber.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('example configurations load at role_version 5 without legacy role or timeout mutation', () => {
  const repo = path.resolve(import.meta.dirname, '../../..')
  const localRoot = mkdtempSync(path.join(os.tmpdir(), 'redx-example-local-'))
  const mockRoot = mkdtempSync(path.join(os.tmpdir(), 'redx-example-mock-'))
  try {
    const local = new Configuration(localRoot)
    local.initialize(path.join(repo, 'redx.local.example.yaml'))
    const localResolved = local.resolvedSnapshot()
    assert.equal(localResolved.raw.role_version, 5)
    assert.equal(localResolved.config.taskLimits?.general.timeout, 1800)
    assert.equal(localResolved.config.taskLimits?.planner.timeout, 300)
    assert.deepEqual(localResolved.config.workers.find(w => w.name === 'local-commander')?.roles, ['commander', 'planner'])
    assert.deepEqual(localResolved.config.workers.find(w => w.name === 'local-workers')?.roles, ['general', 'soldier', 'worker'])

    const mock = new Configuration(mockRoot)
    mock.initialize(path.join(repo, 'redx.mock.example.yaml'))
    const mockResolved = mock.resolvedSnapshot()
    assert.equal(mockResolved.raw.role_version, 5)
    assert.deepEqual(mockResolved.config.workers.find(w => w.name === 'mock-observer-2')?.roles, [...MODE_ROLES.benchmark, ...MODE_ROLES.standard])
  } finally {
    rmSync(localRoot, { recursive: true, force: true })
    rmSync(mockRoot, { recursive: true, force: true })
  }
})

test('models below a 1M window get their own native compaction threshold on the route DSH uses', async () => {
  const { compactionPolicies } = await import('../src/models.ts')
  const model = (id: string, contextWindow?: number, api?: string) => ({ id, ...(contextWindow ? { contextWindow } : {}), ...(api ? { api } : {}) })
  const config = { providers: { gw: { api: 'anthropic-messages', baseUrl: 'http://127.0.0.1:1', models: [model('big', 1_000_000), model('half', 500_000), model('small', 272_000, 'openai-completions'), model('unset')] } } } as any
  assert.deepEqual(compactionPolicies(config), [
    { provider: 'gw', model: 'half', thresholdRatio: 0.5 },
    { provider: 'gw~openai-completions', model: 'small', thresholdRatio: 0.65 },
    { provider: 'gw', model: 'unset', thresholdRatio: 0.65 },
  ])
})
