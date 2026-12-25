import type { EngineConfig, Provider } from './types.ts'

export const RETRYABLE_MODEL_FAILURE_CODES = ['RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT', 'STREAM_CLOSED', 'EMPTY_RESPONSE', 'INVALID_TOOL_ARGUMENTS'] as const

/** Reasoning levels declared in redx.yaml; `undefined` leaves DSH's installed catalog to answer. */
export function modelReasoningEfforts(model: Provider['models'][number]): Record<string, string | null> | false | undefined {
  if (model.thinkingFormat === 'none' || model.reasoningEfforts === false) return false
  if (model.reasoningEfforts && typeof model.reasoningEfforts === 'object') return model.reasoningEfforts
  return undefined
}

/** Model base URL when its API differs from the provider's: Anthropic roots and OpenAI `/v1` bases differ by one segment. */
function deriveModelBaseUrl(providerBaseUrl: string, providerApi: Provider['api'], modelApi: Provider['api']): string {
  const base = providerBaseUrl.replace(/\/$/, '')
  if (providerApi === 'anthropic-messages' && modelApi !== 'anthropic-messages') return base + '/v1'
  if (providerApi !== 'anthropic-messages' && modelApi === 'anthropic-messages') return base.replace(/\/v1$/, '')
  return base
}

/** DSH route serving one model: the provider itself, or a sub-route for a model-level api/base_url override. */
function modelRoute(name: string, p: Provider, m: Provider['models'][number]) {
  const api = m.api ?? p.api, providerBase = p.baseUrl.replace(/\/$/, '')
  const baseURL = m.baseUrl?.replace(/\/$/, '') ?? (api === p.api ? providerBase : deriveModelBaseUrl(p.baseUrl, p.api, api))
  // A DSH route has one api and baseURL, so overrides cannot ride the provider route; modelOverrides carries neither.
  const route = api === p.api && baseURL === providerBase ? name : m.baseUrl ? `${name}~${m.id}` : `${name}~${api}`
  return { route, api, baseURL }
}

export function modelRouteName(config: EngineConfig, providerName: string, modelId: string): string {
  const p = config.providers[providerName]
  return modelRoute(providerName, p, p.models.find(m => m.id === modelId)!).route
}

// --- DSH provider profiles ---

const DEFAULT_CONTEXT_WINDOW = 200_000

/** The profile's 25% threshold suits 1M windows; smaller ones aim for the same 250K, capped at 65% of the window. */
export function compactionPolicies(config: EngineConfig) {
  return Object.entries(config.providers).flatMap(([name, p]) => p.models.flatMap(m => {
    const window = m.contextWindow ?? DEFAULT_CONTEXT_WINDOW
    return window < 1_000_000 ? [{ provider: modelRoute(name, p, m).route, model: m.id, thresholdRatio: Math.min(0.65, 250_000 / window) }] : []
  }))
}

/** Strip null values from efforts for pi-ai: only "off" may carry null. */
function piAiEfforts(efforts: Record<string, string | null> | false | undefined): Record<string, string | null> | false | undefined {
  if (efforts === false || efforts === undefined) return efforts
  const out: Record<string, string | null> = {}
  for (const [level, wire] of Object.entries(efforts)) {
    if (wire !== null || level === 'off') out[level] = wire
  }
  return Object.keys(out).length === 0 ? undefined : out
}

/** DSH provider profiles; models with api/base_url overrides get sub-routes. */
export function providerProfiles(config: EngineConfig) {
  const providers: Record<string, unknown> = {}, env: Record<string, string> = {}
  for (const [name, p] of Object.entries(config.providers)) {
    const keyName = `REDX_DSH_KEY_${Buffer.from(name).toString('hex').toUpperCase()}`
    const key = p.apiKey ?? (p.apiKeyEnv ? process.env[p.apiKeyEnv] : undefined)
    if (key) env[keyName] = key
    const groups = new Map<string, { api: Provider['api']; baseURL: string; models: typeof p.models }>()
    for (const m of p.models) {
      const { route, api, baseURL } = modelRoute(name, p, m)
      const group = groups.get(route) ?? { api, baseURL, models: [] }
      group.models.push(m)
      groups.set(route, group)
    }
    for (const [routeName, { api, baseURL: baseUrl, models }] of groups) {
      const autoCompat = api !== 'anthropic-messages'
        ? (format: string | undefined) => ({
            supportsDeveloperRole: false,
            ...(['deepseek', 'openai'].includes(format ?? '') ? { thinkingFormat: format } : {}),
            ...(format === 'deepseek' ? { requiresReasoningContentOnAssistantMessages: true } : {}) })
        : () => ({ allowEmptySignature: true })
      providers[routeName] = { retryPolicy: {mode:'normal',retryableCodes:[...RETRYABLE_MODEL_FAILURE_CODES]}, displayName: name, api, baseURL: baseUrl, apiKeyEnv: keyName,
        defaultContextWindow: DEFAULT_CONTEXT_WINDOW, defaultMaxTokens: 32_768,
        models: models.map(m => {
          const efforts = piAiEfforts(modelReasoningEfforts(m))
          const compat = { ...autoCompat(m.thinkingFormat), ...(m.compat ?? {}) }
          return { id: m.id, name: m.id, ...(m.contextWindow !== undefined ? { contextWindow: m.contextWindow } : {}), ...(m.maxTokens !== undefined ? { maxTokens: m.maxTokens } : {}), input: ['text', 'image'],
            ...(efforts === undefined ? {} : efforts === false ? { reasoningEfforts: false } : { reasoningEfforts: efforts }),
            compat }
        }) }
    }
  }
  return { providers, env }
}
