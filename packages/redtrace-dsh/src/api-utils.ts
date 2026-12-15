/**
 * Shared plumbing for RedTrace worker-facing tools: the live-task lookup,
 * the engine HTTP helpers, and the ToolRuntime registration shape. The tools
 * themselves live in their provider plugins (redtrace-webshell,
 * redtrace-c2); this module carries the common vocabulary.
 * @module redtrace-api-utils
 */

import { domainTools } from './tool-domains.js'
import { load } from './loader.js'
import type { Json, RuntimeTask, TaskType } from './types.js'
import { state } from './state.js'

export interface ToolExecution {
  readonly signal?: AbortSignal
  readonly agent?: { readonly id: string }
  concludeTurn?(): void
}

export interface ToolDefinition {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, Json>
  readonly timeoutMs?: number
  readonly isConcurrencySafe?: (args: unknown) => boolean
  readonly output: {
    readonly schema: Record<string, Json>
    readonly render: (args: unknown, value: Json) => Array<{ type: 'text'; text: string }>
  }
  readonly execute: (args: Record<string, Json>, execution: ToolExecution) => Promise<Json>
}

export interface ToolContext {
  readonly tools: { register(definition: ToolDefinition & { redtrace: true }): void }
  [key: string]: unknown
}

export const text = { type: 'string' } as const

export function register(ctx: ToolContext, definition: Omit<ToolDefinition, 'output'>): void {
  const { isConcurrencySafe, timeoutMs, ...rest } = definition
  ctx.tools.register({
    ...rest,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(isConcurrencySafe ? { isConcurrencySafe } : {}),
    redtrace: true,
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
  })
}

/** Resolve the Host-owned live task for this Agent. */
export function taskFor(execution: ToolExecution, expected: TaskType | TaskType[]): RuntimeTask {
  const allowed = Array.isArray(expected) ? expected : [expected]
  const live = execution.agent === undefined
    ? undefined
    : state()?.tasks.get(String(execution.agent.id))
  if (live === undefined) throw new Error('RedTrace tool execution has no live task')
  if (!allowed.includes(live.type)) throw new Error(`${expected} tools are not available to ${live.type}`)
  return live
}

const API_TIMEOUT_MS = 60_000

function apiSignal(signal?: AbortSignal): AbortSignal {
  return signal ? AbortSignal.any([signal, AbortSignal.timeout(API_TIMEOUT_MS)]) : AbortSignal.timeout(API_TIMEOUT_MS)
}

async function parseApiResponse(response: Response): Promise<Json> {
  const raw = await response.text()
  let payload: Json | undefined
  if (raw.length > 0) {
    try { payload = JSON.parse(raw) as Json } catch { /* non-JSON body */ }
  }
  if (!response.ok) {
    const detail = payload !== undefined ? JSON.stringify(payload) : (raw.trim() || response.statusText || 'empty response')
    throw new Error(`RedTrace API ${response.status}: ${detail}`)
  }
  if (payload === undefined) {
    throw new Error(`RedTrace API ${response.status}: ${raw.trim() || 'empty response'}`)
  }
  return payload
}

export async function request(
  server: string,
  path: string,
  body: Record<string, Json>,
  signal?: AbortSignal,
): Promise<Json> {
  const response = await fetch(`${server}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: apiSignal(signal),
  })
  return parseApiResponse(response)
}

/** Read from the engine API with the RedTrace worker identity headers. */
export async function query(
  task: RuntimeTask,
  pathname: string,
  signal?: AbortSignal,
): Promise<Json> {
  const response = await fetch(`${serverOf(task)}${pathname}`, {
    headers: {
      'X-RedTrace-Worker': task.worker,
      'X-RedTrace-Task': task.type,
      ...(task.intentId === undefined ? {} : { 'X-RedTrace-Intent': task.intentId }),
    },
    signal: apiSignal(signal),
  })
  return parseApiResponse(response)
}

export function serverOf(task: RuntimeTask): string {
  if (task.server === undefined) throw new Error('RedTrace task is missing its Engine server')
  return task.server
}

export function registerDomain(ctx:ToolContext, definitions:Omit<ToolDefinition,'output'>[], enabled?:(name:string)=>boolean) {
  const actions=definitions.map(definition=>({...definition,async execute(args:Record<string,Json>,execution:ToolExecution){
    const {validateJsonSchemaValue}=await load('vendor/deepseek-harness/packages/core/tools/lib/index.js')
    const errors=validateJsonSchemaValue({...definition.parameters,additionalProperties:false},args,'arguments')
    if(errors.length)throw new Error(errors.join('; '))
    return definition.execute(args,execution)
  }}))
  for(const tool of domainTools(actions,enabled))register(ctx,tool)
}
