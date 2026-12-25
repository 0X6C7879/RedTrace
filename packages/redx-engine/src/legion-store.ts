import { executorRole, coordinatorRole, plannerRole, isGraphPlannerRole } from '../../redx-dsh/src/roles.ts'
import { randomUUID } from 'node:crypto'
import type { SQLInputValue } from 'node:sqlite'
import { CommanderTodos, taskTodoOwner, taskTodoPlanner } from './legion-todos.ts'
import { benchmarkAdapter } from './benchmark.ts'
import { recoverableModelFailure } from './model-recovery.ts'
import { benchmarkPlatformView } from './benchmark-metadata.ts'
import { formatSurfaceText } from './surface.ts'
import { Store, ACTIVE_NODE_SQL, STATE_EVENT_SQL } from './store.ts'
import { HttpError, now, requiredText } from './types.ts'
import type { Fact, Step, Goal, Run, LegionRole, Project, ProjectGraph, EngineConfig } from './types.ts'

// Change terminal recommendation rules only here.
const TACTIC_RECOMMENDATION_SQL = "CASE WHEN json_extract(l.data,'$.platformCompleted') IS 1 OR goal.status='achieved' THEN 'achieved' WHEN goal.status='cancelled' THEN 'exhausted' WHEN s.parked=1 OR g.planner_status='parked' THEN 'parked' END"

export const MAX_AUTO_PARKS = 3
export type ParkTrigger = 'platform_progress' | 'instance_changed' | 'new_fact' | 'other_tasks_terminal' | 'no_unstarted_tasks' | 'manual'
interface TaskPark { at?: string; parkReason: string; resumeCondition: string; resumeWhen: ParkTrigger[]; baseline: { correct: number | null; completed: boolean | null; instance: string; factSeq: number }; ready: boolean }

export interface CommandCursor { delivered: number; acknowledged: number }
export interface Campaign {
  projectId: string; sessionId: string; status: 'idle' | 'running' | 'stopped'; state: string
  stateScope?: 'scheduling'
  retryAt?: number; restarts?: number; failureCode?: string; nativeCompactionSummary?: string; hasSession?: boolean; workerName?: string; usage?: {inputTokens:number;outputTokens:number;cacheReadTokens:number;cacheWriteTokens:number}; error?: string; endgame?: string; startedAt?: number; deadline?: number; pendingTools?: string[]; nextWorker?: string; reasoning?: string; previousSessionId?: string
  sessionHistory?: string[]
  /** Registered platform script; `board` is set once tasks were listed or entered; `open` blocks project completion. */
  platform?: { script: string; instances: boolean }
  board?: 'open' | 'final'
  /** The Commander completed its start-of-project cycle. */
  briefed?: boolean
  /** Exception notices already sent, one per occurrence. */
  notices?: string[]
  listFailures?: number
  cursors: Record<string, CommandCursor>
}
export interface SpawnMission {
  coverage?: string; surfaceHandles?: string[]; role: LegionRole; taskKey: string; description: string; sourceIds: string[]
  dependsOn?: string[]; reportFindingId?: string; graphId?: string; goalId?: string; parentRunId?: string; priority?: number
}

/** Union actual execution intervals; wall-clock pauses/offline gaps are not attack stagnation. */
export function executionTime(runs: Pick<Run,'startedAt'|'endedAt'|'status'>[], at: number, after=0) {
  const spans=runs.map(r=>[Math.max(after,Date.parse(r.startedAt)),r.endedAt?Date.parse(r.endedAt):r.status==='running'?at:Date.parse(r.startedAt)]).filter(([a,b])=>b>a).sort((a,b)=>a[0]-b[0])
  let total=0,end=after
  for(const [a,b]of spans){total+=Math.max(0,b-Math.max(a,end));end=Math.max(end,b)}
  return total
}

/** Dispatch order for idle questions: untouched, easier, closer to solved, then higher score. */
function dispatchOrder(platform: ReturnType<typeof benchmarkPlatformView>, worked: Set<string | null | undefined>) {
  const rank = (g: ProjectGraph) => {
    const m = platform[g.taskKey!], level = { easy: 0, hard: 2 }[m?.difficulty?.toLowerCase() ?? ''] ?? 1
    return [worked.has(g.id) ? 1 : 0, level, -(m?.correct_flag_count ?? 0) / (m?.flag_count || 1), -(m?.total_score ?? 0)]
  }
  return (a: ProjectGraph, b: ProjectGraph) => {
    const left = rank(a), right = rank(b), i = left.findIndex((value, index) => value !== right[index])
    return i < 0 ? (a.taskKey ?? a.id).localeCompare(b.taskKey ?? b.id) : left[i] - right[i]
  }
}

const normalized = (text: string) => text.trim().replace(/\s+/g, ' ').toLowerCase()

/** Durable organization state; execution still belongs to Store and Scheduler. */
export class LegionStore {
  readonly store: Store
  readonly projectId?: string
  // The engine-owned LegionStore outlives individual Commander DSH activations.
  private readonly todos = new Map<string, CommanderTodos>()
  planningTodos(projectId: string): CommanderTodos {
    const id = this.owner(projectId)
    let todos = this.todos.get(id)
    if (!todos) { todos = new CommanderTodos(this.store, id); this.todos.set(id, todos) }
    return todos
  }
  constructor(store: Store, projectId?: string) {
    this.projectId = projectId ?? store.projectScope
    this.store = this.projectId ? store.forProject(this.projectId) : store
  }
  private owner(projectId = this.projectId): string {
    const id = projectId ?? (this.store.projects().length===1 ? this.store.projects()[0].id : undefined)
    if (!id) throw new HttpError(422,'Select a Project Commander')
    this.store.project(id); return id
  }
  campaign(projectId?: string): Campaign {
    const id=this.owner(projectId), row=this.store.db.prepare('SELECT data FROM project_campaigns WHERE project_id=?').get(id)
    if(!row) throw new HttpError(404,'Project Commander not initialized')
    return JSON.parse(String(row.data))
  }
  campaigns(): Campaign[] { return this.store.projects().map(p=>this.campaign(p.id)) }
  commanderState(projectId?:string) {
    const c=this.campaign(projectId)
    return this.store.project(c.projectId).mode==='benchmark'&&c.stateScope!=='scheduling'?'旧战术 STATE 已归档，不作调度依据；按当前 Board/活动归属/未完用户指令重建分配。':c.state
  }
  saveCampaign(campaign: Campaign) {
    const id=this.owner(campaign.projectId)
    this.store.db.prepare('UPDATE project_campaigns SET data=? WHERE project_id=?').run(JSON.stringify(campaign),id)
  }

  budget(at=Date.now(),projectId?:string) {
    const c=this.campaign(projectId), left=c.deadline===undefined?null:Math.max(0,c.deadline-at), total=c.deadline===undefined?null:c.deadline-(c.startedAt??at)
    return { remainingMs:left,phase:left===null?'open':left===0?'ended':total!==null&&left<=total/4?'endgame':'campaign' }
  }
  setDeadline(deadline:number,projectId?:string) {
    if(!Number.isFinite(deadline)||deadline<=Date.now())throw new HttpError(422,'Deadline must be a future epoch in milliseconds')
    const c=this.campaign(projectId);c.startedAt=Date.now();c.deadline=deadline;this.saveCampaign(c);this.store.changes.emit('legion-budget',c.projectId);return this.budget(Date.now(),c.projectId)
  }
  /** Report one exception to the Commander/user once until it is resolved. */
  notify(projectId:string,key:string,content:string) {
    this.store.transaction(()=>{
      const campaign=this.campaign(projectId)
      if(campaign.notices?.includes(key))return
      campaign.notices=[...campaign.notices??[],key];this.saveCampaign(campaign)
      this.message(projectId,'commander','commander','REPORT',content)
    })
  }
  resolveNotice(projectId:string,key:string) {
    const campaign=this.campaign(projectId)
    if(campaign.notices?.includes(key)){campaign.notices=campaign.notices.filter(n=>n!==key);this.saveCampaign(campaign)}
  }
  private nodeFields<N extends 'step'|'goal',K extends keyof Extract<Step|Goal,{kind:N}> & string>(projectId:string,kind:N,fields:K[]):Pick<Extract<Step|Goal,{kind:N}>,K>[] {
    return this.store.db.prepare(`SELECT ${fields.map(f=>"data -> '$."+f+"' AS \""+f+'"').join(',')} FROM nodes WHERE project_id=? AND kind=? AND ${ACTIVE_NODE_SQL}${this.store.graphScope?' AND graph_id=?':''} ORDER BY rowid`).all(projectId,kind,...(this.store.graphScope?[this.store.graphScope]:[])).map(row=>Object.fromEntries(fields.map(f=>[f,row[f]===null?(f==='version'?1:undefined):JSON.parse(String(row[f]))])) as Pick<Extract<Step|Goal,{kind:N}>,K>)
  }
  private runFields<K extends keyof Run>(projectId:string,fields:K[],where:string,params:SQLInputValue[],order='rowid'):Pick<Run,K>[] {
    return this.store.db.prepare(`SELECT ${fields.map(f=>"data -> '$."+f+"' AS \""+f+'"').join(',')} FROM runs WHERE project_id=? AND (${where})${this.store.graphScope?' AND graph_id=?':''} ORDER BY ${order}`).all(projectId,...params,...(this.store.graphScope?[this.store.graphScope]:[])).map(row=>Object.fromEntries(fields.map(f=>[f,row[f]===null?undefined:JSON.parse(String(row[f]))])) as Pick<Run,K>)
  }
  tactics(projectId:string,at=Date.now(),boardGraphs?:ProjectGraph[]) {
    const projectGraphs=boardGraphs??this.store.projectGraphs(projectId),limit=this.store.tactics(),projectSteps=this.nodeFields(projectId,'step',['id','graphId','status','factIds','taskKey','goalId'])
    const tasks=new Set([...projectGraphs.filter(g=>g.taskKey).map(g=>g.taskKey!),...projectSteps.map(s=>s.taskKey??s.goalId)])
    if(this.store.project(projectId).mode==='standard') return []
    const senior='general'
    const stepsByTask=Map.groupBy(projectSteps,s=>s.taskKey),stepIds=new Set(projectSteps.filter(s=>s.taskKey!=null).map(s=>s.id))
    const runs=this.runFields(projectId,['id','stepId','graphId','activity','status','startedAt','endedAt','error','worker'],"activity='plan' OR step_id IN (SELECT value FROM json_each(?))",[JSON.stringify([...stepIds])]),runsByStep=Map.groupBy(runs,r=>r.stepId),plannerRuns=Map.groupBy(runs.filter(r=>r.activity==='plan'),r=>r.graphId)
    const observed=new Map(this.store.db.prepare("SELECT run_id,MAX(json_extract(data,'$.timestamp')) AS at FROM audit_events WHERE project_id=? AND run_id IN (SELECT value FROM json_each(?)) AND kind IN ('assistant.message','thinking.message','tool.completed','command.completed') GROUP BY run_id").all(projectId,JSON.stringify(runs.filter(r=>r.error?.startsWith('Process stopped')).map(r=>r.id))).map(row=>[String(row.run_id),String(row.at)]))
    const confirmedEnd=(run:typeof runs[number],time:string)=>run.error?.startsWith('Process stopped')?new Date(Math.min(Date.parse(time),Date.parse(observed.get(run.id)??run.startedAt))).toISOString():time
    const intervals=new Map<string,typeof runs>(),byRunId=new Map(runs.map(r=>[r.id,r]))
    for(const row of this.store.db.prepare(`WITH timeline AS (
      SELECT json_extract(data,'$.runId') AS run_id,type,created_at,LEAD(type) OVER execution AS next_type,LEAD(created_at) OVER execution AS ended_at
      FROM events WHERE project_id=? AND json_extract(data,'$.runId') IN (SELECT value FROM json_each(?)) AND type IN ('execute.started','execute.paused','execute.succeeded','execute.failed','execute.unknown','execute.cancelled','planner.started','planner.paused','planner.succeeded','planner.failed','planner.unknown','planner.cancelled')
      WINDOW execution AS (PARTITION BY json_extract(data,'$.runId') ORDER BY id)
    ) SELECT run_id,created_at,ended_at FROM timeline WHERE type IN ('execute.started','planner.started') AND (next_type IS NULL OR next_type NOT IN ('execute.started','planner.started'))`).all(projectId,JSON.stringify(runs.map(r=>r.id)))) {
      const id=String(row.run_id),run=byRunId.get(id)!
      if(row.ended_at===null&&run.status!=='running')continue
      const list=intervals.get(id)??[];list.push({...run,startedAt:String(row.created_at),endedAt:row.ended_at===null?null:confirmedEnd(run,String(row.ended_at))});intervals.set(id,list)
    }
    const progress=this.store.graphProgress(projectId)
    const recommendations=new Map(this.recommendationTasks(projectId).map(r=>[String(r.task_key),r]))
    const busy=new Set(runs.filter(r=>['running','paused','unknown'].includes(r.status)).map(r=>r.graphId))
    const assigned=new Set([
      ...busy,
      ...projectSteps.filter(s=>['pending','running','paused'].includes(s.status)).map(s=>s.graphId),
      ...projectGraphs.filter(g=>g.planner&&['pending','running','paused'].includes(g.planner.status)).map(g=>g.id),
    ])
    // Parking only pays when another unstarted task or a parked task with remaining park turns (< MAX_AUTO_PARKS) can use the slot.
    const swappable=projectGraphs.filter(g=>{
      const row=recommendations.get(g.taskKey!),data=row?.data==null?undefined:JSON.parse(String(row.data))
      const park=data?.park as TaskPark|undefined
      if(!row||data?.completionUnknown||data?.finishPending||data?.releasePending)return false
      if(row.recommendation===null)return !assigned.has(g.id)&&!(g.planner&&g.planner.status!=='cancelled')
      return row.recommendation==='parked'&&!busy.has(g.id)&&!!park&&(park.ready||park.resumeWhen.includes('no_unstarted_tasks'))&&(data?.parkCount??0)<MAX_AUTO_PARKS
    }).map(g=>g.taskKey)
    return [...tasks].map(taskKey=>{
      const steps=stepsByTask.get(taskKey)??[]
      const taskRuns=steps.flatMap(s=>runsByStep.get(s.id)??[]),timedRuns=taskRuns.flatMap(r=>intervals.get(r.id)??[{...r,endedAt:r.endedAt?confirmedEnd(r,r.endedAt):r.endedAt}]),elapsedMs=executionTime(timedRuns,at)
      const task=recommendations.get(taskKey),classification=task?.data==null?null:JSON.parse(String(task.data))
      const graph=projectGraphs.find(g=>g.taskKey===taskKey),lastProgressAt=progress.get(graph?.id??steps[0]?.graphId??''),resumedAt=Date.parse(classification?.resumedAt??'1970-01-01')
      const running=taskRuns.filter(r=>r.status==='running'),since=Math.max(resumedAt,Date.parse(lastProgressAt??'1970-01-01'))
      const live=steps.filter(s=>['pending','running','paused'].includes(s.status)),general=graph?.planner,hasGeneral=!!general&&['pending','running','paused'].includes(general.status)
      const generalRuns=plannerRuns.get(graph?.id)??[]
      const idleGeneral=hasGeneral&&general.status==='pending'&&!live.length&&!busy.has(graph?.id)&&generalRuns.length>0
      const idleMs=idleGeneral?Math.max(0,at-Math.max(since,Date.parse(general.createdAt),...[...taskRuns,...generalRuns].map(r=>Date.parse(r.endedAt??r.startedAt)))):0
      const stalledMinutes=(running.length?executionTime(timedRuns,at,since):idleGeneral?executionTime(timedRuns,at,since)+idleMs:0)/60000
      const generalMinutes=(executionTime(generalRuns.flatMap(r=>intervals.get(r.id)??[{...r,endedAt:r.endedAt?confirmedEnd(r,r.endedAt):r.endedAt}]),at,resumedAt)+idleMs)/60000
      const parkCount=typeof classification?.parkCount==='number'?classification.parkCount:0
      const canPark=hasGeneral&&parkCount<MAX_AUTO_PARKS&&swappable.some(key=>key!==taskKey)&&stalledMinutes>=limit.park&&(generalMinutes>=limit.park-5||stalledMinutes>=limit.park+15)
      const recommendation=task?.recommendation??(canPark?'park':!running.length?'dispatch':hasGeneral?'working':stalledMinutes>=limit.general?'general':stalledMinutes>=limit.secondAngle?'second-angle':'working')
      return{taskKey,elapsedMs,stalledMinutes,lastProgressAt,classification,recommendation:recommendation==='general'?senior:recommendation,stepIds:steps.map(s=>s.id),facts:steps.flatMap(s=>s.factIds),generals:Number(hasGeneral)}
    })
  }
  /** Refresh durable handover data without replacing Commander-authored notes or copying FGS. */
  checkpointState(projectId:string,reason:string) {
    const c=this.campaign(projectId)
    let notes=c.state
    if(notes.startsWith('{')){try{const saved=JSON.parse(notes);if(saved.source==='commander-checkpoint')notes=saved.notes}catch{ /* Commander STATE may be plain text. */ }}
    c.state=JSON.stringify({source:'commander-checkpoint',reason,notes,cursors:c.cursors,board:'legion_inspect(action=board)'})
    this.saveCampaign(c)
    return c.state
  }
  assertInstanceClose(projectId:string,taskKey:string,exceptRun?:string) {
    this.store.project(projectId);const ids=new Set(this.steps(projectId,taskKey).map(s=>s.id))
    const graph=this.store.projectGraphs(projectId).find(g=>g.taskKey===taskKey)
    if(this.store.runs(projectId).some(r=>r.id!==exceptRun&&(ids.has(r.stepId??'')||r.activity==='plan'&&r.graphId===graph?.id)&&(['running','paused','unknown'].includes(r.status)||r.pendingTools.length)))throw new HttpError(409,'Confirm every task execution stopped and resolve unknown outcomes before closing its instance')
    if(this.steps(projectId,taskKey).some(s=>s.status==='pending'))throw new HttpError(409,'Park pending task missions before closing its instance')
  }
  platformEvent(projectId:string,taskKey:string,action:string,response:unknown) {
    this.store.db.prepare('INSERT INTO legion_platform_events(project_id,task_key,action,data,created_at) VALUES (?,?,?,?,?)').run(projectId,taskKey,action,JSON.stringify(response),now())
  }

  board(snapshot?: { project: Project; graphs: ProjectGraph[]; goals: Goal[]; steps: Step[] }) {
    const store = this.store, projects = snapshot ? [snapshot.project] : store.projects()
    return {
      campaign: this.projectId || projects.length === 1 ? { ...this.campaign(), ...this.budget() } : null,
      messages: store.db.prepare('SELECT data FROM legion_messages'+(this.projectId?' WHERE project_id=?':'')+' ORDER BY created_at DESC LIMIT 100').all(...(this.projectId?[this.projectId]:[])).map(r=>JSON.parse(String(r.data))),
      projects: projects.map(p => { const graphs=snapshot?.graphs??store.projectGraphs(p.id);return { id:p.id,title:p.title,mode:p.mode,objective:p.objective,status:p.status,revision:p.revision,campaign:this.campaign(p.id),graphs,
        decisions:store.db.prepare("SELECT e.id,e.type,e.node_id,e.graph_id,e.created_at,json_extract(n.data,'$.description') AS description FROM events e LEFT JOIN nodes n ON n.project_id=e.project_id AND n.id=e.node_id WHERE e.project_id=? AND (e.type LIKE 'legion.%' OR e.type IN ('step.added','step.parked','step.reactivated','step.handoff_requested','step.handoff_ready','goal.updated','execute.started')) ORDER BY e.id DESC LIMIT 20").all(p.id).map(e=>({id:Number(e.id),type:String(e.type),nodeId:e.node_id,graphId:e.graph_id,createdAt:String(e.created_at),description:e.description})),
        runs:this.runFields(p.id,['id','graphId','stepId','status','worker','provider','model','contextPressure','inputTokens','outputTokens','cacheReadTokens','cacheWriteTokens','pendingTools'],"status IN ('running','paused','unknown')",[],"CASE status WHEN 'running' THEN 0 WHEN 'paused' THEN 1 ELSE 2 END,rowid").map(r=>({id:r.id,graphId:r.graphId,stepId:r.stepId,status:r.status,worker:r.worker,provider:r.provider,model:r.model,contextPressure:r.contextPressure,inputTokens:r.inputTokens,outputTokens:r.outputTokens,cacheReadTokens:r.cacheReadTokens,cacheWriteTokens:r.cacheWriteTokens,pendingTools:r.pendingTools.length})),
        tactics:this.tactics(p.id,undefined,graphs),instances:p.benchmarkHosts??{},platform:benchmarkPlatformView(store,p.id),scopeId:'origin',
        goals:(snapshot?.goals??this.nodeFields(p.id,'goal',['id','graphId','description','status','version','evidenceIds'])).map(g=>({id:g.id,graphId:g.graphId,description:g.description,status:g.status,version:g.version,evidenceIds:g.evidenceIds})),
        steps:(snapshot?.steps??this.nodeFields(p.id,'step',['id','graphId','description','taskKey','role','status','parkReason','resumeCondition','handoffPending','predecessorRunId','goalId','factIds','bootstrap'])).map(s=>({id:s.id,graphId:s.graphId,description:s.description,taskKey:s.taskKey,role:s.role,status:s.status,parkReason:s.parkReason,resumeCondition:s.resumeCondition,handoffPending:s.handoffPending,predecessorRunId:s.predecessorRunId,goalId:s.goalId,factIds:s.factIds,initialMission:s.bootstrap})) } })
    }
  }
  private recommendationTasks(projectId:string) {
    return this.store.db.prepare(`WITH graphs AS (
      SELECT json_extract(data,'$.taskKey') AS task_key,json_extract(data,'$.goalId') AS goal_id,json_extract(data,'$.planner.status') AS planner_status FROM project_graphs WHERE project_id=?
    ), steps AS (
      SELECT COALESCE(task_key,goal_id) AS task_key,MAX(status='parked' AND task_key IS NOT NULL) AS parked FROM nodes WHERE project_id=? AND kind='step' AND ${ACTIVE_NODE_SQL}${this.store.graphScope?' AND graph_id=?':''} GROUP BY COALESCE(task_key,goal_id)
    ), tasks AS (
      SELECT task_key FROM graphs WHERE task_key IS NOT NULL AND task_key<>'' UNION SELECT task_key FROM steps
    ) SELECT t.task_key,l.data,${TACTIC_RECOMMENDATION_SQL} AS recommendation FROM tasks t LEFT JOIN graphs g ON g.task_key=t.task_key LEFT JOIN steps s ON s.task_key=t.task_key LEFT JOIN nodes goal ON goal.project_id=? AND goal.id=g.goal_id LEFT JOIN legion_tasks l ON l.project_id=? AND l.task_key=t.task_key`).all(projectId,projectId,...(this.store.graphScope?[this.store.graphScope]:[]),projectId,projectId)
  }
  /** All task outcomes, not a Commander Goal mutation, decide the campaign result. */
  completeBenchmark(projectId:string) {
    if(this.store.project(projectId).mode!=='benchmark'||this.store.project(projectId).status!=='active')return false
    const graphs=this.store.projectGraphs(projectId).filter(g=>g.type==='benchmark_task')
    const records=new Map<string,any>(this.store.db.prepare('SELECT task_key,data FROM legion_tasks WHERE project_id=?').all(projectId).map(r=>[String(r.task_key),JSON.parse(String(r.data))] as [string,any]))
    const keys=new Set([...graphs.map(g=>g.taskKey!),...records.keys()])
    // A manually entered board is not complete until marked final; platform-confirmed tasks finish first.
    if(!keys.size||this.campaign(projectId).board==='open'||[...records.values()].some(r=>r.finishPending)||[...keys].some(key=>{
      const record=records.get(key),graph=graphs.find(g=>g.taskKey===key)
      return record?.platformCompleted!==true&&(!graph||record?.platformCompleted===false||this.store.node<Goal>(projectId,graph.goalId,'goal').status!=='achieved')
    }))return false
    this.store.transaction(()=>{
      this.checkpointState(projectId,'all-tasks-completed')
      const p=this.store.project(projectId);this.store.transition(p,'completed');this.store.db.prepare('UPDATE projects SET data=? WHERE id=?').run(JSON.stringify(p),projectId)
      const c=this.campaign(projectId);c.status='stopped';c.endgame='all tasks completed';delete c.retryAt;this.saveCampaign(c)
      this.store.event(projectId,'project.completed',null,{reason:'all Benchmark tasks completed'})
    })
    return true
  }
  /** Scheduling metadata only: no FGS node bodies enter Commander context. */
  readCommandChanges(projectId:string,after?:number,limit=100,latest=false) {
    return this.store.transaction(()=>{
      const c=this.campaign(projectId),cursor=c.cursors[projectId]??{delivered:0,acknowledged:0}
      const maxId=Number(this.store.db.prepare(`SELECT COALESCE(MAX(id),0) AS id FROM events WHERE project_id=? AND ${STATE_EVENT_SQL}`).get(projectId)!.id)
      let events:ReturnType<Store['events']>,through:number
      if(latest) {
        const rows=this.store.db.prepare(`SELECT id,revision,type,node_id,graph_id,data,created_at FROM events WHERE project_id=? AND ${STATE_EVENT_SQL} ORDER BY id DESC LIMIT ?`).all(projectId,limit).reverse()
        events=rows.map(r=>({id:Number(r.id),projectId,revision:Number(r.revision),type:String(r.type),nodeId:r.node_id?String(r.node_id):null,graphId:r.graph_id?String(r.graph_id):null,payload:JSON.parse(String(r.data)),createdAt:String(r.created_at)}))
        through=events.at(-1)?.id??maxId
      } else {
        const start=after??cursor.acknowledged
        if(!Number.isSafeInteger(start)||start<0||start>Math.max(cursor.delivered,maxId))throw new HttpError(422,'Cannot skip beyond current project events')
        events=this.store.events(projectId,start,limit,undefined,true);through=events.at(-1)?.id??start
      }
      const graphs=this.store.projectGraphs(projectId),runs=new Map(this.store.runs(projectId).map(r=>[r.id,r]))
      cursor.delivered=Math.max(cursor.delivered,through);c.cursors[projectId]=cursor;this.saveCampaign(c)
      return{events:events.map(e=>{const payload=e.payload as Record<string,unknown>,runId=typeof payload.runId==='string'?payload.runId:undefined,graphId=e.graphId??(runId?runs.get(runId)?.graphId:undefined);return{id:e.id,type:e.type,taskKey:graphs.find(g=>g.id===graphId)?.taskKey??payload.taskKey??null,...(runId?{runId}:{}),...(e.nodeId?{nodeId:e.nodeId}:{}),createdAt:e.createdAt}}),cursor:through,latestCursor:maxId,hasMore:this.store.events(projectId,through,1,undefined,true).length>0}
    })
  }
  parkReadiness(projectId: string, platform = benchmarkPlatformView(this.store,projectId)) {
    return this.store.transaction(()=>{
    const graphs=this.store.projectGraphs(projectId),goals=new Map(this.nodeFields(projectId,'goal',['id','status']).map(g=>[g.id,g.status]))
    const steps=this.nodeFields(projectId,'step',['graphId','status','handoffPending'])
    const records=new Map<string,any>(this.store.db.prepare('SELECT task_key,data FROM legion_tasks WHERE project_id=?').all(projectId).map(r=>[String(r.task_key),JSON.parse(String(r.data))]))
    const isParked=(graph:ProjectGraph)=>graph.planner?.status==='parked'&&!graph.planner.handoffPending||steps.some(s=>s.graphId===graph.id&&s.status==='parked'&&!s.handoffPending)
    const exhausted=(key:string)=>(records.get(key)?.parkCount??0)>=MAX_AUTO_PARKS?1:0
    // With nothing left to start, parked tasks with remaining turns wake before 3-parked ones; within each tier, longest-parked wakes first.
    const byTurn=(a:ProjectGraph,b:ProjectGraph)=>exhausted(a.taskKey!)-exhausted(b.taskKey!)||(records.get(a.taskKey!).park.at??'').localeCompare(records.get(b.taskKey!).park.at??'')||(a.taskKey??a.id).localeCompare(b.taskKey??b.id)
    const waiting=graphs.filter(g=>isParked(g)&&goals.get(g.goalId)==='open'&&(records.get(g.taskKey!)?.park as TaskPark|undefined)?.resumeWhen.includes('no_unstarted_tasks')).sort(byTurn)
    const nextTurn=waiting.length&&!new LegionStore(this.store,projectId).questionCapacity().unassignedTaskKeys.length?waiting[0].id:undefined
    // Multiple tasks parked on other_tasks_terminal must not mutually deadlock once every other task finishes; drain them in turn order.
    const terminalPeers=graphs.filter(g=>isParked(g)&&goals.get(g.goalId)==='open'&&(records.get(g.taskKey!)?.park as TaskPark|undefined)?.resumeWhen.includes('other_tasks_terminal')).sort(byTurn)
    const terminalPeerKeys=new Set(terminalPeers.map(g=>g.taskKey!)),nextTerminalTurn=terminalPeers[0]?.id
    const result=new Map<string,{parkReady:boolean;reason:string}>()
    for(const graph of graphs) {
      const key=graph.taskKey!,data=records.get(key),park:TaskPark|undefined=data?.park
      const parked=isParked(graph)
      const conditions=park?.resumeWhen??['manual'],current=platform[key]
      const triggered=parked&&goals.get(graph.goalId)==='open'&&park?conditions.find(condition=>{
        switch(condition) {
          case 'platform_progress': return current?.correct_flag_count!=null&&current.correct_flag_count>(park.baseline.correct??0)||current?.is_completed===true&&park.baseline.completed!==true
          case 'instance_changed': return JSON.stringify(data.platformInstance??null)!==park.baseline.instance
          case 'new_fact': return graph.factSeq>park.baseline.factSeq
          case 'other_tasks_terminal': return graph.id===nextTerminalTurn
            && graphs.filter(g=>g.id!==graph.id&&g.type==='benchmark_task'&&!terminalPeerKeys.has(g.taskKey!)).every(g=>goals.get(g.goalId)!=='open'||platform[g.taskKey!]?.is_completed===true)
            && [...records].every(([other,record])=>other===key||terminalPeerKeys.has(other)||!platform[other]||record.platformCompleted===true||platform[other].is_completed===true||graphs.some(g=>g.taskKey===other&&goals.get(g.goalId)!=='open'))
          case 'no_unstarted_tasks': return graph.id===nextTurn
          case 'manual': return false
        }
      }):undefined
      const parkReady=!!triggered
      if(park&&park.ready!==parkReady) {
        this.store.db.prepare("UPDATE legion_tasks SET data=json_set(data,'$.park.ready',json(?)) WHERE project_id=? AND task_key=?").run(JSON.stringify(parkReady),projectId,key)
        if(parkReady)this.store.forGraph(projectId,graph.id).event(projectId,'legion.park_ready',null,{taskKey:key,trigger:triggered!})
      }
      result.set(key,{parkReady,reason:(parkReady?'trigger:':'waiting:')+(triggered??conditions[0]).replaceAll('_','-')})
    }
    return result
    })
  }
  boardSummary(taskKey?:string, detail=false) {
    const id=this.owner(),project=this.store.project(id),campaign=this.campaign(id),budget=this.budget(Date.now(),id)
    const graphs=this.store.projectGraphs(id).filter(g=>(project.mode==='standard'||g.type==='benchmark_task')&&(!taskKey||g.taskKey===taskKey))
    const steps=this.store.nodes<Step>(id,['step']).filter(s=>!s.deleted),runs=this.store.runs(id).filter(r=>['running','paused','unknown'].includes(r.status))
    if(project.mode==='standard') return {projectId:id,sessionId:campaign.sessionId,cursors:campaign.cursors,platformRecords:undefined,details:undefined,lines:[
      `Project ${id} ${project.status}; cursor=${campaign.cursors[id]?.acknowledged??0}`,
      ...graphs.map(g=>`graph=${g.id} origin=${g.originId} goal=${g.goalId}`),
      ...steps.map(s=>`${s.id} ${s.status} goal=${s.goalId} dependsOn=${(s.dependsOn??[]).join(',')||'-'}; ${s.description.slice(0,160)}`),
      ...runs.map(r=>`run=${r.id} step=${r.stepId} ${r.status}; pendingTools=${r.pendingTools.length}`),
    ].slice(0,100)}
    const goals=this.nodeFields(id,'goal',['id','status']),platform=benchmarkPlatformView(this.store,id),readiness=this.parkReadiness(id,platform)
    const timing=new Map(runs.some(r=>r.status==='running')?this.tactics(id).map(t=>[t.taskKey,t]):[])
    const order=dispatchOrder(platform,new Set(steps.map(s=>s.graphId)))
    const tasks=graphs.map(g=>{
      const own=steps.filter(s=>s.graphId===g.id),live=runs.filter(r=>r.graphId===g.id),goal=goals.find(x=>x.id===g.goalId),progress=platform[g.taskKey!],wake=readiness.get(g.taskKey!)!
      const status=progress?.completionUnknown?'completion-unknown':progress?.is_completed===true?'platform-completed':goal?.status==='achieved'?'goal-achieved':goal?.status==='cancelled'?'exhausted':g.planner?.status==='parked'||own.some(s=>s.status==='parked')?'parked':live.length?'active':'pending'
      const reason=progress?.closeError?'close-failed':wake.parkReady||status==='parked'?wake.reason:live.some(r=>r.status==='unknown'||r.pendingTools.length)?'waiting:execution-settlement':status==='pending'?'waiting:dispatch':'waiting:none'
      const tm=status==='active'&&live.some(r=>r.status==='running')?timing.get(g.taskKey!):undefined,time=tm?` · run:${Math.round(tm.elapsedMs/60000)}m stall:${Math.floor(tm.stalledMinutes)}m${tm.recommendation==='working'?'':' rec:'+tm.recommendation}`:''
      return {g,status,wake,progress,reason,time,priority:wake.parkReady?0:live.some(r=>r.status==='unknown'||r.pendingTools.length)?1:live.length?2:3}
    }).sort((a,b)=>a.priority-b.priority||order(a.g,b.g))
    const lines=tasks.slice(0,100).map(t=>`${t.g.taskKey} ${t.status} · ${t.progress?.correct_flag_count??'?'}/${t.progress?.flag_count??'?'} · wake:${t.wake.parkReady?'yes':'no'} · ${t.reason}${t.time}`)
    return{projectId:id,sessionId:campaign.sessionId,cursors:campaign.cursors,budget,lines,
      ...(detail?{
        platformRecords:this.store.db.prepare('SELECT task_key,data FROM legion_tasks WHERE project_id=?'+(taskKey?' AND task_key=?':'')).all(id,...(taskKey?[taskKey]:[])).map(r=>({taskKey:String(r.task_key),...JSON.parse(String(r.data))})),
        details:tasks.map(t=>{
          const scoped=this.store.forGraph(id,t.g.id),surface=scoped.readSurface(id),goalNode=this.store.node<Goal>(id,t.g.goalId,'goal')
          const facts=scoped.nodes<Fact>(id,['fact'],{limit:20,order:'newest'}).filter(f=>f.id!==t.g.originId).map(f=>({id:f.id,title:f.title,...(f.superseded?{superseded:f.superseded.reason}:{})}))
          return {taskKey:t.g.taskKey,graph:{id:t.g.id,taskKey:t.g.taskKey,title:t.g.title,originId:t.g.originId,goalId:t.g.goalId,plannerStatus:t.g.planner?.status??null},goal:{id:goalNode.id,status:goalNode.status,description:goalNode.description},steps:steps.filter(s=>s.graphId===t.g.id).map(s=>({id:s.id,status:s.status,role:s.role,goalId:s.goalId,...(s.coverage?{coverage:s.coverage}:{}),description:s.description.length>160?s.description.slice(0,160)+'…':s.description,factIds:s.factIds})),runs:runs.filter(r=>r.graphId===t.g.id).map(r=>({id:r.id,stepId:r.stepId,status:r.status,worker:r.worker,...(r.error?{error:r.error}:{}),...(r.failureCode?{failureCode:r.failureCode}:{})})),facts,...(surface.nodes.length?{surface:formatSurfaceText(surface)}:{}),todos:new CommanderTodos(this.store,id).list(t.g.id),platform:t.progress,park:JSON.parse(String(this.store.db.prepare('SELECT data FROM legion_tasks WHERE project_id=? AND task_key=?').get(id,t.g.taskKey!)?.data??'{}')).park??null}
        })}:{})}
  }

  questionCapacity(maxTasks: number | null = null) {
    const id = this.owner(), steps = this.store.nodes<Step>(id, ['step']).filter(s => !s.deleted)
    const graphs = this.store.projectGraphs(id).filter(g => g.type === 'benchmark_task')
    const goals = new Map(this.store.nodes<Goal>(id, ['goal']).map(g => [g.id, g.status]))
    const records = new Map(this.store.db.prepare('SELECT task_key,data FROM legion_tasks WHERE project_id=?').all(id).map(r => [String(r.task_key), JSON.parse(String(r.data))]))
    const active = new Set(steps.filter(s => ['pending','running','paused'].includes(s.status)).map(s => s.taskKey!))
    for(const graph of graphs)if(graph.planner&&goals.get(graph.goalId)==='open'&&['pending','running','paused'].includes(graph.planner.status))active.add(graph.taskKey!)
    // A platform-confirmed task keeps its slot until its instance is released and it is accepted.
    for(const graph of graphs)if(records.get(graph.taskKey!)?.finishPending)active.add(graph.taskKey!)
    // A parked task still holds its platform instance until the async close completes; the slot is not free yet.
    for(const graph of graphs)if(records.get(graph.taskKey!)?.releasePending)active.add(graph.taskKey!)
    for (const run of this.store.runsByStatus('unknown', id)) {
      const step = steps.find(s => s.id === run.stepId)
      if (step?.taskKey) active.add(step.taskKey)
      else if(run.activity==='plan'&&run.graphId)active.add(this.store.projectGraph(id,run.graphId).taskKey!)
    }
    // A blocked step whose latest run failed with a recoverable model error still holds its slot until Watchdog pauses/recovers it.
    const blocked = new Map(steps.filter(s => s.status === 'blocked' && s.taskKey && goals.get(s.goalId) === 'open').map(s => [s.id, s]))
    if (blocked.size) {
      for (const run of this.store.runsByStatus('failed', id)) {
        const step = run.stepId ? blocked.get(run.stepId) : undefined
        if (!step || run.pendingTools.length || !recoverableModelFailure(run.failureCode) || this.store.latestRun(id, step.id)?.id !== run.id) continue
        active.add(step.taskKey!)
      }
    }
    const parked = new Set(steps.filter(s => s.status === 'parked').map(s => s.taskKey))
    const unassignedTaskKeys = graphs.filter(g => !active.has(g.taskKey!) && records.get(g.taskKey!)?.platformCompleted !== true && !records.get(g.taskKey!)?.completionUnknown
      && goals.get(g.goalId) === 'open' && g.planner?.status!=='parked' && !parked.has(g.taskKey!)).sort(dispatchOrder(benchmarkPlatformView(this.store, id), new Set(steps.map(s => s.graphId)))).map(g => g.taskKey!)
    const targetTasks = maxTasks === null ? null : Math.min(maxTasks, active.size + unassignedTaskKeys.length)
    return { maxTasks, activeTasks: active.size, targetTasks, taskSlots: targetTasks === null ? null : Math.max(0, targetTasks - active.size), activeTaskKeys: [...active], unassignedTaskKeys }
  }
  claimCommand(projectId?:string) {
    return this.store.transaction(() => {
      const campaign = this.campaign(projectId)
      if (campaign.status !== 'idle') throw new HttpError(409, 'Commander is not idle')
      campaign.status = 'running'; this.saveCampaign(campaign); return campaign
    })
  }
  readChanges(projectId: string, after?: number, limit = 100) {
    return this.store.transaction(() => {
      this.store.project(projectId)
      const campaign = this.campaign(projectId), cursor = campaign.cursors[projectId] ?? { delivered: 0, acknowledged: 0 }
      const start = after ?? cursor.acknowledged
      if (!Number.isSafeInteger(start) || start < 0 || start > cursor.delivered) throw new HttpError(422, 'Cannot skip undelivered project events')
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new HttpError(422, 'limit must be between 1 and 100')
      const result = this.store.graphDelta(projectId, start, limit)
      cursor.delivered = Math.max(cursor.delivered, result.cursor)
      campaign.cursors[projectId] = cursor; this.saveCampaign(campaign)
      return { ...result, acknowledgementBoundary: { ...cursor } }
    })
  }
  finishCommand(processed: Record<string, number>, state: string | undefined, release = true, projectId?:string) {
    return this.store.transaction(() => {
      const campaign = this.campaign()
      if (campaign.status !== 'running') throw new HttpError(409, 'Commander is not running')
      for (const [projectId, through] of Object.entries(processed)) {
        if(projectId!==campaign.projectId) throw new HttpError(403,'Cannot acknowledge another Project')
        this.store.project(projectId)
        const cursor = campaign.cursors[projectId]??{delivered:0,acknowledged:0}
        if (!Number.isSafeInteger(through) || through < cursor.acknowledged || through > cursor.delivered) throw new HttpError(422, 'Acknowledgement exceeds delivered project events')
        cursor.acknowledged = through;campaign.cursors[projectId]=cursor
      }
      if(state!==undefined)campaign.state = requiredText(state, 'state'); campaign.status = release ? 'idle' : 'running'; this.saveCampaign(campaign)
      return campaign
    })
  }
  private active(projectId: string) {
    if (this.store.project(projectId).status !== 'active') throw new HttpError(409, 'Project is not active')
  }
  private steps(projectId: string, taskKey: string) {
    return this.store.db.prepare(`SELECT data FROM nodes WHERE project_id=? AND kind='step' AND task_key=? AND ${ACTIVE_NODE_SQL}${this.store.graphScope?' AND graph_id=?':''} ORDER BY rowid`).all(projectId,taskKey,...(this.store.graphScope?[this.store.graphScope]:[])).map(row=>({version:1,...JSON.parse(String(row.data))}) as Step)
  }
  /** The same work again without evidence the earlier Step lacked. Cancelled Steps and results whose Facts were all superseded may be redone. */
  duplicateStep(projectId: string, mission: SpawnMission, graph: ProjectGraph): Step | undefined {
    const resolve = (ref: string) => ref === 'origin' ? graph.originId : ref, sources = mission.sourceIds.map(resolve), coverage = mission.coverage && normalized(mission.coverage)
    const dependencies = (step: { dependsOn?: string[] }) => [...new Set(step.dependsOn ?? [])].sort().join()
    return this.steps(projectId, mission.taskKey).find(step => step.graphId === graph.id && step.status !== 'cancelled'
      && !(step.status === 'done' && step.factIds.length && !this.store.hasActiveFact(step))
      && sources.every(ref => step.sourceIds.includes(ref))
      && (coverage && step.coverage ? coverage === normalized(step.coverage)
        : step.goalId === mission.goalId && normalized(step.description) === normalized(mission.description) && dependencies(step) === dependencies(mission)))
  }
  spawn(projectId: string, mission: SpawnMission, maxBenchmarkTasks: number | null = null) {
    if (String(mission.role) === 'scout') throw new HttpError(422, 'Scout is retired')
    return this.store.transaction(() => {
      this.active(projectId)
      if (this.budget(Date.now(),projectId).phase === 'ended') throw new HttpError(409, 'Campaign has ended; no new Missions')
      if (this.store.project(projectId).mode === 'standard') {
        if (mission.role !== executorRole('standard')) throw new HttpError(422, 'Standard mode dispatches Planner-assigned Worker or custom Executor Steps')
      }
      requiredText(mission.taskKey, 'taskKey')
      const graphs=this.store.projectGraphs(projectId), graph=mission.graphId ? this.store.projectGraph(projectId,mission.graphId) : graphs.find(g=>g.taskKey===mission.taskKey) ?? (this.store.project(projectId).mode==='standard'?graphs[0]:undefined)
      if(!graph) throw new HttpError(422,'Initialize the task Graph before creating a Mission')
      const mode = this.store.project(projectId).mode
      if (mode === 'benchmark' && maxBenchmarkTasks !== null) {
        const capacity = new LegionStore(this.store, projectId).questionCapacity(maxBenchmarkTasks)
        if (!capacity.activeTaskKeys.includes(mission.taskKey) && capacity.activeTasks >= maxBenchmarkTasks) throw new HttpError(409, 'Question concurrency limit reached', { code: 'QUESTION_LIMIT_REACHED', capacity })
      }
      if (mode === 'benchmark') {
        const record=this.store.db.prepare('SELECT data FROM legion_tasks WHERE project_id=? AND task_key=?').get(projectId,mission.taskKey)
        const task=record?JSON.parse(String(record.data)):undefined
        if(task?.platformCompleted===true&&!mission.parentRunId)throw new HttpError(409,'Task is already platform-completed')
        if(!mission.parentRunId&&!graph.planner) mission={...mission,role:this.questionRole(projectId,mission.taskKey,mission.role)}
      }
      if (isGraphPlannerRole(mission.role)) return this.store.addPlanner(projectId,graph.id,mission)
      if (mode === 'standard' && mission.role !== executorRole(mode)) throw new HttpError(422, 'Standard mode requires Worker')
      if (!mission.parentRunId) {
        const active = this.steps(projectId, mission.taskKey).filter(s => ['pending','running','paused'].includes(s.status))
        if (active.some(s => s.role === mission.role && s.description === mission.description)) throw new HttpError(409, 'Assign a different angle from the active Worker')
        if (mode === 'benchmark' && mission.role === 'soldier' && active.length > 0 && mission.priority === undefined) mission = { ...mission, priority: -1 }
      }
      if(graph.type==='benchmark_task'&&graph.taskKey!==mission.taskKey) throw new HttpError(422,'taskKey belongs to another Graph')
      const scoped=this.store.forGraph(projectId,graph.id)
      if (this.steps(projectId, mission.taskKey).some(s => s.status === 'parked')) throw new HttpError(409, 'Task is parked')
      if (mission.parentRunId) {
        const run = this.store.run(mission.parentRunId)
        if (run.projectId !== projectId || run.status !== 'running' || run.activity !== 'plan') throw new HttpError(403, 'Delegating Run is not active in this Project')
        const planner=this.store.assignment(run)
        if(run.activity!=='plan'||!isGraphPlannerRole(planner?.role)||planner!.status!=='running'||planner!.taskKey!==mission.taskKey||mission.role!==executorRole(mode))throw new HttpError(403,'Planner may delegate only same-task Worker missions')
        let goal=this.store.node<Goal>(projectId,mission.goalId??planner.goalId,'goal')
        while(goal.id!==planner.goalId&&goal.parentId)goal=this.store.node<Goal>(projectId,goal.parentId,'goal')
        if(goal.id!==planner.goalId)throw new HttpError(403,'Delegation escapes the assigned Goal')
        mission={...mission,goalId:mission.goalId??planner.goalId}
        const duplicate = this.duplicateStep(projectId, mission, graph)
        if (duplicate) throw new HttpError(409, `Step ${duplicate.id} (${duplicate.status}) already covers this work; use its result, retry it, or cite new evidence`, { duplicateOf: duplicate.id, status: duplicate.status })
        // Parallelism is governed by the existing worker and Max Step limits.
      }
      const step = scoped.addStep(projectId, { ...mission,
        ...(mission.parentRunId?{plannerId:this.store.assignment(this.store.run(mission.parentRunId))!.id}:{}), creator: mission.parentRunId ?? coordinatorRole(mode) })
      return step
    })
  }
  /** Multi-flag questions and upgrades of a running Soldier get a General. */
  private questionRole(projectId: string, taskKey: string, requested: LegionRole): LegionRole {
    const record=this.store.db.prepare('SELECT data FROM legion_tasks WHERE project_id=? AND task_key=?').get(projectId,taskKey)
    const flags=record?JSON.parse(String(record.data)).platformMetadata?.flag_count??0:0
    const upgrade=requested==='general'&&this.steps(projectId,taskKey).some(s=>s.role==='soldier'&&s.status!=='cancelled')
    return flags>1||upgrade?'general':'soldier'
  }
  /**
   * Deterministic Benchmark dispatch handles mechanical lifecycle (initial board dispatch,
   * General upgrade, Park rotation, and Park wake-ups). Choosing a concrete different angle
   * on `second-angle` stall requires reasoning and wakes the Commander once per stall.
   */
  dispatchBenchmark(projectId: string, config: Pick<EngineConfig,'maxBenchmarkTasks'|'maxSteps'|'workers'>, escalate = true) {
    const project=this.store.project(projectId)
    if(project.mode!=='benchmark'||project.status!=='active'||this.budget(Date.now(),projectId).phase==='ended')return
    const max=config.maxBenchmarkTasks??null
    const tasks=()=>this.store.projectGraphs(projectId).filter(g=>g.type==='benchmark_task')
    const open=(graph:ProjectGraph)=>this.store.node<Goal>(projectId,graph.goalId,'goal').status==='open'
    const routed=(role:LegionRole)=>{
      const found=config.workers.some(w=>w.enabled&&w.roles?.includes(role as typeof w.roles[number]))
      if(found)this.resolveNotice(projectId,'route:'+role)
      else this.notify(projectId,'route:'+role,'没有启用的 '+role+' 模型路由，无法派题。')
      return found
    }
    const assign=(graph:ProjectGraph,role:LegionRole,description:string)=>this.spawn(projectId,{role,taskKey:graph.taskKey!,description,graphId:graph.id,sourceIds:[graph.originId],goalId:graph.goalId},max)
    const named=(graph:ProjectGraph)=>graph.title===graph.taskKey?graph.title:graph.title+'（'+graph.taskKey+'）'
    const tactics=escalate?this.tactics(projectId):[]
    let parked=false
    for(const tactic of tactics) {
      const graph=tasks().find(g=>g.taskKey===tactic.taskKey)
      if(!graph||!open(graph))continue
      // One per pass: a single waiting task must not stop every stalled one.
      if(tactic.recommendation==='park'){if(!parked)this.park(projectId,graph.taskKey!,'长时间无进展','轮到时恢复',['no_unstarted_tasks']);parked=true}
      else if(tactic.recommendation==='general'&&!graph.planner&&routed('general'))assign(graph,'general','接管 '+named(graph)+'：原方向停滞，换思路重新规划。')
    }
    const records=new Map<string,any>(this.store.db.prepare('SELECT task_key,data FROM legion_tasks WHERE project_id=?').all(projectId).map(r=>[String(r.task_key),JSON.parse(String(r.data))]))
    // The flag count may only become known after a solo Soldier started.
    for(const graph of tasks()) {
      const record=records.get(graph.taskKey!)
      if(!graph.planner&&record?.platformMetadata?.flag_count>1&&record.platformCompleted!==true&&open(graph)&&this.steps(projectId,graph.taskKey!).some(s=>['pending','running','paused'].includes(s.status))&&routed('general'))
        assign(graph,'general','接管 '+named(graph)+'：多 Flag 题，按 Flag 与入口拆分并行。')
    }
    const readiness=this.parkReadiness(projectId)
    const busy=new Set((['running','paused','unknown'] as const).flatMap(status=>this.store.runsByStatus(status,projectId)).map(r=>r.graphId))
    const ready=tasks().filter(g=>readiness.get(g.taskKey!)?.parkReady&&!busy.has(g.id)&&records.get(g.taskKey!)?.platformCompleted!==true&&!this.steps(projectId,g.taskKey!).some(s=>s.handoffPending))
      .sort((a,b)=>((records.get(a.taskKey!)?.parkCount??0)>=MAX_AUTO_PARKS?1:0)-((records.get(b.taskKey!)?.parkCount??0)>=MAX_AUTO_PARKS?1:0)||String(records.get(a.taskKey!)?.park?.at??'').localeCompare(String(records.get(b.taskKey!)?.park?.at??''))||(a.taskKey??a.id).localeCompare(b.taskKey??b.id))
    // Not `taskSlots`: that is capped by unstarted tasks and would never wake a parked one.
    const capacity=this.questionCapacity(max)
    let slots=max===null?Infinity:Math.max(0,max-capacity.activeTasks)
    // A question whose last attempt ended keeps its container, which still fills one of the platform's slots.
    const idle=max!==null&&benchmarkAdapter(this.store,projectId).instanceApi?tasks().filter(g=>!capacity.activeTaskKeys.includes(g.taskKey!)&&this.store.holdsInstance(projectId,g)):[]
    /** Take a slot; with every container slot filled, close one idle container instead and let its close trigger the next pass. */
    const takeSlot=(taskKey:string)=>{
      const own=idle.findIndex(g=>g.taskKey===taskKey)
      if(own>=0)idle.splice(own,1)
      else if(slots<=idle.length) {
        const graph=idle.shift()!
        this.store.transaction(()=>{
          this.store.db.prepare("UPDATE legion_tasks SET data=json_set(data,'$.releasePending',json('true')) WHERE project_id=? AND task_key=?").run(projectId,graph.taskKey!)
          this.store.forGraph(projectId,graph.id).event(projectId,'legion.instance_releasing',null,{taskKey:graph.taskKey})
        })
        slots--
        return false
      }
      slots--
      return true
    }
    for(const graph of ready){if(slots<1)break;if(takeSlot(graph.taskKey!))this.reactivate(projectId,graph.taskKey!,'恢复条件已触发')}
    for(const taskKey of this.questionCapacity(max).unassignedTaskKeys) {
      if(slots<1)break
      const graph=tasks().find(g=>g.taskKey===taskKey)!
      if(graph.planner&&graph.planner.status!=='cancelled'){this.notify(projectId,'blocked:'+taskKey,'题目 '+taskKey+' 的 Planner 已停止（'+graph.planner.status+'），需 Park 后恢复或处理模型路由。');continue}
      // An attempt that failed or proved nothing waits one inactivity interval, not a tight respawn loop.
      const prior=this.steps(projectId,taskKey),last=prior.at(-1)
      if(last&&(last.status==='blocked'||!last.factIds.length)&&Date.now()-Date.parse(last.endedAt??last.createdAt)<this.store.tactics().tactical*60_000)continue
      const blockedCount=prior.filter(s=>s.status==='blocked').length
      const role=blockedCount>=2&&routed('general')?'general':this.questionRole(projectId,taskKey,'soldier')
      if(!routed(role)||!takeSlot(taskKey))continue
      assign(graph,role,role==='general'?'接管 '+named(graph)+'：单兵多次受阻，换思路重新规划。':'解题 '+named(graph)+'：见本 Graph Scope/Goal。')
    }
    // Choosing a concrete different angle requires reasoning: wake Commander once per stall instead of
    // spawning a generic template Step. Commander inspects Facts/Surface/Trace and decides whether to
    // spawn a second Soldier with an explicit different direction (auto priority:-1) or steer via msg/hint.
    for(const tactic of tactics.filter(t=>t.recommendation==='second-angle')) {
      const graph=tasks().find(g=>g.taskKey===tactic.taskKey)!
      const own=this.store.nodes<Step>(projectId,['step'],{statuses:['pending','running','paused']}).filter(s=>!s.deleted&&s.taskKey===graph.taskKey)
      const since=[tactic.lastProgressAt??'',records.get(graph.taskKey!)?.resumedAt??''].sort().at(-1)!
      // One per stall: only new progress or a resumed Park earns another.
      if(own.length!==1||this.store.planningCapacity(projectId,config.maxSteps,graph.id).remainingSteps===0
        ||this.store.db.prepare("SELECT 1 FROM events WHERE project_id=? AND graph_id=? AND type='legion.second_angle' AND created_at>=? LIMIT 1").get(projectId,graph.id,since)||!routed('soldier'))continue
      const activeRun=this.store.runs(projectId,{stepId:own[0].id,statuses:['running','paused'],limit:1})[0]
      const directions=new CommanderTodos(this.store,projectId).list(graph.id).filter(t=>t.status!=='completed').map(t=>t.content)
      this.store.transaction(()=>{
        this.store.forGraph(projectId,graph.id).event(projectId,'legion.second_angle',null,{taskKey:graph.taskKey,stepId:own[0].id,...(activeRun?{runId:activeRun.id}:{}),stalledMinutes:Math.floor(tactic.stalledMinutes)})
        this.message(projectId,'commander','commander','REPORT',
          `单 Soldier 停滞 ${Math.floor(tactic.stalledMinutes)}m：${named(graph)}（taskKey=${graph.taskKey}，${activeRun?'runId='+activeRun.id:'stepId='+own[0].id}）。`
          +(directions.length?'未完 Todo：'+directions.join('；'):''))
      })
    }
  }
  park(projectId: string, taskKey: string, reason: string, resumeCondition: string, resumeWhen: ParkTrigger[] = ['manual']) {
    return this.store.transaction(() => {
      this.active(projectId); requiredText(reason, 'reason'); requiredText(resumeCondition, 'resumeCondition')
      this.resolveNotice(projectId, 'blocked:' + taskKey)
      const allSteps = this.steps(projectId, taskKey), steps = allSteps.filter(s => !['done', 'cancelled'].includes(s.status))
      const taskGraph=this.store.projectGraphs(projectId).find(g=>g.taskKey===taskKey), planner=taskGraph?.planner
      if (!steps.length&&!planner) throw new HttpError(404, 'No unfinished task Steps')
      const alreadyParked=(planner?planner.status==='parked'&&!planner.handoffPending:true)&&steps.every(s=>s.status==='parked'&&!s.handoffPending)
      if(planner){planner.status='parked';delete planner.handoffPending;delete planner.handoffRequest;this.store.savePlanner(planner)}
      for (const step of steps) {
        step.status = 'parked'; step.parkReason = reason; step.resumeCondition = resumeCondition
        delete step.handoffPending; delete step.handoffRequest
        this.store.saveNode(step); this.store.event(projectId, 'step.parked', step, { reason })
      }
      const stepIds=new Set(allSteps.map(s=>s.id))
      for(const run of this.store.runsByStatus('paused',projectId).filter(r=>stepIds.has(r.stepId??'')||r.activity==='plan'&&r.graphId===taskGraph?.id)){
        run.status=run.pendingTools.length?'unknown':'cancelled';run.cancelReason='parked';run.endedAt=now();this.store.saveRun(run)
        if(run.activity==='plan')this.store.forGraph(projectId,run.graphId!).event(projectId,`planner.${run.status}`,null,{runId:run.id})
        else this.store.event(projectId,`execute.${run.status}`,allSteps.find(s=>s.id===run.stepId)??null,{runId:run.id,error:run.error,cancelReason:run.cancelReason})
      }
      const graph=taskGraph??this.store.projectGraphs(projectId).find(g=>g.id===steps[0]?.graphId), platform=benchmarkPlatformView(this.store,projectId)[taskKey]
      const row=this.store.db.prepare('SELECT data FROM legion_tasks WHERE project_id=? AND task_key=?').get(projectId,taskKey),data=row?JSON.parse(String(row.data)):{}
      delete data.startPending
      const park:TaskPark={at:now(),parkReason:reason,resumeCondition,resumeWhen,baseline:{correct:platform?.correct_flag_count??null,completed:platform?.is_completed??null,instance:JSON.stringify(data.platformInstance??null),factSeq:graph?.factSeq??0},ready:false}
      const parkCount=(typeof data.parkCount==='number'?data.parkCount:0)+(alreadyParked?0:1)
      // An unknown execution holds the slot too; the pending release is what settles it.
      const release=!!taskGraph&&(this.store.holdsInstance(projectId,taskGraph)||this.store.runsByStatus('unknown',projectId).some(r=>r.graphId===taskGraph.id))
      this.store.db.prepare('INSERT INTO legion_tasks VALUES (?,?,?) ON CONFLICT(project_id,task_key) DO UPDATE SET data=excluded.data').run(projectId,taskKey,JSON.stringify({...data,park,parkCount,...(release?{releasePending:true}:{})}))
      this.store.forGraph(projectId,graph!.id).event(projectId,'legion.parked',null,{taskKey,reason,resumeCondition,resumeWhen})
      return steps
    })
  }
  reactivate(projectId: string, taskKey: string, reason: string) {
    return this.store.transaction(() => {
      this.active(projectId); requiredText(reason, 'reason')
      const record=this.store.db.prepare('SELECT data FROM legion_tasks WHERE project_id=? AND task_key=?').get(projectId,taskKey)
      const completed=!!record&&JSON.parse(String(record.data)).platformCompleted===true
      const steps = this.steps(projectId, taskKey).filter(s => s.status === 'parked')
      const graph=this.store.projectGraphs(projectId).find(g=>g.taskKey===taskKey),planner=graph?.planner
      if(completed&&!(planner?.status==='parked'&&this.store.node<Goal>(projectId,graph!.goalId,'goal').status==='open'))throw new HttpError(409,'Task is already platform-completed; only its existing Planner may resume cleanup before acceptance')
      if (!steps.length&&planner?.status!=='parked') throw new HttpError(404, 'Task is not parked')
      const ids = new Set(steps.map(s => s.id))
      if (steps.some(s => s.handoffPending) || this.store.runs(projectId).some(r => (ids.has(r.stepId ?? '')||r.activity==='plan'&&r.graphId===graph?.id) && ['running', 'paused', 'unknown'].includes(r.status))) throw new HttpError(409, 'Confirm old executions stopped and resolve unknown results before reactivation')
      // A resumed task gets a full time box; stagnation before the Park is already spent. Cancel a pending instance close so a quick resume can keep its container.
      this.store.db.prepare("UPDATE legion_tasks SET data=json_remove(json_set(data,'$.resumedAt',?),'$.releasePending','$.park') WHERE project_id=? AND task_key=?").run(now(),projectId,taskKey)
      // The park released the container; schedule a fresh start so the resumed Worker gets a live target without a manual start. A quick resume that kept its container (still available, or hosts intact) skips this.
      let restartScheduled=false
      if(!completed&&record&&benchmarkAdapter(this.store,projectId).instanceApi){
        const inst=JSON.parse(String(record.data)).platformInstance
        const live=(this.store.project(projectId).benchmarkHosts?.[taskKey]?.length??0)>0||['available','running'].includes(inst?.status)
        if(!live){restartScheduled=true;this.store.db.prepare("UPDATE legion_tasks SET data=json_set(data,'$.startPending',json('true')) WHERE project_id=? AND task_key=?").run(projectId,taskKey)}
      }
      if(planner){planner.status='pending';this.store.savePlanner(planner);this.store.forGraph(projectId,graph!.id).event(projectId,'hint.added',null,{reason})}
      // When a General's container restarts fresh, stale parked Steps carry old dead IP:Port descriptions; let General re-dispatch cleanly.
      const cancelSteps=completed||(!!planner&&restartScheduled)
      const cancelReason=completed?'platform_completed':'park_replaced'
      for (const step of steps) {
        step.status = cancelSteps?'cancelled':'pending'; delete step.parkReason; delete step.resumeCondition
        this.store.saveNode(step,cancelSteps?cancelReason:null); this.store.event(projectId, cancelSteps?'step.cancelled':'step.reactivated', step, { reason })
      }
      return steps
    })
  }

  saveState(projectId:string|undefined,actor:string,summary:string) {
    const text=requiredText(summary,'summary')
    if(actor==='commander'){const c=this.campaign(projectId);c.state=text;if(this.store.project(c.projectId).mode==='benchmark'){if(c.stateScope!=='scheduling')delete c.nativeCompactionSummary;c.stateScope='scheduling'}this.saveCampaign(c);return{saved:true}}
    const run=this.store.run(actor);if(run.projectId!==projectId||run.status!=='running')throw new HttpError(409,'State actor is not active')
    const assignment=this.store.assignment(run)!;assignment.handoff=text;if(run.activity==='plan')this.store.savePlanner(assignment as import('./types.ts').GraphPlanner);else this.store.saveNode(assignment as Step);return{saved:true}
  }
  queueHandoff(runId:string,summary:string,nextWorker?:string) {
    const run=this.store.run(runId);if(run.status!=='running')throw new HttpError(409,'Handoff actor is not running')
    if(run.activity==='plan'){const planner=this.store.assignment(run) as import('./types.ts').GraphPlanner;planner.handoffRequest={summary:requiredText(summary,'summary'),...(nextWorker?{nextWorker}:{})};this.store.savePlanner(planner);return{requested:true,stopConfirmed:false}}
    const step=this.store.node<Step>(run.projectId,run.stepId!,'step');step.handoffRequest={summary:requiredText(summary,'summary'),...(nextWorker?{nextWorker}:{})};this.store.saveNode(step);return{requested:true,stopConfirmed:false}
  }
  settleHandoff(runId:string) {
    const run=this.store.run(runId);if(run.status!=='running'||run.pendingTools.length)return
    if(run.activity==='plan'){const planner=this.store.assignment(run) as import('./types.ts').GraphPlanner;if(planner.handoffRequest)this.requestHandoff(runId,planner.handoffRequest.summary,planner.handoffRequest.nextWorker);return}
    if(!run.stepId)return
    const step=this.store.node<Step>(run.projectId,run.stepId!,'step')
    if(step.status==='running'&&step.handoffRequest)this.requestHandoff(runId,step.handoffRequest.summary,step.handoffRequest.nextWorker)
  }

  requestHandoff(runId: string, summary: string, nextWorker?: string) {
    return this.store.transaction(() => {
      const run = this.store.run(runId); this.active(run.projectId)
      if (run.activity==='plan') {
        if(!['running','paused'].includes(run.status)||run.pendingTools.length)throw new HttpError(409,'Planner handoff requires settled tool outcomes')
        const planner=this.store.assignment(run) as import('./types.ts').GraphPlanner
        delete planner.handoffRequest;planner.status='parked';planner.handoffPending=true;planner.handoff=requiredText(summary,'summary');planner.nextWorker=nextWorker??run.worker;this.store.savePlanner(planner)
        this.store.forGraph(run.projectId,run.graphId!).event(run.projectId,'planner.handoff_requested',null,{runId});return planner
      }
      if (!run.stepId || run.activity !== 'execute' || !['running', 'paused'].includes(run.status)) throw new HttpError(409, 'Run cannot hand off')
      if (run.pendingTools.length) throw new HttpError(409, 'Unconfirmed tool results prevent handoff')
      const step = this.store.node<Step>(run.projectId, run.stepId, 'step')
      if (!['running', 'paused'].includes(step.status)) throw new HttpError(409, 'Step cannot hand off')
      step.nextWorker = nextWorker; delete step.handoffRequest
      step.status = 'parked'; step.handoff = requiredText(summary, 'summary'); step.predecessorRunId = run.id; step.handoffPending = true
      this.store.saveNode(step); this.store.event(run.projectId, 'step.handoff_requested', step, { runId })
      return step
    })
  }
  completeHandoff(projectId: string, stepId: string) {
    return this.store.transaction(() => {
      this.active(projectId)
      const step = this.store.node<Step>(projectId, stepId, 'step')
      if (!step.handoffPending || step.status !== 'parked' || !step.predecessorRunId) throw new HttpError(409, 'No pending handoff')
      const old = this.store.run(step.predecessorRunId)
      if (['running', 'unknown'].includes(old.status) || old.pendingTools.length) throw new HttpError(409, 'Previous execution is not confirmed stopped')
      if (old.status === 'paused') { old.status = 'cancelled'; old.cancelReason='handoff'; old.endedAt = now(); this.store.saveRun(old) }
      step.status = 'pending'; step.worker = null; step.handoffPending = false; step.failure = null; step.endedAt = null
      this.store.saveNode(step); this.store.event(projectId, 'step.handoff_ready', step, { runId: old.id })
      return step
    })
  }
  /** Accepts the names a model sees in its context: taskPlanner and Step IDs stand for their latest Run. */
  private receivingRun(projectId: string, sender: string, receiver: string): string {
    if (receiver === 'commander') return receiver
    const actor = receiver === 'taskPlanner' && sender !== 'commander' ? this.store.run(sender) : undefined
    const planner = actor && taskTodoPlanner(this.store.assignment(actor)!, this.store)
    if (planner && planner.role === 'soldier') receiver = planner.id
    const row = planner && planner.role !== 'soldier'
      ? this.store.db.prepare("SELECT id FROM runs WHERE project_id=? AND graph_id=? AND activity='plan' ORDER BY rowid DESC LIMIT 1").get(projectId, actor!.graphId!)
      : this.store.db.prepare('SELECT id FROM runs WHERE project_id=? AND (id=? OR step_id=?) ORDER BY rowid DESC LIMIT 1').get(projectId, receiver, receiver)
    if (!row) throw new HttpError(404, `Run not found: ${receiver} is unknown or belongs to another Project; use commander, taskPlanner, a started Step ID or a Run ID`)
    return String(row.id)
  }
  message(projectId: string, sender: string, receiver: string, type: 'HELP' | 'REPORT' | 'MESSAGE', content: string) {
    receiver=this.receivingRun(projectId,sender,receiver)
    if(sender==='commander'&&receiver==='commander'){if(this.store.project(projectId).status==='deleting')throw new HttpError(403,'Project is deleting')}else this.active(projectId)
    if (!['HELP', 'REPORT', 'MESSAGE'].includes(type)) throw new HttpError(422, 'Invalid message type')
    // A task's technical HELP goes straight to its Planner; only unresolved HELP reaches the Commander.
    if(receiver==='commander'&&sender!=='commander'&&type==='HELP'&&this.store.project(projectId).mode==='benchmark') {
      const graphId=this.store.run(sender).graphId, planner=graphId?this.store.projectGraph(projectId,graphId).planner:undefined
      if(planner&&['pending','running','paused'].includes(planner.status)) {
        const run=this.store.runs(projectId).filter(r=>r.activity==='plan'&&r.graphId===graphId).at(-1)
        if(run&&run.id!==sender&&(['running','paused'].includes(run.status)||run.status==='succeeded'&&planner.status==='pending'))receiver=run.id
      }
    }
    for (const [actor,receiving] of [[sender,false],[receiver,true]] as const) if (actor !== 'commander') {
      const run = this.store.run(actor)
      const sleepingPlanner=receiving&&run.activity==='plan'&&run.status==='succeeded'&&this.store.assignment(run)?.status==='pending'&&this.store.runs(run.projectId).filter(r=>r.activity==='plan'&&r.graphId===run.graphId).at(-1)?.id===run.id
      if (run.projectId !== projectId || !['running', 'paused'].includes(run.status)&&!sleepingPlanner) throw new HttpError(409, 'Message actor is stopped or belongs to another Project')
    }
    if(sender!=='commander'&&receiver!=='commander') {
      const from=this.store.run(sender),to=this.store.run(receiver)
      if(from.graphId!==to.graphId) throw new HttpError(403,'Workers cannot message another Graph')
      const source=this.store.assignment(from)!,target=this.store.assignment(to)!
      const todoLink=taskTodoOwner(source,this.store)||taskTodoOwner(target,this.store)
      if(from.activity!=='plan'&&to.activity!=='plan'&&!todoLink) throw new HttpError(403,'Executors cannot message each other; send to taskPlanner or commander')
    }
    const message = { id: 'msg-' + randomUUID(), projectId, sender, receiver, type, content: requiredText(content, 'content'), status: 'pending', createdAt: now() }
    this.store.db.prepare('INSERT INTO legion_messages VALUES (?,?,?,?,?,?)').run(message.id, projectId, sender, receiver, JSON.stringify(message), message.createdAt)
    const graphId=receiver!=='commander'?this.store.run(receiver).graphId:sender!=='commander'?this.store.run(sender).graphId:undefined
    ;(graphId?this.store.forGraph(projectId,graphId):this.store).event(projectId,'legion.message',null,{messageId:message.id,type,sender,receiver})
    this.store.changes.emit('legion-message', projectId, receiver)
    return message
  }
  messages(projectId: string, receiver: string) {
    this.store.project(projectId)
    return this.store.db.prepare('SELECT data FROM legion_messages WHERE project_id=? AND receiver=? ORDER BY created_at,id').all(projectId, receiver).map(r => JSON.parse(String(r.data)))
  }

  requeueUnread(projectId:string,receiver:string,ids:string[]) {
    for(const id of ids){const row=this.store.db.prepare('SELECT data FROM legion_messages WHERE project_id=? AND receiver=? AND id=?').get(projectId,receiver,id);if(!row)continue;const message=JSON.parse(String(row.data));if(message.status!=='queued')continue;message.status='pending';this.store.db.prepare('UPDATE legion_messages SET data=? WHERE id=?').run(JSON.stringify(message),id)}
  }

  delivery(projectId: string, receiver: string, id: string, status: 'queued' | 'admitted' | 'uncertain') {
    const row = this.store.db.prepare('SELECT data FROM legion_messages WHERE project_id=? AND receiver=? AND id=?').get(projectId, receiver, id)
    if (!row) throw new HttpError(404, 'Message does not belong to receiver')
    const message = JSON.parse(String(row.data))
    if (message.status === 'admitted' || message.status === status) return message
    if (status === 'queued' && message.status !== 'pending') throw new HttpError(409, 'Message delivery is not pending')
    message.status = status
    this.store.db.prepare('UPDATE legion_messages SET data=? WHERE id=?').run(JSON.stringify(message), id)
    return message
  }
  wait(projectId: string, receiver: string, after: number, signal?: AbortSignal) {
    this.store.project(projectId)
    if (!Number.isSafeInteger(after) || after < 0) throw new HttpError(422, 'Invalid graph cursor')
    return new Promise<{ cursor: number; messages: string[] }>((resolve, reject) => {
      const cleanup = () => { this.store.changes.off('change', changed); this.store.changes.off('legion-message', changed); signal?.removeEventListener('abort', abort) }
      const abort = () => { cleanup(); reject(signal?.reason ?? new Error('Legion wait aborted')) }
      const changed = (id?: string) => {
        if (id && id !== projectId) return
        if (signal?.aborted) { abort(); return }
        const cursor = Number(this.store.db.prepare('SELECT COALESCE(MAX(id),0) AS cursor FROM events WHERE project_id=? AND (? IS NULL OR graph_id=?) AND '+STATE_EVENT_SQL).get(projectId,this.store.graphScope??null,this.store.graphScope??null)!.cursor)
        const messages = this.messages(projectId, receiver).filter(m => m.status === 'pending' || m.status === 'queued').map(m => String(m.id))
        if (cursor > after || messages.length) { cleanup(); resolve({ cursor, messages }) }
      }
      this.store.changes.on('change', changed); this.store.changes.on('legion-message', changed)
      signal?.addEventListener('abort', abort, { once: true }); changed()
    })
  }

}
