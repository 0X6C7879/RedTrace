import { domainTools, originalTool, rewriteToolNames } from '../../redtrace-dsh/lib/tool-domains.js'
import { toolAllowed } from '../src/console-api.ts'
import { executorRole, executionRole, coordinatorRole, isReportStep } from '../../redtrace-dsh/lib/roles.js'
import { runtimeCatalog, mountToolSettings, mountMcpRoleTools, platformToolEnabled, mountSystemLogs } from './console.mjs'
import { inspectToolCatalog } from './tool-catalog.mjs'
import { mountLegionContext } from './legion-context.mjs'
import { Type } from 'typebox'
import { body, queryNumber } from '../src/http.ts'
import { mountGlobalChat } from './chat.mjs'
import { attachLegionMailbox, runCommander, createCommanderController, readCommanderLog } from './legion.mjs'
import path from 'node:path'
import { mkdir, realpath } from 'node:fs/promises'
import { watch, realpathSync } from 'node:fs'
import { createEngine } from '../src/index.ts'
import { createPlanGuard } from '../src/plan-guard.ts'
import { taskTodoOwner, taskTodoPlanner } from '../src/legion-todos.ts'
import { legionTools } from '../src/legion-tools.ts'
import { taskPlanningContext, efficiencyToolAvailable, graphTools, activityPrompt, activityLimits, graphUpdate, livePlan, launchContext, reportContext, runMock, PROMPT_CONTEXT_ORDERS } from '../src/runner.ts'
import { verbTools, verbToolAvailable, resourceTools, projectRemotePrerequisites, remoteToolPrereqSatisfied } from '../src/capability-verbs.ts'
import { PluginManager, registerPluginRoutes } from '../../redtrace-dsh/lib/plugins.js'
import { load, mount, repoRoot } from '../../redtrace-dsh/lib/loader.js'
import { mountExecutionTools } from '../../redtrace-dsh/lib/execution-tools.js'
import { activateAgent, resolveReasoningEffort } from '../../redtrace-dsh/lib/agent.js'
import { state } from '../../redtrace-dsh/lib/state.js'
import { apply as applyDomain, applyCommonEnv, mcpSignature } from '../../redtrace-dsh/lib/domain.js'
import { recordRunEvent } from './run-audit.mjs'
import { providerProfiles, modelRouteName } from '../src/models.ts'
import { normalizeFailureCode } from '../src/model-recovery.ts'
import { probeModel, discoverModels, admitToolImages } from './llm.mjs'

export const name = 'redtrace-node'
export const inject = ['webServer']

export function executionEvidenceReadGuard(directory, cwd, ...extraRoots) {
  return exec => {
    if (exec.name !== 'read') return undefined
    try {
      const file = realpathSync(path.resolve(cwd, exec.arguments.file_path))
      for (const candidate of [directory, cwd, ...extraRoots]) {
        if (!candidate) continue
        let root
        try { root = realpathSync(candidate) } catch { continue }
        const relative = path.relative(root, file)
        if (relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative)) continue
        if (relative.split(path.sep).some(part => /^(?:\.env(?:\..*)?|\.redtrace-secrets|\.redtrace|\.ssh|\.aws|\.credentials|secrets?)$/i.test(part))) continue
        return undefined
      }
    } catch { /* Missing files and symlink escapes are denied. */ }
    return 'Read only this Project’s evidence/outputs or own Spill; private credentials and foreign Projects are denied'
  }
}

export { providerProfiles, modelRouteName } from '../src/models.ts'

const stableJson = value => JSON.stringify(value, (_key, entry) => entry && typeof entry === 'object' && !Array.isArray(entry)
  ? Object.fromEntries(Object.entries(entry).sort(([a], [b]) => a.localeCompare(b)))
  : entry)

export function mountActivityPrompt(scoped, store, run, step) {
  scoped.systemPrompt.section({ name: 'redtrace:fgs', order: 0, text: () => activityPrompt(step, store.project(run.projectId).mode, !!step && taskTodoOwner(step,store)) })
}

const noticePrefix = '[RedTrace FGS] '
const pendingGraphNotice = agent => {
  for (const message of agent.inbox.nextStep) {
    if (message.source?.redtraceGraphUpdate) return { message, update: message.source.redtraceGraphUpdate }
    const text = message.content?.[0]?.text
    if (!text?.startsWith(noticePrefix)) continue
    try { return { message, update: JSON.parse(text.split('\n')[0].slice(noticePrefix.length)) } } catch { /* Ignore unrelated or legacy messages. */ }
  }
}

export function queueGraphNotice(agent, update, message) {
  const pending = pendingGraphNotice(agent)
  if (update.stopped) { if (pending) agent.inbox.remove(pending.message.id); return false }
  if (!update.relevant) return false
  let combined = update
  if (pending) {
    const old = pending.update, nodeIds = [...new Set([...old.nodeIds, ...update.nodeIds])]
    const counts = { ...old.counts }
    for (const [type, count] of Object.entries(update.counts)) counts[type] = (counts[type] ?? 0) + count
    combined = { ...update, after: Math.min(old.after, update.after), cursor: Math.max(old.cursor, update.cursor), counts,
      evidenceSeq: Math.max(old.evidenceSeq, update.evidenceSeq), hintSeq: Math.max(old.hintSeq ?? 0, update.hintSeq ?? 0), criticalSeq: Math.max(old.criticalSeq, update.criticalSeq),
      nodeIds: nodeIds.slice(0, 16), omitted: old.omitted || update.omitted || nodeIds.length > 16, wake: old.wake || update.wake }
  }
  const instruction = combined.planChanged
    ? `当前 Step planVersion=${combined.planVersion}，boundStepVersion=${combined.boundStepVersion}。读取最新契约后在安全边界 sync_step；旧调用树不能继续执行。`
    : 'FGS 出现新的状态变化，请检查未处理的增量。'
  const next = message(instruction, { redtraceGraphUpdate: combined })
  if (pending && combined.wake && agent.status === 'idle') {
    if (!agent.inbox.remove(pending.message.id)) return queueGraphNotice(agent, update, message)
  }
  else if (pending) {
    if (agent.inbox.replace(pending.message.id, next)) return true
    return queueGraphNotice(agent, update, message)
  }
  if (combined.wake) agent.steer(next)
  else agent.inject(next)
  return true
}

export const PLANNER_NOTICE_LIMIT = 3

/** A Planner Run gets at most PLANNER_NOTICE_LIMIT new notices (merging into a pending one is free) so it can wrap up; later events wake the next round. */
export function steerGraphNotice(store, run, agent, notices, message, critical) {
  if (notices.limited && notices.pushed >= PLANNER_NOTICE_LIMIT) return
  const fresh = !pendingGraphNotice(agent)
  const update = graphUpdate(store, run.projectId, notices.cursor, run.stepId, run.id, critical)
  if (queueGraphNotice(agent, update, message) && fresh && notices.limited) notices.pushed++
  notices.cursor = update.cursor
}

export function listenGraphChanges(store, run, changed) {
  const event = run.stepId ? `step:${run.projectId}:${run.stepId}` : 'change'
  const listener = run.stepId ? () => changed(run.projectId) : changed
  store.changes.on(event, listener)
  return () => store.changes.off(event, listener)
}

export async function apply(ctx, options) {
  const root = path.resolve(options.root), managed = path.dirname(options.configuration)
  const { createUserMessage, HarnessError } = await load('vendor/deepseek-harness/packages/llm/llm/lib/index.js')
  const { SessionId } = await load('vendor/deepseek-harness/packages/core/session/lib/index.js')
  let commanderController, closeGlobalChat, inspectedCatalog = {}
  const engine = await createEngine({ root, database: options.database, configuration: options.configuration, autoStart: false, runtimeCatalog: async namesOnly => {
    await refresh()
    const { revision } = engine.configuration.resolvedSnapshot(), key = revision+':'+manager.list().map(p=>p.id+'='+p.status).join(','), cached = inspectedCatalog
    const rows = cached.key === key ? cached.rows : namesOnly ? [] : await inspectToolCatalog(ctx, engine, manager, runtime)
    if (!namesOnly && inspectedCatalog === cached && cached.key !== key) inspectedCatalog = { key, rows }
    return runtimeCatalog(ctx, engine, rows, namesOnly)
  }, commanderEvents: (offset,limit,signal,projectId,sessionId) => readCommanderLog(ctx,engine,offset,limit,signal,projectId,sessionId),
    // The gate is created before the manager exists; it only dereferences it
    // when a request or dispatch actually asks, long after boot settles.
    adapterAvailability: () => pluginId => manager.running(pluginId),
    probeModel: (config, worker, signal) => probeModel(ctx, engine.configuration, config, worker, signal),
    discoverModels: (request, signal) => discoverModels(ctx, request, signal),
    selectWorker: (worker, activity, step) => {
      const preset = executionRole(step ? engine.store.project(step.projectId).mode : 'benchmark', step?.role)
      if (!state()?.presets.has(preset)) return undefined
      return worker
    },
    runTask: input => {
      const context = { ...input, featureAvailable: id => manager.availableForTask(id) }
      return context.run.backend === 'mock' ? runMock(context) : executeDsh(context)
    } })
  const runtime = { runtime: true, sessionRoot: path.join(managed, 'sessions'), skillsDir: engine.capabilities.skillsDir,
    pluginsManifest: path.join(managed, 'plugins.json'), engineScheduler: { start() { engine.scheduler.start(); commanderController?.start() }, async close() { await commanderController?.close(); await engine.scheduler.close() } } }
  // The repo-local security-asset map (wordlists / payloads / PoC references /
  // target-upload tunnel binaries) as stable env names every worker can use.
  // `??=` keeps a user-provided override; the names are neither credential-
  // shaped nor DSH_* so they survive the subprocess environment scrub.
  process.env.REDTRACE_TOOLS_DIR ??= path.join(repoRoot, 'tools')
  process.env.REDTRACE_TOOLS_BIN ??= path.join(repoRoot, 'tools', 'bin')
  process.env.REDTRACE_WORDLISTS_DIR ??= path.join(repoRoot, 'tools', 'wordlists')
  process.env.REDTRACE_PAYLOADS_DIR ??= path.join(repoRoot, 'tools', 'payloads')
  process.env.REDTRACE_POC_DIR ??= path.join(repoRoot, 'tools', 'poc')
  const verbRuntime = { operations: engine.operations, isAdapterAvailable: pluginId => manager.running(pluginId) }
  // The engine handler serves the Web UI and the whole API; the Cordis web
  // server only owns the plugin-manager routes and falls through to it.
  ctx.effect(() => ctx.webServer.registerFallback({ handler: engine.handler, auth: 'anonymous' }))
  let profileRevision = '', profileSignature = '', watcher, mcpWatcher
  let refreshPending = Promise.resolve()
  const refresh = () => refreshPending = refreshPending.catch(() => {}).then(refreshProfiles)
  const refreshProfiles = async () => {
    const shared = state(), mcpConfigs = engine.capabilities.mcpConfigs()
    if (shared && mcpSignature(mcpConfigs) !== shared.mcpSignature) { await shared.remountMcp?.(mcpConfigs); await Promise.all([...sessionRefresh.values()].map(refresh=>refresh())) }
    const { raw, revision, config, signature } = engine.configuration.resolvedSnapshot()
    if (signature === profileSignature) return
    const { providers } = providerProfiles(config)
    // File-watch delivery can lag; the model snapshot and scheduler must use the same revision.
    engine.scheduler.update(config)
    commanderController?.reconfigure()
    applyCommonEnv(config.commonEnv)
    const adapter = [...ctx.get('loader').entries()].find(entry => entry.options.id === 'llm-pi-ai')
    if (!adapter) throw new Error('DSH llm-pi-ai profile entry is missing')
    await adapter.fiber.await()
    await adapter.update({ config: { providers, polling: config.llmPolling, credentialSource: { root: engine.configuration.root, filename: engine.configuration.filename, revision } } })
    await adapter.fiber.await()
    if (shared) shared.snapshot = { revision, workers: config.workers.map(w => ({ ...w })), providers, env: {}, commonEnv: config.commonEnv, tasks: raw.tasks, mcpConfigs,
      limits: { maxProjectWorkers: config.maxProjectWorkers, maxRunningProjects: config.maxRunningProjects, interval: 0 } }
    ctx.logger.info('Configuration reloaded: revision='+revision.slice(0,12)+' workers='+config.workers.length)
    await Promise.all([...sessionRefresh.values()].map(refresh=>refresh()))
    profileRevision = revision; profileSignature = signature
  }
  const replacements = {
    // The domain owns MCP clients; the host publishes the first snapshot at boot.
    'redtrace-domain': { name: 'redtrace-domain', async apply(scoped) { await applyDomain(scoped, { mcpConfigs: engine.capabilities.mcpConfigs() }); await refresh() } },
  }
  const sessionRefresh = new Map()
  const sessionEventHandlers = new Map()
  ctx.on('session/event', (session, event) => sessionEventHandlers.get(String(session.id))?.(session, event))
  const manager = new PluginManager(ctx, runtime, repoRoot, load, replacements, async () => {
    inspectedCatalog = {}
    await engine.operations.synchronizeAdapters()
    ctx.logger.info('Plugin settings synchronized: '+manager.list().filter(p=>['stopped','error'].includes(p.status)).map(p=>p.id+'='+p.status).join(', '))
    await Promise.all([...sessionRefresh.values()].map(refresh => refresh()))
    engine.scheduler.wake(); commanderController?.wake()
  })
  engine.pluginManager=manager;engine.sessionRefresh=sessionRefresh
  try {
    await manager.boot(); registerPluginRoutes(ctx, manager)
    await mountSystemLogs(ctx, engine)
    await mountToolSettings(ctx, engine)
    closeGlobalChat = mountGlobalChat(ctx,engine,refresh)
    // The Commander reads task files with the same execution toolchain and boundaries a default Soldier has.
    engine.mountCommanderShell = (scoped, cwd) => mountExecutionTools(scoped, { task: { type: executorRole('benchmark'), executionProfile: 'direct' }, cwd, sessionRoot: runtime.sessionRoot, skillsDir: runtime.skillsDir, toolsDir: path.join(repoRoot, 'tools') })
    commanderController = createCommanderController(ctx, engine,mode=>!!state()?.presets.has(coordinatorRole(mode??'benchmark')))
    engine.commanderController=commanderController
    engine.deletion.stopRuntime=async id=>{await engine.chats.stopProject?.(id);await commanderController.stop(id);await engine.scheduler.stopProject(id)}
    if (manager.running('redtrace-scheduler')) commanderController.start()
    engine.router.add('GET', '/runtime/config', async () => { await refresh(); return state()?.snapshot ?? { revision: '', workers: [] } })
    engine.router.add('POST','/v2/legion/resume',async c=>{const b=await body(c.req,Type.Object({projectId:Type.String({minLength:1})}));engine.store.project(b.projectId);return commanderController.resume(b.projectId)})
    engine.router.add('POST','/v2/legion/pause',async c=>{const b=await body(c.req,Type.Object({projectId:Type.String({minLength:1})}));await commanderController.close(b.projectId);return new engine.legion.constructor(engine.store,b.projectId).board()})
    engine.router.add('POST','/v2/legion/deadline',async c=>{const input=await body(c.req,Type.Object({projectId:Type.String({minLength:1}),deadline:Type.Integer({minimum:1})}));return engine.legion.setDeadline(input.deadline,input.projectId)})
    engine.router.add('POST', '/v2/legion/command', async c => {
      const input = await body(c.req, Type.Object({projectId:Type.String({minLength:1}), worker: Type.String({ minLength: 1 }) }))
      const config = engine.configuration.resolvedSnapshot().config
      const role=coordinatorRole(engine.store.project(input.projectId).mode)
      if(!state()?.presets.has(role))throw new Error('Coordinator preset is disabled')
      return runCommander(ctx, engine, config.workers.find(worker => worker.name === input.worker), AbortSignal.timeout((config.taskLimits?.[role]?.timeout??config.decideTimeout) * 1000),input.projectId)
    })
    watcher = watch(path.dirname(engine.configuration.filename), (_event, filename) => {
      if (!filename || String(filename) === path.basename(engine.configuration.filename)) void refresh().catch(error => ctx.logger.warn(error))
    })
    mcpWatcher = watch(engine.capabilities.mcpDir, (_event, filename) => {
      if (!filename || String(filename).endsWith('.json')) void refresh().catch(error=>ctx.logger.warn(error))
    })
    ctx.effect(() => async () => { watcher.close(); mcpWatcher.close(); await closeGlobalChat?.(); await commanderController?.close(); await engine.close() })
    ctx.logger.info('RedTrace runtime ready: console, plugins and scheduler initialized')
  } catch (error) { watcher?.close(); mcpWatcher?.close(); await engine.close(); throw error }

  async function executeDsh(context) {
    await refresh()
    const { store, run, config, signal, worker } = context, shared = state()
    if (!['execute','plan'].includes(run.activity)) throw new Error('Independent Reason execution was removed')
    if (!shared) throw new Error('Cordis domain service is unavailable')
    const step = store.assignment(run)
    const reporting = isReportStep(step), planning = step?.role === 'general' || step?.role === 'planner'
    const task = { usage: { inputTokens: run.inputTokens, outputTokens: run.outputTokens, cacheReadTokens: run.cacheReadTokens, cacheWriteTokens: run.cacheWriteTokens }, type: executionRole(store.project(run.projectId).mode,step?.role), projectId: run.projectId, intentId: run.stepId ?? undefined,
      worker: worker.name, sessionId: run.id, server: options.server, executionProfile: step?.executionProfile ?? 'direct' }
    if (!shared.presets.has(task.type)) throw new Error(`Cordis task preset ${task.type} is disabled`)
    const cwd = run.workspaceRoot ?? path.join(config.workspaceRoot, run.projectId); await mkdir(cwd, { recursive: true })
    let finished = false, concludeOnly = false, timedOut = false, handle, legionMailbox, onScopedSessionEvent
    let refreshLiveTools = () => {}
    const finishActivity = error => {
      finished = true
      if (error) task.failure = new Error(error)
      if (handle) {
        const pending = pendingGraphNotice(handle.agent)
        if (pending) handle.agent.inbox.remove(pending.message.id)
        // concludeTurn drains next-step input; unread reports belong to the next planning activation.
        if (planning) for (const queued of [...handle.agent.inbox.nextStep]) {
          const ref = queued.source?.redtraceLegionMessage
          if (!ref) continue
          engine.legion.requeueUnread(ref.projectId, run.id, [ref.id])
          handle.agent.inbox.remove(queued.id)
        }
      }
    }
    const model = config.providers[worker.provider].models.find(m => m.id === worker.model)
    const route = modelRouteName(config, worker.provider, worker.model)
    const effort = await resolveReasoningEffort(ctx.get('llm'), { provider: route, model: worker.model, reasoning: worker.reasoning ?? model.reasoning ?? 'auto_max' })
    run.reasoningEffort = effort ?? null
    run.thinkingBudget = null
    store.saveRun(run)
    const checkpoint = store.run(run.id).checkpoint, resume = !!checkpoint?.sessionId
    if (resume && !await ctx.get('sessionPersistence').stat(SessionId(run.id))) throw new Error('Execute checkpoint session is missing; refusing a new session')
    const { sessionDir } = await load('vendor/deepseek-harness/packages/spill/spill-local/lib/index.js')
    const spillDirectory = sessionDir(path.join(runtime.sessionRoot, 'spill'), run.id)
    const ownSpillRead = executionEvidenceReadGuard(spillDirectory, cwd)
    const agentsBase = path.resolve(config.workspaceRoot, run.projectId, 'agents')
    const taskAgentsDir = planning && run.workspaceRoot && path.dirname(path.dirname(path.resolve(cwd))) === agentsBase ? path.dirname(path.resolve(cwd)) : undefined
    const planningRead = taskAgentsDir ? executionEvidenceReadGuard(spillDirectory, cwd, taskAgentsDir) : ownSpillRead
    const setup = async (scoped, agent) => {
      if (resume && agent?.model && (agent.model.current()?.provider !== route || agent.model.current()?.model !== worker.model)) {
        agent.model.select({ provider: route, model: worker.model, ...(effort ? { reasoningEffort: effort } : {}) })
      }
      let refreshMcp=()=>{}, refreshExecutionTools=async()=>{}
      const c2ListenerReady = () => projectRemotePrerequisites(verbRuntime, run.projectId).hasC2Listener
      let lastHasC2Listener = !reporting && !planning ? c2ListenerReady() : false
      if (!reporting && !planning) {
        // Skills mount DSH-natively from the project root skills catalog; the
        // agent discovers and loads them through the skill tool on demand.
        scoped = await mountExecutionTools(scoped, { task, cwd, sessionRoot: runtime.sessionRoot, skillsDir: runtime.skillsDir, toolsDir: path.join(repoRoot, 'tools'), available: id => manager.availableForTask(id),
          toolEnabled: name => platformToolEnabled(engine, name, task.type) && (!(name === 'c2_payload' || name.startsWith('c2_payload_')) || c2ListenerReady()),
          onRefresh: refresh => { refreshExecutionTools=refresh } })
      }
      if (!reporting && !planning) refreshMcp=mountMcpRoleTools(scoped,ctx)
      if (reporting || planning) scoped.tools.restrict({ allow: planning ? ['read'] : [] })
      if (planning) scoped.tools.guard(planningRead)
      if (!reporting) {
        mountLegionContext(scoped,ctx,{store,legion:engine.legion,run,message})
        scoped.on('agent/error',({error})=>{task.failure=error;store.transaction(()=>{const current=store.run(run.id);current.failureCode=normalizeFailureCode(error);store.saveRun(current)})})
      }
      mountActivityPrompt(scoped, store, run, step)
      const planGuard = run.activity === 'execute' ? createPlanGuard(store, run.id) : undefined
      if (planGuard) {
        scoped.on('tools/result', exec => { if (!exec.parent) planGuard.settled(String(exec.rootCallId)) })
        // Native spill reads retain the existing archived-evidence recovery allowance.
        scoped.tools.guard(exec => planGuard.check({ name: exec.name === 'read' && ownSpillRead(exec) === undefined ? 'evidence_read' : exec.name, rootCallId: String(exec.rootCallId),arguments:exec.arguments }))
      }
      if (!reporting) scoped.systemPrompt.context({ name: 'redtrace:task-planning', order: PROMPT_CONTEXT_ORDERS.TASK_PLANNING, required: true, interpolate: false, text: () => {const {coordinator,taskPlanner}=taskPlanningContext(store,step);return JSON.stringify({coordinator,taskPlanner})} })
      if (!reporting) scoped.systemPrompt.context({ name: 'redtrace:live-plan', order: PROMPT_CONTEXT_ORDERS.LIVE_PLAN, required: true, interpolate: false,
        text: () => livePlan(store, run.id) })
      // The DSH tools runtime projects parameters as lossless JSON; the graph
      // and verb tools carry typebox symbol annotations, so detach them into
      // plain JSON Schema before registration.
      const registerTool = t => scoped.tools.register({ redtrace: true, name: t.name, description: t.description, parameters: JSON.parse(JSON.stringify(t.parameters)),
        ...(t.timeoutMs !== undefined ? { timeoutMs: t.timeoutMs } : {}),
        ...(t.isConcurrencySafe ? { isConcurrencySafe: t.isConcurrencySafe } : {}),
        output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => value.content },
        async execute(args, execution) {
          if (finished || signal.aborted) throw new Error('Activity has stopped')
          const result = await admitToolImages(ctx.get('attachments'), await t.execute(execution.callId ?? '', args, execution.signal))
          if (result.isError) throw new HarnessError(result.content.filter(block => block.type === 'text').map(block => block.text).join('\n'), result.details?.context?.code ?? 'REDTRACE_TOOL_ERROR')
          if (result.terminate) execution.concludeTurn?.()
          return result
        } })
      const liveVerbs = !reporting && !planning ? verbTools(context, verbRuntime) : []
      const resources = !reporting && !planning ? resourceTools(context,verbRuntime) : []
      let registrations=[],signature=''
      refreshLiveTools = () => {
        const raw=engine.configuration.resolvedSnapshot().raw
        const owner=!!step&&taskTodoOwner(step,store)
        const prereqs=!reporting&&!planning?projectRemotePrerequisites(verbRuntime,run.projectId):null
        const key=stableJson([raw.tool_settings??null,owner,manager.list().map(p=>[p.id,p.status]).sort((a,b)=>a[0].localeCompare(b[0])),prereqs?[prereqs.hasChannel,prereqs.hasPivotFoothold,prereqs.hasRemoteTask]:null])
        if(key===signature)return
        for(const dispose of registrations)dispose()
        const fresh=graphTools(context,finishActivity)
        const isAllowed=(name,settings,currentPrereqs)=>toolAllowed(settings,name,task.type)&&efficiencyToolAvailable(context,name)&&verbToolAvailable(verbRuntime,name)&&(!currentPrereqs||remoteToolPrereqSatisfied(name,currentPrereqs))
        const domains=domainTools([...fresh,...resources,...liveVerbs],name=>isAllowed(name,raw.tool_settings,prereqs))
        registrations=domains.map(t=>registerTool({...t,execute:(id,args,signal)=>{
          const original=originalTool(t.name,args?.action),settings=engine.configuration.resolvedSnapshot().raw.tool_settings
          const currentPrereqs=!reporting&&!planning?projectRemotePrerequisites(verbRuntime,run.projectId):null
          if(!toolAllowed(settings,t.name,task.type)||original&&!isAllowed(original,settings,currentPrereqs))throw new Error('Tool action is disabled')
          return t.execute(id,args,signal)
        }}))
        signature=key
      }
      const syncC2Listener = async () => {
        if (reporting || planning) return
        const hasC2Listener = c2ListenerReady()
        if (hasC2Listener === lastHasC2Listener) return
        lastHasC2Listener = hasC2Listener
        await refreshExecutionTools()
      }
      if (!reporting && !planning) scoped.on('tools/post-execute', async (_exec, _result, next) => {
        const decision = await next()
        await syncC2Listener()
        return decision
      })
      onScopedSessionEvent = event => {
        if (planGuard && event.type === 'step/start') planGuard.beginTurn()
        if (event.type === 'step/end') {
          refreshLiveTools()
          return syncC2Listener()
        }
      }
      sessionRefresh.set(run.id, async () => {
        if (!reporting && !planning) lastHasC2Listener = c2ListenerReady()
        await refreshExecutionTools(); refreshMcp(); refreshLiveTools()
      })
      refreshLiveTools()
      scoped.tools.guard(exec => !verbToolAvailable(verbRuntime, exec.name) ? 'Capability adapter is disabled' : undefined)
    }
    sessionEventHandlers.set(run.id, (_session, event) => {
      recordRunEvent(store, run, task, event)
      if (event.type === 'tool/result') engine.legion.settleHandoff(run.id)
      return onScopedSessionEvent?.(event)
    })
    const unlisten = () => sessionEventHandlers.delete(run.id)
    const cancel = () => { if (handle) { handle.agent.cancel({ kind: 'hook', reason: 'FGS activity paused or cancelled' }) } }
    const message = (text, metadata = {}) => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user', ...metadata } })
    const prompt = text => handle.agent.followup(message(text))
    // Mid-run graph notices enter the native Agent inbox.
    const notices = { cursor: store.run(run.id).deliveredGraphCursor ?? 0, pushed: 0, limited: planning }
    const steer = projectId => {
      if (projectId !== run.projectId || finished || concludeOnly || signal.aborted || !handle) return
      refreshLiveTools()
      if (!reporting) steerGraphNotice(store, run, handle.agent, notices, message, manager.running('redtrace-critical-events'))
    }
    const unlistenGraph = listenGraphChanges(store, run, steer)
    const CANCEL_IDLE_ESCAPE_MS = 10_000
    const waitIdleBounded = (agent, maxMs = CANCEL_IDLE_ESCAPE_MS) => new Promise((resolve, reject) => {
      let settled = false
      const escape = setTimeout(() => { if (!settled) { settled = true; resolve() } }, maxMs)
      escape.unref()
      agent.whenIdle().then(
        () => { if (!settled) { settled = true; clearTimeout(escape); resolve() } },
        error => { if (!settled) { settled = true; clearTimeout(escape); reject(error) } },
      )
    })
    const wait = async seconds => {
      let escape, settled = false
      return await new Promise((resolve, reject) => {
        const finishWait = error => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          clearTimeout(escape)
          signal.removeEventListener('abort', armEscape)
          error ? reject(error) : resolve()
        }
        const armEscape = () => {
          if (escape || settled) return
          escape = setTimeout(() => finishWait(), CANCEL_IDLE_ESCAPE_MS)
          escape.unref()
        }
        const timer = setTimeout(() => {
          timedOut = true
          concludeOnly = true
          handle.agent.cancel({ kind: 'hook', reason: 'Activity execution timeout' })
          armEscape()
        }, seconds * 1000)
        signal.addEventListener('abort', armEscape, { once: true })
        if (signal.aborted) armEscape()
        handle.agent.whenIdle().then(() => finishWait(), finishWait)
      })
    }
    try {
      shared.tasks.set(run.id, task)
      handle = await activateAgent(ctx.get('agents'), SessionId(run.id), cwd, { agentOptions: { provider: route, model: worker.model, ...(effort ? { reasoningEffort: effort } : {}) }, setup }, resume)
      signal.addEventListener('abort', cancel, { once: true }); if (signal.aborted) { cancel(); return }
      store.checkpoint(run.id, { sessionId: run.id })
      notices.cursor = Math.max(notices.cursor, pendingGraphNotice(handle.agent)?.update.cursor ?? 0)
      if (!reporting && step?.role) legionMailbox = attachLegionMailbox(ctx, engine.legion, { projectId: run.projectId, actor: run.id, sessionId: run.id, agent: handle.agent, message, closing: () => finished || signal.aborted })
      if (reporting) prompt(JSON.stringify({ ...(resume ? { continue: true } : {}), ...reportContext(store, run, step.reportFindingId??step.sourceIds[0]) }))
      else prompt(resume ? JSON.stringify({continue:true,...(planning ? launchContext(store,run.id,context.currentMaxSteps?context.currentMaxSteps():config.maxSteps,true) : step ? taskPlanningContext(store, step) : {})}) : JSON.stringify(launchContext(store, run.id,
        context.currentMaxSteps ? context.currentMaxSteps() : config.maxSteps)))
      // Changes committed during activation remain in the event log until this scan.
      steer(run.projectId)
      const limits = activityLimits(config, step,store.project(run.projectId).mode)
      await wait(limits.timeout)
      if (!finished && !task.failure && !signal.aborted) {
        concludeOnly = true
        const concludeLead = timedOut ? '已进入超时收尾' : '尚未调用收尾工具结束本轮'
        prompt(rewriteToolNames(planning ? '结束本轮规划：检查新 Fact、Worker Trace 和 Output，保持未获证据的 Todo 未完成，保存 STATE 并调用 legion_plan_done；不要等待 Worker，不要伪造 Fact。' : reporting ? `${concludeLead}。只根据已读取的真实证据完成本漏洞报告，缺失内容明确标注未提供或未验证，调用 update_finding_report 保存；不得重新探测或伪造证据。` : run.activity === 'execute'
          ? taskTodoOwner(step,store)
            ? store.forGraph(run.projectId,run.graphId).nodes(run.projectId,['step'],{statuses:['pending','running','paused']}).some(s=>s.id!==step.id&&!s.deleted)
              ? `${concludeLead}：仍有同伴 Soldier 在推进本题，不要取消整题 Goal；保存已有确证与完整 STATE，必要时调用 legion_handoff 交接当前进展，不伪造 Fact。题目未解决时保留容器。`
              : `${concludeLead}：保存已有确证和 STATE；无提交接口且根 Goal 已获证明时调用 legion_update_goal({id,status:"achieved",expectedVersion,evidenceIds})，Flag 题用 submit_flag，否则用 legion_task_stop 如实记录未完成原因。题目未解决时保留容器，不伪造 Fact 或宣称成功。`
            : `${concludeLead}：成功完成 Step 时提交已有真实证据支持的 Fact，再调用 finish_step；API、工具或执行故障且没有目标证据时，用 finish_step({status:"failed",summary:真实故障原因}) 结束，不伪造 Fact。题目未解决时保留容器。`
          : '仅处理已交付证据、保存 STATE 并结束本轮，不再执行外部操作。'))
        await wait(limits.concludeTimeout)
      }
      if(task.failure&&!signal.aborted)throw task.failure
      if (!finished && !signal.aborted) {
        store.transaction(() => {
          const current = store.run(run.id)
          current.failureCode = timedOut ? 'TIMEOUT' : 'PROCESS_EXIT'
          store.saveRun(current)
        })
        throw new Error(concludeOnly ? 'Activity ended without a structured completion' : 'Agent execution failed')
      }
    } finally {
      signal.removeEventListener('abort', cancel); legionMailbox?.()
      try {
        if (handle) {
          cancel()
          await waitIdleBounded(handle.agent)
          await handle.dispose()
          if (timedOut) {
            store.transaction(() => {
              const current = store.run(run.id)
              current.timedOut = true
              store.saveRun(current)
            })
          }
          store.checkpoint(run.id, { sessionId: run.id })
        }
      }
      finally { sessionRefresh.delete(run.id); unlisten(); unlistenGraph(); shared.tasks.delete(run.id) }
    }
  }
}
