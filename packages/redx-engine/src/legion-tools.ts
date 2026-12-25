import { recoverableModelFailure } from './model-recovery.ts'
import {readRunTrace} from './run-trace.ts'
import { coordinatorRole, executionRole, executorRole, isGraphPlannerRole } from '../../redx-dsh/src/roles.ts'
import { parkResumeWhenSchema } from './graph-contracts.ts'
import { readWorkerInstances } from './workbench.ts'
import { TASK_PLANNING_TOOLS, taskTodoOwner, type CommanderTodos } from './legion-todos.ts'
import { LegionExperience } from './legion-experience.ts'
import { ProjectEvidence } from './project-evidence.ts'
import { benchmarkAdapter, discoverBenchmarkTasks, registerBenchmarkPlatform, setBenchmarkTasks, submitBenchmarkFlag } from './benchmark.ts'
import type { EngineConfig } from './types.ts'
import { Type } from 'typebox'
import type { TSchema } from 'typebox'
import { validateToolArguments } from './tool-validation.ts'
import type { AgentTool } from './tool-types.ts'
import type { Store } from './store.ts'
import type { Step, Goal, GraphPlanner } from './types.ts'
import { activeEvidence, HttpError } from './types.ts'
import { LegionStore } from './legion-store.ts'
import { boundNonExecResult } from './result-summary.ts'
import { eventViews } from './graph-content.ts'
import { rewriteToolNames } from '../../redx-dsh/src/tool-domains.ts'

const CONCURRENCY_SAFE_LEGION_TOOLS: Record<string, (args: any) => boolean> = {
  legion_board: () => true,
  legion_roster: () => true,
  legion_read_run: () => true,
  legion_read_changes: () => true,
  legion_read_node: () => true,
  legion_triggers: () => true,
  legion_todos: () => true,
  legion_models: () => true,
  legion_experience_search: () => true,
  legion_evidence_read: () => true,
  legion_state: args => !args?.summary,
}

export function legionTools(store: Store, actor: string, projectId: string | undefined, maxSteps: number | null, finish: () => void, config?: EngineConfig, _todos?: CommanderTodos, currentConfig?: () => EngineConfig): AgentTool[] {
  if (projectId) store = store.forProject(projectId)
  const legion = new LegionStore(store, projectId)
  const isCoordinator = actor === 'commander'
  const benchmark = !!projectId && store.project(projectId).mode === 'benchmark'
  const step = !isCoordinator ? store.assignment(store.run(actor)) : undefined
  const settings = () => currentConfig ? currentConfig() : config
  const tool = (name: string, description: string, parameters: any, execute: (args: any, signal?: AbortSignal) => unknown, terminate: boolean | ((args: any, result: any) => boolean) = false): AgentTool => ({
    name, label: name, description, parameters, executionMode: 'sequential',
    ...(CONCURRENCY_SAFE_LEGION_TOOLS[name] ? { isConcurrencySafe: CONCURRENCY_SAFE_LEGION_TOOLS[name] } : {}),
    async execute(_id, args, signal) {
      validateToolArguments(name, parameters, args)
      if (isCoordinator) {
        if (!projectId) throw new HttpError(422, `${benchmark ? 'Commander' : 'Main'} requires its Project`)
        for (const key of ['projectId', 'targetProject']) if ((args as Record<string, unknown>)[key] !== undefined && (args as Record<string, unknown>)[key] !== projectId) throw new HttpError(403, `${benchmark ? 'Commander' : 'Main'} cannot access another Project`)
      }
      if (isCoordinator && legion.campaign().status !== 'running') throw new HttpError(409, `${benchmark ? 'Commander' : 'Main'} is not running`)
      if (!isCoordinator && TASK_PLANNING_TOOLS.has(name) && step && (!taskTodoOwner(step, store) || store.assignment(store.run(actor))?.status !== 'running')) throw new HttpError(409, 'Planning ownership transferred to another task Agent')
      const result = await execute(args, signal)
      if (isCoordinator && benchmark && ['legion_spawn', 'legion_park', 'legion_reactivate', 'legion_reassign', 'legion_commander_model', 'legion_adjust'].includes(name)) legion.checkpointState(projectId!, name)
      const value = JSON.parse(JSON.stringify(result))
      return boundNonExecResult(name, args, { content: [{ type: 'text' as const, text: JSON.stringify(value) }], details: value, ...((typeof terminate === 'function' ? terminate(args, value) : terminate) ? { terminate: true } : {}) })
    },
  })
  const project = (_args?: any) => { if (isCoordinator) store.project(projectId!); return projectId! }
  const text = Type.String({ minLength: 1 })
  const messageType = Type.Optional(Type.Union(['HELP', 'REPORT', 'MESSAGE'].map(v => Type.Literal(v))))
  const experience = () => { if (!config) throw new Error('Runtime configuration unavailable'); return new LegionExperience(isCoordinator ? store : store.forGraph(projectId!, store.run(actor).graphId!), config.workspaceRoot) }
  const todoItems = Type.Array(Type.Object({ content: Type.String(), status: Type.Union(['pending', 'in_progress', 'completed'].map(s => Type.Literal(s))), acceptance: Type.Optional(text), factIds: Type.Optional(Type.Array(text, { uniqueItems: true })) }))
  const verifyFact = (fact: import('./types.ts').Fact) => {
    if (fact.id === 'origin' || fact.id.startsWith('origin-graph-')) throw new HttpError(422, 'Scope is not Goal evidence')
    if (!activeEvidence(fact)) throw new HttpError(422, `Fact ${fact.id} is superseded: ${fact.superseded!.reason}`)
    const retained = fact.evidence.filter(e => e.artifactId)
    if (retained.length) {
      if (!config) throw new HttpError(409, 'Evidence storage configuration unavailable')
      const evidence = new ProjectEvidence(store.forGraph(projectId!, fact.graphId!), config.workspaceRoot)
      for (const source of retained) evidence.read(projectId!, source.artifactId!)
      return
    }
    if (!fact.evidence.some(e => e.runId && e.toolCallId && store.db.prepare("SELECT 1 FROM audit_events WHERE project_id=? AND run_id=? AND json_extract(data,'$.graph_id')=? AND json_extract(data,'$.kind')='tool.completed' AND (json_extract(data,'$.tool_call_id')=? OR json_extract(data,'$.call_id')=?)").get(projectId!, e.runId, fact.graphId!, e.toolCallId, e.toolCallId))) throw new HttpError(422, 'Fact ' + fact.id + ' has no retained evidence or real tool result; publish a linked correction with evidence.path before acceptance')
  }
  const verifyGoalEvidence = (scoped: Store, ids: string[]) => {
    for (const id of ids) {
      const node = scoped.node(projectId!, id)
      for (const factId of node.kind === 'finding' ? node.factIds : [id]) verifyFact(scoped.node(projectId!, factId, 'fact'))
    }
  }
  const handoffTool = () => tool('legion_handoff', "交接给新 Agent/Run：summary 写确证、失败、未知结果与精确下一步；旧执行停且工具结清后自动接力，不重放未知动作。", Type.Object({ summary: text, nextWorker: Type.Optional(text) }), args => {
    if (args.nextWorker && !config?.workers.some(w => w.enabled && w.name === args.nextWorker && w.roles?.includes(executionRole(store.project(projectId!).mode, store.assignment(store.run(actor))?.role)))) throw new HttpError(422, 'Replacement worker must be enabled and support the same role')
    return legion.queueHandoff(actor, args.summary, args.nextWorker)
  })
  const taskStopTool = (executorLabel: 'Soldier' | 'Worker') => {
    const scoped = store.forGraph(projectId!, step!.graphId!)
    return tool('legion_task_stop', `仅攻击面耗尽时永久取消整题（不宣称达成）；平台 409/实例慢/调度暂缓禁调，改发 HELP；先结清其他 ${executorLabel}。`, Type.Object({ reason: text, state: text }, { additionalProperties: false }), args => {
      if (scoped.nodes<Step>(projectId!, ['step']).some(s => s.id !== step!.id && ['pending', 'running', 'paused'].includes(s.status)) || store.runsByStatus('unknown', projectId!).some(r => r.graphId === step!.graphId)) throw new HttpError(409, step!.role === 'soldier' ? 'Another Soldier is still working on this task; coordinate with it or hand off instead of stopping the whole task' : 'Settle remaining task work before stopping')
      legion.saveState(projectId, actor, args.state)
      const goal = scoped.node<Goal>(projectId!, step!.goalId, 'goal')
      const result = scoped.updateGoal(projectId!, goal.id, { status: 'cancelled', expectedVersion: goal.version })
      scoped.event(projectId!, 'legion.task_exhausted', null, { reason: args.reason })
      finish()
      return result
    }, true)
  }
  const todoTools = () => {
    const graphId = step!.graphId!, plans = legion.planningTodos(projectId!)
    return [
      tool('legion_todos', "读本任务 Graph 持久 TodoList。", Type.Object({}), () => plans.list(graphId)),
      tool('TodoWrite', "替换本任务 Graph 完整 TodoList；completed 项必须带 acceptance 和有留存证据的 factIds，不凭 Step 结束。", Type.Object({ todos: todoItems }, { additionalProperties: false }), args => { plans.replace(graphId, args.todos, verifyFact); return { saved: true } }),
    ]
  }
  const supersedeTool = () => {
    const scoped = store.forGraph(projectId!, step!.graphId!)
    const desc = !benchmark
      ? "作废被推翻或外推过度的 Fact（留审计）；失撑 Finding 一并作废、取消依赖排队 Step、重开阶段 Goal；runningStepIds 由你修订/取消，weakenedFindingIds 补证。reason 写矛盾及仍成立观察。"
      : step?.role === 'general'
        ? "作废被推翻或外推过度的 Fact（留审计）；自动取消依赖它的排队 Step、重开以它验收的 SubGoal；runningStepIds 由你修订/取消。reason 写矛盾及仍成立观察。"
        : "作废被推翻或外推过度的 Fact（留审计）；reason 写矛盾及仍成立观察。"
    return tool('legion_supersede_fact', desc, Type.Object({ factId: text, reason: text, replacementFactId: Type.Optional(text) }, { additionalProperties: false }), args => scoped.supersedeFact(projectId!, args.factId, { reason: args.reason, by: args.replacementFactId }))
  }
  const plannerRoundTools = (mode: 'benchmark' | 'standard') => {
    const scoped = store.forGraph(projectId!, step!.graphId!)
    const executorLabel = mode === 'benchmark' ? 'Soldier' : 'Worker'
    const spawnOne = (item: any) => legion.spawn(projectId!, { ...item, role: executorRole(mode), graphId: step!.graphId!, taskKey: step!.taskKey!, parentRunId: actor })
    // One repeat must not discard the rest of the batch; any other error leaves nothing queued.
    const dispatch = (args: { steps: any[] }) => store.transaction(() => {
      const steps: Step[] = [], duplicates: { index: number; duplicateOf: string; status: string }[] = []
      for (const [index, item] of args.steps.entries()) {
        try { steps.push(spawnOne(item) as Step) }
        catch (error) {
          const details = error instanceof HttpError ? error.details as { duplicateOf?: string; status: string } | undefined : undefined
          if (!details?.duplicateOf) throw error
          duplicates.push({ index, duplicateOf: details.duplicateOf, status: details.status })
        }
      }
      return { steps, ...(duplicates.length ? { duplicates } : {}) }
    })
    const ids = Type.Array(text, { uniqueItems: true })
    const stepSchema = Type.Object({
      description: text,
      goalId: mode === 'benchmark' ? text : Type.Optional(text),
      sourceIds: Type.Array(text, { minItems: 1, uniqueItems: true }),
      coverage: Type.Optional(text),
      dependsOn: Type.Optional(ids),
      surfaceHandles: Type.Optional(ids),
      priority: Type.Optional(Type.Integer()),
    }, { additionalProperties: false })
    const stepOps = { amend: { mode: 'amend' }, replace: { mode: 'replace' }, retry: { mode: 'amend', status: 'pending' }, cancel: { status: 'cancelled' } } as const
    return [
      tool('legion_step', `批量派 1–8 个独立方向 Step。description 写目标/边界/验收/分工；goalId 指向对应 SubGoal；sourceIds 无证据填 "origin"；coverage 为"目标/参数|方法"去重短键；surfaceHandles 为要测的攻击面节点；priority 大者先。`,
        Type.Object({ steps: Type.Array(stepSchema, { minItems: 1, maxItems: 8 }) }, { additionalProperties: false }), dispatch),
      tool('legion_update_step', `改 ${executorLabel} Step：amend 修订、replace 重做、retry 重试（先查 Trace）、cancel 取消。`, Type.Object({ id: text, op: Type.Union([Type.Literal('amend'), Type.Literal('replace'), Type.Literal('retry'), Type.Literal('cancel')]), description: Type.Optional(text), sourceIds: Type.Optional(Type.Array(text, { minItems: 1, uniqueItems: true })) }, { additionalProperties: false }), args => {
        const target = scoped.node<Step>(projectId!, args.id, 'step'), { description, sourceIds } = args, op = args.op as keyof typeof stepOps
        if (target.id === step!.id) throw new HttpError(422, rewriteToolNames('Use legion_plan_done to finish a planning round'))
        if (op === 'cancel') return scoped.updateStep(projectId!, target.id, stepOps.cancel, 'planner_cancelled')
        if (op !== 'retry' && description === undefined && sourceIds === undefined) throw new HttpError(422, `${op} needs description or sourceIds`)
        // The Planner is the only editor of its Steps, so Run bookkeeping that bumps the version is not a conflict.
        return scoped.updateStep(projectId!, target.id, { description, sourceIds, expectedVersion: target.version, ...stepOps[op] })
      }),
      supersedeTool(),
      tool('legion_read_run', "查 Run Audit 摘要；query 搜索，after/before 分页，eventId 展开原文。", Type.Object({ runId: text, after: Type.Optional(Type.Integer({ minimum: 0 })), before: Type.Optional(Type.Integer({ minimum: 1 })), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })), query: Type.Optional(text), eventId: Type.Optional(Type.Integer({ minimum: 1 })), includeThinking: Type.Optional(Type.Boolean()) }, { additionalProperties: false }), args => readRunTrace(store, projectId!, args.runId, args, step!.graphId ?? undefined)),
      tool('legion_triggers', "分页读未处理 Graph 事件；读取不确认。", Type.Object({ after: Type.Optional(Type.Integer({ minimum: 0 })), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })) }, { additionalProperties: false }), args => {
        const planner = store.assignment(store.run(actor)) as GraphPlanner
        // Reading resumes at the delivered cursor at the latest, so no event is skipped.
        const { events, cursor, hasMore } = store.plannerEvents(planner, args.after === undefined ? undefined : Math.min(args.after, planner.cursor.delivered), args.limit)
        return { events: eventViews(events), cursor, hasMore }
      }),
      tool('legion_plan_done', `保存整份 STATE 并结束本轮，确认已交付事件；不等 ${executorLabel}。`, Type.Object({ state: text }, { additionalProperties: false }), args => {
        const saved = store.completePlanning(actor, (store.assignment(store.run(actor)) as GraphPlanner).cursor.delivered, args.state)
        finish()
        return saved
      }, true),
    ]
  }

  // ── Benchmark mode: commander / general / soldier ──────────────────────────
  if (benchmark) {
    const activeStatuses = new Set(['running', 'paused', 'unknown'])
    const benchmarkRoster = tool('legion_roster', "读真实 Soldier/General Run（活跃优先、最新在前，可按 taskKey/activeOnly 过滤），不把自述作 Fact。", Type.Object({ ...(isCoordinator ? { taskKey: Type.Optional(text) } : {}), activeOnly: Type.Optional(Type.Boolean()) }, { additionalProperties: false }), args => readWorkerInstances(store, projectId!, { limit: 100, includeActive: true }).workers
      .filter(w => (isCoordinator || w.graphId === step?.graphId) && (!args.taskKey || w.taskKey === args.taskKey) && (!args.activeOnly || activeStatuses.has(w.status)))
      .sort((a, b) => Number(activeStatuses.has(b.status)) - Number(activeStatuses.has(a.status)) || b.cursor - a.cursor)
      .map(w => ({ runId: w.id, label: w.label, stepId: w.stepId, role: w.role, taskKey: w.taskKey, status: w.status, worker: w.worker, facts: w.facts, tokens: w.tokens, elapsedMs: w.elapsedMs, predecessorRunId: w.predecessorRunId, error: w.error })))
    if (isCoordinator) {
      return [
        benchmarkRoster,
        tool('legion_board', "精简 Board；taskKey 聚焦，detail=true 查单题 FGS Fact 标题、攻击面、Todo、活跃 Run 与恢复条件。", Type.Object({ taskKey: Type.Optional(text), detail: Type.Optional(Type.Boolean()) }, { additionalProperties: false }), args => ({ ...legion.boardSummary(args.taskKey, args.detail), capacity: { ...legion.questionCapacity(settings()?.maxBenchmarkTasks ?? null), maxProjectWorkers: settings()?.maxProjectWorkers, maxRunningProjects: settings()?.maxRunningProjects, runningWorkers: Number(store.db.prepare("SELECT COUNT(*) AS n FROM runs WHERE status='running'").get()!.n), runningCommanders: Number(store.db.prepare("SELECT COUNT(*) AS n FROM project_campaigns WHERE json_extract(data,'$.status')='running'").get()!.n) } })),
        tool('legion_read_run', "查本 Project 指定 Soldier/General 的 Audit 摘要索引；query 搜索，after/before 分页，eventId 展开单条原文。默认不含 Thinking/重复参数。", Type.Object({ runId: text, after: Type.Optional(Type.Integer({ minimum: 0 })), before: Type.Optional(Type.Integer({ minimum: 1 })), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })), query: Type.Optional(text), eventId: Type.Optional(Type.Integer({ minimum: 1 })), includeThinking: Type.Optional(Type.Boolean()) }, { additionalProperties: false }), args => readRunTrace(store, projectId!, args.runId, args, undefined)),
        tool('legion_read_node', "只读单题 FGS 节点与关联 Fact 摘要；detail=doc 展开 Doc/Evidence 引用（不改图）。", Type.Object({ id: text, detail: Type.Optional(Type.Union([Type.Literal('summary'), Type.Literal('doc')])) }, { additionalProperties: false }), args => store.readNode(projectId!, args.id, args.detail)),
        tool('legion_read_changes', "分页读调度增量（latest=true 直取最新）；处理后用 legion_wait 确认 cursor。", Type.Object({ after: Type.Optional(Type.Integer({ minimum: 0 })), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })), latest: Type.Optional(Type.Boolean()) }, { additionalProperties: false }), args => legion.readCommandChanges(projectId!, args.after, args.limit, args.latest)),
        tool('legion_inbox', "读未处理持久消息；送达不等于证据。", Type.Object({}, { additionalProperties: false }), () => legion.messages(projectId!, 'commander').filter(m => m.status !== 'admitted')),
        tool('legion_message', "发给活动 Soldier/General：receiver 填 Step ID 或 Run ID，type 默认 MESSAGE。", Type.Object({ receiver: text, type: messageType, content: text }, { additionalProperties: false }), args => legion.message(projectId!, 'commander', args.receiver, args.type ?? 'MESSAGE', args.content)),
        tool('legion_hint', "给该题写未验证的持久 Hint，同题 Soldier/General 可见。", Type.Object({ taskKey: text, content: text }, { additionalProperties: false }), args => {
          const graph = store.projectGraphs(projectId!).find(g => g.taskKey === args.taskKey)
          if (!graph) throw new HttpError(404, 'Provide the taskKey of an existing task')
          return store.forGraph(projectId!, graph.id).addInput(projectId!, 'hint', args.content, 'commander')
        }),
        tool('legion_spawn', "派一个 Soldier/General：换方向增援（自动低优先级）、用户点名优先、升级 General、重开已取消题。", Type.Object({ taskKey: text, role: Type.Union(['soldier', 'general'].map(v => Type.Literal(v))), mission: text }, { additionalProperties: false }), args => {
          let graph = store.projectGraphs(projectId!).find(g => g.taskKey === args.taskKey)
          graph ??= store.createGraph(projectId!, { taskKey: args.taskKey, title: args.taskKey, origin: args.taskKey, goal: '解决“' + args.taskKey + '”' })
          const goal = store.node<Goal>(projectId!, graph.goalId, 'goal')
          if (goal.status === 'cancelled') {
            store.forGraph(projectId!, graph.id).updateGoal(projectId!, goal.id, { status: 'open', expectedVersion: goal.version })
            // Its own Planner resumes with the reopened Goal; no second owner.
            if (graph.planner) return store.projectGraph(projectId!, graph.id).planner
          }
          return legion.spawn(projectId!, { role: args.role, taskKey: args.taskKey, description: args.mission, graphId: graph.id, sourceIds: [graph.originId], goalId: graph.goalId }, settings()?.maxBenchmarkTasks ?? null)
        }),
        tool('legion_adjust', "按 taskKey/missionId 永久取消整题（不再派发；临时让槽请用 legion_park），或按用户要求调优先级。", Type.Object({ missionId: Type.Optional(text), taskKey: Type.Optional(text), priority: Type.Optional(Type.Number()), cancel: Type.Optional(Type.Boolean()), reason: Type.Optional(text) }, { additionalProperties: false }), args => {
          if (args.cancel) {
            const graphId = args.missionId ? store.node<Step>(projectId!, args.missionId, 'step').graphId : undefined
            const graph = store.projectGraphs(projectId!).find(g => g.id === graphId || g.taskKey === args.taskKey)
            if (!graph) throw new HttpError(404, 'Provide the taskKey or missionId of an existing task')
            return store.forGraph(projectId!, graph.id).updateGoal(projectId!, graph.goalId, { status: 'cancelled' })
          }
          if (!args.missionId) throw new HttpError(422, 'Priority requires missionId')
          return store.updateStep(projectId!, args.missionId, { priority: args.priority }, 'planner_cancelled')
        }),
        tool('legion_reassign', "结果结清后切换活动 Run 至配置内同角色模型。", Type.Object({ runId: text, nextWorker: text, summary: text }, { additionalProperties: false }), args => {
          const run = store.run(args.runId), current = store.assignment(run)!
          if (!config?.workers.some(w => w.enabled && w.name === args.nextWorker && w.roles?.includes(executionRole('benchmark', current.role)))) throw new HttpError(422, 'Replacement route does not support this role')
          return legion.requestHandoff(run.id, args.summary, args.nextWorker)
        }),
        tool('legion_park', "搁置题目并自动关实例；resumeWhen 任一触发即恢复，默认 no_unstarted_tasks。", Type.Object({ taskKey: text, reason: text, resumeCondition: text, resumeWhen: Type.Optional(parkResumeWhenSchema) }, { additionalProperties: false }), args => legion.park(projectId!, args.taskKey, args.reason, args.resumeCondition, args.resumeWhen ?? ['no_unstarted_tasks'])),
        tool('legion_reactivate', "结清旧执行/未知结果后恢复 Park 任务。", Type.Object({ taskKey: text, reason: text }, { additionalProperties: false }), args => legion.reactivate(projectId!, args.taskKey, args.reason)),
        tool('legion_models', "列配置内角色模型/容量（不含凭据）。", Type.Object({}, { additionalProperties: false }), () => config?.workers.map(w => ({ name: w.name, roles: w.roles, enabled: w.enabled, provider: w.provider, model: w.model, maxRunning: w.maxRunning, priority: w.priority })) ?? []),
        tool('legion_commander_model', "选下轮配置内 Commander 模型。", Type.Object({ worker: text }, { additionalProperties: false }), args => {
          if (!config?.workers.some(w => w.name === args.worker && w.enabled && w.roles?.includes(coordinatorRole('benchmark')))) throw new HttpError(422, 'Invalid Commander route')
          const c = legion.campaign(); c.nextWorker = args.worker; legion.saveCampaign(c); return { nextWorker: args.worker }
        }),
        tool('legion_deadline', "设截止时间（二选一）：minutes=距今分钟数，deadline=epoch ms；不猜预算。", Type.Object({ minutes: Type.Optional(Type.Integer({ minimum: 1 })), deadline: Type.Optional(Type.Integer({ minimum: 1 })) }, { additionalProperties: false }), args => legion.setDeadline(args.deadline ?? Date.now() + args.minutes! * 60000)),
        tool('legion_platform_list', "立即刷新平台清单（引擎定期刷新）。", Type.Object({}, { additionalProperties: false }), async (_args, signal) => {
          const runtime = settings()
          if (!runtime) throw Error('Runtime configuration unavailable')
          await discoverBenchmarkTasks(store, runtime, projectId!, signal)
          const adapter = benchmarkAdapter(store, projectId!)
          return { ...legion.boardSummary(), adapter, ...(adapter.kind === 'manual' ? { notice: '本 Project Scope 无匹配的平台 adapter；仅列本地任务 Graph，非远端平台清单。' } : {}) }
        }),
        tool('legion_set_platform', "登记平台脚本（工作目录或 skills 内）并立即用 list 验证。脚本契约：list→{challenges:[{unique_code,title,description,flag_count,correct_flag_count,is_completed,difficulty,total_score,container_status,container_addr}]}；submit CODE --flag=值→{correct,correct_flag_count?,total_flag_count?,duplicate?}；instances=true 另需 start CODE 与 close CODE→{closed:true}。", Type.Object({ script: text, instances: Type.Optional(Type.Boolean()) }, { additionalProperties: false }), (args, signal) => {
          const runtime = settings()
          if (!runtime) throw Error('Runtime configuration unavailable')
          return registerBenchmarkPlatform(store, runtime, projectId!, args, signal)
        }),
        tool('legion_set_tasks', "录入/更新题目（upsert，未知字段省略勿猜）；清单完整才 final=true。", Type.Object({ tasks: Type.Array(Type.Object({ taskKey: text, title: text, description: text, targets: Type.Optional(Type.Array(text)), flagCount: Type.Optional(Type.Integer({ minimum: 1 })), difficulty: Type.Optional(text), score: Type.Optional(Type.Number()), completed: Type.Optional(Type.Boolean()) }, { additionalProperties: false })), final: Type.Optional(Type.Boolean()) }, { additionalProperties: false }), args => setBenchmarkTasks(store, projectId!, args.tasks, args.final)),
        tool('legion_state', "读或存调度 STATE（仅阻塞/未完指令，不存解题情报）。", Type.Object({ summary: Type.Optional(text) }, { additionalProperties: false }), args => args.summary ? legion.saveState(projectId, 'commander', args.summary) : { state: legion.commanderState() }),
        tool('legion_wait', "结束本轮并等唤醒；through=已处理 cursor，无新增沿用旧值。", Type.Object({ through: Type.Integer({ minimum: 0 }) }, { additionalProperties: false }), args => { legion.finishCommand({ [projectId!]: args.through }, undefined, false); legion.checkpointState(projectId!, 'commander-wait'); finish(); return { waiting: true } }, true),
      ]
    }
    const isGeneral = step?.role === 'general'
    const ownsPlanning = !!step && taskTodoOwner(step, store)
    const tools: AgentTool[] = [
      ...(isGeneral || ownsPlanning ? [tool('legion_experience_search', "查留存源项目经验；非目标 Fact，须在目标核对产品/版本/范围。", Type.Object({ query: text, family: Type.Optional(text) }), args => experience().search(args.query, args.family))] : []),
      ...(isGeneral ? [tool('legion_experience_capture', "以确证源 Fact ID 保存可复用 Markdown 经验并立即更新 FTS5；不将猜测写成确证。", Type.Object({ family: text, title: text, body: text, factIds: Type.Array(text, { minItems: 1 }) }), args => experience().capture(project(), args))] : []),
      ...(isGeneral ? [tool('legion_state', "读或中途暂存 STATE（最终 STATE 由 legion_plan_done 保存）。", Type.Object({ summary: Type.Optional(text) }), args => args.summary ? legion.saveState(projectId, actor, args.summary) : { state: store.assignment(store.run(actor))?.handoff ?? '' }), benchmarkRoster] : []),
      tool('legion_message', "发持久消息：receiver 填 commander/taskPlanner/Step ID/Run ID；pending/queued≠已处理。", Type.Object({ receiver: text, type: messageType, content: text }), args => legion.message(project(), actor, args.receiver, args.type ?? 'MESSAGE', args.content)),
      tool('legion_inbox', "读持久消息及投递状态；消息非 Fact。", Type.Object({}), () => legion.messages(project(), actor)),
      ...(!isGeneral ? [tool('legion_wait', "等新图事件或待收消息；连续等时 after 填上次 cursor。", Type.Object({ after: Type.Optional(Type.Integer({ minimum: 0 })) }), (args, signal) => legion.wait(project(), actor, args.after ?? store.run(actor).deliveredGraphCursor ?? 0, signal))] : []),
    ]
    if (ownsPlanning) {
      const scoped = store.forGraph(projectId!, step!.graphId!)
      const acceptBenchmark = (args: { evidenceIds: string[] }) => {
        const current = scoped.node<Goal>(projectId!, step!.goalId, 'goal')
        if (current.status === 'achieved') { finish(); return current }
        verifyGoalEvidence(scoped, args.evidenceIds)
        const record = store.db.prepare('SELECT data FROM legion_tasks WHERE project_id=? AND task_key=?').get(projectId!, step!.taskKey!)
        const task = record ? JSON.parse(String(record.data)) : undefined
        if (benchmarkAdapter(store, projectId!).submissionApi) throw new HttpError(409, `Platform confirms ${task?.platformMetadata?.correct_flag_count ?? '?'}/${task?.platformMetadata?.flag_count ?? '?'} flags; the engine accepts the root Goal itself once every flag is accepted`)
        return store.transaction(() => {
          const owner = store.assignment(store.run(actor))!; owner.status = 'done'
          if (isGraphPlannerRole(owner.role)) store.savePlanner(owner as GraphPlanner); else store.saveNode(owner as Step)
          finish()
          // A flag task without any submission interface cannot be verified: keep the candidate as evidence only.
          if (task?.platformMetadata?.flag_count > 0) {
            store.db.prepare("UPDATE legion_tasks SET data=json_set(data,'$.completionUnknown',json('true')) WHERE project_id=? AND task_key=?").run(projectId!, step!.taskKey!)
            for (const other of scoped.nodes<Step>(projectId!, ['step']).filter(s => s.id !== owner.id && ['pending', 'running', 'paused'].includes(s.status))) scoped.updateStep(projectId!, other.id, { status: 'cancelled' })
            legion.notify(projectId!, 'unknown:' + step!.taskKey, `题目 ${step!.taskKey} 有候选 Flag（Fact ${args.evidenceIds.join(',')}），但本 Project 无提交接口，无法验收（completion unknown），请人工确认。`)
            return { completionUnknown: true, goalStatus: 'open' }
          }
          return scoped.updateGoal(projectId!, step!.goalId, { status: 'achieved', evidenceIds: args.evidenceIds })
        })
      }
      if (isGeneral) {
        tools.push(
          tool('legion_goal', "新建 SubGoal；parentId 省略为根 Goal。", Type.Object({ description: text, parentId: Type.Optional(text) }, { additionalProperties: false }), args => scoped.addGoal(projectId!, args.description, args.parentId ?? step!.goalId, actor)),
          tool('legion_update_goal', "修订/验收/取消 SubGoal（改 description 默认 amend，replace 重做；关闭/验收自动取消下属未完 Step）；无提交接口时用 status=\"achieved\"+evidenceIds 验收根 Goal。", Type.Object({ id: text, description: Type.Optional(text), status: Type.Optional(Type.Union([Type.Literal('open'), Type.Literal('achieved'), Type.Literal('cancelled')])), evidenceIds: Type.Optional(Type.Array(text, { minItems: 1 })), mode: Type.Optional(Type.Union([Type.Literal('amend'), Type.Literal('replace')])) }, { additionalProperties: false }), args => {
            if (args.id === step!.goalId && args.status === 'achieved') {
              const goal = scoped.node<Goal>(projectId!, args.id, 'goal')
              if (args.description !== undefined && args.description !== goal.description) throw new HttpError(422, 'Root goal description is immutable')
              return acceptBenchmark({ evidenceIds: args.evidenceIds ?? goal.evidenceIds })
            }
            if (args.status === 'achieved') verifyGoalEvidence(scoped, args.evidenceIds ?? scoped.node<Goal>(projectId!, args.id, 'goal').evidenceIds)
            return scoped.updateGoal(projectId!, args.id, { mode: 'amend', ...args, expectedVersion: scoped.node<Goal>(projectId!, args.id, 'goal').version })
          }, args => args.id === step!.goalId && args.status === 'achieved'),
          ...todoTools(),
        )
      } else {
        if (!benchmarkAdapter(store, projectId!).submissionApi) tools.push(
          tool('legion_update_goal', "无提交接口时，根 Goal 确证后用 status=\"achieved\"+evidenceIds 验收。", Type.Object({ id: text, status: Type.Literal('achieved'), evidenceIds: Type.Array(text, { minItems: 1 }) }, { additionalProperties: false }), args => {
            if (args.id !== step!.goalId) throw new HttpError(403, 'Only General manages SubGoals')
            return acceptBenchmark({ evidenceIds: args.evidenceIds })
          }, true),
        )
        tools.push(supersedeTool())
      }
    }
    if (!isGeneral && benchmarkAdapter(store, projectId!).submissionApi) tools.push(tool('submit_flag', "提交本题 Flag 并立即入库；有容器先确认 available（stopped 会假拒收）；未满继续，全通过即 completed 自动收尾。", Type.Object({ flag: Type.String({ minLength: 1, maxLength: 4096 }) }, { additionalProperties: false }), async (args, signal) => {
      if (!config) throw new Error('Runtime configuration unavailable')
      const result = await submitBenchmarkFlag(store, config, projectId!, step!.taskKey!, args.flag, signal, actor)
      if (result.completed) finish()
      return result
    }, (_args, result) => !!result.completed))
    tools.push(handoffTool())
    if (isGeneral && ownsPlanning) tools.push(...plannerRoundTools('benchmark'))
    if (ownsPlanning) tools.push(taskStopTool('Soldier'))
    return tools
  }

  // ── Standard mode: main / planner / worker ─────────────────────────────────
  if (isCoordinator) {
    const scope: Record<string, TSchema> = { projectId: Type.String() }
    return [
      tool('legion_evidence_read', "分页读本 Project 留存且校验 hash 的 Artifact；二进制为 base64，不依赖 producer Run/Session。", Type.Object({ ...scope, artifactId: text, offset: Type.Optional(Type.Integer({ minimum: 0 })), length: Type.Optional(Type.Integer({ minimum: 1, maximum: 7600 })) }, { additionalProperties: false }), (args, signal) => { if (!config) throw new Error('Runtime configuration unavailable'); return new ProjectEvidence(store, config.workspaceRoot).readPage(project(args), args.artifactId, args.offset, args.length, signal) }),
      tool('legion_read_run', "先读 Audit 摘要索引；query 搜索，after/before 分页，eventId 展开单条原文。默认不含 Thinking/重复参数。", Type.Object({ ...scope, runId: text, after: Type.Optional(Type.Integer({ minimum: 0 })), before: Type.Optional(Type.Integer({ minimum: 1 })), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })), query: Type.Optional(text), eventId: Type.Optional(Type.Integer({ minimum: 1 })), includeThinking: Type.Optional(Type.Boolean()) }, { additionalProperties: false }), args => readRunTrace(store, project(args), args.runId, args, undefined)),
      tool('legion_experience_search', "查留存源项目经验；非目标 Fact，须在目标核对产品/版本/范围。", Type.Object({ query: text, family: Type.Optional(text) }), args => experience().search(args.query, args.family)),
      tool('legion_experience_capture', "以确证源 Fact ID 保存可复用 Markdown 经验并立即更新 FTS5；不将猜测写成确证。", Type.Object({ ...scope, family: text, title: text, body: text, factIds: Type.Array(text, { minItems: 1 }) }), args => experience().capture(project(args), args)),
      tool('legion_state', "读或中途暂存 STATE（最终 STATE 由 legion_finish 保存）。", Type.Object({ summary: Type.Optional(text) }), args => args.summary ? legion.saveState(projectId, actor, args.summary) : { state: legion.campaign().state }),
      tool('legion_roster', "发消息前查本 Project 活动 Run ID、角色、任务；不含凭据/外部执行。", Type.Object(scope), args => [...store.runsByStatus('running', project(args)), ...store.runsByStatus('paused', project(args))].filter(run => run.stepId).map(run => { const s = store.node<Step>(project(args), run.stepId!, 'step'); return { runId: run.id, stepId: s.id, role: s.role, taskKey: s.taskKey, status: run.status, worker: run.worker } })),
      tool('legion_message', "发持久消息：receiver 填 commander/taskPlanner/Step ID/Run ID，type 默认 MESSAGE；pending/queued≠已处理。", Type.Object({ ...scope, receiver: text, type: messageType, content: text }), args => legion.message(project(args), actor, args.receiver, args.type ?? 'MESSAGE', args.content)),
      tool('legion_inbox', "读本人的持久消息及实际投递状态；消息未验证，不是 Fact。", Type.Object(scope), args => legion.messages(project(args), actor)),
      tool('legion_hint', "将用户指令写成该 Graph 的未验证 Hint，会唤醒 Planner。", Type.Object({ projectId: text, graphId: text, content: text }), args => store.forGraph(project(args), args.graphId).addInput(project(args), 'hint', args.content, 'main')),
      tool('legion_commander_model', "选下轮配置内 Main 模型，存 STATE 并等本轮结清；不建 key 池/模型 fallback。", Type.Object({ worker: text }), args => {
        if (!config?.workers.some(w => w.name === args.worker && w.enabled && w.roles?.includes(coordinatorRole('standard')))) throw new HttpError(422, 'Invalid Main route')
        const c = legion.campaign(); c.nextWorker = args.worker; legion.saveCampaign(c); return { nextWorker: args.worker }
      }),
      tool('legion_models', "读配置内角色模型/容量，不含凭据；provider 轮询仍由 DSH 管。", Type.Object({}), () => config?.workers.map(w => ({ name: w.name, roles: w.roles, provider: w.provider, model: w.model, enabled: w.enabled, maxRunning: w.maxRunning, priority: w.priority })) ?? []),
      tool('legion_read_changes', "分页读 Project FGS 增量；legion_finish 仅可确认已交付 cursor，读取≠处理。", Type.Object({ projectId: text, graphId: Type.Optional(text), after: Type.Optional(Type.Integer({ minimum: 0 })), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })) }), args => args.graphId ? store.forGraph(project(args), args.graphId).graphDelta(project(args), args.after, args.limit) : legion.readChanges(project(args), args.after, args.limit)),
      tool('legion_read_node', "读当前 FGS 节点/关联 Fact 摘要；detail=doc 展开 Doc/Evidence/Report 引用，legion_evidence_read 读原字节。", Type.Object({ projectId: text, id: text, detail: Type.Optional(Type.Union([Type.Literal('summary'), Type.Literal('doc')])) }), args => store.readNode(args.projectId, args.id, args.detail)),
      tool('legion_park', "搁置任务，写明阻塞与恢复条件；只请求停止，不代表已停。", Type.Object({ projectId: text, taskKey: text, reason: text, resumeCondition: text, resumeWhen: Type.Optional(parkResumeWhenSchema) }), args => legion.park(args.projectId, args.taskKey, args.reason, args.resumeCondition, args.resumeWhen)),
      tool('legion_reactivate', "仅旧执行已停、未知结果已结清后恢复任务。", Type.Object({ projectId: text, taskKey: text, reason: text }), args => legion.reactivate(args.projectId, args.taskKey, args.reason)),
      tool('legion_stop', "方向耗尽且无未结工作才停止 Project，不宣称成功；TodoList/FGS 保留，用户 Hint 或手动恢复可继续。", Type.Object({ reason: text, state: text }, { additionalProperties: false }), args => {
        const steps = store.nodes<Step>(projectId!, ['step'])
        if (steps.some(s => !s.deleted && (['pending', 'running', 'paused'].includes(s.status) || s.handoffPending || s.replacementPending)) || store.runsByStatus('unknown', projectId!).length) throw new HttpError(409, 'Unsettled work prevents Project stop')
        if (store.runsByStatus('failed', projectId!).some(r => r.stepId && !r.pendingTools.length && recoverableModelFailure(r.failureCode))) throw new HttpError(409, 'Recoverable work prevents Project stop')
        legion.saveState(projectId, 'commander', args.state)
        legion.saveCampaign({ ...legion.campaign(), endgame: args.reason })
        store.setStatus(projectId!, 'stopped')
        finish()
        return { status: 'stopped', reason: args.reason }
      }, true),
      tool('legion_finish', "保存 STATE、确认已处理的 cursor 并结束本轮；Project 继续运行。", Type.Object({ processed: Type.Record(Type.String(), Type.Integer({ minimum: 0 })), state: text }), args => { const saved = legion.finishCommand(args.processed, args.state, false); finish(); return saved }, true),
    ]
  }

  if (step?.role === 'planner') {
    const scoped = store.forGraph(projectId!, step.graphId!)
    const ownsPlanning = taskTodoOwner(step, store)
    const acceptStandard = (args: { evidenceIds: string[] }) => {
      verifyGoalEvidence(scoped, args.evidenceIds)
      const current = scoped.node<Goal>(projectId!, step.goalId, 'goal')
      return store.transaction(() => {
        const owner = store.assignment(store.run(actor))!; owner.status = 'done'
        store.savePlanner(owner as GraphPlanner)
        const goal = scoped.updateGoal(projectId!, step.goalId, { status: 'achieved', evidenceIds: args.evidenceIds })
        finish()
        return goal
      })
    }
    const tools: AgentTool[] = [
      tool('legion_experience_search', "查留存源项目经验；非目标 Fact，须在目标核对产品/版本/范围。", Type.Object({ query: text, family: Type.Optional(text) }), args => experience().search(args.query, args.family)),
      tool('legion_experience_capture', "以确证源 Fact ID 保存可复用 Markdown 经验并立即更新 FTS5；不将猜测写成确证。", Type.Object({ family: text, title: text, body: text, factIds: Type.Array(text, { minItems: 1 }) }), args => experience().capture(project(), args)),
      tool('legion_state', "读或中途暂存 STATE（最终 STATE 由 legion_plan_done 保存）。", Type.Object({ summary: Type.Optional(text) }), args => args.summary ? legion.saveState(projectId, actor, args.summary) : { state: store.assignment(store.run(actor))?.handoff ?? '' }),
      tool('legion_roster', "发消息前查本 Project 活动 Run ID、角色、任务；不含凭据/外部执行。", Type.Object({}), () => [...store.runsByStatus('running', project()), ...store.runsByStatus('paused', project())].filter(run => run.stepId).map(run => { const s = store.node<Step>(project(), run.stepId!, 'step'); return { runId: run.id, stepId: s.id, role: s.role, taskKey: s.taskKey, status: run.status, worker: run.worker } })),
      tool('legion_message', "发持久消息：receiver 填 commander/taskPlanner/Step ID/Run ID，type 默认 MESSAGE；pending/queued≠已处理。", Type.Object({ receiver: text, type: messageType, content: text }), args => legion.message(project(), actor, args.receiver, args.type ?? 'MESSAGE', args.content)),
      tool('legion_inbox', "读本人的持久消息及实际投递状态；消息未验证，不是 Fact。", Type.Object({}), () => legion.messages(project(), actor)),
    ]
    if (ownsPlanning) {
      tools.push(
        tool('legion_goal', "新建 SubGoal；parentId 省略为根 Goal。", Type.Object({ description: text, parentId: Type.Optional(text) }, { additionalProperties: false }), args => scoped.addGoal(projectId!, args.description, args.parentId ?? step.goalId, actor)),
        tool('legion_update_goal', "修订/验收/取消 SubGoal（改 description 默认 amend，replace 重做；关闭/验收自动取消下属未完 Step）；根 Goal 用 status=\"achieved\"+evidenceIds 验收并收尾。", Type.Object({ id: text, description: Type.Optional(text), status: Type.Optional(Type.Union([Type.Literal('open'), Type.Literal('achieved'), Type.Literal('cancelled')])), evidenceIds: Type.Optional(Type.Array(text, { minItems: 1 })), mode: Type.Optional(Type.Union([Type.Literal('amend'), Type.Literal('replace')])) }, { additionalProperties: false }), args => {
          if (args.id === step.goalId && args.status === 'achieved') {
            const goal = scoped.node<Goal>(projectId!, args.id, 'goal')
            if (args.description !== undefined && args.description !== goal.description) throw new HttpError(422, 'Root goal description is immutable')
            return acceptStandard({ evidenceIds: args.evidenceIds ?? goal.evidenceIds })
          }
          if (args.status === 'achieved') verifyGoalEvidence(scoped, args.evidenceIds ?? scoped.node<Goal>(projectId!, args.id, 'goal').evidenceIds)
          return scoped.updateGoal(projectId!, args.id, { mode: 'amend', ...args, expectedVersion: scoped.node<Goal>(projectId!, args.id, 'goal').version })
        }, args => args.id === step.goalId && args.status === 'achieved'),
      )
    }
    tools.push(tool('legion_report', "请求 Finding 报告，默认由原 Worker 写；原上下文不可用或需独立整合才设 independent=true。", Type.Object({ findingId: text, independent: Type.Optional(Type.Boolean()) }, { additionalProperties: false }), args => store.requestFindingReport(projectId!, args.findingId, args.independent)))
    if (ownsPlanning) tools.push(...todoTools())
    tools.push(handoffTool())
    if (ownsPlanning) tools.push(...plannerRoundTools('standard'), taskStopTool('Worker'))
    return tools
  }

  // Standard worker: pure Step Executor (never owns planning/Todo/Goal/Roster/Experience)
  return [
    tool('legion_message', "发持久消息：receiver 填 commander/taskPlanner/Step ID/Run ID，type 默认 MESSAGE；pending/queued≠已处理。", Type.Object({ receiver: text, type: messageType, content: text }), args => legion.message(project(), actor, args.receiver, args.type ?? 'MESSAGE', args.content)),
    tool('legion_inbox', "读本人的持久消息及实际投递状态；消息未验证，不是 Fact。", Type.Object({}), () => legion.messages(project(), actor)),
    tool('legion_wait', "等新的图事件或待收消息，随本活动取消；连续等待时 after 填上次返回的 cursor。", Type.Object({ after: Type.Optional(Type.Integer({ minimum: 0 })) }), (args, signal) => legion.wait(project(), actor, args.after ?? store.run(actor).deliveredGraphCursor ?? 0, signal)),
    handoffTool(),
  ]
}
