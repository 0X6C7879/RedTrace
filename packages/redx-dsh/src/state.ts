import type { Json, RuntimeSnapshot, RuntimeTask, TaskType } from './types.js'
import { MODE_ROLES } from './roles.js'

/**
 * State shared by the RedX Cordis plugins of the one long-lived runtime:
 * the latest hot-reloaded snapshot and the live task index
 * (session id -> task) used by the contract and resource tools.
 * One runtime runs per process; the domain plugin owns the
 * lifecycle and resets the slot on dispose.
 */
export class RedXState {
  readonly tasks = new Map<string, RuntimeTask>()
  /** Task presets cleared for dispatch; the plugin manager toggles members live. */
  readonly presets = new Set<TaskType>(MODE_ROLES.benchmark)
  snapshot?: RuntimeSnapshot
  /** Signature of the currently mounted MCP configs; the domain plugin owns
   * the fibers and swaps them when a refreshed snapshot carries new configs. */
  mcpSignature = ''
  mcpStatuses?: () => Array<{ name: string; state: string; toolCount?: number; lastError?: string }>
  remountMcp?: (configs: Array<Record<string, Json>>) => Promise<void>
}

let current: RedXState | undefined

export function initState(): RedXState {
  current = new RedXState()
  return current
}

export function state(): RedXState | undefined {
  return current
}

export function disposeState(): void {
  current = undefined
}
