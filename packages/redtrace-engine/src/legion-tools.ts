import { recoverableModelFailure } from './model-recovery.ts'
import {readRunTrace} from './run-trace.ts'
import { coordinatorRole, executionRole, executorRole, isGraphPlannerRole } from '../../redtrace-dsh/src/roles.ts'
import { specialistSchema, parkResumeWhenSchema } from './graph-contracts.ts'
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
  const experience = () => { if (!config) throw new Error('Runtime configuration unavailable'); return new LegionExperience(isCoordinator ? store : store.forGraph(projectId!, store.run(actor).graphId!), config.workspaceRoot) }
  const todoItems = Type.Array(Type.Object({ content: Type.String(), status: Type.Union(['pending', 'in_progress', 'completed'].map(s => Type.Literal(s))), acceptance: Type.Optional(text), stepIds: Type.Optional(Type.Array(text, { uniqueItems: true })), factIds: Type.Optional(Type.Array(text, { uniqueItems: true })) }, { additionalProperties: false }))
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
    if (!fact.evidence.some(e => e.runId && e.toolCallId && store.db.prepare("SELECT 1 FROM audit_events WHERE project_id=? AND run_id=? AND json_extract(data,'$.graph_id')=? AND json_extract(data,'$.kind')='tool.completed' AND (json_extract(data,'$.tool_call_id')=? OR json_extract(data,'$.call_id')=?)").get(projectId!, e.runId, fact.graphId!, e.toolCallId, e.toolCallId))) throw new HttpError(422, 'Fact ' + fact.id + ' has no retained evidence or real tool result; publish a linked correction with evidence.path or runId+toolCallId before acceptance')
  }
  const verifyGoalEvidence = (scoped: Store, ids: string[]) => {
    for (const id of ids) {
      const node = scoped.node(projectId!, id)
      for (const factId of node.kind === 'finding' ? node.factIds : [id]) verifyFact(scoped.node(projectId!, factId, 'fact'))
    }
  }
  const stepDefinition = { description: text, sourceIds: Type.Array(text, { minItems: 1, uniqueItems: true }), goalId: Type.Optional(text), dependsOn: Type.Optional(Type.Array(text, { uniqueItems: true })), coverage: Type.Optional(text), specialist: Type.Optional(specialistSchema), priority: Type.Optional(Type.Integer()), executionProfile: Type.Optional(Type.Union([Type.Literal('direct'), Type.Literal('isolated')])) }
  const handoffTool = () => tool('legion_handoff', "存 STATE 后请求新 Agent/Run；旧执行停止、工具结果全结清才自动接力，不重放未知动作。", Type.Object({ summary: text, nextWorker: Type.Optional(text) }), args => {
    if (args.nextWorker && !config?.workers.some(w => w.enabled && w.name === args.nextWorker && w.roles?.includes(executionRole(store.project(projectId!).mode, store.assignment(store.run(actor))?.role)))) throw new HttpError(422, 'Replacement worker must be enabled and support the same role')
    return legion.queueHandoff(actor, args.summary, args.nextWorker)
  })
  const taskStopTool = (executorLabel: 'Soldier' | 'Worker') => {
    const scoped = store.forGraph(projectId!, step!.graphId!)
    return tool('legion_task_stop', `仅攻击面耗尽时止损（永久取消整题，不宣称达成）；平台 409/实例启动慢/调度暂缓禁调，改发 HELP；先结清/取消其他 ${executorLabel}，保留 Fact/TodoList/Trace。`, Type.Object({ reason: text, state: text }, { additionalProperties: false }), args => {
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
      tool('TodoWrite', "替换本任务 Graph 完整 TodoList；阶段完成须 Fact 验证，不凭 Step 结束。", Type.Object({ todos: todoItems }, { additionalProperties: false }), args => { plans.replace(graphId, args.todos, verifyFact); return { saved: true } }),
    ]
  }
  const supersedeTool = () => {
    const scoped = store.forGraph(projectId!, step!.graphId!)
    return tool('legion_supersede_fact', "作废被新证据推翻或外推超出实测范围的 Fact，原文留审计；失去全部支撑的 Finding 一并作废，自动取消依赖它们的排队 Step、重开以它们验收的阶段 Goal；runningStepIds 由你修订或取消，weakenedFindingIds 需补证。reason 写矛盾及仍成立的观察。", Type.Object({ factId: text, reason: text, replacementFactId: Type.Optional(text) }, { additionalProperties: false }), args => scoped.supersedeFact(projectId!, args.factId, { reason: args.reason, by: args.replacementFactId }))
  }
  const plannerRoundTools = (mode: 'benchmark' | 'standard') => {
    const scoped = store.forGraph(projectId!, step!.graphId!)
    const executorLabel = mode === 'benchmark' ? 'Soldier' : 'Worker'
    const spawnOne = (item: any) => legion.spawn(projectId!, { ...item, role: executorRole(mode), graphId: step!.graphId!, taskKey: step!.taskKey!, parentRunId: actor })
    const dispatch = (args: any) => {
      // One repeat must not discard the rest of the batch; any other error leaves nothing queued.
      if (Array.isArray(args.steps)) return store.transaction(() => {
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
      if (typeof args.description !== 'string' || !Array.isArray(args.sourceIds) || !args.sourceIds.length) throw new HttpError(422, 'Provide steps[] or description + sourceIds')
      return spawnOne(args)
    }
    const singleStepSchema = Type.Object(stepDefinition, { additionalProperties: false })
    const stepToolSchema = Type.Object({
      ...stepDefinition,
      description: Type.Optional(text),
      sourceIds: Type.Optional(Type.Array(text, { minItems: 1 })),
      steps: Type.Optional(Type.Array(singleStepSchema, { minItems: 1, maxItems: 8 })),
    }, { additionalProperties: false })
    return [
      tool('legion_step', mode === 'benchmark'
        ? "本任务排队 Step（支持 steps 数组一次批量提交多个独立方向，或单条参数）：sourceIds 为已有证据，dependsOn 等前置 Step 完成并有 Fact 才 claim，不等执行。coverage 写“目标/参数|方法”稳定短键：同键或同内容且无新 sourceIds 的 Step 不重派，批量时列入 duplicates。一条连续攻击链是一个 Step；运行中的 Step 补充信息用 legion_message 或 amend，独立方向仍并行。"
        : "本任务排队 Step（推荐用 steps 数组一次批量提交最多 8 个独立方向，也兼容单条参数）：sourceIds 为已有证据，dependsOn 等前置 Step 完成并有 Fact 才 claim，不等执行。coverage 写“目标/参数|方法”稳定短键：同键或同内容且无新 sourceIds 的 Step 不重派，批量时列入 duplicates。",
        stepToolSchema, dispatch),
      tool('legion_update_step', `修订、重试或取消本任务 ${executorLabel} Step；重试前检查 Trace/输出，不改其他任务。`, Type.Object({ id: text, expectedVersion: Type.Integer({ minimum: 1 }), description: Type.Optional(text), sourceIds: Type.Optional(Type.Array(text, { minItems: 1 })), status: Type.Optional(Type.Union([Type.Literal('pending'), Type.Literal('cancelled')])), mode: Type.Optional(Type.Union([Type.Literal('amend'), Type.Literal('replace')])) }, { additionalProperties: false }), args => {
        const target = scoped.node<Step>(projectId!, args.id, 'step')
        if (target.id === step!.id) throw new HttpError(422, 'Use legion_plan_done to finish a planning round')
        return scoped.updateStep(projectId!, args.id, args, 'planner_cancelled')
      }),
      supersedeTool(),
      tool('legion_read_run', "先读 Audit 摘要索引；query 搜索，after/before 分页，eventId 展开单条原文。默认不含 Thinking/重复参数。", Type.Object({ runId: text, after: Type.Optional(Type.Integer({ minimum: 0 })), before: Type.Optional(Type.Integer({ minimum: 1 })), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })), query: Type.Optional(text), eventId: Type.Optional(Type.Integer({ minimum: 1 })), includeThinking: Type.Optional(Type.Boolean()) }, { additionalProperties: false }), args => readRunTrace(store, projectId!, args.runId, args, step!.graphId ?? undefined)),
      tool('legion_triggers', "分页读未处理 Graph 事件；读取仅交付，不确认处理。", Type.Object({ after: Type.Optional(Type.Integer({ minimum: 0 })), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })) }, { additionalProperties: false }), args => {
        const planner = store.assignment(store.run(actor)) as GraphPlanner
        if (args.after !== undefined && args.after > planner.cursor.delivered) throw new HttpError(422, 'Cannot skip undelivered events')
        return store.plannerEvents(planner, args.after, args.limit)
      }),
      tool('legion_plan_done', `保存确证 STATE 并立即结束本轮；${executorLabel} 独立继续，未处理事件唤醒原 Planner，不等 ${executorLabel}。`, Type.Object({ state: text, through: Type.Integer({ minimum: 0 }) }, { additionalProperties: false }), args => {
        const saved = store.completePlanning(actor, args.through, args.state)
        finish()
        return saved
      }, true),
    ]
  }

  // ── Benchmark mode: commander / general / soldier ──────────────────────────
  if (benchmark) {
    const activeStatuses = new Set(['running', 'paused', 'unknown'])
    const benchmarkRoster = tool('legion_roster', "读真实 Soldier/General Run（活跃优先、最新在前，可按 taskKey/activeOnly 过滤），不把自述作 Fact。", Type.Object({ taskKey: Type.Optional(text), activeOnly: Type.Optional(Type.Boolean()) }, { additionalProperties: false }), args => readWorkerInstances(store, projectId!, { limit: 100, includeActive: true }).workers
      .filter(w => (isCoordinator || w.graphId === step?.graphId) && (!args.taskKey || w.taskKey === args.taskKey) && (!args.activeOnly || activeStatuses.has(w.status)))
      .sort((a, b) => Number(activeStatuses.has(b.status)) - Number(activeStatuses.has(a.status)) || b.cursor - a.cursor)
      .map(w => ({ runId: w.id, label: w.label, stepId: w.stepId, role: w.role, specialist: w.specialist, taskKey: w.taskKey, status: w.status, worker: w.worker, facts: w.facts, tokens: w.tokens, elapsedMs: w.elapsedMs, predecessorRunId: w.predecessorRunId, error: w.error })))
    if (isCoordinator) {
      return [
        benchmarkRoster,
        tool('legion_board', "精简 Board；taskKey 聚焦，detail=true 查单题 FGS Fact 标题、攻击面、Todo、活跃 Run 与恢复条件。", Type.Object({ taskKey: Type.Optional(text), detail: Type.Optional(Type.Boolean()) }, { additionalProperties: false }), args => ({ ...legion.boardSummary(args.taskKey, args.detail), capacity: { ...legion.questionCapacity(settings()?.maxBenchmarkTasks ?? null), maxProjectWorkers: settings()?.maxProjectWorkers, maxRunningProjects: settings()?.maxRunningProjects, runningWorkers: Number(store.db.prepare("SELECT COUNT(*) AS n FROM runs WHERE status='running'").get()!.n), runningCommanders: Number(store.db.prepare("SELECT COUNT(*) AS n FROM project_campaigns WHERE json_extract(data,'$.status')='running'").get()!.n) } })),
        tool('legion_read_run', "查本 Project 指定 Soldier/General 的 Audit 摘要索引；query 搜索，after/before 分页，eventId 展开单条原文。默认不含 Thinking/重复参数。", Type.Object({ runId: text, after: Type.Optional(Type.Integer({ minimum: 0 })), before: Type.Optional(Type.Integer({ minimum: 1 })), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })), query: Type.Optional(text), eventId: Type.Optional(Type.Integer({ minimum: 1 })), includeThinking: Type.Optional(Type.Boolean()) }, { additionalProperties: false }), args => readRunTrace(store, projectId!, args.runId, args, undefined)),
        tool('legion_read_node', "只读单题 FGS 节点与关联 Fact 摘要；detail=doc 展开 Doc/Evidence 引用（不改图）。", Type.Object({ id: text, detail: Type.Optional(Type.Union([Type.Literal('summary'), Type.Literal('doc')])) }, { additionalProperties: false }), args => store.readNode(projectId!, args.id, args.detail)),
        tool('legion_read_changes', "分页读调度增量（latest=true 直取最新）；处理后在 legion_wait 确认 cursor。", Type.Object({ after: Type.Optional(Type.Integer({ minimum: 0 })), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })), latest: Type.Optional(Type.Boolean()) }, { additionalProperties: false }), args => legion.readCommandChanges(projectId!, args.after, args.limit, args.latest)),
        tool('legion_inbox', "读未处理持久消息；送达不等于证据。", Type.Object({}, { additionalProperties: false }), () => legion.messages(projectId!, 'commander').filter(m => m.status !== 'admitted')),
        tool('legion_message', "向活动 Soldier/General 发战术纠偏、分工协调、跨题情报，或原文转发用户指令。", Type.Object({ receiver: text, type: Type.Union(['HELP', 'REPORT', 'MESSAGE'].map(v => Type.Literal(v))), content: text }, { additionalProperties: false }), args => legion.message(projectId!, 'commander', args.receiver, args.type, args.content)),
        tool('legion_hint', "按 taskKey 向题目 Graph 写入持久未验证 Hint（跨重启保留、同题 Soldier 共享可见），用于换角度协同、战术纠偏或跨题情报转达；不改 Fact/Todo。", Type.Object({ taskKey: text, content: text }, { additionalProperties: false }), args => {
          const graph = store.projectGraphs(projectId!).find(g => g.taskKey === args.taskKey)
          if (!graph) throw new HttpError(404, 'Provide the taskKey of an existing task')
          return store.forGraph(projectId!, graph.id).addInput(projectId!, 'hint', args.content, 'commander')
        }),
        tool('legion_spawn', "引擎自动按序填满空题位；你用于：换角度增援（写清与同伴不同的具体方向与已排除前提，同题增援自动低优先级让路未开新题）、用户点名优先派题、手动升级 General 及重开已取消题。", Type.Object({ taskKey: text, role: Type.Union(['soldier', 'general'].map(v => Type.Literal(v))), mission: text, executionProfile: Type.Optional(Type.Union([Type.Literal('direct'), Type.Literal('isolated')])) }, { additionalProperties: false }), args => {
          let graph = store.projectGraphs(projectId!).find(g => g.taskKey === args.taskKey)
          graph ??= store.createGraph(projectId!, { taskKey: args.taskKey, title: args.taskKey, origin: args.taskKey, goal: '解决“' + args.taskKey + '”' })
          const goal = store.node<Goal>(projectId!, graph.goalId, 'goal')
          if (goal.status === 'cancelled') {
            store.forGraph(projectId!, graph.id).updateGoal(projectId!, goal.id, { status: 'open', expectedVersion: goal.version })
            // Its own Planner resumes with the reopened Goal; no second owner.
            if (graph.planner) return store.projectGraph(projectId!, graph.id).planner
          }
          return legion.spawn(projectId!, { role: args.role, taskKey: args.taskKey, description: args.mission, graphId: graph.id, sourceIds: [graph.originId], goalId: graph.goalId, executionProfile: args.executionProfile }, settings()?.maxBenchmarkTasks ?? null)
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
        tool('legion_park', "搁置题目并自动关实例；resumeWhen 任一触发后 wake:yes；省略=no_unstarted_tasks（无未开题时轮流唤醒），platform_progress/instance_changed/new_fact=本题变化，other_tasks_terminal=其余题终结，manual=仅人工", Type.Object({ taskKey: text, reason: text, resumeCondition: text, resumeWhen: Type.Optional(parkResumeWhenSchema) }, { additionalProperties: false }), args => legion.park(projectId!, args.taskKey, args.reason, args.resumeCondition, args.resumeWhen ?? ['no_unstarted_tasks'])),
        tool('legion_reactivate', "旧执行/未知结果结清后恢复 Park 任务。", Type.Object({ taskKey: text, reason: text }, { additionalProperties: false }), args => legion.reactivate(projectId!, args.taskKey, args.reason)),
        tool('legion_models', "列出配置内角色模型/容量，不含凭据。", Type.Object({}, { additionalProperties: false }), () => config?.workers.map(w => ({ name: w.name, roles: w.roles, enabled: w.enabled, provider: w.provider, model: w.model, maxRunning: w.maxRunning, priority: w.priority })) ?? []),
        tool('legion_commander_model', "选择下轮配置内 Commander 模型。", Type.Object({ worker: text }, { additionalProperties: false }), args => {
          if (!config?.workers.some(w => w.name === args.worker && w.enabled && w.roles?.includes(coordinatorRole('benchmark')))) throw new HttpError(422, 'Invalid Commander route')
          const c = legion.campaign(); c.nextWorker = args.worker; legion.saveCampaign(c); return { nextWorker: args.worker }
        }),
        tool('legion_deadline', "显式设置截止时间，二选一：minutes=从现在起的分钟数（任务描述给出赛事时长时用），deadline=epoch 毫秒。不猜预算。", Type.Object({ minutes: Type.Optional(Type.Integer({ minimum: 1 })), deadline: Type.Optional(Type.Integer({ minimum: 1 })) }, { additionalProperties: false }), args => legion.setDeadline(args.deadline ?? Date.now() + args.minutes! * 60000)),
        tool('legion_platform_list', "立即刷新平台清单（引擎本身定期刷新）。", Type.Object({}, { additionalProperties: false }), async (_args, signal) => {
          const runtime = settings()
          if (!runtime) throw Error('Runtime configuration unavailable')
          await discoverBenchmarkTasks(store, runtime, projectId!, signal)
          const adapter = benchmarkAdapter(store, projectId!)
          return { ...legion.boardSummary(), adapter, ...(adapter.kind === 'manual' ? { notice: '本 Project Scope 无匹配的平台 adapter；仅列本地任务 Graph，非远端平台清单。' } : {}) }
        }),
        tool('legion_set_platform', "登记平台脚本（Project 工作目录或 skills 内）并立即执行 list，失败即拒绝。契约：list→{challenges:[{unique_code,title,description,flag_count,correct_flag_count,is_completed,difficulty,total_score,container_status,container_addr}]}；submit CODE --flag=值→{correct,correct_flag_count?,total_flag_count?,duplicate?}；instances=true 时另需 start CODE / close CODE（返回 {closed:true}）", Type.Object({ script: text, instances: Type.Optional(Type.Boolean()) }, { additionalProperties: false }), (args, signal) => {
          const runtime = settings()
          if (!runtime) throw Error('Runtime configuration unavailable')
          return registerBenchmarkPlatform(store, runtime, projectId!, args, signal)
        }),
        tool('legion_set_tasks', "录入/更新来自文件或网页的题目（按 taskKey upsert，不删除未列出题，未知字段省略勿猜）；清单完整时 final=true，否则项目不会结束。", Type.Object({ tasks: Type.Array(Type.Object({ taskKey: text, title: text, description: text, targets: Type.Optional(Type.Array(text)), flagCount: Type.Optional(Type.Integer({ minimum: 1 })), difficulty: Type.Optional(text), score: Type.Optional(Type.Number()), completed: Type.Optional(Type.Boolean()) }, { additionalProperties: false })), final: Type.Optional(Type.Boolean()) }, { additionalProperties: false }), args => setBenchmarkTasks(store, projectId!, args.tasks, args.final)),
        tool('legion_state', "仅交接时读调度 STATE；summary 保存阻塞、未完指令，不存解题情报。", Type.Object({ summary: Type.Optional(text) }, { additionalProperties: false }), args => args.summary ? legion.saveState(projectId, 'commander', args.summary) : { state: legion.commanderState() }),
        tool('legion_wait', "through=已处理增量 cursor；无新增沿用已确认值。结束本轮，保留 Session、释放执行槽；有用户消息或异常通知才再唤醒。", Type.Object({ through: Type.Integer({ minimum: 0 }) }, { additionalProperties: false }), args => { legion.finishCommand({ [projectId!]: args.through }, undefined, false); legion.checkpointState(projectId!, 'commander-wait'); finish(); return { waiting: true } }, true),
      ]
    }
    const isGeneral = step?.role === 'general'
    const ownsPlanning = !!step && taskTodoOwner(step, store)
    const tools: AgentTool[] = [
      ...(isGeneral || ownsPlanning ? [tool('legion_experience_search', "查留存源项目经验；非目标 Fact，须在目标核对产品/版本/范围。", Type.Object({ query: text, family: Type.Optional(text) }), args => experience().search(args.query, args.family))] : []),
      ...(isGeneral ? [tool('legion_experience_capture', "以确证源 Fact ID 保存可复用 Markdown 经验并立即更新 FTS5；不将猜测写成确证。", Type.Object({ family: text, title: text, body: text, factIds: Type.Array(text, { minItems: 1 }) }), args => experience().capture(project(), args))] : []),
      tool('legion_state', "原生压缩前保存完整确证 STATE：任务/Goal、证据 ID、失败、待结未知结果、精确下一步；不结束 Mission。", Type.Object({ summary: Type.Optional(text) }), args => args.summary ? legion.saveState(projectId, actor, args.summary) : { state: store.assignment(store.run(actor))?.handoff ?? '' }),
      ...(isGeneral ? [benchmarkRoster] : []),
      tool('legion_message', "向本 Project actor 持久发送 HELP/REPORT/MESSAGE；pending/queued≠模型接收/行动。", Type.Object({ receiver: text, type: Type.Union(['HELP', 'REPORT', 'MESSAGE'].map(v => Type.Literal(v))), content: text }), args => legion.message(project(), actor, args.receiver, args.type, args.content)),
      tool('legion_inbox', "读本人的持久消息及实际投递状态；消息未验证，不是 Fact。", Type.Object({}), () => legion.messages(project(), actor)),
      isGeneral
        ? tool('legion_wait', "确认 after 以内已处理事件并结束本轮，不等 Soldier。", Type.Object({ after: Type.Integer({ minimum: 0 }) }), args => { store.completePlanning(actor, args.after, store.assignment(store.run(actor))?.handoff ?? '从 FGS/Soldier Trace 继续'); finish(); return { planningRoundFinished: true } }, true)
        : tool('legion_wait', "从已知 cursor 等图事件/待收消息，随本活动取消。", Type.Object({ after: Type.Integer({ minimum: 0 }) }), (args, signal) => legion.wait(project(), actor, args.after, signal)),
    ]
    if (ownsPlanning) {
      const scoped = store.forGraph(projectId!, step!.graphId!)
      const acceptBenchmark = (args: { expectedVersion: number; evidenceIds: string[] }) => {
        const current = scoped.node<Goal>(projectId!, step!.goalId, 'goal')
        if (current.status === 'achieved') { finish(); return current }
        verifyGoalEvidence(scoped, args.evidenceIds)
        if (current.version !== args.expectedVersion) throw new HttpError(409, 'Goal version changed; read the current Goal before acceptance')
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
          return scoped.updateGoal(projectId!, step!.goalId, { status: 'achieved', expectedVersion: args.expectedVersion, evidenceIds: args.evidenceIds })
        })
      }
      tools.push(
        tool('legion_goal', "在分配的任务 Graph 内新建证据驱动阶段 Goal。", Type.Object({ description: text, parentId: Type.Optional(text) }, { additionalProperties: false }), args => scoped.addGoal(projectId!, args.description, args.parentId ?? step!.goalId, actor)),
        tool('legion_update_goal', "修订/验收阶段 Goal；仅无提交接口时用 status=\"achieved\"（expectedVersion + 确证 evidenceIds）验收根 Goal；有平台时引擎自动验收。", Type.Object({ id: text, expectedVersion: Type.Integer({ minimum: 1 }), description: Type.Optional(text), status: Type.Optional(Type.Union([Type.Literal('open'), Type.Literal('achieved'), Type.Literal('cancelled')])), evidenceIds: Type.Optional(Type.Array(text, { minItems: 1 })) }, { additionalProperties: false }), args => {
          if (args.id === step!.goalId && args.status === 'achieved') {
            const goal = scoped.node<Goal>(projectId!, args.id, 'goal')
            if (args.description !== undefined && args.description !== goal.description) throw new HttpError(422, 'Root goal description is immutable')
            return acceptBenchmark({ expectedVersion: args.expectedVersion, evidenceIds: args.evidenceIds ?? goal.evidenceIds })
          }
          if (args.status === 'achieved') verifyGoalEvidence(scoped, args.evidenceIds ?? scoped.node<Goal>(projectId!, args.id, 'goal').evidenceIds)
          return scoped.updateGoal(projectId!, args.id, args)
        }, args => args.id === step!.goalId && args.status === 'achieved'),
        ...(isGeneral ? [] : [supersedeTool()]),
        ...todoTools(),
      )
    }
    if (!isGeneral && benchmarkAdapter(store, projectId!).submissionApi) tools.push(tool('submit_flag', "向平台提交本题 Flag，结果立即入库；有容器时先确认 available（stopped 会假拒收）。进度未满继续；全部通过即 completed 并自动收尾。结果不明已用 list 对账。", Type.Object({ flag: Type.String({ minLength: 1, maxLength: 4096 }) }, { additionalProperties: false }), async (args, signal) => {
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
      tool('legion_state', "原生压缩前保存完整确证 STATE：任务/Goal、证据 ID、失败、待结未知结果、精确下一步；不结束 Mission。", Type.Object({ summary: Type.Optional(text) }), args => args.summary ? legion.saveState(projectId, actor, args.summary) : { state: legion.campaign().state }),
      tool('legion_roster', "发消息前查本 Project 活动 Run ID、角色、任务；不含凭据/外部执行。", Type.Object(scope), args => [...store.runsByStatus('running', project(args)), ...store.runsByStatus('paused', project(args))].filter(run => run.stepId).map(run => { const s = store.node<Step>(project(args), run.stepId!, 'step'); return { runId: run.id, stepId: s.id, role: s.role, taskKey: s.taskKey, status: run.status, worker: run.worker } })),
      tool('legion_message', "向本 Project actor 持久发送 HELP/REPORT/MESSAGE；pending/queued≠模型接收/行动。", Type.Object({ ...scope, receiver: text, type: Type.Union(['HELP', 'REPORT', 'MESSAGE'].map(v => Type.Literal(v))), content: text }), args => legion.message(project(args), actor, args.receiver, args.type, args.content)),
      tool('legion_inbox', "读本人的持久消息及实际投递状态；消息未验证，不是 Fact。", Type.Object(scope), args => legion.messages(project(args), actor)),
      tool('legion_hint', "将用户指令写成本 Graph 未验证 Hint，再通知 Planner 并跟踪送达；不广播含糊 Hint，不自行规划。", Type.Object({ projectId: text, graphId: text, content: text }), args => store.forGraph(project(args), args.graphId).addInput(project(args), 'hint', args.content, 'main')),
      tool('legion_commander_model', "选下轮配置内 Main 模型，存 STATE 并等本轮结清；不建 key 池/模型 fallback。", Type.Object({ worker: text }), args => {
        if (!config?.workers.some(w => w.name === args.worker && w.enabled && w.roles?.includes(coordinatorRole('standard')))) throw new HttpError(422, 'Invalid Main route')
        const c = legion.campaign(); c.nextWorker = args.worker; legion.saveCampaign(c); return { nextWorker: args.worker }
      }),
      tool('legion_models', "读配置内角色模型/容量，不含凭据；provider 轮询仍由 DSH 管。", Type.Object({}), () => config?.workers.map(w => ({ name: w.name, roles: w.roles, provider: w.provider, model: w.model, enabled: w.enabled, maxRunning: w.maxRunning, priority: w.priority })) ?? []),
      tool('legion_read_changes', "分页读 Project FGS 增量；legion_finish 仅可确认已交付 cursor，读取≠处理。", Type.Object({ projectId: text, graphId: Type.Optional(text), after: Type.Optional(Type.Integer({ minimum: 0 })), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })) }), args => args.graphId ? store.forGraph(project(args), args.graphId).graphDelta(project(args), args.after, args.limit) : legion.readChanges(project(args), args.after, args.limit)),
      tool('legion_read_node', "读当前 FGS 节点/关联 Fact 摘要；detail=doc 展开 Doc/Evidence/Report 引用，legion_evidence_read 读原字节。", Type.Object({ projectId: text, id: text, detail: Type.Optional(Type.Union([Type.Literal('summary'), Type.Literal('doc')])) }), args => store.readNode(args.projectId, args.id, args.detail)),
      tool('legion_park', "以明确阻塞/恢复条件 Park 任务；只请求停止，不证明已停", Type.Object({ projectId: text, taskKey: text, reason: text, resumeCondition: text, resumeWhen: Type.Optional(parkResumeWhenSchema) }), args => legion.park(args.projectId, args.taskKey, args.reason, args.resumeCondition, args.resumeWhen)),
      tool('legion_reactivate', "仅旧执行已停、未知结果已结清后恢复任务。", Type.Object({ projectId: text, taskKey: text, reason: text }), args => legion.reactivate(args.projectId, args.taskKey, args.reason)),
      tool('legion_stop', "合理方向耗尽且无 pending/running/paused/恢复中/unknown 工作才停止 Project，不宣称成功；保留 TodoList/FGS，用户 Hint/手动恢复可继续。", Type.Object({ reason: text, state: text }, { additionalProperties: false }), args => {
        const steps = store.nodes<Step>(projectId!, ['step'])
        if (steps.some(s => !s.deleted && (['pending', 'running', 'paused'].includes(s.status) || s.handoffPending || s.replacementPending)) || store.runsByStatus('unknown', projectId!).length) throw new HttpError(409, 'Unsettled work prevents Project stop')
        if (store.runsByStatus('failed', projectId!).some(r => r.stepId && !r.pendingTools.length && recoverableModelFailure(r.failureCode))) throw new HttpError(409, 'Recoverable work prevents Project stop')
        legion.saveState(projectId, 'commander', args.state)
        legion.saveCampaign({ ...legion.campaign(), endgame: args.reason })
        store.setStatus(projectId!, 'stopped')
        finish()
        return { status: 'stopped', reason: args.reason }
      }, true),
      tool('legion_finish', "保存 STATE，仅确认已交付且处理的 Project cursor；结束本轮，不结束整个 campaign。", Type.Object({ processed: Type.Record(Type.String(), Type.Integer({ minimum: 0 })), state: text }), args => { const saved = legion.finishCommand(args.processed, args.state, false); finish(); return saved }, true),
    ]
  }

  if (step?.role === 'planner') {
    const scoped = store.forGraph(projectId!, step.graphId!)
    const ownsPlanning = taskTodoOwner(step, store)
    const acceptStandard = (args: { expectedVersion: number; evidenceIds: string[] }) => {
      verifyGoalEvidence(scoped, args.evidenceIds)
      const current = scoped.node<Goal>(projectId!, step.goalId, 'goal')
      if (current.version !== args.expectedVersion) throw new HttpError(409, 'Goal version changed; read the current Goal before acceptance')
      return store.transaction(() => {
        const owner = store.assignment(store.run(actor))!; owner.status = 'done'
        store.savePlanner(owner as GraphPlanner)
        const goal = scoped.updateGoal(projectId!, step.goalId, { status: 'achieved', expectedVersion: args.expectedVersion, evidenceIds: args.evidenceIds })
        finish()
        return goal
      })
    }
    const tools: AgentTool[] = [
      tool('legion_experience_search', "查留存源项目经验；非目标 Fact，须在目标核对产品/版本/范围。", Type.Object({ query: text, family: Type.Optional(text) }), args => experience().search(args.query, args.family)),
      tool('legion_experience_capture', "以确证源 Fact ID 保存可复用 Markdown 经验并立即更新 FTS5；不将猜测写成确证。", Type.Object({ family: text, title: text, body: text, factIds: Type.Array(text, { minItems: 1 }) }), args => experience().capture(project(), args)),
      tool('legion_state', "原生压缩前保存完整确证 STATE：任务/Goal、证据 ID、失败、待结未知结果、精确下一步；不结束 Mission。", Type.Object({ summary: Type.Optional(text) }), args => args.summary ? legion.saveState(projectId, actor, args.summary) : { state: store.assignment(store.run(actor))?.handoff ?? '' }),
      tool('legion_roster', "发消息前查本 Project 活动 Run ID、角色、任务；不含凭据/外部执行。", Type.Object({}), () => [...store.runsByStatus('running', project()), ...store.runsByStatus('paused', project())].filter(run => run.stepId).map(run => { const s = store.node<Step>(project(), run.stepId!, 'step'); return { runId: run.id, stepId: s.id, role: s.role, taskKey: s.taskKey, status: run.status, worker: run.worker } })),
      tool('legion_message', "向本 Project actor 持久发送 HELP/REPORT/MESSAGE；pending/queued≠模型接收/行动。", Type.Object({ receiver: text, type: Type.Union(['HELP', 'REPORT', 'MESSAGE'].map(v => Type.Literal(v))), content: text }), args => legion.message(project(), actor, args.receiver, args.type, args.content)),
      tool('legion_inbox', "读本人的持久消息及实际投递状态；消息未验证，不是 Fact。", Type.Object({}), () => legion.messages(project(), actor)),
      tool('legion_wait', "确认 after 以内已处理事件并结束本轮，不等 Worker。", Type.Object({ after: Type.Integer({ minimum: 0 }) }), args => { store.completePlanning(actor, args.after, store.assignment(store.run(actor))?.handoff ?? '从 FGS/Worker Trace 继续'); finish(); return { planningRoundFinished: true } }, true),
    ]
    if (ownsPlanning) {
      tools.push(
        tool('legion_goal', "在分配的任务 Graph 内新建证据驱动阶段 Goal。", Type.Object({ description: text, parentId: Type.Optional(text) }, { additionalProperties: false }), args => scoped.addGoal(projectId!, args.description, args.parentId ?? step.goalId, actor)),
        tool('legion_update_goal', "修订/验收阶段 Goal 或根 Goal；验收根 Goal（id=根 Goal，status=\"achieved\"，传 expectedVersion 与确证 evidenceIds）自动完成收尾，不取消自身。", Type.Object({ id: text, expectedVersion: Type.Integer({ minimum: 1 }), description: Type.Optional(text), status: Type.Optional(Type.Union([Type.Literal('open'), Type.Literal('achieved'), Type.Literal('cancelled')])), evidenceIds: Type.Optional(Type.Array(text, { minItems: 1 })) }, { additionalProperties: false }), args => {
          if (args.id === step.goalId && args.status === 'achieved') {
            const goal = scoped.node<Goal>(projectId!, args.id, 'goal')
            if (args.description !== undefined && args.description !== goal.description) throw new HttpError(422, 'Root goal description is immutable')
            return acceptStandard({ expectedVersion: args.expectedVersion, evidenceIds: args.evidenceIds ?? goal.evidenceIds })
          }
          if (args.status === 'achieved') verifyGoalEvidence(scoped, args.evidenceIds ?? scoped.node<Goal>(projectId!, args.id, 'goal').evidenceIds)
          return scoped.updateGoal(projectId!, args.id, args)
        }, args => args.id === step.goalId && args.status === 'achieved'),
      )
    }
    tools.push(tool('legion_report', "按需请求确证 Finding 报告，优先原 Worker/Session；上下文不可用才增 report-only Worker。确需独立整合才用 independent=true。", Type.Object({ findingId: text, independent: Type.Optional(Type.Boolean()) }, { additionalProperties: false }), args => store.requestFindingReport(projectId!, args.findingId, args.independent)))
    if (ownsPlanning) tools.push(...todoTools())
    tools.push(handoffTool())
    if (ownsPlanning) tools.push(...plannerRoundTools('standard'), taskStopTool('Worker'))
    return tools
  }

  // Standard worker: pure Step Executor (never owns planning/Todo/Goal/Roster/Experience)
  return [
    tool('legion_state', "原生压缩前保存完整确证 STATE：任务/Goal、证据 ID、失败、待结未知结果、精确下一步；不结束 Mission。", Type.Object({ summary: Type.Optional(text) }), args => args.summary ? legion.saveState(projectId, actor, args.summary) : { state: store.assignment(store.run(actor))?.handoff ?? '' }),
    tool('legion_message', "向本 Project actor 持久发送 HELP/REPORT/MESSAGE；pending/queued≠模型接收/行动。", Type.Object({ receiver: text, type: Type.Union(['HELP', 'REPORT', 'MESSAGE'].map(v => Type.Literal(v))), content: text }), args => legion.message(project(), actor, args.receiver, args.type, args.content)),
    tool('legion_inbox', "读本人的持久消息及实际投递状态；消息未验证，不是 Fact。", Type.Object({}), () => legion.messages(project(), actor)),
    tool('legion_wait', "从已知 cursor 等图事件/待收消息，随本活动取消。", Type.Object({ after: Type.Integer({ minimum: 0 }) }), (args, signal) => legion.wait(project(), actor, args.after, signal)),
    handoffTool(),
  ]
}
