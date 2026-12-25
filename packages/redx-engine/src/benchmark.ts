import { Store } from './store.ts'
import { LegionStore } from './legion-store.ts'
import { benchmarkMetadata, benchmarkPlatformView } from './benchmark-metadata.ts'
import { ProjectEvidence } from './project-evidence.ts'
import { isReportStep } from '../../redx-dsh/src/roles.ts'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, realpathSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { toolEnvironment } from './shell.ts'
import { activeEvidence, HttpError, now } from './types.ts'
import type { EngineConfig, Fact, Goal, ProjectGraph, Step } from './types.ts'
const execFileAsync=promisify(execFile)

/** A registered platform script, else the built-in TSecBench one; other projects enter their board by hand. */
export function benchmarkAdapter(store:Store,projectId:string):{kind:'script'|'tsecbench'|'manual';script?:string;instanceApi:boolean;submissionApi:boolean} {
  store.project(projectId)
  const platform=new LegionStore(store,projectId).campaign().platform
  if(platform)return {kind:'script',script:platform.script,instanceApi:platform.instances,submissionApi:true}
  const origin=store.scopeFact(projectId)
  const description='description'in origin?origin.description:''
  const tsec=/(?:ts(?:ec|ce)bench|tsec[\s-]*benchmark)/i.test(description)
  return {kind:tsec?'tsecbench':'manual',instanceApi:tsec,submissionApi:tsec}
}

/** Scripts run with engine credentials: only the Project workspace and the repository skills may supply them. */
function confinedScript(config:EngineConfig,projectId:string,script:string) {
  const workspace=path.join(config.workspaceRoot,projectId),file=realpathSync(path.resolve(workspace,script))
  const inside=[workspace,path.join(path.dirname(config.workspaceRoot),'skills')].some(root=>{
    if(!existsSync(root))return false
    const relative=path.relative(realpathSync(root),file)
    return relative!=='..'&&!relative.startsWith('..'+path.sep)&&!path.isAbsolute(relative)
  })
  if(!inside)throw new HttpError(403,'Platform script must be inside the Project workspace or the skills directory')
  return file
}

/** One contract for every platform script: list | submit CODE --flag=VALUE | start CODE | close CODE, JSON on stdout. */
async function platformQuery(config:EngineConfig,projectId:string,script:string|undefined,args:string[],signal?:AbortSignal) {
  const env=toolEnvironment(config.commonEnv)
  try {
    const file=confinedScript(config,projectId,script??path.join(path.dirname(config.workspaceRoot),'skills','tsecbench-api','scripts','tsecbench.py'))
    const { stdout } = await execFileAsync(...(file.endsWith('.py')?['python3',[file,...args]]:[file,args]) as [string,string[]], {
      cwd: path.dirname(file), env, signal, timeout: 45_000, maxBuffer: 2 * 1024 * 1024,
    })
    const response = JSON.parse(String(stdout))
    if (response?.ok === false) throw new HttpError(502, response.message ?? response.error ?? 'Platform script failure', response)
    return response?.[args[0]] ?? response
  } catch (error) {
    if (error instanceof HttpError) throw error
    const failure = error as { stdout?: string; stderr?: string; code?: string; killed?: boolean; message?: string }
    for (const text of [failure.stderr, failure.stdout]) {
      try { const parsed = JSON.parse(text ?? ''); throw new HttpError(502, parsed.message ?? parsed.error ?? 'Platform script failure', parsed) } catch (parsedError) { if (parsedError instanceof HttpError) throw parsedError }
    }
    throw new HttpError(502, failure.killed ? 'Platform query timed out; execution outcome may be unknown' : 'Platform query failed', { code: failure.code ?? null, message: failure.message ?? null })
  }
}

async function listChallenges(config:EngineConfig,projectId:string,script:string|undefined,signal?:AbortSignal) {
  const response=await platformQuery(config,projectId,script,['list'],signal)
  if(!Array.isArray(response?.challenges))throw new HttpError(502,'Platform task list is missing challenges')
  return response
}

const targetHosts=(values:unknown[])=>values.map(value=>{
  if(typeof value!=='string')throw new HttpError(502,'Invalid target address')
  const url=new URL(/^https?:/.test(value)?value:'http://'+value)
  if(url.username||url.password)throw new HttpError(502,'Credential-bearing target rejected')
  return url.host.toLowerCase()
})

function taskData(store:Store,projectId:string,taskKey:string):any {
  const row=store.db.prepare('SELECT data FROM legion_tasks WHERE project_id=? AND task_key=?').get(projectId,taskKey)
  return row?JSON.parse(String(row.data)):{}
}
function saveTaskData(store:Store,projectId:string,taskKey:string,data:unknown) {
  store.db.prepare('INSERT INTO legion_tasks VALUES (?,?,?) ON CONFLICT(project_id,task_key) DO UPDATE SET data=excluded.data').run(projectId,taskKey,JSON.stringify(data))
}
const taskGraph=(store:Store,projectId:string,taskKey:string)=>store.projectGraphs(projectId).find(g=>g.taskKey===taskKey)

/** A platform-confirmed task with an open root Goal waits for code to finish it. */
function pendFinish(store:Store,projectId:string,data:any,graph:ProjectGraph|undefined) {
  if(data.platformCompleted!==true)return
  delete data.completionUnknown
  if(graph&&store.node<Goal>(projectId,graph.goalId,'goal').status!=='achieved')data.finishPending=true
}

interface TaskEntry { taskKey:string; title:string; description?:unknown; targets?:unknown[]; merge:(data:any,graph:ProjectGraph|undefined)=>void }
/** The one write path for task information, shared by platform listings and manual entry. */
function writeTasks(store:Store,projectId:string,tasks:TaskEntry[],accepted:true|null) {
  store.transaction(()=>{
    for(const {taskKey,title,description,targets,merge} of tasks){
      const data=taskData(store,projectId,taskKey),previous=data.platformCompleted,previousInstance=JSON.stringify(data.platformInstance)
      const graph=taskGraph(store,projectId,taskKey)
      merge(data,graph)
      saveTaskData(store,projectId,taskKey,data)
      if(previous!==data.platformCompleted)store.event(projectId,'legion.platform_updated',null,{taskKey,completed:data.platformCompleted===true})
      if(previous!==true&&data.platformCompleted)store.event(projectId,'task.completed',null,{projectId,graphId:graph?.id??null,taskKey,accepted,observedAt:now()})
      if(previousInstance!==JSON.stringify(data.platformInstance))store.event(projectId,'legion.instance_updated',null,{taskKey,...data.platformInstance})
      if(!graph&&data.platformCompleted!==true)store.createGraph(projectId,{taskKey,title,origin:[title,description,targets?.length?'目标地址：'+targets.join(', '):''].filter(Boolean).join('\n'),goal:'解决“'+title+'”'})
    }
  })
}

/** Apply one successful listing; a script-listed board is final. */
function applyListing(store:Store,projectId:string,challenges:any[]) {
  const at=now(),legion=new LegionStore(store,projectId)
  store.transaction(()=>{
    writeTasks(store,projectId,challenges.map(challenge=>{
      const taskKey=challenge.unique_code
      if(typeof taskKey!=='string'||!taskKey)throw new HttpError(502,'Challenge is missing unique_code')
      const title=challenge.title??challenge.name??taskKey
      const {description,container_status,container_addr}=challenge
      return {taskKey,title,description,targets:container_addr,merge:(data,graph)=>{
        const known=data.platformMetadata,listed=benchmarkMetadata(challenge)
        const correct=data.acceptedFlags?Math.max(data.acceptedFlags.length,listed.correct_flag_count??0):listed.correct_flag_count
        const total=listed.flag_count??known?.flag_count??null
        data.platformCompleted=listed.is_completed===true||!!total&&correct!==null&&correct>=total
        data.platformInstance={status:container_status??'unknown',hosts:container_addr??[]}
        data.platformObservedAt=at
        data.platformMetadata={...listed,flag_count:total,correct_flag_count:correct,is_completed:data.platformCompleted||listed.is_completed,title}
        if(known?.correct_flag_count!=null&&correct!==null&&correct>known.correct_flag_count){data.flagProgressAt=at;delete data.parkCount}
        if(total||listed.is_completed!==null)delete data.completionUnknown
        pendFinish(store,projectId,data,graph)
      }}
    }),true)
    const campaign=legion.campaign()
    if(campaign.board!=='final'||campaign.listFailures){campaign.board='final';delete campaign.listFailures;legion.saveCampaign(campaign)}
    legion.resolveNotice(projectId,'list')
  })
}

/** Platform discovery only supplies task parameters; FGS ownership remains generic. */
export async function discoverBenchmarkTasks(store:Store,config:EngineConfig,projectId:string,signal?:AbortSignal){
  const adapter=benchmarkAdapter(store,projectId)
  if(adapter.kind==='manual')return {adapter,challenges:store.projectGraphs(projectId).filter(g=>g.type==='benchmark_task').map(g=>({unique_code:g.taskKey,title:g.title}))}
  const response=await listChallenges(config,projectId,adapter.script,signal)
  if(store.project(projectId).mode==='benchmark')applyListing(store,projectId,response.challenges)
  return response
}

/** Persist a platform script only after its list works. */
export async function registerBenchmarkPlatform(store:Store,config:EngineConfig,projectId:string,input:{script:string;instances?:boolean},signal?:AbortSignal) {
  const script=confinedScript(config,projectId,input.script)
  const response=await listChallenges(config,projectId,script,signal)
  const platform={script,instances:input.instances===true}
  store.transaction(()=>{
    const legion=new LegionStore(store,projectId),campaign=legion.campaign()
    legion.saveCampaign({...campaign,platform})
    applyListing(store,projectId,response.challenges)
  })
  return {registered:platform,challenges:response.challenges.length}
}

export interface ManualTask { taskKey:string; title:string; description:string; targets?:string[]; flagCount?:number; difficulty?:string; score?:number; completed?:boolean }
/** Tasks read from files or pages. Touches task information only; omitted tasks stay. */
export function setBenchmarkTasks(store:Store,projectId:string,tasks:ManualTask[],final=false) {
  const {submissionApi}=benchmarkAdapter(store,projectId),legion=new LegionStore(store,projectId)
  return store.transaction(()=>{
    writeTasks(store,projectId,tasks.map(task=>{
      if(task.completed!==undefined&&submissionApi)throw new HttpError(422,'The platform is authoritative for completion')
      const {taskKey,title,description,targets,difficulty}=task
      return {taskKey,title,description,targets,merge:(data,graph)=>{
        const known=data.platformMetadata??benchmarkMetadata({})
        data.platformMetadata={...known,title,flag_count:task.flagCount??known.flag_count,difficulty:difficulty??known.difficulty,total_score:task.score??known.total_score,is_completed:task.completed??known.is_completed}
        if(task.completed===true){data.platformCompleted=true;pendFinish(store,projectId,data,graph)}
        else if(task.completed===false){delete data.platformCompleted;delete data.completionUnknown}
      }}
    }),null)
    for(const task of tasks)if(task.targets)store.setBenchmarkHosts(projectId,task.taskKey,targetHosts(task.targets))
    const campaign=legion.campaign()
    if(campaign.board!=='final'){campaign.board=final?'final':'open';legion.saveCampaign(campaign)}
    store.event(projectId,'legion.board',null,{final:campaign.board==='final'})
    return {saved:tasks.length,final:campaign.board==='final'}
  })
}

export function recordBenchmarkSubmission(store:Store,projectId:string,taskKey:string,response:any,flag?:string) {
  const previous=taskData(store,projectId,taskKey),known=previous.platformMetadata
  const at=now(),counts=benchmarkMetadata({flag_count:response?.total_flag_count,correct_flag_count:response?.correct_flag_count})
  const accepted=response?.correct===true
  // Only hashes are kept: they count distinct accepted flags when the reply carries no counts.
  const hashes:string[]|undefined=accepted&&flag!==undefined?[...new Set([...previous.acceptedFlags??[],createHash('sha256').update(flag).digest('hex')])]:previous.acceptedFlags
  const total=counts.flag_count??known?.flag_count??null
  const correct=counts.correct_flag_count??(hashes?Math.max(hashes.length,known?.correct_flag_count??0):null)
  const data={...previous,submissionAttemptedAt:at,submissionAccepted:accepted,...(accepted?{flagProgressAt:at}:{}),...(hashes?{acceptedFlags:hashes}:{}),
    ...(correct!==null?{platformMetadata:{...(known??{...benchmarkMetadata({}),title:taskKey}),flag_count:total,correct_flag_count:correct}}:{})}
  // A new flag earns the task fresh park turns.
  if(accepted&&correct!==null&&correct>(known?.correct_flag_count??0))delete data.parkCount
  const graph=taskGraph(store,projectId,taskKey)
  if(accepted&&total&&correct!==null&&correct>=total){data.platformCompleted=true;pendFinish(store,projectId,data,graph)}
  saveTaskData(store,projectId,taskKey,data)
  ;(graph?store.forGraph(projectId,graph.id):store).event(projectId,'legion.submission',null,{taskKey,accepted})
  if(previous.platformCompleted!==true&&data.platformCompleted===true&&store.project(projectId).mode==='benchmark')store.event(projectId,'task.completed',null,{projectId,graphId:graph?.id??null,taskKey,accepted:true,observedAt:at})
}

/** Real retained bytes behind the engine's own acceptance, auditable like any other Fact. */
function platformReceipt(store:Store,config:EngineConfig,projectId:string,taskKey:string,runId?:string) {
  const data=taskData(store,projectId,taskKey),{flag_count,correct_flag_count}=data.platformMetadata??{}
  const manual=benchmarkAdapter(store,projectId).kind==='manual',description=(manual?'Manual verdict for ':'Platform receipt for ')+taskKey
  mkdirSync(path.join(config.workspaceRoot,projectId),{recursive:true})
  const artifact=new ProjectEvidence(store,config.workspaceRoot).publish(projectId,Buffer.from(JSON.stringify({source:manual?'manual':'platform',taskKey,completed:true,metadata:data.platformMetadata??null,observedAt:data.platformObservedAt??data.submissionAttemptedAt??null})),{description,...(runId?{runId}:{})})
  const progress=(correct_flag_count??'?')+'/'+(flag_count??'?')
  return store.addFact(projectId,(manual?'人工确认题目 ':'平台确认题目 ')+taskKey+' 已完成（Flag '+progress+'）',{title:(manual?'人工验收 ':'平台验收 ')+taskKey+' '+progress,creator:'platform',...(runId?{runId}:{}),evidence:[{description,artifactId:artifact.id}]})
}

/** Tasks with a submit call still in flight; finishing waits so that call gets its result back. */
const submitting=new Map<string,number>()

/** Submit one Flag and record the platform verdict before the Worker sees it. */
export async function submitBenchmarkFlag(store:Store,config:EngineConfig,projectId:string,taskKey:string,flag:string,signal?:AbortSignal,runId?:string) {
  const key=projectId+'\0'+taskKey
  submitting.set(key,(submitting.get(key)??0)+1)
  try {
    const adapter=benchmarkAdapter(store,projectId),view=()=>benchmarkPlatformView(store,projectId)[taskKey]
    const reconcile=()=>discoverBenchmarkTasks(store,config,projectId,signal).then(()=>undefined,(error:Error)=>error.message)
    const notRunning=(status?:string)=>status===undefined||status==='stopped'||status==='stop_pending'||status==='pending'
    const hasTarget=()=>(store.project(projectId).benchmarkHosts?.[taskKey]?.length??0)>0
    let response:any
    try {
      response=await platformQuery(config,projectId,adapter.script,['submit',taskKey,'--flag='+flag],signal)
      if(response?.duplicate!==true&&typeof response?.correct!=='boolean')throw new HttpError(502,'Platform returned no submission verdict',response)
    } catch(error) {
      signal?.throwIfAborted()
      // Outcome unknown: the listing is the only safe evidence; never resubmit blindly.
      const failed=await reconcile()
      if(taskData(store,projectId,taskKey).platformCompleted!==true)throw new HttpError(502,(error as Error).message+(failed?'; list reconcile failed: '+failed:'; progress reconciled through list')+'; check it before any resubmit',{platform:view(),response:(error as HttpError).details??null})
      response={uncertain:true}
    }
    // A duplicate reply that does not say it was correct must not overwrite the recorded verdict.
    if(response.correct===true||response.correct===false&&response.duplicate!==true)store.transaction(()=>recordBenchmarkSubmission(store,projectId,taskKey,response,flag))
    const counted=Number.isInteger(response.correct_flag_count)&&Number.isInteger(response.total_flag_count)
    const reconcileError=response.duplicate===true||response.correct===true&&!counted?await reconcile():undefined
    const completed=store.transaction(()=>{
      const data=taskData(store,projectId,taskKey),graph=taskGraph(store,projectId,taskKey)
      if(data.platformCompleted===true){
        const run=runId&&graph?store.run(runId):undefined
        if(run&&run.status==='running'&&run.stepId&&run.graphId===graph!.id){
          const scoped=store.forGraph(projectId,graph!.id)
          if(!scoped.node<Step>(projectId,run.stepId,'step').factIds.length)platformReceipt(scoped,config,projectId,taskKey,run.id)
          // Settled here so automatic finishing never aborts the Run before this result is recorded.
          const step=scoped.node<Step>(projectId,run.stepId,'step');step.status='done';scoped.saveNode(step)
        }
        return true
      }
      if(response.correct===true&&!data.platformMetadata?.flag_count&&data.platformMetadata?.is_completed==null){
        saveTaskData(store,projectId,taskKey,{...data,completionUnknown:true})
        new LegionStore(store,projectId).notify(projectId,'unknown:'+taskKey,'题目 '+taskKey+' 有 Flag 被接受，但 Flag 总数未知且平台 list 无法判定是否完成（completion unknown），请人工确认。')
      }
      return false
    })
    // Advisory, not a gate: a stopped instance is the usual cause of correct=false on instance tasks, but some benchmarks accept flags with no live instance. Surface the hint, never block the submit.
    let instanceHint:string|undefined
    if(response.correct===false&&response.duplicate!==true&&adapter.instanceApi&&!hasTarget()&&notRunning(taskData(store,projectId,taskKey).platformInstance?.status)){
      if(reconcileError===undefined&&!completed)await reconcile()
      signal?.throwIfAborted()
      const status=taskData(store,projectId,taskKey).platformInstance?.status
      if(!hasTarget()&&notRunning(status))instanceHint=`提交被拒，且本题实例当前 ${status??'unknown'}（未运行）。若该题需要活实例校验，请先 start 实例确认 available 后重试；若该题本就无需实例，则按 flag 本身排查，不要据此判定 flag 一定错误。`
    }
    return {...response,platform:view(),...(completed?{completed}:{}),...(instanceHint?{instanceHint}:{}),...(reconcileError?{reconcileError}:{})}
  } finally {
    const left=submitting.get(key)!-1
    if(left)submitting.set(key,left);else submitting.delete(key)
  }
}

export async function benchmarkInstance(store:Store,config:EngineConfig,projectId:string,code:string,action:'start'|'close',signal?:AbortSignal,exceptRun?:string) {
  const adapter=benchmarkAdapter(store,projectId)
  if(!adapter.instanceApi)return {supported:false,adapter:adapter.kind,action,taskKey:code}
  const legion=new LegionStore(store)
  if(action==='close')legion.assertInstanceClose(projectId,code,exceptRun)
  const response=await platformQuery(config,projectId,adapter.script,[action,code],signal)
  if(action==='start') {
    if(response.unique_code!==code||!Array.isArray(response.container_addr)||!response.container_addr.length)throw new HttpError(502,'Platform returned an invalid challenge or target list')
    store.setBenchmarkHosts(projectId,code,targetHosts(response.container_addr))
    const instance={status:'available',hosts:response.container_addr}
    store.transaction(()=>{
      const data=taskData(store,projectId,code),previousInstance=JSON.stringify(data.platformInstance)
      saveTaskData(store,projectId,code,{...data,platformInstance:instance,platformObservedAt:now()})
      if(previousInstance!==JSON.stringify(instance))store.event(projectId,'legion.instance_updated',null,{taskKey:code,...instance})
    })
    const graph=taskGraph(store,projectId,code)
    const scoped=graph?store.forGraph(projectId,graph.id):store
    scoped.addInput(projectId,'observation','Platform started '+code+'; authorized targets: '+response.container_addr.join(', '),exceptRun??'platform')
    if(store.project(projectId).mode==='benchmark'&&!store.db.prepare("SELECT 1 FROM events WHERE project_id=? AND type='task.started' AND (graph_id=? OR json_extract(data,'$.taskKey')=?) LIMIT 1").get(projectId,graph?.id??null,code))store.event(projectId,'task.started',null,{projectId,graphId:graph?.id??null,taskKey:code,accepted:null,observedAt:new Date().toISOString()})
  }else {
    if(response?.closed!==true)throw new HttpError(502,'Platform close is unconfirmed; retain instance state and verify before retry',response)
    store.setBenchmarkHosts(projectId,code)
    const instance={status:'stopped',hosts:[]}
    const updated=store.db.prepare("UPDATE legion_tasks SET data=json_set(data,'$.platformInstance',json(?),'$.platformObservedAt',?) WHERE project_id=? AND task_key=? AND json_extract(data,'$.platformInstance.status') IS NOT 'stopped'").run(JSON.stringify(instance),new Date().toISOString(),projectId,code)
    if(updated.changes)store.event(projectId,'legion.instance_updated',null,{taskKey:code,...instance})
  }
  legion.platformEvent(projectId,code,action,response);return response
}

export const pendingFinishes=(store:Store,projectId:string)=>store.db.prepare("SELECT task_key FROM legion_tasks WHERE project_id=? AND json_extract(data,'$.finishPending')").all(projectId).map(row=>String(row.task_key))

const finishing=new Set<string>()
/**
 * Code, not a model, closes a platform-confirmed task: stop its work, wait for settlement,
 * release the instance, accept the root Goal. Safe to call repeatedly; `retry` re-attempts a failed close.
 */
export async function finishBenchmarkTask(store:Store,config:EngineConfig,projectId:string,taskKey:string,{retry=false,signal}:{retry?:boolean;signal?:AbortSignal}={}) {
  const key=projectId+'\0'+taskKey
  if(finishing.has(key)||submitting.has(key)||store.project(projectId).status!=='active')return
  finishing.add(key)
  try {
    const graph=taskGraph(store,projectId,taskKey)!,scoped=store.forGraph(projectId,graph.id),legion=new LegionStore(store,projectId)
    store.transaction(()=>{
      const planner=store.projectGraph(projectId,graph.id).planner
      if(planner&&!['done','cancelled'].includes(planner.status)){planner.status='cancelled';scoped.savePlanner(planner);scoped.event(projectId,'legion.task_finishing',null,{taskKey})}
      for(const step of scoped.nodes<Step>(projectId,['step']).filter(s=>s.graphId===graph.id&&!s.deleted&&!isReportStep(s)&&!['done','cancelled'].includes(s.status)))scoped.updateStep(projectId,step.id,{status:'cancelled'},'platform_completed')
      for(const run of store.runsByStatus('paused',projectId).filter(r=>r.activity==='plan'&&r.graphId===graph.id)){
        run.status=run.pendingTools.length?'unknown':'cancelled';run.cancelReason='platform_completed';run.endedAt=now();store.saveRun(run)
      }
    })
    // Unsettled or unknown executions keep the task open until they are resolved.
    if(!await releaseInstance(store,config,projectId,taskKey,legion,retry,signal))return
    store.transaction(()=>{
      if(scoped.node<Goal>(projectId,graph.goalId,'goal').status!=='achieved'){
        const receipt=scoped.nodes<Fact>(projectId,['fact']).find(f=>f.graphId===graph.id&&f.creator==='platform'&&activeEvidence(f))??platformReceipt(scoped,config,projectId,taskKey)
        scoped.updateGoal(projectId,graph.goalId,{status:'achieved',evidenceIds:[receipt.id]})
      }
      const data=taskData(store,projectId,taskKey)
      delete data.finishPending;delete data.closeFailures;delete data.closeError;delete data.startPending
      saveTaskData(store,projectId,taskKey,data)
      legion.resolveNotice(projectId,'close:'+taskKey)
    })
    store.changes.emit('change',projectId)
  } finally { finishing.delete(key) }
}

/** Stop-settled → discover → close the platform instance. true = closed or nothing to close; false = deferred (executions not settled, or a prior close failed and !retry). Throws after recording a close failure. */
async function releaseInstance(store:Store,config:EngineConfig,projectId:string,taskKey:string,legion:LegionStore,retry:boolean,signal?:AbortSignal,parked=false):Promise<boolean> {
  try{legion.assertInstanceClose(projectId,taskKey)}catch(error){if(error instanceof HttpError&&error.status===409)return false;throw error}
  if(!benchmarkAdapter(store,projectId).instanceApi)return true
  if(taskData(store,projectId,taskKey).closeFailures&&!retry)return false
  try {
    // The listing decides whether something is still running, including CLI-started instances.
    await discoverBenchmarkTasks(store,config,projectId,signal)
    const data=taskData(store,projectId,taskKey)
    // A resume during the listing withdraws the park's release.
    if(parked&&!data.releasePending)return false
    if(store.project(projectId).benchmarkHosts?.[taskKey]?.length||!['stopped','unknown',undefined].includes(data.platformInstance?.status))await benchmarkInstance(store,config,projectId,taskKey,'close',signal)
  } catch(error) {
    if(!signal?.aborted)store.transaction(()=>{
      const data=taskData(store,projectId,taskKey),closeFailures=(data.closeFailures??0)+1,closeError=(error as Error).message
      saveTaskData(store,projectId,taskKey,{...data,closeFailures,closeError})
      if(closeFailures>=3)legion.notify(projectId,'close:'+taskKey,'题目 '+taskKey+' 实例连续关闭失败：'+closeError)
    })
    throw error
  }
  return true
}

const releasing=new Set<string>()
export const pendingReleases=(store:Store,projectId:string)=>store.db.prepare("SELECT task_key FROM legion_tasks WHERE project_id=? AND json_extract(data,'$.releasePending')").all(projectId).map(row=>String(row.task_key))
/** Park gave up the platform slot: close the parked task's instance so another task can start. Resume restarts it fresh. */
export async function releaseParkedInstance(store:Store,config:EngineConfig,projectId:string,taskKey:string,{retry=false,signal}:{retry?:boolean;signal?:AbortSignal}={}) {
  const key=projectId+'\0'+taskKey
  if(releasing.has(key)||finishing.has(key)||submitting.has(key)||store.project(projectId).status!=='active')return
  releasing.add(key)
  try {
    const legion=new LegionStore(store,projectId)
    if(!taskData(store,projectId,taskKey).releasePending)return
    if(!await releaseInstance(store,config,projectId,taskKey,legion,retry,signal,true))return
    store.transaction(()=>{
      const data=taskData(store,projectId,taskKey)
      // A resume during the close lost its container.
      if(!data.releasePending)data.startPending=true
      delete data.releasePending;delete data.closeFailures;delete data.closeError
      data.platformObservedAt=now()
      saveTaskData(store,projectId,taskKey,data);legion.resolveNotice(projectId,'close:'+taskKey)
    })
    store.changes.emit('change',projectId)
  } finally { releasing.delete(key) }
}

const starting=new Set<string>()
export const pendingStarts=(store:Store,projectId:string)=>store.db.prepare("SELECT task_key FROM legion_tasks WHERE project_id=? AND json_extract(data,'$.startPending')").all(projectId).map(row=>String(row.task_key))
/** Reactivate asked for a fresh container: start the instance the park released, so the resumed Worker gets a live target without a manual start. `retry` re-attempts after a failed start. */
export async function startReactivatedInstance(store:Store,config:EngineConfig,projectId:string,taskKey:string,{retry=false,signal}:{retry?:boolean;signal?:AbortSignal}={}) {
  const key=projectId+'\0'+taskKey
  if(starting.has(key)||releasing.has(key)||finishing.has(key)||store.project(projectId).status!=='active')return
  starting.add(key)
  try {
    const legion=new LegionStore(store,projectId),current=taskData(store,projectId,taskKey)
    if(!current.startPending)return
    if(!benchmarkAdapter(store,projectId).instanceApi){
      store.transaction(()=>{const data=taskData(store,projectId,taskKey);delete data.startPending;delete data.startRetryAt;saveTaskData(store,projectId,taskKey,data)})
      return
    }
    if(current.startFailures&&(!retry||Date.now()<(current.startRetryAt??0)))return
    try {
      await benchmarkInstance(store,config,projectId,taskKey,'start',signal)
    } catch(error) {
      if(!signal?.aborted) {
        // Reconcile via list before recording a failure: a prior timed-out start may have already launched the container.
        try {
          await discoverBenchmarkTasks(store,config,projectId,signal)
          const reconciled=taskData(store,projectId,taskKey)
          if(reconciled.platformCompleted===true) {
            store.transaction(()=>{
              const data=taskData(store,projectId,taskKey)
              delete data.startPending;delete data.startFailures;delete data.startError;delete data.startRetryAt
              pendFinish(store,projectId,data,taskGraph(store,projectId,taskKey))
              saveTaskData(store,projectId,taskKey,data);legion.resolveNotice(projectId,'start:'+taskKey)
            })
            store.changes.emit('change',projectId)
            return
          }
          const hosts=reconciled.platformInstance?.hosts
          if(['available','running'].includes(reconciled.platformInstance?.status)) {
            if(Array.isArray(hosts)&&hosts.length)store.setBenchmarkHosts(projectId,taskKey,targetHosts(hosts))
            store.transaction(()=>{
              const data=taskData(store,projectId,taskKey)
              delete data.startPending;delete data.startFailures;delete data.startError;delete data.startRetryAt
              saveTaskData(store,projectId,taskKey,data);legion.resolveNotice(projectId,'start:'+taskKey)
            })
            store.changes.emit('change',projectId)
            return
          }
        } catch { /* Reconcile failure falls through to record the start error. */ }
        store.transaction(()=>{
          const data=taskData(store,projectId,taskKey),startFailures=(data.startFailures??0)+1,startError=(error as Error).message
          const startRetryAt=Date.now()+Math.min(120_000,15_000*2**Math.min(3,startFailures-1))
          saveTaskData(store,projectId,taskKey,{...data,startFailures,startError,startRetryAt})
          if(startFailures>=3)legion.notify(projectId,'start:'+taskKey,'题目 '+taskKey+' 恢复后实例启动连续失败：'+startError)
        })
      }
      throw error
    }
    store.transaction(()=>{
      const data=taskData(store,projectId,taskKey);delete data.startPending;delete data.startFailures;delete data.startError;delete data.startRetryAt
      saveTaskData(store,projectId,taskKey,data);legion.resolveNotice(projectId,'start:'+taskKey)
    })
    store.changes.emit('change',projectId)
  } finally { starting.delete(key) }
}
