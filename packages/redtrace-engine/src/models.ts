import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import type { EngineConfig, Provider } from './types.ts'

export const RETRYABLE_MODEL_FAILURE_CODES = ['RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT', 'STREAM_CLOSED', 'EMPTY_RESPONSE'] as const

// --- Gateway capability cache ---

interface GatewayModelInfo { reasoningLevels: string[]; nativeEndpoints: string[] }
const gatewayCache = new Map<string, Map<string, GatewayModelInfo>>()

export function setGatewayCapabilities(providerName: string, models: { id: string; reasoningLevels: string[]; nativeEndpoints: string[] }[]) {
  const map = new Map<string, GatewayModelInfo>()
  for (const m of models) map.set(m.id, { reasoningLevels: m.reasoningLevels, nativeEndpoints: m.nativeEndpoints })
  gatewayCache.set(providerName, map)
}

function levelsToEfforts(levels: string[]): Record<string, string | null> {
  const efforts: Record<string, string | null> = {}
  for (const level of ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']) {
    efforts[level] = levels.includes(level) ? level : null
  }
  if (levels.includes('none')) efforts.off = 'none'
  return efforts
}

function gatewayReasoningEfforts(providerName: string, modelId: string): Record<string, string | null> | undefined {
  const levels = gatewayCache.get(providerName)?.get(modelId)?.reasoningLevels
  if (!levels?.length) return undefined
  return levelsToEfforts(levels)
}

/** Resolved API for a model from gateway native_endpoints. */
export function gatewayModelApi(providerName: string, modelId: string): Provider['api'] | undefined {
  const endpoints = gatewayCache.get(providerName)?.get(modelId)?.nativeEndpoints
  if (!endpoints?.length) return undefined
  if (endpoints.includes('/v1/messages')) return 'anthropic-messages'
  if (endpoints.includes('/v1/responses')) return 'openai-responses'
  if (endpoints.includes('/v1/chat/completions')) return 'openai-completions'
  return undefined
}

/** Derive model base URL when its effective API differs from the provider's. */
function deriveModelBaseUrl(providerBaseUrl: string, providerApi: Provider['api'], modelApi: Provider['api']): string | undefined {
  const base = providerBaseUrl.replace(/\/$/, '')
  if (modelApi === providerApi) return undefined
  if (providerApi === 'anthropic-messages' && modelApi !== 'anthropic-messages') return base + '/v1'
  if (providerApi !== 'anthropic-messages' && modelApi === 'anthropic-messages') return base.replace(/\/v1$/, '')
  return undefined
}

export async function fetchGatewayModels(providerName: string, provider: Provider): Promise<void> {
  const baseUrl = provider.baseUrl.replace(/\/$/, '')
  const url = `${baseUrl}/v1/models`
  try {
    const response = await fetch(url, {
      headers: provider.apiKey ? { Authorization: `Bearer ${provider.apiKey}` } : {},
      signal: AbortSignal.timeout(10000)
    })
    if (!response.ok) return
    const data = await response.json() as { data?: { id: string; reasoning_levels?: string[]; native_endpoints?: string[] }[] }
    if (!Array.isArray(data.data)) return
    setGatewayCapabilities(providerName, data.data.map(m => ({
      id: m.id,
      reasoningLevels: Array.isArray(m.reasoning_levels) ? m.reasoning_levels : [],
      nativeEndpoints: Array.isArray(m.native_endpoints) ? m.native_endpoints : []
    })))
  } catch { /* Gateway unavailable; use static config or Pi fallback */ }
}

// --- Pi models.json import fallback ---

interface PiModelInfo { thinkingLevelMap?: Record<string, string | null>; api?: string; baseUrl?: string; compat?: Record<string, unknown> }
let piModelsCache: Map<string, Map<string, PiModelInfo>> | undefined

function loadPiModels(): Map<string, Map<string, PiModelInfo>> {
  if (piModelsCache) return piModelsCache
  piModelsCache = new Map()
  try {
    const raw = JSON.parse(readFileSync(path.join(homedir(), '.pi/agent/models.json'), 'utf8'))
    for (const [providerName, provider] of Object.entries(raw.providers ?? {}) as [string, any][]) {
      const models = new Map<string, PiModelInfo>()
      for (const m of provider.models ?? []) {
        models.set(m.id, {
          thinkingLevelMap: m.thinkingLevelMap,
          api: m.api,
          baseUrl: m.baseUrl,
          compat: m.compat
        })
      }
      piModelsCache.set(providerName, models)
    }
  } catch { /* Pi models.json unavailable */ }
  return piModelsCache
}

/** Match a RedTrace provider to a Pi provider by name or baseUrl. */
function piProviderMatch(providerName: string, providerBaseUrl: string): Map<string, PiModelInfo> | undefined {
  const pi = loadPiModels()
  if (pi.has(providerName)) return pi.get(providerName)
  // Match by base URL prefix
  const base = providerBaseUrl.replace(/\/$/, '')
  for (const [, models] of pi) {
    for (const [, info] of models) {
      if (info.baseUrl?.replace(/\/$/, '') === base || info.baseUrl?.replace(/\/$/, '') === base + '/v1') return models
    }
  }
  return undefined
}

function piReasoningEfforts(providerName: string, providerBaseUrl: string, modelId: string): Record<string, string | null> | undefined {
  const piModels = piProviderMatch(providerName, providerBaseUrl)
  const info = piModels?.get(modelId)
  if (!info?.thinkingLevelMap) return undefined
  const efforts: Record<string, string | null> = {}
  for (const [level, value] of Object.entries(info.thinkingLevelMap)) efforts[level] = value
  return efforts
}

export function piModelCompat(providerName: string, providerBaseUrl: string, modelId: string): Record<string, unknown> | undefined {
  return piProviderMatch(providerName, providerBaseUrl)?.get(modelId)?.compat
}

// --- Core reasoning efforts resolution ---

/** Returns reasoning efforts for a model: YAML explicit > gateway discovery > Pi import. */
export function modelReasoningEfforts(model: Provider['models'][number], providerName?: string, providerBaseUrl?: string): Record<string, string | null> | false | undefined {
  if (model.thinkingFormat === 'none' || model.reasoningEfforts === false) return false
  if (model.reasoningEfforts && typeof model.reasoningEfforts === 'object') return model.reasoningEfforts
  if (providerName) {
    const gateway = gatewayReasoningEfforts(providerName, model.id)
    if (gateway) return gateway
    if (providerBaseUrl) return piReasoningEfforts(providerName, providerBaseUrl, model.id)
  }
  return undefined
}

export async function refreshGatewayCapabilities(config: EngineConfig): Promise<void> {
  await Promise.allSettled(
    Object.entries(config.providers).map(([name, provider]) => fetchGatewayModels(name, provider))
  )
}

// --- DSH provider profiles ---

/** Strip null values from efforts for pi-ai: only "off" may carry null. */
function piAiEfforts(efforts: Record<string, string | null> | false | undefined): Record<string, string | null> | false | undefined {
  if (efforts === false || efforts === undefined) return efforts
  const out: Record<string, string | null> = {}
  for (const [level, wire] of Object.entries(efforts)) {
    if (wire !== null || level === 'off') out[level] = wire
  }
  return Object.keys(out).length === 0 ? undefined : out
}

/** Resolve model route: models with a different native api get a sub-route. */
export function modelRouteName(providerName: string, modelId: string, providerApi: Provider['api']): string {
  const nativeApi = gatewayModelApi(providerName, modelId)
  if (!nativeApi || nativeApi === providerApi) return providerName
  return `${providerName}~${nativeApi}`
}

/** DSH provider profiles; models with different native protocols get sub-routes. */
export function providerProfiles(config: EngineConfig) {
  const providers: Record<string, unknown> = {}, env: Record<string, string> = {}
  for (const [name, p] of Object.entries(config.providers)) {
    const keyName = `REDTRACE_DSH_KEY_${Buffer.from(name).toString('hex').toUpperCase()}`
    const key = p.apiKey ?? (p.apiKeyEnv ? process.env[p.apiKeyEnv] : undefined)
    if (key) env[keyName] = key
    // Group models by effective API
    const groups = new Map<Provider['api'], typeof p.models>()
    for (const m of p.models) {
      const effectiveApi = m.api ?? gatewayModelApi(name, m.id) ?? p.api
      const group = groups.get(effectiveApi) ?? []
      group.push(m)
      groups.set(effectiveApi, group)
    }
    for (const [api, models] of groups) {
      const routeName = api === p.api ? name : `${name}~${api}`
      const baseUrl = api === p.api ? p.baseUrl.replace(/\/$/, '') : (deriveModelBaseUrl(p.baseUrl, p.api, api) ?? p.baseUrl.replace(/\/$/, ''))
      const autoCompat = api !== 'anthropic-messages'
        ? (format: string | undefined) => ({
            supportsDeveloperRole: false,
            ...(['deepseek', 'openai'].includes(format ?? '') ? { thinkingFormat: format } : {}),
            ...(format === 'deepseek' ? { requiresReasoningContentOnAssistantMessages: true } : {}) })
        : () => ({ allowEmptySignature: true })
      providers[routeName] = { retryPolicy: {mode:'normal',retryableCodes:[...RETRYABLE_MODEL_FAILURE_CODES]}, displayName: name, api, baseURL: baseUrl, apiKeyEnv: keyName,
        models: models.map(m => {
          const efforts = piAiEfforts(modelReasoningEfforts(m, name, p.baseUrl))
          const compat = { ...autoCompat(m.thinkingFormat), ...(m.compat ?? {}) }
          return { id: m.id, name: m.id, contextWindow: m.contextWindow, maxTokens: m.maxTokens, input: ['text', 'image'],
            ...(efforts === undefined ? {} : efforts === false ? { reasoningEfforts: false } : { reasoningEfforts: efforts }),
            compat }
        }) }
    }
  }
  return { providers, env }
}
