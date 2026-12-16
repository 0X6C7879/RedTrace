import { Configuration } from '../src/config.ts'
import { providerProfiles, modelRouteName, RETRYABLE_MODEL_FAILURE_CODES } from '../src/models.ts'
import { mount } from '../../redtrace-dsh/lib/loader.js'

export const name = 'redtrace-llm-pi-ai'
export const inject = ['llm']

/** One immutable credential generation, scoped to the native model adapter. */
export async function apply(ctx, config) {
  let keys = {}
  if (config.credentialSource) {
    const { root, filename, revision } = config.credentialSource
    const configuration = new Configuration(root, filename), saved = configuration.read()
    if (saved.revision !== revision) throw new Error('Model configuration changed before adapter activation')
    keys = providerProfiles(configuration.resolve(saved.raw)).env
  }
  const inherited = ctx.get('launchEnvironment')
  const scoped = ctx.isolate('launchEnvironment').isolate('credentials')
  const get = name => Object.hasOwn(keys, name) ? { value: keys[name], source: 'process' } : inherited?.get(name)
  scoped.provide('launchEnvironment', { get, getFrom: (name, sources) => sources.includes('process') && Object.hasOwn(keys, name)
    ? get(name) : inherited?.getFrom(name, sources) })
  // Generated model keys remain read-only, never copied into a plaintext store or process.env.
  await mount(scoped, 'vendor/deepseek-harness/packages/credentials/credentials-local/lib/index.js', { watch: false })
  // TODO(prompt-cache): Wire-level prompt-cache directives (`cache_control: { type: 'ephemeral' }`
  // breakpoints and `anthropic-beta` prompt-caching headers) belong in the upstream `llm-pi-ai` /
  // DSH provider adapter backend, not fabricated in `compat/llm.mjs`. This repository aligns prompt
  // prefix stability (system + tools + static context before volatile tail frames) and surfaces
  // `cacheRead` hit-rate telemetry.
  await mount(scoped, 'vendor/deepseek-harness/packages/llm/llm-pi-ai/lib/index.js', { providers: config.providers ?? {} })
  installModelPolling(ctx, config.providers ?? {}, config.polling)
}

// pi-ai can emit usage before a failed finish; only content commits an attempt.
function canFailover(reason, signal) {
  if (signal?.aborted || reason.kind !== 'error') return false
  const failure = reason.failure
  if (['INVALID_REQUEST', 'CONTEXT_WINDOW_EXCEEDED', 'ABORTED'].includes(failure.code)) return false
  const status = failure.status ?? Number(failure.message.match(/\b([45]\d{2})\b/)?.[1])
  if (status) return [401, 402, 403, 404, 408, 429].includes(status) || status >= 500
  return ['AUTH', 'QUOTA', 'ACCOUNT_QUOTA', 'ACCOUNT_SIGN_IN_REQUIRED', 'ACCOUNT_TOKEN_INVALID', 'QUOTA_EXCEEDED', 'MISSING_CREDENTIAL', 'INVALID_CREDENTIAL'].includes(failure.code)
    || RETRYABLE_MODEL_FAILURE_CODES.includes(failure.code)
}

const addUsage = (left = {}, right = {}) => Object.fromEntries(
  [...new Set([...Object.keys(left), ...Object.keys(right)])].map(key => [key, (left[key] ?? 0) + (right[key] ?? 0)]),
)

/** Same exact model ID shares one round-robin cursor across Workers. */
export function installModelPolling(ctx, providers, polling = {}) {
  const unsafeFailures = new WeakSet()
  ctx.on('agent/request-error', ({ failure }, next) => {
    if (unsafeFailures.has(failure)) throw Object.assign(new Error('Partial model response cannot be safely replayed: '+failure.message, {cause:failure}), {code:'PARTIAL_RESPONSE',failure})
    return next()
  }, {prepend:true})
  async function* observe(stream) {
    let emitted=false
    for await (const chunk of stream) {
      if(chunk.type==='finish'&&emitted&&chunk.reason.kind==='error')unsafeFailures.add(chunk.reason.failure)
      else if(!['usage','finish'].includes(chunk.type))emitted=true
      yield chunk
    }
  }
  const STICKY_LIMIT = 512
  const cooldownMs = polling.cooldownMs ?? 30_000
  const groups = new Map(), cursors = new Map(), sticky = new Map(), cooldowns = new Map(), routed = new WeakSet()
  const rememberSticky = (key, provider) => {
    sticky.delete(key)
    if (sticky.size >= STICKY_LIMIT) sticky.delete(sticky.keys().next().value)
    sticky.set(key, provider)
  }
  const isCooling = (provider, model, now) => {
    const key = `${provider}\0${model}`, until = cooldowns.get(key)
    if (until === undefined) return false
    if (until <= now) { cooldowns.delete(key); return false }
    return true
  }
  for (const [provider, profile] of Object.entries(providers)) {
    for (const model of profile.models ?? []) {
      const members = groups.get(model.id) ?? []
      if (!members.includes(provider)) members.push(provider)
      groups.set(model.id, members)
    }
  }
  for (const [model, names] of Object.entries(polling.models ?? {})) groups.set(model, names.filter(name => groups.get(model)?.includes(name)))
  ctx.on('llm/stream', async function* (options, next) {
    const members = groups.get(options.model)
    if (polling.enabled === false || routed.has(options) || !members?.includes(options.provider) || members.length < 2) { yield* observe(next()); return }
    if (options.signal?.aborted) {
      yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'LLM polling aborted by caller' } } }
      return
    }
    const stickyKey = options.sessionId ? `${String(options.sessionId)}\0${options.model}` : undefined
    const pinned = stickyKey ? sticky.get(stickyKey) : undefined
    let start
    if (pinned !== undefined && members.includes(pinned)) {
      start = members.indexOf(pinned)
      rememberSticky(stickyKey, pinned)
    } else {
      start = cursors.get(options.model) ?? (Object.hasOwn(polling.models ?? {}, options.model) ? 0 : members.indexOf(options.provider))
      cursors.set(options.model, (start + 1) % members.length)
      if (stickyKey) rememberSticky(stickyKey, members[start])
    }
    const now = Date.now(), healthy = [], cooling = []
    for (let i = 0; i < members.length; i++) {
      const candidate = members[(start + i) % members.length]
      ;(isCooling(candidate, options.model, now) ? cooling : healthy).push(candidate)
    }
    const candidates = [...healthy, ...cooling]
    const session = options.sessionId ? ctx.get('sessions')?.get(options.sessionId) : undefined
    let spent = {}, retryableFailure
    for (let attempt = 0; attempt < candidates.length; attempt++) {
      if (options.signal?.aborted) {
        yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'LLM polling aborted by caller' } } }
        return
      }
      const provider = candidates[attempt]
      const changed = provider !== options.provider
      // A response from another endpoint must not replay opaque state attributed to the Worker's endpoint.
      const request = changed ? { ...options, provider, messages: options.messages.map(message =>
        message.role === 'assistant' && message.source?.replayState !== undefined
          ? { ...message, source: { ...message.source, replayState: undefined } } : message) } : options
      if (changed) routed.add(request)
      session?.append('llm/polling', { requestedProvider: options.provider, provider, model: options.model, attempt: attempt + 1 })
      let emitted = false, usage
      for await (const chunk of observe(changed ? ctx.get('llm').stream(request) : next())) {
        if (chunk.type === 'usage') { usage = chunk.usage; continue }
        if (chunk.type === 'finish') {
          if (chunk.reason.kind === 'error') {
            session?.append('llm/polling-failed', { provider, model: options.model, code: chunk.reason.failure.code, failure: chunk.reason.failure, usage })
            if (!emitted && RETRYABLE_MODEL_FAILURE_CODES.includes(chunk.reason.failure.code)) retryableFailure = chunk.reason
            if (!emitted && canFailover(chunk.reason, options.signal)) {
              if (cooldownMs > 0) cooldowns.set(`${provider}\0${options.model}`, Date.now() + cooldownMs)
              if (attempt + 1 < candidates.length) {
                spent = addUsage(spent, usage)
                const code = chunk.reason.failure.code
                ctx.logger.warn('LLM polling: %s/%s failed (%s); trying next provider', provider, options.model, code)
                break
              }
            }
          } else if (chunk.reason.kind !== 'aborted') {
            cooldowns.delete(`${provider}\0${options.model}`)
            if (stickyKey) rememberSticky(stickyKey, provider)
          }
          if (usage || Object.keys(spent).length) yield { type: 'usage', usage: addUsage(spent, usage) }
          yield !emitted && chunk.reason.kind === 'error' && retryableFailure ? { ...chunk, reason: retryableFailure, replayState: undefined } : changed ? { ...chunk, replayState: undefined } : chunk
          return
        }
        emitted = true
        yield chunk
      }
    }
  })
}

export async function probeModel(ctx, configuration, config, worker, signal) {
  let llm
  const saved = configuration.read()
  const route = modelRouteName(config, worker.provider, worker.model)
  const profiles = providerProfiles(config)
  const fiber = ctx.isolate('llm').isolate('piAiProviders').plugin(async scoped => {
    await mount(scoped, 'vendor/deepseek-harness/packages/llm/llm/lib/index.js')
    await scoped.plugin({ name, inject, apply }, {
      // Connection tests must exercise the selected endpoint, never a healthy sibling.
      providers: { [route]: profiles.providers[route] },
      credentialSource: { root: configuration.root, filename: configuration.filename, revision: saved.revision },
    }).await()
    llm = scoped.get('llm')
  })
  try {
    await fiber.await()
    let finished = false
    for await (const chunk of llm.stream({ provider: route, model: worker.model,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Reply with OK.' }] }], maxTokens: 64, signal })) {
      if (chunk.type === 'finish') {
        if (!['stop', 'length'].includes(chunk.reason.kind)) throw new Error(chunk.reason.failure?.message ?? `Provider probe ended: ${chunk.reason.kind}`)
        finished = true
      }
    }
    if (!finished) throw new Error('Provider stream ended without completion')
  } finally { await fiber.dispose() }
}

export async function discoverModels(ctx, request, signal) {
  let llm, settingsNs
  const fiber = ctx.isolate('llm').isolate('piAiProviders').plugin(async scoped => {
    await mount(scoped, 'vendor/deepseek-harness/packages/llm/llm/lib/index.js')
    await mount(scoped, 'vendor/deepseek-harness/packages/llm/llm-pi-ai/lib/index.js', { providers: {} })
    llm = scoped.get('llm')
    // llm-pi-ai registers discovery under its Loader entry id, falling back to its package namespace.
    settingsNs = scoped.fiber.entry?.options.id ?? 'llm-pi-ai'
  })
  try {
    await fiber.await()
    return await llm.discoverModels(settingsNs, request, signal)
  } finally { await fiber.dispose() }
}

export async function admitToolImages(attachments, result) {
  const images = result.content.filter(block => block.type === 'image' && typeof block.data === 'string')
  if (!images.length) return result
  if (!attachments) throw new Error('DSH attachment service is unavailable')
  const refs = await attachments.saveImages(images.map(image => ({ data: Buffer.from(image.data, 'base64'), mediaType: image.mimeType })))
  let next = 0
  return { ...result, content: result.content.map(block => images.includes(block) ? { type: 'image', attachment: refs[next++] } : block) }
}
