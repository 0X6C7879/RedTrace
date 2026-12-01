import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
const { discoverModels } = await import(new URL('../compat/llm.mjs', import.meta.url).href)
import { load } from '../../redtrace-dsh/lib/loader.js'

test('DSH discovery normalizes gateway reasoning and protocol metadata', async () => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ data: [
      { id: 'magpie', reasoning: true, supported_reasoning_levels: [{ effort: 'none' }, { effort: 'low' }, { effort: 'max' }, { effort: 'ultra' }], native_endpoints: ['/v1/chat/completions', '/v1/responses'] },
      { id: 'magpie-off', reasoning: false, native_endpoints: ['/v1/messages'] },
      { id: 'router-reasoning', supported_parameters: ['tools', 'reasoning', 'include_reasoning'] },
      { id: 'router-plain', supported_parameters: ['tools', 'temperature'] },
      { id: 'plain' },
    ] }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const { Context } = await load('vendor/deepseek-harness/vendor/cordis/lib/index.js'), ctx = new Context()
  try {
    const models = await discoverModels(ctx, { api: 'openai-completions', baseURL: `http://127.0.0.1:${(server.address() as any).port}/v1` }, AbortSignal.timeout(5000))
    assert.deepEqual(models.map(({ id, reasoningEfforts, protocols }: any) => ({ id, reasoningEfforts, protocols })), [
      { id: 'magpie', reasoningEfforts: { off: 'none', low: 'low', max: 'max' }, protocols: ['openai-completions', 'openai-responses'] },
      { id: 'magpie-off', reasoningEfforts: false, protocols: ['anthropic-messages'] },
      { id: 'router-reasoning', reasoningEfforts: undefined, protocols: undefined },
      { id: 'router-plain', reasoningEfforts: false, protocols: undefined },
      { id: 'plain', reasoningEfforts: undefined, protocols: undefined },
    ])
  } finally { await ctx.fiber.dispose(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) }
})
