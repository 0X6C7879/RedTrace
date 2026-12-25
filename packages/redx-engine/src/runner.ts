import { createRequire } from 'node:module'
import { type ProjectMode, executorRole, executionRole, isReportStep, isGraphPlannerRole } from '../../redx-dsh/src/roles.ts'
import { Type } from 'typebox'
import type { TSchema, Static } from 'typebox'
import type { AgentTool, AgentToolResult } from './tool-types.ts'
import { readFile, realpath, stat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import type { Store } from './store.ts'
import type { TaskContext } from './scheduler.ts'
import type { EngineConfig, Fact, Json, Step, Run, Goal, Input, TaskAssignment, GraphNode, GraphPlanner, SurfaceStatus } from './types.ts'
import { SURFACE_STATUSES } from './types.ts'
import { ProjectEvidence, queryOffset, hasVerifiedFileHash, readFileRange, rememberVerifiedFileHash, verifiedFileHashes } from './project-evidence.ts'
import { legionTools } from './legion-tools.ts'
import { benchmarkPlatformView } from './benchmark-metadata.ts'
import { legionMission, reportWorkflowPrompt } from './legion-missions.ts'
import { CommanderTodos, taskTodoOwner } from './legion-todos.ts'
import { hasOfflineKnowledge, knowledgeTools } from './knowledge.ts'
import { validateToolArguments } from './tool-validation.ts'
import { activeEvidence, HttpError } from './types.ts'
import { INERT_SCAN_CREATOR, PLANNER_IGNORED_EVENT_SQL, eventViews, nodeContent, nodeView } from './graph-content.ts'
import { formatSurfaceText } from './surface.ts'
import { ingestScanFile } from './scan-ingest.ts'
import { reporterTools } from './reporter.ts'
import { boundNonExecResult } from './result-summary.ts'
import { rewriteToolNames } from '../../redx-dsh/src/tool-domains.ts'

const json = (value: unknown): Json => JSON.parse(JSON.stringify(value))
const result = (value: unknown, terminate = false): AgentToolResult<unknown> => ({ content: [{ type: 'text', text: JSON.stringify(value) }], details: value, ...(terminate ? { terminate: true } : {}) })
function tool<T extends TSchema>(name: string, description: string, parameters: T, execute: (args: Static<T>, signal?: AbortSignal) => unknown | Promise<unknown>, terminate = false, isConcurrencySafe?: (args: Static<T>) => boolean): AgentTool<T> {
  return { name, label: name, description, parameters, executionMode: 'sequential', ...(isConcurrencySafe ? { isConcurrencySafe } : {}), execute: async (_id, args, signal) => result(await execute(args, signal), terminate) }
}
export function efficiencyToolAvailable(context: TaskContext, name: string) {
  return !name.startsWith('knowledge_') || !context.featureAvailable || context.featureAvailable('redx-knowledge')
}

const readView = ({ facts, ...node }: ReturnType<Store['readNode']>): Record<string, unknown> => ({ ...nodeView(node), ...(facts ? { facts: facts.map(nodeView) } : {}) })
/** Listed nodes are already grouped by kind. */
const listView = (node: GraphNode) => { const { kind: _kind, ...view } = nodeView(nodeContent(node)); return view }

export function graphTools(context: TaskContext, finish: (error?: string) => void): AgentTool[] {
  const { run, worker, config, signal } = context
  const store = run.graphId ? context.store.forGraph(run.projectId,run.graphId) : context.store.forProject(run.projectId)
  if (!['execute','plan'].includes(run.activity)) throw new HttpError(410, 'Independent Reason execution was replaced by Commander')
  const maxSteps = () => context.currentMaxSteps ? context.currentMaxSteps() : config.maxSteps ?? null
  const evidenceRoot = path.join(run.workspaceRoot ?? path.join(config.workspaceRoot ?? path.join(os.tmpdir(), 'redx-workspaces'), run.projectId), '.redx-output', 'evidence')
  const step = store.assignment(run)
  if (step?.role === 'scout') return []
  const standard = store.project(run.projectId).mode === 'standard'
  const planning = !!step && taskTodoOwner(step,store)
  const isPlanner = isGraphPlannerRole(step?.role)
  const capacity = () => isPlanner ? {planningCapacity:store.planningCapacity(run.projectId,maxSteps())} : {}
  const kinds = ['fact', 'goal', 'step', 'finding', 'hint', 'observation'] as const
  const executorGoal = step && !isReportStep(step) && !isPlanner ? step.goalId : undefined
  const goalScope = (goalId = executorGoal) => goalId ? store.goalPath(run.projectId, goalId) : undefined
  const readGraph = tool('read_graph', `无 id 读 title 索引；有 id 读摘要（detail=doc 展开引用）。${standard ? 'Worker' : 'Soldier'} 默认读所属 Goal 路径，goalId 可指定子路径。`, Type.Object({ id: Type.Optional(Type.String()), detail: Type.Optional(Type.Union([Type.Literal('summary'), Type.Literal('doc')])), offset: Type.Optional(Type.Integer({ minimum: 0 })), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })), order:Type.Optional(Type.Union([Type.Literal('oldest'),Type.Literal('newest')])), kinds: Type.Optional(Type.Array(Type.Union(kinds.map(k => Type.Literal(k))), { uniqueItems: true })), goalId: Type.Optional(Type.String()) }, { additionalProperties: false }), async args => {
    if (args.id) return { ...readView(store.readNode(run.projectId, args.id, args.detail)), ...capacity() }
    const offset = args.offset ?? 0, limit = args.limit ?? 100, selected = new Set(args.kinds ?? kinds)
    const scope = goalScope(args.goalId)
    const page: Record<string, unknown> = {}, nextOffsets: Record<string, number | null> = {}
    for (const kind of kinds) {
      if (!selected.has(kind)) continue
      if (!standard && !args.kinds && kind === 'finding') continue
      page[kind === 'fact' ? 'facts' : kind === 'goal' ? 'goals' : kind === 'step' ? 'steps' : kind === 'finding' ? 'findings' : `${kind}s`] = store.nodes(run.projectId, [kind], { offset, limit, context: true, order:args.order, goalScope: scope }).map(listView)
      const total = store.nodeCount(run.projectId, kind, true, [], scope)
      nextOffsets[kind] = offset + limit < total ? offset + limit : null
    }
    const remaining = Object.values(nextOffsets).filter((value): value is number => value !== null)
    return { ...page, ...capacity(), nextOffset: remaining.length ? Math.max(...remaining) : null, nextOffsets }
  }, false, () => true)
  const refs = Type.Array(Type.String())
  const reporting = isReportStep(step)
  const roleTools = !reporting && step?.role ? legionTools(store, run.id, run.projectId, maxSteps(), finish, config, undefined, () => ({...config,maxSteps:maxSteps()})) : []
  const tools: AgentTool[] = [readGraph, ...roleTools]
  const surfaceStatusSchema = Type.Union(SURFACE_STATUSES.map(v => Type.Literal(v)))
  if (!reporting) {
    tools.push(
      {
        name: 'read_surface',
        label: 'read_surface',
        description: "卡住或换方向时回看攻击面图（五态全量，无建议）；可按 status/prefix 过滤。",
        parameters: Type.Object({ status: Type.Optional(Type.Array(surfaceStatusSchema, { uniqueItems: true })), prefix: Type.Optional(Type.String({ minLength: 1 })) }, { additionalProperties: false }),
        executionMode: 'sequential',
        isConcurrencySafe: () => true,
        execute: async (_id: string, args: { status?: SurfaceStatus[]; prefix?: string }) => {
          const surface = store.readSurface(run.projectId, { status: args.status, prefix: args.prefix })
          const text = formatSurfaceText(surface)
          return { content: [{ type: 'text' as const, text }], details: { ...surface, text } }
        },
      } as unknown as AgentTool,
      tool('mark_surface', "随手记录/更新攻击面节点（<prefix>:<identifier>+五态）与边；省略 status 保留原态，无效标 invalid，边端点自动创建。", Type.Object({
        items: Type.Optional(Type.Array(Type.Object({
          handle: Type.String({ minLength: 1 }),
          status: Type.Optional(surfaceStatusSchema),
        }, { additionalProperties: false }))),
        edges: Type.Optional(Type.Array(Type.Object({
          src: Type.String({ minLength: 1 }),
          dst: Type.String({ minLength: 1 }),
          rel: Type.String({ minLength: 1 }),
        }, { additionalProperties: false }))),
      }, { additionalProperties: false }), args => {
        const items = args.items ?? [], edges = args.edges ?? []
        if (!items.length && !edges.length) throw new HttpError(422, 'Provide at least one item or edge')
        return store.upsertSurface(run.projectId, { items: items.map(i => ({ handle: i.handle, ...(i.status !== undefined ? { status: i.status as SurfaceStatus } : {}) })), edges }, { source: worker.name })
      }),
    )
  }
  tools.push(tool('project_evidence_read', "分页读本 Project 校验 Artifact；query 定位首个匹配。", Type.Object({ artifact_id: Type.String({ pattern: '^artifact-[a-f0-9]{64}$' }), offset: Type.Optional(Type.Integer({ minimum: 0 })), query: Type.Optional(Type.String({ minLength: 1, maxLength: 300 })), length: Type.Optional(Type.Integer({ minimum: 1, maximum: 7600 })) }), (args, callSignal) => {
    const storage = new ProjectEvidence(store, config.workspaceRoot)
    const offset = args.query ? storage.find(run.projectId, args.artifact_id, args.query, args.offset) : args.offset
    return storage.readPage(run.projectId, args.artifact_id, offset, args.length, callSignal ? AbortSignal.any([signal, callSignal]) : signal)
  }, false, () => true))
  tools.push(tool('read_graph_delta', "分页读变更元数据/title，沿 cursor 至 hasMore=false；读取不确认。", Type.Object({ after: Type.Optional(Type.Integer({ minimum: 0 })), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })) }), args => {
    const { events, nodes, cursor, hasMore } = store.graphDelta(run.projectId, args.after ?? store.run(run.id).deliveredGraphCursor ?? 0, args.limit ?? 100, run.id, goalScope())
    return { events: eventViews(events), nodes: nodes.map(nodeView), cursor, hasMore, ...capacity() }
  }, false, () => true))
  tools.push({ name: 'evidence_read', label: 'evidence_read', description: "按 offset/line/query 读大结果（≤7.6 KiB/页）；跨 Run 填 run_id。", parameters: Type.Object({ run_id: Type.Optional(Type.String({ minLength: 1, maxLength: 96 })), id: Type.String({ pattern: '^ev-[a-f0-9]{64}$' }), offset: Type.Optional(Type.Integer({ minimum: 0 })), line: Type.Optional(Type.Integer({ minimum: 1 })), query: Type.Optional(Type.String({ minLength: 1, maxLength: 300 })), length: Type.Optional(Type.Integer({ minimum: 1, maximum: 7600 })) }), executionMode: 'sequential', isConcurrencySafe: () => true, execute: async (_toolId: string, args: { run_id?: string; id: string; offset?: number; line?: number; query?: string; length?: number }, callSignal?: AbortSignal) => {
    if (!/^ev-[a-f0-9]{64}$/.test(args.id) || args.line !== undefined && args.query !== undefined) throw new Error('Provide a valid evidence ID and either line or query')
    const effectiveSignal = callSignal ? AbortSignal.any([signal, callSignal]) : signal
    const producer = store.run(args.run_id ?? run.id)
    if (producer.projectId !== run.projectId || producer.graphId !== run.graphId) throw new Error('Evidence producer belongs to another Project')
    const runRoot = path.join(evidenceRoot, producer.id), root = await realpath(runRoot), base = await realpath(evidenceRoot)
    const workspace = await realpath(run.workspaceRoot ?? path.dirname(path.dirname(evidenceRoot)))
    if (!base.startsWith(workspace + path.sep)) throw new Error('Evidence root escapes this Project')
    if (!root.startsWith(base + path.sep)) throw new Error('Evidence path is outside this Project')
    const file = await realpath(path.join(root, `${args.id}.json`))
    if (path.dirname(file) !== root) throw new Error('Evidence path escapes producer Run')
    const expectedSha256 = args.id.slice(3), length = args.length ?? 7600
    const info = await stat(file, { bigint: true }), cached = hasVerifiedFileHash(file, info, expectedSha256)
    let offset = args.offset ?? 0, totalBytes = Number(info.size), chunk: Buffer
    if (args.query === undefined && args.line === undefined && cached) {
      if (offset > totalBytes) throw new Error('Offset is outside this evidence artifact')
      chunk = await readFileRange(file, offset, length, totalBytes, effectiveSignal)
    } else {
      const bytes = await readFile(file, { signal: effectiveSignal })
      totalBytes = bytes.length
      if (!cached || totalBytes !== Number(info.size)) {
        const actual = createHash('sha256').update(bytes).digest('hex')
        if (actual !== expectedSha256) { verifiedFileHashes.delete(file); throw new Error('Evidence hash mismatch') }
        const after = await stat(file, { bigint: true })
        if (Number(after.size) === totalBytes && after.mtimeNs === info.mtimeNs && after.ctimeNs === info.ctimeNs && after.ino === info.ino) {
          rememberVerifiedFileHash(file, after, actual)
        }
      }
      if (args.query !== undefined || args.line !== undefined) {
        if (args.query !== undefined) offset = queryOffset(bytes, args.query, offset)
        if (args.line !== undefined) {
          const lines = bytes.toString('utf8').split('\n')
          if (args.line > lines.length) throw new Error('Line is outside this evidence artifact')
          offset = Buffer.byteLength(lines.slice(0, args.line - 1).join('\n')) + (args.line > 1 ? 1 : 0)
        }
      }
      if (offset > totalBytes) throw new Error('Offset is outside this evidence artifact')
      chunk = bytes.subarray(offset, offset + length)
    }
    const nextOffset = offset + chunk.length < totalBytes ? offset + chunk.length : null
    const content = `Evidence ${args.id} | byte ${offset}-${offset + chunk.length}/${totalBytes} | nextOffset=${nextOffset ?? 'none'}\n${chunk.toString('utf8')}`
    return { content: [{ type: 'text', text: content }], details: { id: args.id, offset, bytes: chunk.length, totalBytes, nextOffset } }
  } } as unknown as AgentTool)
  tools.push(...reporterTools({ ...context, store }, finish).filter(t => reporting || t.name === 'read_execution' || standard && step?.role === executorRole('standard')))
  if (!reporting && !isGraphPlannerRole(step?.role)) {

    tools.push(tool('sync_step', "Step 契约变更后调用一次，绑定并返回最新 Step/Goal/依赖。", Type.Object({}), () => store.syncStep(run.id, store.node<Step>(run.projectId, run.stepId!, 'step').planVersion ?? 1)))
    tools.push(
      tool('submit_fact', "发布增量确证 Fact（含带条件实测否定，不含工具/API 故障）。title 带关键条件，description 写精确范围/排除依据，evidence[].path 为工作目录已有文件。", Type.Object({ title: Type.String({ minLength: 1 }), description: Type.String({ minLength: 1 }), evidence: Type.Array(Type.Object({ path: Type.String({ minLength: 1 }), description: Type.Optional(Type.String()) }), { minItems: 1 }) }, { additionalProperties: false }), args => {
        const storage = new ProjectEvidence(store, config.workspaceRoot)
        const evidence = args.evidence.map(item => {
          const source = { path: item.path, description: item.description?.trim() || item.path, runId: run.id }
          return { ...source, artifactId: storage.promoteFile(run.projectId, source, run.workspaceRoot).id }
        })
        return store.addFact(run.projectId, args.description, { title: args.title, runId: run.id, evidence, creator: worker.name })
      }),
      ...(standard ? [tool('submit_finding', "仅注册本目标已触发且验证的漏洞，不凭版本/CVE/猜测。title 名称、type 类别、description 摘要，severity/assetIds/factIds 保留。仅按 Planner 请求在原 Worker Session 写报告，不自动建报告 Agent；新 Finding 经 FGS 增量通知调度者。", Type.Object({ title: Type.String(), description: Type.String(), type: Type.String(), severity: Type.Union(['critical','high','medium','low'].map(v => Type.Literal(v))), assetIds: Type.Array(Type.String()), factIds: refs }), args => store.addFinding(run.projectId, { ...args, creator: worker.name, runId: run.id }))] : []),
      // Intentionally non-domained (omitted from domain-catalog.json): standalone scanner file-ingestion tool.
      tool('ingest_scan', "摄取工作目录相对路径扫描/逆向输出（nmap-xml/bbot-jsonl/ghidra-json/nm-symbols）入攻击面图并写不唤醒 Planner 的汇总 Fact；nmap/bbot 按 scope 过滤，逆向限 120 函数。", Type.Object({ format: Type.Union([Type.Literal('nmap-xml'), Type.Literal('bbot-jsonl'), Type.Literal('ghidra-json'), Type.Literal('nm-symbols')]), path: Type.String({ minLength: 1 }), target: Type.Optional(Type.String({ minLength: 1 })) }, { additionalProperties: false }), args => {
        const workspaceRoot = run.workspaceRoot ?? path.join(config.workspaceRoot ?? path.join(os.tmpdir(), 'redx-workspaces'), run.projectId)
        const originId = run.graphId ? store.projectGraph(run.projectId, run.graphId).originId : 'origin'
        const scopeText = store.scopeFact(run.projectId).description + '\n' + store.node<Fact>(run.projectId, originId, 'fact').description
        const benchmarkHosts = store.project(run.projectId).benchmarkHosts
        const ingested = ingestScanFile(store, run.projectId, { workspaceRoot, format: args.format, filePath: args.path, target: args.target, scopeText, benchmarkHosts, runId: run.id, creator: worker.name })
        return ingested.handles.length > 20
          ? { ...ingested, handles: ingested.handles.slice(0, 20), handlesOmitted: ingested.handles.length - 20 }
          : ingested
      }),
    )
    if (!planning) tools.push(
      tool('finish_step', '结束 Step：默认 succeeded（须有真实 Fact）；故障且无目标证据传 status=failed+原因，不伪造 Fact。', Type.Object({ summary: Type.String({minLength:1}), status: Type.Optional(Type.Union([Type.Literal('succeeded'),Type.Literal('failed')])) }), args => {
          const current = store.node<Step>(run.projectId, run.stepId!, 'step')
          if (args.status !== 'failed' && !current.factIds.length) throw new Error(`Legion ${standard ? 'Worker' : 'Soldier'} must submit at least one Fact before finishing`)
          store.runEvent(run.id, 'step.summary', json(args)); finish(args.status === 'failed' ? args.summary : undefined); return { saved: true, status: args.status ?? 'succeeded' }
        }, true),
    )
  }
  if (!reporting && !isGraphPlannerRole(step?.role) && hasOfflineKnowledge(config, run.projectId)) tools.push(...knowledgeTools(evidenceRoot, context))
  const roleToolNames = new Set(roleTools.map(t => t.name))
  const plannerTools = new Set(['read_graph','read_graph_delta','read_surface','mark_surface','evidence_read','project_evidence_read', ...roleToolNames])
  return tools.filter(t => !isGraphPlannerRole(step?.role) || plannerTools.has(t.name)).map(t => ({ ...t, execute: async (...args) => {
    if (!roleToolNames.has(t.name)) validateToolArguments(t.name, t.parameters, args[1])
    if (!efficiencyToolAvailable(context, t.name)) throw new Error('Efficiency tool plugin is disabled')
    if (signal.aborted || store.run(run.id).status !== 'running') throw new Error('Activity has stopped')
    let value
    try { value = await t.execute(...args) }
    catch (error) {
      if (!(error instanceof HttpError) || error.details === undefined) throw error
      value = { ...result({ ok: false, error: error.message, context: error.details }), isError: true }
    }
    const output = value && typeof value === 'object' && Array.isArray((value as AgentToolResult<unknown>).content)
      ? value as AgentToolResult<unknown>
      : result(value)
    return boundNonExecResult(t.name, args[1], output)
  } }))
}

/** The volatile contract follows every DSH static runtime context (100..220), so the shared prompt prefix stays byte-identical across turns. */
export const LIVE_PLAN_CONTEXT_ORDER = 900

export function assemblePromptEnvelope(parts: {
  system: string
  toolSchemas: ReadonlyArray<{ name: string; description?: string; parameters?: unknown }>
  staticContext: string
  volatileFrame: string
}): { prefix: string; full: string } {
  const orderedTools = [...parts.toolSchemas]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map(t => ({ name: t.name, description: t.description ?? '', parameters: t.parameters ?? {} }))
  const prefix = [parts.system.trim(), JSON.stringify(orderedTools), parts.staticContext.trim()]
    .filter(Boolean)
    .join('\n\n')
  const tail = parts.volatileFrame.trim()
  return { prefix, full: tail ? `${prefix}\n\n${tail}` : prefix }
}

export const activityPrompt = (step?: TaskAssignment, mode: ProjectMode = 'benchmark', planner = true) => isReportStep(step) ? reportWorkflowPrompt : legionMission(executionRole(mode, step?.role), mode, planner)

export function activityLimits(config: EngineConfig, step?: TaskAssignment, mode: ProjectMode = 'benchmark') {
  return config.taskLimits?.[isReportStep(step)?executorRole(mode):step?.role??executorRole(mode)] ?? {timeout:config.executeTimeout,concludeTimeout:config.concludeTimeout}
}

const livePlans = new WeakMap<Store, Map<string, { revision: number; bound: number; text: string }>>()
export function livePlan(store: Store, runId: string) {
  const run = store.run(runId)
  if (!run.stepId) return ''
  const revision = run.graphId ? store.projectGraph(run.projectId, run.graphId).revision : store.project(run.projectId).revision, bound = run.boundStepVersion ?? 1
  let cache = livePlans.get(store)
  if (!cache) { cache = new Map(); livePlans.set(store, cache) }
  const saved = cache.get(runId)
  if (saved?.revision === revision && saved.bound === bound) return saved.text
  const step = store.node<Step>(run.projectId, run.stepId, 'step'), goals = []
  let goalId: string | null = step.goalId
  while (goalId) {
    const goal: Goal = store.node<Goal>(run.projectId, goalId, 'goal')
    goals.push({ id: goal.id, description: goal.description, status: goal.status })
    goalId = goal.parentId
  }
  const scoped = store.forGraph(run.projectId, run.graphId!)
  const parallelSteps = scoped.nodes<Step>(run.projectId, ['step'], { statuses: ['pending', 'running', 'paused'] })
    .filter(peer => peer.id !== step.id)
    .sort((a, b) => a.id.localeCompare(b.id))
    .map(peer => ({ id: peer.id, scope: peer.coverage ?? peer.description.split('\n')[0].slice(0, 160) }))
  const ownFacts = new Set(step.factIds), originId = store.projectGraph(run.projectId, run.graphId!).originId
  const peerFacts = parallelSteps.length
    ? scoped.nodes<Fact>(run.projectId, ['fact'], { limit: 12, order: 'newest', excludeInert: true, goalScope: store.goalPath(run.projectId, step.goalId) })
        .filter(f => f.id !== originId && !ownFacts.has(f.id) && !f.superseded)
        .slice(0, 8)
        .map(f => ({ id: f.id, title: f.title }))
    : []
  const text = `当前执行契约（以本快照为准）：${JSON.stringify({ id: step.id, description: step.description,
    sourceIds: step.sourceIds, goals,
    ...((step.planVersion ?? 1) !== bound ? { planVersion: step.planVersion, boundStepVersion: bound } : {}),
    ...(parallelSteps.length ? { parallelSteps } : {}), ...(peerFacts.length ? { peerFacts } : {}) })}`
  cache.set(runId, { revision, bound, text }); if (cache.size > 128) cache.delete(cache.keys().next().value!)
  return text
}

type LaunchContext = Partial<ReturnType<typeof executionContext>> & Partial<ReturnType<typeof plannerContext>>
export function launchContext(store: Store, runId: string, maxSteps: number | null = null, incremental = false): LaunchContext {
  const run = store.run(runId)
  if(run.graphId)store=store.forGraph(run.projectId,run.graphId)
  return (run.activity==='plan'?plannerContext(store,run,maxSteps,incremental):executionContext(store,run)) as LaunchContext
}
export function reportContext(store: Store, run: Run, findingId: string) {
  if (run.graphId) store = store.forGraph(run.projectId, run.graphId)
  return { reportTrigger: { finding_id: findingId, finding: readView(store.readNode(run.projectId, findingId)) } }
}
/** A Benchmark task Graph's origin only names the question; the evaluation and how to reach it come from the Project. */
const benchmarkContext=(store:Store,projectId:string):{benchmark?:string}=>store.project(projectId).mode==='benchmark'?{benchmark:store.scopeFact(projectId).description}:{}
const currentTargets=(store:Store,projectId:string,taskKey?:string|null):{currentTargets?:string[]}=>{
  if(!taskKey||store.project(projectId).mode!=='benchmark')return {}
  const hosts=store.project(projectId).benchmarkHosts?.[taskKey]
  return hosts?.length?{currentTargets:hosts}:{}
}

function executionContext(store:Store,run:Run) {
  const origin = store.node<Fact>(run.projectId, 'origin', 'fact')
  const step = store.assignment(run)
  const includeHints = !!run.stepId
  const hints = includeHints ? store.db.prepare(`SELECT n.data FROM nodes n JOIN events e
    ON e.project_id=n.project_id AND e.node_id=n.id AND e.type='hint.added'
    WHERE n.project_id=? AND (? IS NULL OR n.graph_id=?) AND n.kind='hint' AND COALESCE(json_extract(n.data,'$.deleted'),0)=0
    AND COALESCE(json_extract(e.data,'$.hintSeq'),1)>0
    AND (json_extract(n.data,'$.stepId') IS NULL OR json_extract(n.data,'$.stepId')=?) ORDER BY (json_extract(n.data,'$.stepId')=?) DESC, n.rowid LIMIT 9`)
    .all(run.projectId,run.graphId??null,run.graphId??null,run.stepId,run.stepId).map(row => JSON.parse(String(row.data)) as Input) : []
  // A prerequisite on another Goal path is outside this Step's read_graph slice, so its Facts are delivered here.
  const prerequisiteFacts = step && 'dependsOn' in step ? (step.dependsOn ?? []).flatMap(id=>store.node<Step>(run.projectId,id,'step').factIds).filter(id=>activeEvidence(store.node<Fact>(run.projectId,id,'fact'))) : []
  // Keep static task identity/scope/dependencies ahead of volatile per-round state for prompt-cache alignment.
  return { projectId: run.projectId, graphId: run.graphId, ...benchmarkContext(store,run.projectId), scope: { id: origin.id, description: origin.description },
    ...(step ? { dependencies: [...new Set([...step.sourceIds,...prerequisiteFacts])].filter(id=>id!==origin.id).map(id=>readView(store.readNode(run.projectId,id))) } : {}),
    ...currentTargets(store,run.projectId,step?.taskKey),
    ...(run.handoff ? { handoff: { confirmedState: run.handoff, predecessorRunId: run.predecessorRunId } } : {}),
    ...(hints.length ? { hints: { unverified: true, items: hints.slice(0, 8).map(h => ({ id: h.id, content: h.content })), hasMore: hints.length > 8,
      ...(hints.length > 8 ? { read: rewriteToolNames('read_graph({kinds:["hint"]})') } : {}) } } : {}) }
}

export function graphUpdate(store: Store, projectId: string, cursor: number, stepId: string | null, runId?: string, criticalEnabled = true) {
  const project = store.project(projectId), run = runId ? store.run(runId) : undefined
  const latestCursor = stepId === null ? undefined : Number(store.db.prepare('SELECT MAX(id) AS id FROM events WHERE project_id=?').get(projectId)?.id ?? cursor)
  const step = run?.stepId ? store.node<Step>(projectId, run.stepId, 'step') : undefined
   const reporting = isReportStep(step)
   const stopped = !(reporting ? ['active','completed'].includes(project.status) : project.status === 'active') || !!run && (run.status !== 'running' || !!step && (step.status !== 'running' || !reporting && store.node<Goal>(projectId, step.goalId, 'goal').status !== 'open'))
  const { NativeGraphNotice } = createRequire(import.meta.url)('./native/redx_native.node') as { NativeGraphNotice: new (after: number, step: string | null, critical: boolean, stopped: boolean, version: number, bound: number, hasStep: boolean, criticalSeq: number) => {ingest(events: Record<string, unknown>[]): number; finish(latest?: number): string} }
  const notice = new NativeGraphNotice(cursor, stepId, criticalEnabled, stopped, step?.planVersion ?? 1, run?.boundStepVersion ?? 1, !!step, project.criticalSeq ?? 0)
  const planner = stepId === null
  const where = 'e.project_id=? AND e.id>?' + (planner ? '' : ' AND e.node_id=?') + (store.graphScope ? ' AND e.graph_id=?' : '')
  // Planner scans skip events the wake table ignores; they still advance the cursor.
  const type = planner ? `CASE WHEN ${PLANNER_IGNORED_EVENT_SQL} THEN 'event.ignored' ELSE e.type END` : 'e.type'
  const statement = store.db.prepare(`SELECT e.id,${type} AS eventType,COALESCE(e.node_id,'') AS nodeId,COALESCE(json_extract(e.data,'$.evidenceSeq'),0) AS evidenceSeq,COALESCE(json_extract(e.data,'$.hintSeq'),0) AS hintSeq FROM events e${planner ? ' LEFT JOIN nodes n ON n.project_id=e.project_id AND n.id=e.node_id' : ''} WHERE ${where} ORDER BY e.id LIMIT 500`)
  for (;;) {
    const events = statement.all(projectId, cursor, ...(stepId === null ? [] : [stepId]), ...(store.graphScope ? [store.graphScope] : []))
    cursor = notice.ingest(events)
    if (events.length < 500) return JSON.parse(notice.finish(latestCursor)) as {after:number;cursor:number;relevant:boolean;evidenceSeq:number;hintSeq:number;criticalSeq:number;planChanged:boolean;stopped:boolean;planVersion:number;boundStepVersion:number;wake:boolean;counts:Record<string,number>;nodeIds:string[];omitted:boolean}
  }
}

export async function runMock({ store, run, signal }: TaskContext) {
  if (signal.aborted) return
  if (run.stepId && isReportStep(store.node<Step>(run.projectId, run.stepId, 'step'))) throw new HttpError(409, 'Reporter requires a DSH Session; mock mode does not fabricate vulnerability reports')
  const graph = store.graph(run.projectId)
  if (run.activity !== 'execute') throw new HttpError(410,'Independent Reason execution was removed')
  {
    const fact = store.addFact(run.projectId, 'Mock verification completed', { runId: run.id, creator: 'mock', evidence: [{ description: 'Deterministic test runner; no external operation' }] })
    store.addFinding(run.projectId, { title: 'Mock result', description: 'Deterministic test result', factIds: [fact.id] })
  }
}

const PLANNER_CHALLENGE = rewriteToolNames('连续完成 completedSteps 个 Step 无进展：本轮先审计前提再派 Step。挑限制方向的关键 Fact（定性或全局否定），用 legion_read_run 按 producerRunId 核对真实命令与输出；证据不足或外推过度用 legion_supersede_fact 作废，再派 1–2 个跳出原假设的区分 Step；成立则保留。')

export function plannerContext(store: Store, run: Run, maxSteps: number | null, incremental = false) {
  const graph=store.projectGraph(run.projectId,run.graphId!),planner=graph.planner!,scoped=store.forGraph(run.projectId,graph.id)
  const isStandard=store.project(run.projectId).mode==='standard'
  const clip=(text:string,max=200)=>text.length>max?text.slice(0,max)+'…':text
  const compact=(node:GraphNode)=>{
    const view=listView(node)
    return node.kind==='step'&&['done','cancelled'].includes(node.status)?{...view,description:clip(node.description,160)}:view
  }
  const page=(kind:'goal'|'step'|'fact'|'finding'|'hint',limit:number)=>{const order=kind==='goal'||kind==='fact'||kind==='finding'?'newest':'oldest',total=scoped.nodeCount(run.projectId,kind,true);return{items:scoped.nodes(run.projectId,[kind],{limit,context:true,order}).map(compact),total,...(total>limit?{offset:0,limit,order,nextOffset:limit}:{nextOffset:null})}}
  const changes=store.plannerEvents(planner),runs=scoped.runs(run.projectId,{activity:'execute',limit:12}),active=scoped.runs(run.projectId,{activity:'execute',statuses:['running','paused','unknown']}),queued=scoped.nodes<Step>(run.projectId,['step'],{statuses:['pending'],limit:40}),queueTotal=scoped.nodeCount(run.projectId,'step',false,['pending']),goal=scoped.node<Goal>(run.projectId,graph.goalId,'goal')
  const progress=isStandard?undefined:benchmarkPlatformView(store,run.projectId)[graph.taskKey!]
  const todos=new CommanderTodos(scoped,run.projectId).list(graph.id)
  const completedSteps=[...new Set(changes.events.filter(e=>e.nodeId&&/^execute\.(succeeded|failed|cancelled|unknown)$/.test(e.type)).map(e=>String(e.nodeId)))].slice(0,12).map(stepId=>{
    const step=scoped.node<Step>(run.projectId,stepId,'step')
    const latestRun=scoped.latestRun(run.projectId,stepId)
    const facts=step.factIds.slice(-6).map(fid=>{const f=scoped.node<Fact>(run.projectId,fid,'fact');return{id:f.id,title:clip(f.title,200),...(f.superseded?{superseded:clip(f.superseded.reason)}:{})}})
    return{stepId:step.id,status:step.status,description:clip(step.description,160),facts,...(latestRun?.error?{error:clip(latestRun.error,200)}:{})}
  })
  const buildOverview=()=>{
    const liveSteps=scoped.nodes<Step>(run.projectId,['step'],{statuses:['pending','running','paused','parked','blocked'],context:true,order:'newest',limit:200})
    const COLD_SAMPLE=100
    const settledWindow=scoped.nodes<Step>(run.projectId,['step'],{statuses:['done','cancelled'],context:true,order:'newest',limit:8+COLD_SAMPLE})
    const hotSettled=settledWindow.slice(0,8)
    const coldSample=settledWindow.slice(8)
    const collapsedCount=Math.max(0,scoped.nodeCount(run.projectId,'step',false,['done','cancelled'])-hotSettled.length)
    const digests=scoped.coldDigests(run.projectId,graph.id)
    const coveredIds=new Set(digests.flatMap(d=>d.memberIds))
    const uncoveredCold=coldSample.filter(s=>!coveredIds.has(s.id))
    const doneByStatus=Object.fromEntries((['done','cancelled'] as const).map(status=>[status,scoped.nodeCount(run.projectId,'step',false,[status])-hotSettled.filter(x=>x.status===status).length] as [string,number]).filter(([,n])=>n>0))
    const coldDigest=collapsedCount||digests.length?{
      collapsedSteps:collapsedCount,
      doneByStatus,
      ...(digests.length?{digests:digests.map(d=>({id:d.id,memberIds:d.memberIds,summary:d.summary}))}:{}),
      ...(uncoveredCold.length?{uncoveredStepIds:uncoveredCold.slice(0,100).map(s=>s.id),sampleDescriptions:uncoveredCold.slice(0,12).map(s=>`${s.id}[${s.status}]: ${clip(s.description,100)}`)}:{}),
      expandHint:'按需查折叠 Step/Fact：fgs_query({action:"overview",id:"<stepId>"})',
    }:undefined
    return{goals:page('goal',20),steps:{items:[...liveSteps,...hotSettled].map(compact),total:scoped.nodeCount(run.projectId,'step'),hotCount:liveSteps.length+hotSettled.length,collapsedCount},facts:page('fact',16),...(isStandard?{findings:page('finding',24)}:{}),hints:page('hint',12),...(coldDigest?{coldDigest}:{})}
  }
  // Keep static task identity/scope/goal/routing ahead of volatile per-round state (platformProgress, capacity, todos, plannerRound).
  return { projectId:run.projectId, graphId:graph.id,
    ...(!incremental ? { ...benchmarkContext(store,run.projectId), scope:{id:graph.originId,description:scoped.node<Fact>(run.projectId,graph.originId,'fact').description}, goal:{id:goal.id,description:goal.description,status:goal.status}, ...(isStandard?{}:{mission:planner.description}) } : {}),
    ...currentTargets(store,run.projectId,graph.taskKey),
    ...(progress ? { platformProgress:`${progress.correct_flag_count??'?'}/${progress.flag_count??'?'} (platform, not local submissions)` } : {}),
    planningCapacity:scoped.planningCapacity(run.projectId,maxSteps),
    planningTodos:incremental?todos.filter(t=>t.status!=='completed'):todos,
    plannerRound:{...(run.challenge?{challenge:{completedSteps:run.challenge,instruction:PLANNER_CHALLENGE}}:{}),state:planner.handoff??'',
    triggers:{events:eventViews(changes.events),cursor:changes.cursor,hasMore:changes.hasMore,...(completedSteps.length?{completedSteps}:{})},
    ...(incremental ? {frontier:{goals:scoped.nodes<Goal>(run.projectId,['goal'],{statuses:['open'],limit:20,order:'newest'}).map(compact),changedNodes:[...new Set(changes.events.map(e=>e.nodeId).filter((id):id is string=>!!id))].slice(0,40).map(id=>scoped.readNode(run.projectId,id)).filter(node=>!(node.kind==='fact'&&(node as {creator?:string}).creator===INERT_SCAN_CREATOR)).map(readView)}} : {overview:buildOverview()}),
    activeSteps:active.map(r=>({stepId:r.stepId,runId:r.id,status:r.status})),
    queue:{ids:queued.map(s=>s.id),total:queueTotal,nextOffset:queueTotal>40?40:null},
    workers:runs.map(r=>({id:r.id,stepId:r.stepId,status:r.status,...(r.error?{error:r.error}:{}),...(r.failureCode?{failureCode:r.failureCode}:{})})),totalRuns:scoped.runCount(run.projectId,'execute')}}
}
