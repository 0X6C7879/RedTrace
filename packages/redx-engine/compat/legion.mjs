import { normalizeFailureCode, recoverableModelFailure, isPermanentCredentialFailure, modelRecoveryDelay, recoveryRoutes, recoveryWorker } from '../src/model-recovery.ts'
import { domainTools, rewriteToolNames } from '../../redx-dsh/lib/tool-domains.js'
import { coordinatorRole } from '../../redx-dsh/lib/roles.js'
import { platformToolEnabled } from './console.mjs'
// Adapted from sapper-v2 7b75e6f docker/commander/{SKILL.md §§2,4.6,5, watchdog.sh}; native DSH replaces tmux.
import { accumulateUsage, eventProjection } from '../../redx-dsh/lib/audit.js'
import { chatSlots, conversationWorkers, conversationWorker, configuredConversationModels } from '../src/chat.ts'
import { HttpError } from '../src/types.ts'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { mountLegionContext } from './legion-context.mjs'
import { modelRouteName } from '../src/models.ts'
import { legionTools } from '../src/legion-tools.ts'
import { benchmarkAdapter, benchmarkInstance, discoverBenchmarkTasks, finishBenchmarkTask, pendingFinishes, pendingReleases, pendingStarts, releaseParkedInstance, startReactivatedInstance } from '../src/benchmark.ts'
import { LegionStore } from '../src/legion-store.ts'
import { capacityFull } from '../src/scheduler.ts'
import { legionMission } from '../src/legion-missions.ts'
import { activateAgent, resolveReasoningEffort } from '../../redx-dsh/lib/agent.js'
import { load } from '../../redx-dsh/lib/loader.js'

/** Initial input joins the caller's launch; later messages must also wake idle Agents. */
export function attachLegionMailbox(ctx, legion, { projectId, actor, sessionId, agent, message, closing = () => false }) {
  const deliver = (project, receiver, wake = true) => {
    if (receiver !== actor || projectId && project !== projectId || closing()) return
    for (const record of legion.messages(project, actor).filter(m => m.status === 'pending')) {
      const native = message(record.content, { redxLegionMessage: { projectId: project, receiver: actor, id: record.id, type: record.type, sender: record.sender } },record.attachments??[])
      try {
        if (wake && agent.status === 'idle') agent.steer(native)
        else agent.inject(native)
        legion.delivery(project, actor, record.id, 'queued')
      } catch (error) {
        legion.delivery(project, actor, record.id, 'uncertain')
        throw error
      }
    }
  }
  const admitted = ctx.on('session/event', (session, event) => {
    if (event.type !== 'user/message') return
    if (String(session.id) !== sessionId) return
    const ref = event.data?.source?.redxLegionMessage
    if (ref?.receiver === actor) legion.delivery(ref.projectId, actor, ref.id, 'admitted')
  })
  legion.store.changes.on('legion-message', deliver)
  try { for (const project of projectId ? [projectId] : legion.store.projects().map(p => p.id)) deliver(project, actor, false) }
  catch (error) { admitted(); legion.store.changes.off('legion-message', deliver); throw error }
  return () => { admitted(); legion.store.changes.off('legion-message', deliver) }
}


/** Observe the current Commander log through native read ownership, never create or resume it. */
export async function readCommanderLog(ctx, engine, offset = 0, limit = 100, signal, projectId, sessionId) {
  const campaign=engine.legion.campaign(projectId)
  if(sessionId&&sessionId!==campaign.sessionId&&![...(campaign.sessionHistory??[]),campaign.previousSessionId].includes(sessionId))throw new HttpError(404,'Session does not belong to this Project Commander')
  return readNativeLog(ctx,sessionId&&sessionId!==campaign.sessionId?{...campaign,sessionId,hasSession:true,workerName:undefined}:campaign,offset,limit,signal,coordinatorRole(engine.store.project(campaign.projectId).mode))
}

export async function readNativeLog(ctx, campaign, offset = 0, limit = 100, signal, role = 'commander') {
  const { SessionId } = await load('vendor/deepseek-harness/packages/core/session/lib/index.js')
  const persistence = ctx.get('sessionPersistence'), id = SessionId(campaign.sessionId)
  if (!await persistence.stat(id, { signal })) {
    if (campaign.hasSession) throw new HttpError(404, 'Recorded '+(role==='commander'?'Commander':'DSH')+' Session is missing; log continuity is unavailable')
    return { sessionId: campaign.sessionId, available: false, events: [], nextOffset: 0, hasMore: false }
  }
  const handle = await persistence.open(id, 'read', { signal })
  try {
    const page = await handle.read(offset, limit, { signal }), task = { sessionId: campaign.sessionId }
    const events = page.events.filter(event => event.type !== 'assistant/chunk').flatMap(event =>
      eventProjection(task, event).map(row => ({ ...row, task_type: role, worker: campaign.workerName, run_id: campaign.sessionId, source:event.data?.source, attachments:(event.data?.content??[]).filter(b=>b.type==='image'||b.type==='file') })))
    return { sessionId: campaign.sessionId, available: true, events, nextOffset: offset + page.events.length, hasMore: page.events.length === limit }
  } finally { await handle.close() }
}

/** Fold completed patrol input with a logged native surface replacement; retain every raw audit event. */
export function checkpointCommanderPatrol(agent, checkpoint, message, pendingCalls) {
  if(agent.status!=='idle'||pendingCalls.size)return false
  const surface=[...agent.session.surface.nodes]
  const nodes=surface.length&&agent.session.eventAt(surface[0])?.type==='system/message'?surface.slice(1):surface
  if(!nodes.length)return false
  agent.session.append('user/message',message(JSON.stringify(checkpoint),{kind:'redx-patrol-checkpoint',redxPatrolCheckpoint:true}),{surfaceOp:{op:'replace',startSeq:nodes[0],endSeq:nodes.at(-1)},sourceEventSeqs:nodes})
  return true
}

/** One real DSH Commander Session per Project; FGS remains owned by the engine. */
export async function runCommander(ctx, engine, worker, signal, projectId) {
  const { configuration } = engine
  projectId ??= engine.store.projects().length===1 ? engine.store.projects()[0].id : undefined
  if(!projectId)throw new HttpError(422,'Select a Project Commander')
  const store=engine.store.forProject(projectId),legion=new engine.legion.constructor(store,projectId),periodic=store.project(projectId).mode==='benchmark'
  const todos=periodic?undefined:engine.legion.planningTodos(projectId)
  const role=coordinatorRole(store.project(projectId).mode)
  if(!worker?.enabled||worker.backend!=='dsh'||!worker.roles?.includes(role))throw new Error('Commander requires an enabled configured DSH Commander worker')
  if(store.runsByStatus('running').some(run=>run.activity==='decide'))throw new Error('Stop the active Reason execution before Commander takes control')
  signal.throwIfAborted()
  const config=configuration.resolvedSnapshot().config,activeRuns=engine.store.runsByStatus('running'),commands=[...engine.legion.campaigns().filter(c=>c.status==='running'),...chatSlots(store)]
  if(!['active','completed'].includes(store.project(projectId).status))throw new HttpError(409,'Project is not active')
  const capacity=capacityFull(config,worker,projectId,activeRuns,commands)
  if(capacity)throw new HttpError(409,capacity==='projects'?'Project capacity is full':'Commander capacity is full')
  const campaign=legion.claimCommand();legion.saveCampaign({...campaign,workerName:worker.name})
  ctx.logger.info(role+' cycle.started Project='+projectId+' Session='+campaign.sessionId+' Worker='+worker.name)
  const providerRoute=modelRouteName(config,worker.provider,worker.model)
  // Shell/file access only while the board still has to be read or a platform registration is failing.
  const needsShell=periodic&&(!!campaign.notices?.includes('list')||campaign.board!=='final'&&benchmarkAdapter(store,projectId).kind==='manual')
  const residents=periodic?engine.commanderSessions:undefined,route=worker.name+':'+providerRoute+':'+worker.model+':'+(campaign.reasoning??'configured')+(needsShell?':shell':'')
  let resident=residents?.get(projectId)
  if(resident&&(resident.sessionId!==campaign.sessionId||resident.route!==route)){await resident.handle.dispose();residents.delete(projectId);resident=undefined}
  const priorAudit=store.db.prepare('SELECT data FROM audit_runs WHERE id=?').get(campaign.sessionId),savedAudit=priorAudit?JSON.parse(priorAudit.data):undefined
  resident??={sessionId:campaign.sessionId,route,pendingCalls:new Set(campaign.pendingTools??[]),accounting:{sessionId:campaign.sessionId,usage:{inputTokens:savedAudit?.input_tokens??0,outputTokens:savedAudit?.output_tokens??0,cacheReadTokens:savedAudit?.cache_read_tokens??0,cacheWriteTokens:savedAudit?.cache_write_tokens??0}}}
  const cycle={finished:false,failure:undefined,signal};resident.cycle=cycle
  const model=config.providers[worker.provider]?.models.find(m=>m.id===worker.model),pendingCalls=resident.pendingCalls
  const auditMetadata={id:campaign.sessionId,project_id:projectId,graph_id:periodic?null:store.projectGraphs(projectId)[0].id,task_type:role,worker:worker.name,provider:worker.provider,model:worker.model,session_id:campaign.sessionId,phase:'decide',started_at:savedAudit?.started_at??new Date().toISOString()}
  let handle=resident.handle,mailbox
  const cancel=()=>handle?.agent.cancel({kind:'hook',reason:'Commander cancelled or timed out'})
  try{
    const {SessionId}=await load('vendor/deepseek-harness/packages/core/session/lib/index.js'),{createUserMessage}=await load('vendor/deepseek-harness/packages/llm/llm/lib/index.js')
    const message=(text,metadata={},attachments=[])=>createUserMessage({content:[{type:'text',text},...attachments],source:{kind:'user',...metadata}})
    const freshActivation=!handle,resume=freshActivation&&!!await ctx.get('sessionPersistence').stat(SessionId(campaign.sessionId))
    if(freshActivation){
      const cwd=path.join(config.workspaceRoot,projectId);await mkdir(cwd,{recursive:true})
      const effort=await resolveReasoningEffort(ctx.get('llm'),{provider:providerRoute,model:worker.model,reasoning:campaign.reasoning??worker.reasoning??model?.reasoning??'auto_max'})
      const originalTools=legionTools(store,'commander',projectId,config.maxSteps,()=>{resident.cycle.finished=true},config,todos,()=>configuration.resolvedSnapshot().config)
      const setup=async (scoped,agent)=>{
        agent.model.select({provider:providerRoute,model:worker.model,...(effort?{reasoningEffort:effort}:{})})
        const directory=ctx.get('workingDirectory')
        if(directory.get(agent.session)!==cwd)await directory.set(agent,cwd,signal)
        mountLegionContext(scoped,ctx,{store,legion,message,onCommanderCompact:summary=>{legion.checkpointState(projectId,'native-compaction');legion.saveCampaign({...legion.campaign(),nativeCompactionSummary:summary})}})
        scoped.on('session/event',(_session,event)=>{
          const data=event.data??{}
          const projected=eventProjection(resident.accounting,event)
          const usage=event.type==='assistant/message'&&data.usage!=null
          if(usage){
            accumulateUsage(resident.accounting,event)
            const current=legion.campaign();accumulateUsage(current,event);legion.saveCampaign(current)
            const tokens=resident.accounting.usage
            Object.assign(auditMetadata,{input_tokens:tokens.inputTokens,output_tokens:tokens.outputTokens,cache_read_tokens:tokens.cacheReadTokens,cache_write_tokens:tokens.cacheWriteTokens})
          }
          if(projected.length||usage)store.audit(auditMetadata,projected)
          if(event.type==='user/message')for(const id of data.source?.redxLegionMessages??[])legion.delivery(projectId,'commander',id,'admitted')
          if(event.type==='tool/call')pendingCalls.add(String(data.callId))
          if(event.type==='tool/result'&&data.message?.source?.callId)pendingCalls.delete(String(data.message.source.callId))
          if(event.type==='tool/call'||event.type==='tool/result')legion.saveCampaign({...legion.campaign(),pendingTools:[...pendingCalls]})
        })
        scoped.on('agent/error',({error})=>{resident.cycle.failure=error})
        scoped.tools.restrict({allow:[]})
        if(needsShell)await engine.mountCommanderShell?.(scoped,cwd)
        scoped.systemPrompt.section({name:'redx:commander',order:0,text:()=>legionMission(role,store.project(projectId).mode)+'\n分配 Project='+projectId+(periodic?'\n用户任务：'+JSON.stringify({scope:store.scopeFact(projectId).description,objective:store.project(projectId).objective}):'')})
        let domainRegistrations=[],domainSettings=''
        const refreshDomains=()=>{const settings=JSON.stringify(configuration.resolvedSnapshot().raw.tool_settings);if(settings===domainSettings)return;for(const dispose of domainRegistrations)dispose();domainRegistrations=domainTools(originalTools,name=>platformToolEnabled(engine,name,role)).map(tool=>scoped.tools.register({redx:true,name:tool.name,description:tool.description,parameters:JSON.parse(JSON.stringify(tool.parameters)),
          ...(tool.timeoutMs!==undefined?{timeoutMs:tool.timeoutMs}:{}),
          ...(tool.isConcurrencySafe?{isConcurrencySafe:tool.isConcurrencySafe}:{}),
          output:{schema:{type:'object',additionalProperties:true},render:(_args,value)=>value.content},
          async execute(args,execution){
            if(resident.cycle.finished||resident.cycle.signal.aborted)throw new Error('Commander has stopped')
            const result=await tool.execute(execution.callId??'',args,execution.signal)
            if(result.terminate)execution.concludeTurn?.()
            return result
          }}));domainSettings=settings}
        scoped.on('session/event',(_session,event)=>{if(event.type==='step/end')refreshDomains()})
        resident.refreshDomains=refreshDomains
        engine.sessionRefresh?.set(campaign.sessionId,refreshDomains)
        refreshDomains()
      }
      handle=await activateAgent(ctx.get('agents'),SessionId(campaign.sessionId),cwd,{agentOptions:{provider:providerRoute,model:worker.model,...(effort?{reasoningEffort:effort}:{})},setup},resume)
      await ctx.get('sessions').flush(handle.agent.session)
      resident.handle=handle;residents?.set(projectId,resident);legion.saveCampaign({...legion.campaign(),hasSession:true})
    }
    signal.addEventListener('abort',cancel,{once:true});signal.throwIfAborted()
    const inbox=periodic?legion.messages(projectId,'commander').filter(m=>m.status==='pending'):[]
    const currentConfig=configuration.resolvedSnapshot().config
    const planningCapacity=periodic?{...legion.questionCapacity(currentConfig.maxBenchmarkTasks??null),maxSteps:currentConfig.maxSteps}:store.planningCapacity(projectId,currentConfig.maxSteps)
    let state,folded=false
    if(periodic){state=legion.commanderState();try{const saved=JSON.parse(state);if(saved.source==='commander-checkpoint')state=saved.notes}catch{}const pendingDirectives=legion.messages(projectId,'commander').filter(m=>m.status!=='pending'&&['human','user','chief','global-assistant'].includes(m.sender)&&(m.eventId?m.eventId>(campaign.cursors[projectId]?.acknowledged??0):m.status!=='admitted')).map(m=>({id:m.id,content:m.content,attachments:m.attachments,createdAt:m.createdAt}));folded=checkpointCommanderPatrol(handle.agent,{...(state?{state}:{}),...(pendingDirectives.length?{instructions:pendingDirectives}:{}),board:legion.boardSummary().lines},message,pendingCalls)}
    const payload=periodic
      ? {patrol:true,...(campaign.briefed?{}:{startup:'执行“开局一次”。'}),...(freshActivation&&(campaign.briefed||campaign.stateScope==='scheduling')?{instruction:'恢复调度 STATE；按当前 Board 与未完用户指令继续，不沿用旧攻击计划。',...(folded?{}:{state}),...(campaign.stateScope==='scheduling'&&campaign.nativeCompactionSummary?{nativeSummary:campaign.nativeCompactionSummary}:{})}:{}),...(inbox.length?{messages:inbox.map(({id,sender,type,content})=>({id,sender,type,content}))}:{}),planningCapacity,cursor:campaign.cursors[projectId]?.acknowledged??0}
      : {main:true,...(freshActivation?(!resume&&campaign.nativeCompactionSummary?{instruction:'接续已压缩 STATE 摘要继续；STATE 全文已归档。',nativeSummary:campaign.nativeCompactionSummary}:{instruction:'恢复 STATE。',state:legion.commanderState()}):{}),board:legion.boardSummary().lines,planningCapacity,cursor:campaign.cursors[projectId]?.acknowledged??0}
    resident.refreshDomains()
    handle.agent.followup(message(JSON.stringify(payload),{redxLegionMessages:inbox.map(m=>m.id)},inbox.flatMap(m=>m.attachments??[])))
    if(!periodic)mailbox=attachLegionMailbox(ctx,legion,{projectId,actor:'commander',sessionId:campaign.sessionId,agent:handle.agent,message,closing:()=>cycle.finished||signal.aborted})
    await handle.agent.whenIdle()
    if(!cycle.finished&&!cycle.failure&&!signal.aborted){
      handle.agent.followup(message(periodic
        ? rewriteToolNames('立即调用 legion_wait({through}) 确认已处理 cursor 并结束本轮。')
        : '尚未调用 legion_finish({processed,state}) 结束本轮：请立即保存 STATE 并调用 legion_finish 结束本轮。'))
      await handle.agent.whenIdle()
    }
    const stopped=cycle.finished&&store.project(projectId).status==='stopped'
    if(!stopped)signal.throwIfAborted()
    if(cycle.failure&&!stopped)throw cycle.failure
    if(!cycle.finished)throw new Error(periodic?'Commander ended without legion_wait':'Commander ended without legion_finish and saved STATE')
  }catch(error){
    const rawFailure=cycle.failure??error
    const failureCode=signal.aborted?(signal.reason?.name==='TimeoutError'?'TIMEOUT':'ABORTED'):rawFailure?.code?normalizeFailureCode(rawFailure):(handle?'PROCESS_EXIT':undefined)
    const routes=recoveryRoutes(config,worker,worker,role).length
    legion.saveCampaign({...legion.campaign(),status:'stopped',failureCode,retryAt:Date.now()+modelRecoveryDelay((legion.campaign().restarts??0)+1,isPermanentCredentialFailure(failureCode)?routes:undefined),error:error instanceof Error?error.message:String(error)})
    throw error
  }finally{
    signal.removeEventListener('abort',cancel);mailbox?.()
    if(handle){
      let retire=!residents||signal.aborted||cycle.failure||!cycle.finished
      try{if(retire){cancel();await handle.agent.whenIdle()}else await ctx.get('sessions').flush(handle.agent.session)}
      catch(error){retire=true;legion.saveCampaign({...legion.campaign(),status:'stopped',error:String(error)});throw error}
      finally{if(retire){residents?.delete(projectId);engine.sessionRefresh?.delete(campaign.sessionId);await handle.dispose()}}
    }
  }
  legion.saveCampaign({...legion.campaign(),status:'idle',error:undefined,failureCode:undefined,...(periodic?{briefed:true}:{})})
  engine.scheduler?.wake()
  ctx.logger.info(role+' cycle.finished Project='+projectId+' Session='+campaign.sessionId)
  return legion.campaign()
}

/** Native write ownership proves the old Session is not executing before a relay. */
export async function recoverLegion(ctx,engine,resumeStopped=false,projectId,includeRunning=true) {
  const {store,legion}=engine,{SessionId}=await load('vendor/deepseek-harness/packages/core/session/lib/index.js'),persistence=ctx.get('sessionPersistence'),recovered=[],unresolved=[]
  const proveStopped=async id=>{const handle=await persistence.open(SessionId(id),'write');await handle.close()}
  for(const campaign of legion.campaigns().filter(c=>!projectId||c.projectId===projectId)) {
  if(includeRunning&&campaign.status==='running'||resumeStopped&&campaign.status==='stopped') {
    try{if(campaign.pendingTools?.length)throw new Error('Commander has unconfirmed tool outcomes');if(!(resumeStopped&&campaign.status==='stopped'&&campaign.hasSession===false&&!await persistence.stat(SessionId(campaign.sessionId))))await proveStopped(campaign.sessionId);legion.saveCampaign({...campaign,status:'idle',...(campaign.status==='running'&&store.project(campaign.projectId).mode==='benchmark'?{failureCode:'PROCESS_EXIT'}:{})});recovered.push(campaign.sessionId)}
    catch(error){legion.saveCampaign({...campaign,status:'stopped',error:String(error)});unresolved.push({actor:campaign.sessionId,reason:String(error)})}
  }
  }
  for(const run of store.runsByStatus('unknown').filter(r=>!projectId||r.projectId===projectId)) {
    if(store.project(run.projectId).status!=='active')continue
    // Solved or parked/cancelled Benchmark tasks never replay cancelled tools; once the native session is confirmed stopped, settle unknown so container close can proceed.
    if(store.project(run.projectId).mode==='benchmark'&&run.graphId){
      const taskKey=store.projectGraph(run.projectId,run.graphId).taskKey
      if(taskKey&&(pendingFinishes(store,run.projectId).includes(taskKey)||pendingReleases(store,run.projectId).includes(taskKey))){
        try{await proveStopped(run.id);store.resolveUnknown(run.id,'Confirmed native session stopped during task finish/release');recovered.push(run.id)}
        catch(error){unresolved.push({actor:run.id,reason:String(error)})}
        continue
      }
    }
    if(run.pendingTools.length||run.error!=='Process stopped before run completion'||(!run.stepId&&run.activity!=='plan'))continue
    const step=store.assignment(run);if(!step?.role)continue
    if(run.activity==='plan'){try{await proveStopped(run.id);run.status='paused';run.endedAt=null;store.saveRun(run);step.status='paused';store.savePlanner(step);recovered.push(run.id)}catch(error){unresolved.push({actor:run.id,reason:String(error)})}continue}
    try{await proveStopped(run.id);step.failureCount=(step.failureCount??0)+1;run.status='cancelled';run.cancelReason='confirmed_stopped_session';store.saveRun(run);step.status='parked';step.predecessorRunId=run.id;step.handoffPending=true;step.handoff=JSON.stringify({source:'confirmed-stopped-native-session',confirmedState:step.handoff??'',taskKey:step.taskKey,goalId:step.goalId,sourceIds:step.sourceIds,factIds:step.factIds});store.saveNode(step);legion.completeHandoff(run.projectId,step.id);recovered.push(run.id)}
    catch(error){unresolved.push({actor:run.id,reason:String(error)})}
  }
  return{recovered,unresolved}
}

/** Benchmark dispatch is code; its Commander runs only at start and for pending messages. Standard stays event-driven. */
export function createCommanderController(ctx, engine, canRun=()=>true) {
  let closed=true, scheduled=false, cursor=0, watchdogTimer, watchdogWork, checking=false, stopping
  const legion=engine.legion, store=engine.store, active=new Map(), timers=new Map(), debounces=new Map(),residents=engine.commanderSessions=new Map()
  const listedAt=new Map(), background=new Set(), changedProjects=new Set()
  let planningLimits
  const release=async id=>{const resident=residents.get(id);residents.delete(id);await resident?.handle.dispose()}
  // Standard 'main' is a human-interface agent (ARTEX agent/mainagent.go), not an autonomous loop:
  // it runs only when addressed by a pending message, never on FGS/graph progress. The scheduler's
  // planner+worker loop consumes graph deltas and drives the task to completion on its own.
  const pending=projectId=>legion.messages(projectId,'commander').some(m=>m.status==='pending')
  // Benchmark: start-up, an interrupted cycle, user input, exception notices, HELP and Commander-addressed REPORT.
  const addressed=projectId=>{const campaign=legion.campaign(projectId);return !campaign.briefed||!!campaign.failureCode||legion.messages(projectId,'commander').some(m=>m.status==='pending'&&(m.type==='HELP'||m.type==='REPORT'||!store.db.prepare('SELECT 1 FROM runs WHERE id=?').get(m.sender)))}
  const track=promise=>{const tracked=promise.catch(error=>ctx.logger.warn(String(error))).finally(()=>background.delete(tracked));background.add(tracked)}
  const refresh=async projectId=>{
    if(Date.now()-(listedAt.get(projectId)??0)<60_000)return
    listedAt.set(projectId,Date.now())
    try{await discoverBenchmarkTasks(store,engine.configuration.resolvedSnapshot().config,projectId,stopping.signal)}
    catch(error){
      if(stopping.signal.aborted)return
      const campaign=legion.campaign(projectId);campaign.listFailures=(campaign.listFailures??0)+1;legion.saveCampaign(campaign)
      if(campaign.listFailures>=3)legion.notify(projectId,'list','平台 list 连续失败：'+error.message)
      throw error
    }
  }
  /** Refresh, finish confirmed tasks, then fill slots. Synchronous dispatch cannot double-assign. */
  const advance=(projectId,tick=false)=>{
    if(closed||engine.scheduler.maintenance)return
    try{
      const project=store.projects().find(p=>p.id===projectId)
      if(project?.mode!=='benchmark'||project.status!=='active')return
      const config=engine.configuration.resolvedSnapshot().config,listed=benchmarkAdapter(store,projectId).kind!=='manual'
      if(listed)track(refresh(projectId))
      for(const taskKey of pendingFinishes(store,projectId))track(finishBenchmarkTask(store,config,projectId,taskKey,{retry:tick,signal:stopping.signal}))
      for(const taskKey of pendingReleases(store,projectId))track(releaseParkedInstance(store,config,projectId,taskKey,{retry:tick,signal:stopping.signal}))
      for(const taskKey of pendingStarts(store,projectId))track(startReactivatedInstance(store,config,projectId,taskKey,{retry:tick,signal:stopping.signal}))
      // Never dispatch before the platform board has been read once.
      if(!listed||legion.campaign(projectId).board!==undefined)new LegionStore(store,projectId).dispatchBenchmark(projectId,config,tick)
    }catch(error){ctx.logger.warn('dispatch '+projectId+': '+String(error))}
  }
  // ARTEX coalesces graph/completion/finding bursts for 800 ms.
  const debounce=projectId=>{
    clearTimeout(debounces.get(projectId))
    debounces.set(projectId,setTimeout(()=>{debounces.delete(projectId);wake(projectId)},800))
    debounces.get(projectId).unref()
  }
  const changed=projectId=>{const project=store.projects().find(p=>p.id===projectId);if(project?.mode==='standard'&&project.status==='active')debounce(projectId);else wake(projectId)}
  const messaged=projectId=>{if(store.project(projectId).mode==='standard')debounce(projectId);else queueMicrotask(()=>wake(projectId))}
  const wake=projectId=>{
    if(closed)return
    for(const id of projectId?[projectId]:store.projects().map(p=>p.id))changedProjects.add(id)
    for(const p of store.projects().filter(p=>p.mode==='benchmark'&&p.status==='active'))legion.completeBenchmark(p.id)
    for(const [id] of residents)if(!active.has(id)&&store.projects().find(p=>p.id===id)?.status!=='active'){clearTimeout(timers.get(id));timers.delete(id);void release(id).catch(error=>ctx.logger.warn(String(error)))}
    for(const [id,task] of active) {
      const project=store.projects().find(p=>p.id===id)
      if(!project||['stopped','deleting'].includes(project.status)||project.mode==='benchmark'&&project.status==='completed')task.abort.abort(new Error('Project stopped or deleted'))
      if(project?.mode!=='benchmark'&&(!projectId||projectId===id))task.dirty=true
    }
    if(scheduled)return
    scheduled=true
    queueMicrotask(()=>{
      scheduled=false
      if(closed||engine.scheduler.maintenance)return
      for(const id of changedProjects)advance(id)
      changedProjects.clear()
      const projects=store.projects().filter(p=>p.status==='active'&&canRun(p.mode))
      if(!projects.length)return
      const config=engine.configuration.resolvedSnapshot().config
      planningLimits??=config
      const runs=store.runsByStatus('running'), commands=[...legion.campaigns().filter(c=>c.status==='running'),...chatSlots(store)]
      for(let i=0;i<projects.length;i++) {
        const project=projects[(cursor+i)%projects.length], campaign=legion.campaign(project.id),periodic=project.mode==='benchmark'
        if(active.has(project.id)||campaign.status!=='idle'||legion.budget(Date.now(),project.id).phase==='ended')continue
        if(periodic?!addressed(project.id):debounces.has(project.id)||!pending(project.id))continue
        if(capacityFull(config,undefined,project.id,runs,commands))continue
        const selected=campaign.nextWorker?conversationWorker(config,campaign.nextWorker,project.mode):undefined
        const worker=(campaign.nextWorker?(selected?[selected]:[]):conversationWorkers(config,project.mode)).filter(w=>!capacityFull(config,w,undefined,runs,commands)).sort((a,b)=>a.priority-b.priority||a.name.localeCompare(b.name))[0]
        if(!worker)continue
        const task={abort:new AbortController(),dirty:false,completion:undefined}
        active.set(project.id,task)
        task.completion=runCommander(ctx,engine,worker,AbortSignal.any([task.abort.signal,AbortSignal.timeout((config.taskLimits?.[coordinatorRole(project.mode)]?.timeout??config.decideTimeout)*1000)]),project.id).catch(error=>ctx.logger.warn('Commander '+project.id+' stopped: '+String(error))).finally(()=>{
          active.delete(project.id)
          if(closed||!store.projects().some(p=>p.id===project.id&&p.status==='active'))return
          if(periodic?legion.campaign(project.id).status==='idle':task.dirty)wake(project.id)
          engine.scheduler.wake()
        })
        const current=legion.campaign(project.id);if(current.status==='running')commands.push(current)
      }
      if(projects.length)cursor=(cursor+1)%projects.length
    })
  }
  const armDeadline=projectId=>{
    const ids=projectId?[projectId]:store.projects().map(p=>p.id)
    for(const id of ids){clearTimeout(timers.get(id));const deadline=legion.campaign(id).deadline
      if(deadline!==undefined)timers.set(id,setTimeout(()=>{
        timers.delete(id);if(store.projects().find(p=>p.id===id)?.status!=='active')return
        store.setStatus(id,'stopped');active.get(id)?.abort.abort(new Error('Project deadline reached'))
        legion.saveCampaign({...legion.campaign(id),status:'stopped',endgame:'deadline reached; verify submissions and outstanding instances'})
      },Math.max(0,deadline-Date.now())))
    }
  }
  const watchdog=async()=>{
    if(closed||checking||engine.scheduler.maintenance)return
    // Dispatching does not depend on the Commander preset or its model.
    for(const project of store.projects())advance(project.id,true)
    if(!store.projects().some(p=>canRun(p.mode)))return
    checking=true
    try{
      engine.scheduler.watchdog()
      for(const project of store.projects().filter(p=>p.status==='active')){
        if(active.has(project.id)||legion.budget(Date.now(),project.id).phase==='ended')continue
        const c=legion.campaign(project.id),resident=residents.get(project.id)
        if(resident&&ctx.get('agents').get(c.sessionId)!==resident.handle.agent){await release(project.id);c.status='stopped';c.failureCode='PROCESS_EXIT';c.retryAt=Date.now();c.error='Native Commander Agent exited';legion.saveCampaign(c)}
        if(c.status==='stopped'&&recoverableModelFailure(c.failureCode)&&(c.retryAt??0)<=Date.now()){
          const config=engine.configuration.resolvedSnapshot().config,role=coordinatorRole(project.mode)
          const worker=c.nextWorker?conversationWorker(config,c.nextWorker,project.mode):conversationWorkers(config,project.mode).find(w=>w.name===c.workerName)
          const candidateRouteCount=recoveryRoutes(config,worker,worker,role).length
          if(project.mode==='standard'&&isPermanentCredentialFailure(c.failureCode)&&(c.restarts??0)>=Math.max(1,candidateRouteCount))continue
          await release(project.id)
          const result=await recoverLegion(ctx,engine,true,project.id,false)
          if(!result.unresolved.length){const current=legion.campaign(project.id)
            if(worker){const next=recoveryWorker(config,worker,worker,role),route=configuredConversationModels(config,project.mode).find(r=>r.provider===next.provider&&r.model===next.model);if(route){current.nextWorker=route.name;if(next.provider!==worker.provider||next.model!==worker.model)current.reasoning=undefined}}
            current.restarts=(c.restarts??0)+1;legion.saveCampaign(current);store.event(project.id,project.mode==='standard'?'legion.planner_restarted':'legion.commander_restarted',null,{restarts:current.restarts,model:current.nextWorker,failureCode:c.failureCode})}
        }else if(c.status==='idle'||(project.mode==='benchmark'&&(pendingFinishes(store,project.id).length||pendingReleases(store,project.id).length)))await recoverLegion(ctx,engine,false,project.id,false)
      }
      // Abandoned (goal cancelled) Benchmark tasks keep no agent to release their platform instance; reclaim the slot so the hard concurrency cap is not starved by dead tasks.
      const config=engine.configuration.resolvedSnapshot().config
      for(const project of store.projects().filter(p=>p.mode==='benchmark'&&p.status==='active'))
        for(const graph of store.projectGraphs(project.id).filter(g=>g.type==='benchmark_task'&&store.node(project.id,g.goalId,'goal').status==='cancelled')) {
          const record=store.db.prepare('SELECT data FROM legion_tasks WHERE project_id=? AND task_key=?').get(project.id,graph.taskKey)
          const instance=record&&JSON.parse(String(record.data)).platformInstance
          const hasHosts=(store.project(project.id).benchmarkHosts?.[graph.taskKey]?.length??0)>0
          if(!hasHosts&&(!instance||['stopped','unknown'].includes(instance.status)))continue
          try{await benchmarkInstance(store,config,project.id,graph.taskKey,'close')}
          catch(error){ctx.logger.warn('reclaim '+graph.taskKey+' instance: '+String(error))}
        }
      engine.scheduler.wake();wake()
    }finally{checking=false}
  }
  const controller = {
    wake,
    async resume(projectId){
      const result=await recoverLegion(ctx,engine,true,projectId)
      if(result.unresolved.length)return result
      for(const p of store.projects().filter(p=>!projectId||p.id===projectId)){
        if(legion.budget(Date.now(),p.id).phase==='ended')throw new Error('Set a new explicit deadline before resuming')
        if(p.status==='stopped')store.setStatus(p.id,'active')
      }
      engine.scheduler.start();controller.start();wake(projectId);return result
    },
    reconfigure(){
      const config=engine.configuration.resolvedSnapshot().config,previous=planningLimits;planningLimits=config
      for(const p of store.projects().filter(p=>p.status==='active')){
        if(!previous||(p.mode==='standard'?previous.maxSteps===config.maxSteps:previous.maxBenchmarkTasks===config.maxBenchmarkTasks&&previous.maxSteps===config.maxSteps))continue
        store.transaction(()=>store.event(p.id,'planning.capacity_changed',null,{maxSteps:config.maxSteps,maxBenchmarkTasks:p.mode==='benchmark'?config.maxBenchmarkTasks??null:null}))
        if(p.mode==='benchmark')wake(p.id)
      }
    },
    start(){if(!closed)return;closed=false;stopping=new AbortController();store.changes.on('change',changed);store.changes.on('legion-message',messaged);store.changes.on('legion-budget',armDeadline);armDeadline();watchdogTimer=setInterval(()=>{watchdogWork=watchdog().catch(error=>ctx.logger.warn(String(error)))},15_000);watchdogTimer.unref();void recoverLegion(ctx,engine).then(()=>{engine.scheduler.wake();wake()}).catch(error=>ctx.logger.warn(String(error)))},
    async stop(projectId){
      store.project(projectId);clearTimeout(debounces.get(projectId));debounces.delete(projectId);clearTimeout(timers.get(projectId));timers.delete(projectId);listedAt.delete(projectId)
      const task=active.get(projectId);task?.abort.abort(new Error('Project Commander stopped'));await task?.completion;await release(projectId)
      legion.saveCampaign({...legion.campaign(projectId),status:'stopped',failureCode:undefined,retryAt:undefined})
    },
    async close(projectId){
      if(projectId){store.project(projectId);store.setStatus(projectId,'stopped');await controller.stop(projectId);await engine.scheduler.stopProject(projectId);return}
      closed=true;stopping?.abort(new Error('Commander lifecycle stopped'));clearInterval(watchdogTimer);for(const timer of [...timers.values(),...debounces.values()])clearTimeout(timer);timers.clear();debounces.clear()
      store.changes.off('legion-budget',armDeadline);store.changes.off('change',changed);store.changes.off('legion-message',messaged)
      for(const task of active.values())task.abort.abort(new Error('Commander lifecycle stopped'))
      await Promise.all([...active.values()].map(t=>t.completion));await watchdogWork;await Promise.all([...background]);await Promise.all([...residents.keys()].map(release))
    },
  }
  return controller
}
