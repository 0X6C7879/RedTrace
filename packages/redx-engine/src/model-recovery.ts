import type { EngineConfig, Worker } from './types.ts'

// Model failures may outlast a short retry burst; task deadlines still end recovery in Benchmark mode.
export const RECOVERABLE_MODEL_FAILURES = ['PROCESS_EXIT','UNKNOWN','SERVER','TIMEOUT','TRANSPORT','STREAM_CLOSED','EMPTY_RESPONSE','INVALID_TOOL_ARGUMENTS','RATE_LIMIT','AUTH','QUOTA_EXCEEDED','MISSING_CREDENTIAL','INVALID_CREDENTIAL','INVALID_REQUEST','PI_AI_ERROR']
export const PERMANENT_CREDENTIAL_FAILURES = ['AUTH','MISSING_CREDENTIAL','INVALID_CREDENTIAL','QUOTA_EXCEEDED','INVALID_REQUEST']
export const ROUTE_HEALTH_FAILURES = ['AUTH','MISSING_CREDENTIAL','INVALID_CREDENTIAL','QUOTA_EXCEEDED']
export function normalizeFailureCode(error?: { code?: string; status?: number; message?: string }): string {
  const code = error?.code ?? 'PROCESS_EXIT'
  if (code === 'PI_AI_ERROR' && (error?.status === 402 || /^(?:HTTP\s*)?402\b|\(HTTP 402\b/i.test(String(error?.message ?? '')))) return 'QUOTA_EXCEEDED'
  return code
}
export const recoverableModelFailure = (code?: string) => RECOVERABLE_MODEL_FAILURES.includes(code ?? '')
export const isPermanentCredentialFailure = (code?: string) => PERMANENT_CREDENTIAL_FAILURES.includes(code ?? '')
export const isRouteFailure = (code?: string) => PERMANENT_CREDENTIAL_FAILURES.includes(code ?? '')
export const modelRecoveryDelay = (failures: number, routeCount?: number) => {
  const exhausted = routeCount !== undefined && failures > Math.max(1, routeCount)
  return Math.min(exhausted ? 300_000 : 60_000, 1000 * 2 ** Math.min(exhausted ? 9 : 6, Math.max(0, failures - 1)))
}

/** Apply a target route onto a Worker; drop the original model's pinned reasoning when switching models. */
export function withRoute(worker: Worker, route: { provider: string; model: string }): Worker {
  return route.provider !== worker.provider || route.model !== worker.model
    ? { ...worker, ...route, reasoning: undefined }
    : { ...worker, ...route }
}

function uniqueRoutes(list: Array<{ provider: string; model: string }>): Array<{ provider: string; model: string }> {
  const seen = new Set<string>()
  const out: Array<{ provider: string; model: string }> = []
  for (const route of list) {
    if (!route.provider || !route.model) continue
    const key = `${route.provider}\0${route.model}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(route)
  }
  return out
}

export function recoveryRoutes(config: EngineConfig, worker?: Pick<Worker, 'roles'>, current?: { provider?: string; model?: string }, role?: string): Array<{ provider: string; model: string }> {
  const targetRoles = role ? [role] : (worker?.roles ?? [])
  const workerRoutes = uniqueRoutes(
    (config.workers ?? [])
      .filter(w => w.enabled && (!targetRoles.length || w.roles?.some(r => targetRoles.includes(r))))
      .map(w => ({ provider: w.provider, model: w.model })),
  )
  if (workerRoutes.length > 1) return workerRoutes
  const polling = config.llmPolling?.enabled ? config.llmPolling.models : undefined
  const providerRoutes = uniqueRoutes(
    Object.entries(config.providers ?? {}).flatMap(([provider, profile]) =>
      profile.models
        .filter(model => !polling || polling[model.id] === undefined || polling[model.id].includes(provider))
        .map(model => ({ provider, model: model.id })),
    ),
  )
  return providerRoutes.length ? providerRoutes : workerRoutes
}

/** Keep role, capacity and tools on the same Worker; change only its declared model route. */
export function recoveryWorker(config: EngineConfig, worker: Worker, current: {provider?: string; model?: string}, role?: string): Worker {
  const routes = recoveryRoutes(config, worker, current, role)
  const index = routes.findIndex(route => route.provider === current.provider && route.model === current.model)
  const next = routes.length ? routes[(index + 1) % routes.length] : undefined
  return next ? withRoute(worker, next) : worker
}
