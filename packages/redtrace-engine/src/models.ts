import type { EngineConfig, Provider } from './types.ts'

export const RETRYABLE_MODEL_FAILURE_CODES = ['RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT', 'STREAM_CLOSED', 'EMPTY_RESPONSE'] as const

// Unknown gateway IDs need an explicit declaration; a settings label is not capability evidence.
export function modelReasoningEfforts(model: Provider['models'][number]) {
  if (model.thinkingFormat === 'none' || model.reasoningEfforts === false) return false
  return model.reasoningEfforts && typeof model.reasoningEfforts === 'object' ? model.reasoningEfforts
    : undefined
}

/** DSH model declarations; protocol translation belongs solely to llm-pi-ai. */
export function providerProfiles(config: EngineConfig) {
  const providers: Record<string, unknown> = {}, env: Record<string, string> = {}
  for (const [name, p] of Object.entries(config.providers)) {
    const keyName = `REDTRACE_DSH_KEY_${Buffer.from(name).toString('hex').toUpperCase()}`
    const key = p.apiKey ?? (p.apiKeyEnv ? process.env[p.apiKeyEnv] : undefined)
    if (key) env[keyName] = key
    providers[name] = { retryPolicy: {mode:'normal',retryableCodes:[...RETRYABLE_MODEL_FAILURE_CODES]}, displayName: name, api: p.api, baseURL: p.baseUrl.replace(/\/$/, ''), apiKeyEnv: keyName,
      models: p.models.map(m => ({ id: m.id, name: m.id, contextWindow: m.contextWindow, maxTokens: m.maxTokens, input: ['text', 'image'],
        ...(modelReasoningEfforts(m) === undefined ? {} : { reasoningEfforts: modelReasoningEfforts(m) }),
        ...(p.api === 'openai-completions' ? { compat: { supportsDeveloperRole: false,
          ...(['deepseek', 'openai'].includes(m.thinkingFormat ?? '') ? { thinkingFormat: m.thinkingFormat } : {}) } } : {}),
        // Compatible gateways return unsigned thinking; replay it as thinking, not ordinary text.
        ...(p.api === 'anthropic-messages' ? { compat: { allowEmptySignature: true } } : {}) })) }
  }
  return { providers, env }
}
