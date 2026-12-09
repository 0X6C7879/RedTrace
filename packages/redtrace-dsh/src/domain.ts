/**
 * RedTrace Domain plugin: owns the shared runtime state and mounts MCP clients.
 * @module redtrace-domain
 */

import type { Json, RuntimeContext } from './types.js'
import { load } from './loader.js'
import { initState, disposeState } from './state.js'

export const name = 'redtrace-domain'

const MCP_CLIENT = 'vendor/deepseek-harness/packages/mcp/mcp-client/lib/index.js'

/** Order-insensitive config signature so boot-time env configs and refreshed
 * snapshot configs compare equal however the JSON was serialized. */
export function mcpSignature(configs: Array<Record<string, Json>>): string {
  const canonical = (value: Json): Json => {
    if (Array.isArray(value)) return value.map(canonical)
    if (value !== null && typeof value === 'object') {
      return Object.fromEntries(
        Object.entries(value as Record<string, Json>)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, item]) => [key, canonical(item)]),
      )
    }
    return value
  }
  return JSON.stringify(canonical(configs))
}

const commonEnvOriginals = new WeakMap<NodeJS.ProcessEnv, Map<string, string | undefined>>()

/** Forward worker-facing common_env into worker shells. Values land in the
 * runtime's environment and their names in the DSH_FORWARD_ENV allowlist,
 * because the subprocess credential scrub drops credential-shaped ambient
 * names (…TOKEN/KEY/…) from children unless explicitly allowlisted there. */
export function applyCommonEnv(
  commonEnv: Record<string, string> | undefined,
  env: NodeJS.ProcessEnv = process.env,
): void {
  let originals = commonEnvOriginals.get(env)
  if (!originals) { originals = new Map(); commonEnvOriginals.set(env, originals) }
  const previous = (env.DSH_FORWARD_ENV ?? '').split(',').filter(name => name !== '')
  const entries = Object.entries(commonEnv ?? {})
  const names = new Set(entries.map(([name]) => name))
  for (const name of previous) {
    if (!names.has(name)) {
      const original = originals.get(name)
      if (original === undefined) delete env[name]
      else env[name] = original
      originals.delete(name)
    }
  }
  for (const [name, value] of entries) {
    if (!originals.has(name)) originals.set(name, env[name])
    env[name] = value
  }
  env.DSH_FORWARD_ENV = [...names].sort().join(',')
}

export async function apply(ctx: RuntimeContext, config: { mcpConfigs?: Record<string, Json>[] } = {}): Promise<void> {
  const shared = initState()
  // The vendor retired the exported connectionStatusOf; its status cell now
  // reaches managers only through the McpClientHost service, whose mount()
  // returns the same cell plus the instance's disposer.
  const { McpClientHost } = await load(MCP_CLIENT)
  const host = new McpClientHost(ctx)
  let instances: Array<{ status: { current(): { state: string; toolCount?: number; lastError?: string } | undefined }; dispose: () => Promise<unknown> }> = []
  let serverNames = (config.mcpConfigs ?? []).map(mcp => String(mcp.serverName))
  shared.mcpStatuses = () => instances.map((instance, index) => ({ name: serverNames[index], ...(instance.status.current() ?? { state: 'connecting' }) }))
  const mountServer = async (mcp: Record<string, Json>) => {
    const instance = host.mount(host.validate(mcp, [String(mcp.serverName)]))
    instances.push({ status: await instance.ready, dispose: instance.dispose })
  }
  for (const mcp of config.mcpConfigs ?? []) await mountServer(mcp as Record<string, Json>)
  shared.mcpSignature = mcpSignature((config.mcpConfigs ?? []) as Array<Record<string, Json>>)
  // Owned here because the instances mount on this plugin's context; the
  shared.remountMcp = async (configs) => {
    for (const instance of instances.splice(0)) {
      await instance.dispose().catch(error => { ctx.logger?.warn(error) })
    }
    serverNames = []
    for (const mcp of configs) {
      try {
        await mountServer(mcp)
        serverNames.push(String(mcp.serverName))
      } catch (error) {
        // A broken MCP config must not take down the scheduler tick; the
        // domain keeps running with the remaining mounts.
        ctx.logger?.warn(`redtrace runtime: MCP ${String(mcp.serverName)} remount failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    shared.mcpSignature = mcpSignature(configs)
  }
  ctx.effect(() => () => {
    disposeState()
  }, 'redtrace domain state')
}
