import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFileSync, mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { Configuration } from '../src/config.ts'
import { providerProfiles } from '../src/models.ts'
import { load, mount } from '../../redtrace-dsh/lib/loader.js'

for (const signature of ['', 'signed-fixture']) test(`native Anthropic tool rounds preserve ${signature ? 'signed' : 'unsigned'} thinking`, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'redtrace-thinking-')), requests: any[] = []
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const b of req) raw += b
    const input = JSON.parse(raw); requests.push(input)
    const assistants = input.messages.filter((m: any) => m.role === 'assistant')
    if (assistants.some((m: any) => !m.content.some((b: any) => b.type === 'thinking' && b.thinking === 'fixture reasoning' && b.signature === signature))) {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: 'The reasoning_content in the thinking mode must be passed back to the API.' } })); return
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const event = (type: string, data: any) => res.write('event: ' + type + '\ndata: ' + JSON.stringify(data) + '\n\n')
    event('message_start', { type: 'message_start', message: { id: 'm' + requests.length, type: 'message', role: 'assistant', model: 'fixture', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } })
    event('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature } })
    event('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'fixture reasoning' } })
    event('content_block_stop', { type: 'content_block_stop', index: 0 })
    const tool = requests.length < 3
    event('content_block_start', { type: 'content_block_start', index: 1, content_block: tool ? { type: 'tool_use', id: 'call-' + requests.length, name: 'fixture_tool', input: {} } : { type: 'text', text: '' } })
    if (!tool) event('content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'OK' } })
    event('content_block_stop', { type: 'content_block_stop', index: 1 })
    event('message_delta', { type: 'message_delta', delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } })
    event('message_stop', { type: 'message_stop' }); res.end()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const c = new Configuration(root); c.initialize()
  c.commit(c.read().revision, raw => {
    raw.providers = { fixture: { api: 'anthropic-messages', base_url: 'http://127.0.0.1:' + (server.address() as any).port, api_key: 'fixture', models: [{ id: 'fixture', context_window: 30000, max_tokens: 8192, reasoning_efforts: { high: 'high' } }] } }
  })
  const { Context } = await load('vendor/deepseek-harness/vendor/cordis/lib/index.js'), ctx = new Context()
  try {
    await mount(ctx, 'vendor/deepseek-harness/packages/llm/llm/lib/index.js')
    await mount(ctx, 'packages/redtrace-engine/compat/llm.mjs', { providers: providerProfiles(c.resolvedSnapshot().config).providers, credentialSource: { root, filename: c.filename, revision: c.read().revision } })
    const messages: any[] = [{ role: 'user', content: [{ type: 'text', text: 'Use fixture_tool twice, then answer OK.' }] }]
    for (let round = 0; round < 3; round++) {
      const content: any[] = []; let finish: any
      for await (const chunk of ctx.get('llm').stream({ provider: 'fixture', model: 'fixture', reasoningEffort: 'high', messages, tools: [{ name: 'fixture_tool', description: 'Local fixture only', parameters: { type: 'object', properties: {} } }], maxTokens: 8192, signal: AbortSignal.timeout(5000) })) {
        if (chunk.type === 'block-end') content.push(chunk.block)
        if (chunk.type === 'finish') finish = chunk
      }
      assert.equal(finish.reason.kind, round < 2 ? 'tool-calls' : 'stop', JSON.stringify(finish.reason))
      messages.push({ role: 'assistant', content, source: { kind: 'model', provider: 'fixture', model: 'fixture', replayState: finish.replayState } })
      if (round < 2) messages.push({ role: 'tool', toolCallId: 'call-' + (round + 1), source: { kind: 'tool', callId: 'call-' + (round + 1) }, content: [{ type: 'text', text: 'fixture result' }], isError: false })
    }
    assert.equal(requests.length, 3)
    assert.equal(requests[2].messages.filter((m: any) => m.role === 'assistant').length, 2)
  } finally { await ctx.fiber.dispose(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); rmSync(root, { recursive: true, force: true }) }
})

test('gateway DeepSeek completions replay reasoning_content on assistant history without reasoning', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'redtrace-deepseek-replay-')), requests: any[] = []
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const b of req) raw += b
    requests.push(JSON.parse(raw))
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end('data: {"id":"c","object":"chat.completion.chunk","created":1,"model":"fixture","choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const c = new Configuration(root); c.initialize()
  c.commit(c.read().revision, raw => {
    raw.providers = { gateway: { api: 'openai-completions', base_url: 'http://127.0.0.1:' + (server.address() as any).port + '/v1', api_key: 'fixture', models: [{ id: 'fixture', context_window: 30000, max_tokens: 8192, reasoning_efforts: { high: 'high' }, thinking_format: 'deepseek' }] } }
  })
  const { Context } = await load('vendor/deepseek-harness/vendor/cordis/lib/index.js'), ctx = new Context()
  try {
    await mount(ctx, 'vendor/deepseek-harness/packages/llm/llm/lib/index.js')
    await mount(ctx, 'packages/redtrace-engine/compat/llm.mjs', { providers: providerProfiles(c.resolvedSnapshot().config).providers, credentialSource: { root, filename: c.filename, revision: c.read().revision } })
    const messages: any[] = [{ role: 'user', content: [{ type: 'text', text: 'first' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'prior answer' }], source: { kind: 'model', provider: 'gateway', model: 'fixture' } },
      { role: 'user', content: [{ type: 'text', text: 'second' }] }]
    for await (const _ of ctx.get('llm').stream({ provider: 'gateway', model: 'fixture', reasoningEffort: 'high', messages, maxTokens: 8192, signal: AbortSignal.timeout(5000) })) {}
    assert.equal(requests.length, 1)
    assert.deepEqual(requests[0].thinking, { type: 'enabled' })
    const assistant = requests[0].messages.filter((m: any) => m.role === 'assistant')
    assert.equal(assistant.length, 1)
    assert.equal(assistant[0].reasoning_content, '')
  } finally { await ctx.fiber.dispose(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); rmSync(root, { recursive: true, force: true }) }
})

test('anthropic protocol maps reasoning effort to thinking params and passes model compat', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'redtrace-anthropic-effort-')), requests: any[] = []
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const b of req) raw += b
    requests.push(JSON.parse(raw))
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const event = (type: string, data: any) => res.write('event: ' + type + '\ndata: ' + JSON.stringify(data) + '\n\n')
    event('message_start', { type: 'message_start', message: { id: 'm1', type: 'message', role: 'assistant', model: 'fixture', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } })
    event('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
    event('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'OK' } })
    event('content_block_stop', { type: 'content_block_stop', index: 0 })
    event('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } })
    event('message_stop', { type: 'message_stop' }); res.end()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const c = new Configuration(root); c.initialize()
  c.commit(c.read().revision, raw => {
    raw.providers = { fixture: { api: 'anthropic-messages', base_url: 'http://127.0.0.1:' + (server.address() as any).port, api_key: 'fixture', models: [
      { id: 'standard', context_window: 30000, max_tokens: 8192, reasoning_efforts: { low: 'low', high: 'high', max: 'max' } },
      { id: 'adaptive', context_window: 30000, max_tokens: 8192, reasoning_efforts: { low: 'low', high: 'high', max: 'max' }, compat: { forceAdaptiveThinking: true } }
    ] } }
  })
  const { Context } = await load('vendor/deepseek-harness/vendor/cordis/lib/index.js'), ctx = new Context()
  try {
    await mount(ctx, 'vendor/deepseek-harness/packages/llm/llm/lib/index.js')
    await mount(ctx, 'packages/redtrace-engine/compat/llm.mjs', { providers: providerProfiles(c.resolvedSnapshot().config).providers, credentialSource: { root, filename: c.filename, revision: c.read().revision } })
    // Standard anthropic: thinking with budget_tokens
    for await (const _ of ctx.get('llm').stream({ provider: 'fixture', model: 'standard', reasoningEffort: 'high', messages: [{ role: 'user', content: [{ type: 'text', text: 'test' }] }], maxTokens: 8192, signal: AbortSignal.timeout(5000) })) {}
    assert.equal(requests.length, 1)
    assert.ok(requests[0].thinking, 'anthropic request should include thinking param')
    assert.ok(typeof requests[0].thinking.budget_tokens === 'number' || requests[0].thinking.type === 'enabled', 'thinking should have budget_tokens or be enabled')
    // Adaptive anthropic: forceAdaptiveThinking compat should be passed to the adapter
    const profile = providerProfiles(c.resolvedSnapshot().config).providers.fixture as any
    const adaptiveModel = profile.models.find((m: any) => m.id === 'adaptive')
    assert.equal(adaptiveModel.compat.forceAdaptiveThinking, true, 'forceAdaptiveThinking compat must pass through')
    assert.equal(adaptiveModel.compat.allowEmptySignature, true, 'anthropic auto-compat preserved')
  } finally { await ctx.fiber.dispose(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); rmSync(root, { recursive: true, force: true }) }
})

test('openai protocol maps reasoning effort to request params and passes model compat', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'redtrace-openai-effort-')), requests: any[] = []
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const b of req) raw += b
    requests.push(JSON.parse(raw))
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end('data: {"id":"c","object":"chat.completion.chunk","created":1,"model":"fixture","choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const c = new Configuration(root); c.initialize()
  c.commit(c.read().revision, raw => {
    raw.providers = { gateway: { api: 'openai-completions', base_url: 'http://127.0.0.1:' + (server.address() as any).port + '/v1', api_key: 'fixture', models: [
      { id: 'standard', context_window: 30000, max_tokens: 8192, reasoning_efforts: { low: 'low', medium: 'medium', high: 'high' } },
      { id: 'deepseek', context_window: 30000, max_tokens: 8192, reasoning_efforts: { high: 'high' }, thinking_format: 'deepseek' }
    ] } }
  })
  const { Context } = await load('vendor/deepseek-harness/vendor/cordis/lib/index.js'), ctx = new Context()
  try {
    await mount(ctx, 'vendor/deepseek-harness/packages/llm/llm/lib/index.js')
    await mount(ctx, 'packages/redtrace-engine/compat/llm.mjs', { providers: providerProfiles(c.resolvedSnapshot().config).providers, credentialSource: { root, filename: c.filename, revision: c.read().revision } })
    // Standard openai: reasoning_effort param
    for await (const _ of ctx.get('llm').stream({ provider: 'gateway', model: 'standard', reasoningEffort: 'high', messages: [{ role: 'user', content: [{ type: 'text', text: 'test' }] }], maxTokens: 8192, signal: AbortSignal.timeout(5000) })) {}
    assert.equal(requests.length, 1)
    assert.equal(requests[0].reasoning_effort, 'high', 'openai request should include reasoning_effort')
    // DeepSeek openai: thinking param
    for await (const _ of ctx.get('llm').stream({ provider: 'gateway', model: 'deepseek', reasoningEffort: 'high', messages: [{ role: 'user', content: [{ type: 'text', text: 'test' }] }], maxTokens: 8192, signal: AbortSignal.timeout(5000) })) {}
    assert.equal(requests.length, 2)
    assert.deepEqual(requests[1].thinking, { type: 'enabled' }, 'deepseek openai uses thinking param')
    // Compat passthrough
    const profile = providerProfiles(c.resolvedSnapshot().config).providers.gateway as any
    const dsModel = profile.models.find((m: any) => m.id === 'deepseek')
    assert.equal(dsModel.compat.thinkingFormat, 'deepseek')
    assert.equal(dsModel.compat.requiresReasoningContentOnAssistantMessages, true)
    assert.equal(dsModel.compat.supportsDeveloperRole, false, 'openai auto-compat preserved')
  } finally { await ctx.fiber.dispose(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); rmSync(root, { recursive: true, force: true }) }
})

test('yaml declarations alone set reasoning efforts and model-level api/base_url routes', async () => {
  const { modelReasoningEfforts, modelRouteName, providerProfiles } = await import('../src/models.ts')
  assert.equal(modelReasoningEfforts({ id: 'undeclared', contextWindow: 1, maxTokens: 1 }), undefined, 'undeclared models defer to the DSH catalog')
  assert.equal(modelReasoningEfforts({ id: 'off', contextWindow: 1, maxTokens: 1, reasoningEfforts: false }), false)
  const config: any = { workers: [], providers: { gw: { api: 'anthropic-messages', baseUrl: 'http://localhost:1234/', models: [
    { id: 'native', contextWindow: 1, maxTokens: 1, reasoningEfforts: { off: null, low: 'low', medium: null } },
    { id: 'chat', contextWindow: 1, maxTokens: 1, api: 'openai-completions' },
    { id: 'pinned', contextWindow: 1, maxTokens: 1, api: 'openai-responses', baseUrl: 'http://other:9/v1' },
  ] } } }
  assert.equal(modelRouteName(config, 'gw', 'native'), 'gw')
  assert.equal(modelRouteName(config, 'gw', 'chat'), 'gw~openai-completions')
  assert.equal(modelRouteName(config, 'gw', 'pinned'), 'gw~pinned')
  const { providers } = providerProfiles(config) as any
  assert.deepEqual(Object.keys(providers), ['gw', 'gw~openai-completions', 'gw~pinned'])
  assert.deepEqual([providers.gw.api, providers.gw.baseURL], ['anthropic-messages', 'http://localhost:1234'])
  assert.deepEqual([providers['gw~openai-completions'].api, providers['gw~openai-completions'].baseURL], ['openai-completions', 'http://localhost:1234/v1'])
  assert.deepEqual([providers['gw~pinned'].api, providers['gw~pinned'].baseURL], ['openai-responses', 'http://other:9/v1'])
  assert.deepEqual(providers.gw.models[0].reasoningEfforts, { off: null, low: 'low' }, 'unsupported non-off levels are stripped for pi-ai')
  assert.equal('reasoningEfforts' in providers['gw~openai-completions'].models[0], false)
  assert.equal(providers.gw.models[0].compat.allowEmptySignature, true)
  assert.equal(providers['gw~openai-completions'].models[0].compat.supportsDeveloperRole, false)
})

test('workbench exposes stopped Commander errors without hiding active Workers or stale recovered state', () => {
  const root = path.resolve(import.meta.dirname, '../../..'), context = vm.createContext({ window: {} })
  vm.runInContext(readFileSync(root + '/static/workbench.js', 'utf8'), context)
  const a = context.window.redtraceWorkbench
  a.legion = { campaign: { status: 'stopped', failureCode: 'INVALID_REQUEST', error: 'fixture failure' } }
  assert.equal(a.commanderError(), 'fixture failure')
  a.legion.campaign.status = 'running'; assert.equal(a.commanderError(), '')
  a.legion.campaign.status = 'idle'; assert.equal(a.commanderError(), '')
  a.legion = null; assert.equal(a.commanderError(), '')
  const html = readFileSync(root + '/static/index.html', 'utf8')
  assert(html.includes("commanderError() ? '调度失败'"))
  assert(html.includes('role="alert" x-show="commanderError()"'))
})
