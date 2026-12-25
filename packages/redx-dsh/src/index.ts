/**
 * RedX DSH package: the Cordis plugins and helpers the FGS engine's
 * Node compatibility host (packages/redx-engine/compat/cordis.mjs)
 * mounts through the plugin manager. The standalone DSH runtime composition
 * was retired; this package is the adapter surface of the engine host only.
 *
 * Plugin map:
 * - redx-core      minimal DSH Core (agent, agent-loop, session, llm,
 *                      tools, system-prompt, event bus, plugin loader)
 * - redx-plugins   plugin manager: catalog, manifest, live lifecycle,
 *                      /__redx/plugins API (owns the composition below)
 * - redx-webshell  WebShell channel family tools (capability adapter)
 * - redx-c2        C2 channel family tools (capability adapter)
 * - redx-credentials / attachment / file-references
 *                      host-plane DSH native capability services
 * - web / jobs / terminal / fs-search / spill / tool-timeout /
 *   repeat-reminder / lsp
 *                      session-scoped DSH native capability stacks the
 *                      execution toolchain mounts per Execute agent
 * - redx-domain    shared runtime state + MCP lifecycle
 * - redx-scheduler FGS engine dispatch lifecycle
 * @module redx-dsh
 */

export type {
  Agent, AgentHandle, CordisFiber, ExecutionProfile, Json, LlmService,
  ReasoningPolicy, RuntimeConfig, RuntimeContext, RuntimeSnapshot,
  RuntimeTask, ScopedContext, SessionEvent, TaskLimits, TaskType, TaskUsage, WorkerRoute, WorkerSpec,
} from './types.js'
export { activateAgent, resolveReasoningEffort } from './agent.js'
export type { EngineSchedulerHandle } from './scheduler.js'
export { accumulateUsage, eventProjection } from './audit.js'
export { mountExecutionTools } from './execution-tools.js'
export { PluginManager, PluginError, registerPluginRoutes } from './plugins.js'
export type { PluginManifest, PluginView, UserEntry } from './plugins.js'
export { initState, state, disposeState } from './state.js'
