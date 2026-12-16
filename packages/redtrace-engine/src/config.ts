import { domainAction } from '../../redtrace-dsh/src/tool-domains.ts'
import { FIXED_ROLES, LEGACY_ROLE_ALIASES, MODE_ROLES } from '../../redtrace-dsh/src/roles.ts'
import { createHash, createHmac, createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from 'node:crypto'
import { closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { parse, stringify } from 'yaml'
import { DEFAULT_TACTICS, HttpError, integer, requiredText } from './types.ts'
import type { EngineConfig, Provider, Worker } from './types.ts'

type RawModel = { id: string; context_window?: number; max_tokens?: number; reasoning?: Worker['reasoning']; reasoning_efforts?: Record<string, string | null> | boolean | null; thinking_format?: string; api?: Provider['api']; base_url?: string; compat?: Record<string, unknown> }
type RawProvider = { api: Provider['api']; base_url: string; api_key?: string; api_key_env?: string; models: RawModel[] }
type RawWorker = { roles?: Worker['roles']; name: string; provider: string; model?: string; reasoning?: Worker['reasoning']; enabled?: boolean; bootstrap?: boolean; reason?: boolean; explore?: boolean; max_running?: number; priority?: number; backend?: Worker['backend'] | 'pi' }
export interface RawConfig { providers?: Record<string, RawProvider>; workers: RawWorker[]; tool_settings?: Record<string, { enabled: boolean; roles?: Worker['roles']; workers?: string[]; actions?: Record<string,{enabled:boolean;roles?:Worker['roles']}> }>; runtime?: Record<string, unknown>; tasks?: Record<string, { timeout: number; conclude_timeout: number; max_intents?: number; max_benchmark_tasks?: number; inspection_interval?:number; idle_inspection_interval?:number; tactical_minutes?:number; second_angle_minutes?:number; general_minutes?:number; park_minutes?:number; submission_minutes?:number }>; common_env?: Record<string, string>; llm_polling?: { enabled?: boolean; models?: Record<string, string[]> }; [key: string]: unknown }
const secretPattern = /^\$\{REDTRACE_SECRET:([a-f0-9]{32})\}$/
const sensitiveEnvironment = /(?:^|_)(?:KEY|TOKEN|SECRET|PASSWORD)$/
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')

export function atomicWrite(filename: string, value: string | Buffer) {
  mkdirSync(path.dirname(filename), { recursive: true })
  const tmp = `${filename}.${randomBytes(8).toString('hex')}.tmp`
  try {
    const fd = openSync(tmp, 'wx', 0o600)
    try { writeFileSync(fd, value); fsyncSync(fd) } finally { closeSync(fd) }
    renameSync(tmp, filename)
  } catch (error) { if (existsSync(tmp)) unlinkSync(tmp); throw error }
}
export function decryptSecrets(key: Buffer, encoded: string): Record<string, string> {
  const token = Buffer.from(encoded, 'base64url')
  if (key.length !== 32 || token.length < 73 || token[0] !== 0x80) throw new Error('Invalid secret store')
  const data = token.subarray(0, -32), mac = createHmac('sha256', key.subarray(0, 16)).update(data).digest()
  if (!timingSafeEqual(mac, token.subarray(-32))) throw new Error('Secret store authentication failed')
  const cipher = createDecipheriv('aes-128-cbc', key.subarray(16), token.subarray(9, 25))
  const value = JSON.parse(Buffer.concat([cipher.update(token.subarray(25, -32)), cipher.final()]).toString('utf8'))
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.values(value).some(v => typeof v !== 'string')) throw new Error('Invalid secret store')
  return value
}
export function encryptSecrets(key: Buffer, secrets: Record<string, string>) {
  const header = Buffer.alloc(9); header[0] = 0x80; header.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 1000)), 1)
  const iv = randomBytes(16), cipher = createCipheriv('aes-128-cbc', key.subarray(16), iv)
  const data = Buffer.concat([header, iv, cipher.update(JSON.stringify(secrets)), cipher.final()])
  return Buffer.concat([data, createHmac('sha256', key.subarray(0, 16)).update(data).digest()]).toString('base64url')
}

export class Configuration {
  readonly filename: string
  readonly root: string
  readonly secretRoot: string
  readonly workspaceRoot: string
  private cached?: { signature: string; raw: RawConfig; revision: string; config: EngineConfig }
  private cachedAt = 0
  resolvedSnapshot() {
    const nowMs = performance.now()
    if (this.cached && nowMs - this.cachedAt < 100) return this.cached
    const signature = [this.filename, ...['master.key', 'worker-config.enc'].map(file => path.join(this.secretRoot, file))].map(file => {
      try { const s = statSync(file, { bigint: true }); return `${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}` }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing'; throw error }
    }).join('|')
    if (this.cached?.signature !== signature) {
      const value = this.read(), config = this.resolve(value.raw)
      const sourceRoot=path.resolve(process.env.REDTRACE_SOURCE_ROOT||path.resolve(import.meta.dirname,'../../..'))
      config.runFingerprint = {sourceRoot,configHash:hash(JSON.stringify({raw:value.raw,config}))}
      this.cached = { signature, ...value, config }
    }
    this.cachedAt = nowMs
    return this.cached
  }
  constructor(root: string, filename = path.join(root, '.redtrace/redtrace.yaml')) {
    this.root = path.resolve(root); this.filename = path.resolve(filename)
    this.secretRoot = path.join(path.dirname(this.filename), '.redtrace-secrets')
    this.workspaceRoot = path.join(root, 'workspaces')
  }
  initialize(source?: string) {
    if (existsSync(this.filename)) {
      const { raw, revision } = this.read()
      if (Object.values(raw.providers ?? {}).some(provider => provider.api_key && !secretPattern.test(provider.api_key))
        || Object.entries(raw.common_env ?? {}).some(([name, value]) => sensitiveEnvironment.test(name) && !secretPattern.test(value))) this.commit(revision, () => {})
      return
    }
    if (source && existsSync(source)) {
      const sourceSecrets = path.join(path.dirname(path.resolve(source)), '.redtrace-secrets')
      // Copy keys before publishing a configuration that refers to them.
      for (const file of ['master.key', 'worker-config.enc']) if (existsSync(path.join(sourceSecrets, file))) {
        mkdirSync(this.secretRoot, { recursive: true }); copyFileSync(path.join(sourceSecrets, file), path.join(this.secretRoot, file))
      }
      atomicWrite(this.filename, readFileSync(source))
    } else atomicWrite(this.filename, stringify({ providers: {}, workers: [], runtime: { max_project_workers: 4, max_running_projects: 1 }, tasks: { commander: { timeout: 300, conclude_timeout: 30, max_intents: 4 }, general: { timeout: 900, conclude_timeout: 30 }, soldier: { timeout: 900, conclude_timeout: 30 } } } satisfies RawConfig))
    this.cachedAt = 0
    this.commit(this.read().revision, () => {})
  }
  read(): { raw: RawConfig; revision: string } {
    const content = readFileSync(this.filename)
    let raw: RawConfig
    try { raw = parse(content.toString('utf8')) } catch { throw new HttpError(503, 'Invalid configuration YAML') }
    if (!raw || !Array.isArray(raw.workers)) throw new HttpError(503, 'Configuration workers must be an array')
    const version = typeof raw.role_version === 'number' ? raw.role_version : 0
    if (raw.role_version !== 2 && raw.role_version !== 3 && raw.role_version !== 4) {
      const mapped = Object.fromEntries(['commander','general','soldier'].map(r=>[r,LEGACY_ROLE_ALIASES[r]]))
      for (const worker of raw.workers) {
        const roles = worker.roles ?? MODE_ROLES.benchmark
        worker.roles = [...new Set([...roles, ...roles.flatMap(role => mapped[role] ? [mapped[role] as NonNullable<Worker['roles']>[number]] : [])])]
      }
      for (const setting of Object.values(raw.tool_settings ?? {})) if (setting.workers !== undefined) {
        setting.roles = [...new Set(raw.workers.filter(w => setting.workers!.includes(w.name)).flatMap(w => w.roles ?? []))]
        delete setting.workers
      }
      if (raw.tasks) for (const [old,role] of Object.entries(mapped)) if (!raw.tasks[role] && raw.tasks[old]) raw.tasks[role] = { ...raw.tasks[old] }
    }
    if (version < 4) {
      const roles = (values: string[]) => [...new Set(values.map(role => role === 'commander' ? role : LEGACY_ROLE_ALIASES[role] ?? role))] as NonNullable<Worker['roles']>
      for (const worker of raw.workers) if (worker.roles) worker.roles = roles(worker.roles)
      for (const setting of Object.values(raw.tool_settings ?? {})) {
        if (setting.roles) setting.roles = roles(setting.roles)
        for (const action of Object.values(setting.actions ?? {})) if(action.roles) action.roles=roles(action.roles)
      }
      if (raw.tasks) {
        raw.tasks.general = raw.tasks.planner ?? raw.tasks.general
        raw.tasks.soldier ??= raw.tasks.worker ?? raw.tasks.operator ?? raw.tasks.leader
        delete raw.tasks.planner; delete raw.tasks.worker; delete raw.tasks.operator; delete raw.tasks.leader
      }
      raw.role_version = 4
    }
    if (version < 5) {
      const expand = (list?: string[]) => { if (!list) return list; const r = new Set(list); if (r.has('general')) { r.add('planner'); r.add('main') } if (r.has('soldier')) r.add('worker'); return [...r] as NonNullable<Worker['roles']> }
      for (const worker of raw.workers) if (worker.roles) worker.roles = expand(worker.roles)
      for (const setting of Object.values(raw.tool_settings ?? {})) {
        if (setting.roles) setting.roles = expand(setting.roles)
        for (const action of Object.values(setting.actions ?? {})) if (action.roles) action.roles = expand(action.roles)
      }
      if (raw.tasks) { raw.tasks.main ??= raw.tasks.general; raw.tasks.planner ??= raw.tasks.general; raw.tasks.worker ??= raw.tasks.soldier }
      raw.role_version = 5
    }
    for(const [name,setting] of Object.entries(raw.tool_settings??{})) {
      const mapped=domainAction(name)
      if(!mapped)continue
      const domain=raw.tool_settings![mapped.domain]??={enabled:true}
      ;(domain.actions??={})[mapped.action]={enabled:setting.enabled,...(setting.roles?{roles:setting.roles}:{})}
      delete raw.tool_settings![name]
    }
    return { raw, revision: hash(content) }
  }
  private secrets(): Record<string, string> {
    const data = path.join(this.secretRoot, 'worker-config.enc')
    if (!existsSync(data)) return {}
    return decryptSecrets(Buffer.from(readFileSync(path.join(this.secretRoot, 'master.key'), 'utf8').trim(), 'base64url'), readFileSync(data, 'utf8'))
  }
  resolve(raw: RawConfig): EngineConfig {
    const secrets = this.secrets(), providers: Record<string, Provider> = {}
    const resolve = (value: string | undefined) => {
      const match = value?.match(secretPattern)
      if (!match) return value
      if (!(match[1] in secrets)) throw new HttpError(503, 'Missing configured credential')
      return secrets[match[1]]
    }
    for (const [name, p] of Object.entries(raw.providers ?? {})) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) throw new HttpError(422, 'Invalid provider name')
      if (!['openai-completions', 'openai-responses', 'anthropic-messages'].includes(p.api)) throw new HttpError(422, 'Unsupported provider API')
      const url = new URL(p.base_url)
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new HttpError(422, 'Invalid provider URL')
      if (!Array.isArray(p.models) || !p.models.length) throw new HttpError(422, 'Provider requires models')
      providers[name] = { api: p.api, baseUrl: p.base_url, apiKey: resolve(p.api_key), apiKeyEnv: p.api_key_env,
        models: p.models.map(m => {
          if (m.api && !['openai-completions', 'openai-responses', 'anthropic-messages'].includes(m.api)) throw new HttpError(422, 'Unsupported model API override')
          if (m.base_url) { const u = new URL(m.base_url); if (!['http:', 'https:'].includes(u.protocol)) throw new HttpError(422, 'Invalid model base URL') }
          return { id: requiredText(m.id, 'model id'), ...(m.context_window !== undefined ? { contextWindow: integer(m.context_window, 'context_window', 1) } : {}), ...(m.max_tokens !== undefined ? { maxTokens: integer(m.max_tokens, 'max_tokens', 1) } : {}), reasoning: m.reasoning ?? 'auto_max', reasoningEfforts: m.reasoning_efforts, thinkingFormat: m.thinking_format ?? 'auto', ...(m.api ? { api: m.api } : {}), ...(m.base_url ? { baseUrl: m.base_url } : {}), ...(m.compat ? { compat: m.compat } : {}) }
        }) }
    }
    const llmPolling = { enabled: raw.llm_polling?.enabled ?? true, models: raw.llm_polling?.models ?? {} }
    if (typeof llmPolling.enabled !== 'boolean' || typeof llmPolling.models !== 'object' || Array.isArray(llmPolling.models)) throw new HttpError(422, 'Invalid LLM polling configuration')
    for (const [model, names] of Object.entries(llmPolling.models)) {
      if (!Array.isArray(names) || new Set(names).size !== names.length || names.some(name => typeof name !== 'string' || !Object.hasOwn(providers, name) || !providers[name].models.some(m => m.id === model))) throw new HttpError(422, 'LLM polling references duplicate or missing providers/models')
    }
    const workers = raw.workers.map(w => {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(w.name)) throw new HttpError(422, 'Invalid worker name')
      if (w.provider !== 'mock' && !providers[w.provider]?.models.some(m => m.id === w.model)) throw new HttpError(422, 'Worker references missing provider or model')
      if (w.backend && !['pi', 'dsh', 'mock'].includes(w.backend)) throw new HttpError(422, 'Invalid backend')
      if (w.roles !== undefined && (!Array.isArray(w.roles) || new Set(w.roles).size !== w.roles.length || w.roles.some(role => !FIXED_ROLES.includes(role)))) throw new HttpError(422, 'Invalid Legion roles')
      const reasoning = w.reasoning ?? providers[w.provider]?.models.find(m => m.id === w.model)?.reasoning
      if (reasoning !== undefined && !['auto_max', 'max', 'xhigh', 'high', 'medium', 'low', 'minimal', 'off'].includes(reasoning)) throw new HttpError(422, 'Invalid reasoning policy')
      return { roles: [...(w.roles ?? FIXED_ROLES)], name: w.name, provider: w.provider, model: w.model ?? 'mock', ...(reasoning === undefined ? {} : { reasoning }), enabled: w.enabled ?? true,
        priority: integer(w.priority ?? 0, 'priority', -2147483648), maxRunning: integer(w.max_running ?? 1, 'max_running', 1), backend: w.provider === 'mock' ? 'mock' as const : 'dsh' as const }
    })
    if (new Set(workers.map(w => w.name)).size !== workers.length) throw new HttpError(422, 'Worker names must be unique')
    if (raw.runtime?.convergence_gated_scheduling !== undefined && typeof raw.runtime.convergence_gated_scheduling !== 'boolean') throw new HttpError(422, 'convergence_gated_scheduling must be a boolean')
    return { workers, providers, llmPolling, commanderInspection:{active:integer(raw.tasks?.commander?.inspection_interval??60,'inspection_interval',1),idle:integer(raw.tasks?.commander?.idle_inspection_interval??90,'idle_inspection_interval',1)}, tactics:{tactical:integer(raw.tasks?.commander?.tactical_minutes??DEFAULT_TACTICS.tactical,'tactical_minutes',1),secondAngle:integer(raw.tasks?.commander?.second_angle_minutes??DEFAULT_TACTICS.secondAngle,'second_angle_minutes',1),general:integer(raw.tasks?.commander?.general_minutes??DEFAULT_TACTICS.general,'general_minutes',1),park:integer(raw.tasks?.commander?.park_minutes??DEFAULT_TACTICS.park,'park_minutes',1),submission:integer(raw.tasks?.commander?.submission_minutes??DEFAULT_TACTICS.submission,'submission_minutes',1)}, taskLimits: Object.fromEntries(FIXED_ROLES.map(role=>[role,{timeout:integer(raw.tasks?.[role]?.timeout??(['commander','planner','main'].includes(role)?300:900),role+' timeout',1),concludeTimeout:integer(raw.tasks?.[role]?.conclude_timeout??30,role+' conclude timeout',1)}])), commonEnv: Object.fromEntries(Object.entries(raw.common_env ?? {}).map(([name, value]) => { if (!/^[A-Z][A-Z0-9_]*$/.test(name) || typeof value !== 'string') throw new HttpError(422, 'Invalid common environment'); return [name, resolve(value)!] })), maxProjectWorkers: integer(raw.runtime?.max_project_workers ?? 4, 'max_project_workers', 1), maxRunningProjects: integer(raw.runtime?.max_running_projects ?? 1, 'max_running_projects', 1),
      maxBenchmarkTasks: raw.tasks?.commander?.max_benchmark_tasks === undefined ? null : integer(raw.tasks.commander.max_benchmark_tasks, 'max_benchmark_tasks', 1),
      maxSteps: raw.tasks?.commander?.max_intents === undefined ? null : integer(raw.tasks.commander.max_intents, 'max_intents', 1), decideTimeout: integer(raw.tasks?.commander?.timeout ?? 300, 'commander timeout', 1), executeTimeout: integer(raw.tasks?.soldier?.timeout ?? 900, 'execute timeout', 1), concludeTimeout: integer(raw.tasks?.soldier?.conclude_timeout ?? 30, 'conclude timeout', 1),
      bootstrapTimeout: integer(raw.tasks?.soldier?.timeout ?? 900, 'bootstrap timeout', 1), bootstrapConcludeTimeout: integer(raw.tasks?.soldier?.conclude_timeout ?? 30, 'bootstrap conclude timeout', 1), ...(raw.runtime?.convergence_gated_scheduling ? { convergenceGatedScheduling: true } : {}), workspaceRoot: this.workspaceRoot }
  }
  snapshot() {
    const { raw, revision } = this.read(), config = this.resolve(raw)
    return { revision, engine: config.workers.every(w => w.backend === 'mock') ? 'mock' : 'dsh', execution: 'local',
      role_groups: MODE_ROLES,
      runtime: { max_project_workers: config.maxProjectWorkers, max_running_projects: config.maxRunningProjects },
      llm_polling: config.llmPolling,
      tasks: Object.fromEntries(Object.entries(config.taskLimits!).map(([role,limits])=>[role,{timeout:limits.timeout,conclude_timeout:limits.concludeTimeout,...(role==='commander'?{inspection_interval:config.commanderInspection!.active,idle_inspection_interval:config.commanderInspection!.idle,tactical_minutes:config.tactics!.tactical,second_angle_minutes:config.tactics!.secondAngle,general_minutes:config.tactics!.general,park_minutes:config.tactics!.park,submission_minutes:config.tactics!.submission,...(config.maxSteps!==null?{max_intents:config.maxSteps}:{}),...(config.maxBenchmarkTasks!=null?{max_benchmark_tasks:config.maxBenchmarkTasks}:{})}:{})}])), common_env: Object.entries(config.commonEnv ?? {}).map(([name, value]) => ({ name, value })),
      providers: Object.entries(raw.providers ?? {}).map(([name, p]) => ({ name, api: p.api, base_url: p.base_url, api_key_configured: !!p.api_key, api_key_env: p.api_key_env ?? null,
        models: p.models.map(m => ({ ...m, reasoning: m.reasoning ?? 'auto_max', reasoning_efforts: m.reasoning_efforts ?? null, thinking_format: m.thinking_format ?? 'auto' })), referenced: config.workers.some(w => w.provider === name) })),
      workers: config.workers.map(w => ({ ...(w.roles ? { roles: w.roles } : {}), name: w.name, type: w.provider === 'mock' ? 'mock' : 'dsh', provider: w.provider, model: w.model, ...(w.reasoning ? { reasoning: w.reasoning } : {}), enabled: w.enabled,
        task_types: w.roles ?? [], priority: w.priority, max_running: w.maxRunning, editable: w.provider !== 'mock' })) }
  }
  commit(expected: string, mutate: (raw: RawConfig) => void) {
    const { raw, revision } = this.read()
    if (!expected || revision !== expected) throw new HttpError(409, 'worker configuration changed; reload before saving')
    mutate(raw); this.resolve(raw)
    const secrets = this.secrets()
    for (const p of Object.values(raw.providers ?? {})) if (p.api_key && !secretPattern.test(p.api_key)) {
      const id = randomBytes(16).toString('hex'); secrets[id] = p.api_key; p.api_key = '${REDTRACE_SECRET:' + id + '}'
    }
    for (const [name, value] of Object.entries(raw.common_env ?? {})) if (sensitiveEnvironment.test(name) && !secretPattern.test(value)) {
      const id = randomBytes(16).toString('hex'); secrets[id] = value; raw.common_env![name] = '${REDTRACE_SECRET:' + id + '}'
    }
    const keyFile = path.join(this.secretRoot, 'master.key')
    if (!existsSync(keyFile)) atomicWrite(keyFile, randomBytes(32).toString('base64url'))
    atomicWrite(path.join(this.secretRoot, 'worker-config.enc'), encryptSecrets(Buffer.from(readFileSync(keyFile, 'utf8'), 'base64url'), secrets))
    // Single engine writer; revision is checked again immediately before the atomic swap.
    if (this.read().revision !== revision) throw new HttpError(409, 'Configuration changed during save')
    atomicWrite(this.filename, stringify(raw)); this.cachedAt = 0; return this.snapshot()
  }
}
