import {spawnTask} from './task-fixture.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Store } from '../src/store.ts'
import { LegionStore } from '../src/legion-store.ts'
import { CommanderTodos, taskTodoOwner } from '../src/legion-todos.ts'
import { graphTools, launchContext } from '../src/runner.ts'
import { ProjectEvidence } from '../src/project-evidence.ts'
import { legionTools } from '../src/legion-tools.ts'
import { Scheduler } from '../src/scheduler.ts'
import { ColdCompactor } from '../src/cold-compactor.ts'
import { INERT_SCAN_CREATOR } from '../src/graph-content.ts'
import type { EngineConfig, Fact, Goal, Step, Run, TaskAssignment, GraphPlanner } from '../src/types.ts'

const worker = {name:'fixture',backend:'mock' as const,provider:'fixture',model:'fixture',enabled:true,roles:['general','soldier'] as ('general'|'soldier')[],priority:0,maxRunning:8}
const settle = async () => { for(let i=0;i<15;i++) await new Promise<void>(r=>setImmediate(r)) }
function fixture(t:any) {
  const root=mkdtempSync(path.join(os.tmpdir(),'artex-planner-')),store=new Store(root+'/engine.db'),legion=new LegionStore(store)
  const p=store.createProject({mode:'benchmark',title:'Planner',origin:'authorized fixture',goal:'verify'}).project
  const graph=store.createGraph(p.id,{taskKey:'A',title:'A',origin:'local fixture',goal:'verified objective'})
  mkdirSync(root+'/'+p.id,{recursive:true})
  const scoped=store.forGraph(p.id,graph.id),config={workers:[worker],providers:{},maxProjectWorkers:8,maxRunningProjects:1,maxSteps:null,workspaceRoot:root} as EngineConfig
  const add=(role:'general'|'soldier'='general')=>spawnTask(legion,p.id,{role,taskKey:'A',graphId:graph.id,description:role,sourceIds:[graph.originId]})
  const context=(step:TaskAssignment)=>{const run=step.role==='general'?scoped.claim(p.id,'plan',worker):store.claim(p.id,'execute',worker,step.id);return{store:scoped,run,worker,config,signal:new AbortController().signal}}
  const evidence=new ProjectEvidence(scoped,root)
  const fact=(runId?:string)=>{const artifact=evidence.publish(p.id,Buffer.from('literal local stdout: verified'),{description:'local evidence',...(runId?{runId}:{})});return scoped.addFact(p.id,'verified local result',{...(runId?{runId}:{}),evidence:[{description:'literal stdout',artifactId:artifact.id}]})}
  t.after(()=>{store.close();rmSync(root,{recursive:true,force:true})})
  return{root,store,legion,p,graph,scoped,config,add,context,evidence,fact}
}

test('Planner owns durable Todo acceptance; unsupported completion and forged/cross-task Facts are rejected',async t=>{
  const f=fixture(t),general=f.add(),ctx=f.context(general),tools=graphTools(ctx,()=>{}),write=tools.find(t=>t.name==='TodoWrite')!
  const plan=[{content:'entry',status:'in_progress',acceptance:'literal proof of entry'},{content:'objective',status:'pending',acceptance:'objective proof'}]
  await write.execute('plan',{todos:plan})
  for(const invalid of [
    [{content:'entry',status:'completed'}],
    [{content:'entry',status:'completed',acceptance:'proof',factIds:[f.graph.originId]}],
  ])await assert.rejects(write.execute('claim',{todos:invalid}))
  const claimed=f.scoped.addFact(f.p.id,'Worker said done',{evidence:[{description:'unverified text'}]})
  await assert.rejects(write.execute('claim',{todos:[{...plan[0],status:'completed',factIds:[claimed.id]}]}),/real tool result/)
  const child=((await tools.find(t=>t.name==='legion_step')!.execute('dispatch',{steps:[{description:'collect entry proof',sourceIds:[f.graph.originId],goalId:f.graph.goalId}]})).details as {steps:Step[]}).steps[0]
  const childCtx=f.context(child),childTools=graphTools(childCtx,()=>{})
  assert(!childTools.some(t=>['TodoWrite','legion_todos','legion_step','legion_steps','legion_goal','legion_accept'].includes(t.name)))
  const proof=f.fact(childCtx.run.id);f.store.finishRun(childCtx.run.id,'succeeded')
  assert.equal(f.legion.planningTodos(f.p.id).list(f.graph.id)[0].status,'in_progress','Worker termination cannot check Todo')
  const accepted=[{...plan[0],status:'completed',factIds:[proof.id]},plan[1]]
  await write.execute('accept',{todos:accepted});assert.deepEqual(f.legion.planningTodos(f.p.id).list(f.graph.id),accepted)
  const foreign=f.store.createGraph(f.p.id,{taskKey:'B',title:'B',origin:'local',goal:'B'}),bad=f.store.forGraph(f.p.id,foreign.id).addFact(f.p.id,'foreign fact',{evidence:[{description:'foreign'}]})
  await assert.rejects(write.execute('cross',{todos:[{...accepted[0],factIds:[bad.id]}]}),/not found|Graph/)
  const artifact=f.evidence.artifact(f.p.id,proof.evidence[0].artifactId!)
  writeFileSync(path.join(f.root,f.p.id,artifact.path),'tampered')
  await assert.rejects(write.execute('tampered',{todos:accepted}),/hash|integrity|mismatch/i)
  f.store.finishRun(ctx.run.id,'succeeded');assert.equal(f.store.projectGraph(f.p.id,f.graph.id).planner!.status,'pending')
  const reopened=new Store(f.root+'/engine.db')
  try{assert.deepEqual(new CommanderTodos(reopened,f.p.id).list(f.graph.id),accepted)}finally{reopened.close()}
})

test('upgrade preserves FGS, evidence, runs and transfers ownership to General who initializes TodoList and SubGoals; duplicate direct creation is rejected',async t=>{
  const f=fixture(t),soldier=f.add('soldier'),ctx=f.context(soldier),oldTools=graphTools(ctx,()=>{}),proof=f.fact(ctx.run.id)
  const finding=f.scoped.addFinding(f.p.id,{title:'local evidence finding',description:'fixture',factIds:[proof.id],runId:ctx.run.id})
  assert(!oldTools.some(t=>['TodoWrite','legion_todos','legion_goal'].includes(t.name)),'Soldier does not manage TodoList or SubGoals')
  assert.deepEqual(f.legion.planningTodos(f.p.id).list(f.graph.id),[],'TodoList is not created before General')
  const before=f.scoped.graph(f.p.id),general=f.add(),planner=f.context(general),snapshot=launchContext(f.scoped,planner.run.id)
  assert.equal(snapshot.planningTodos?.length,1);assert.deepEqual(f.scoped.graph(f.p.id).facts,before.facts);assert.deepEqual(f.scoped.graph(f.p.id).findings,before.findings)
  assert.equal(f.store.run(ctx.run.id).status,'running');assert.equal(f.store.node<Fact>(f.p.id,proof.id).id,proof.id);assert.equal(f.store.node(f.p.id,finding.id).id,finding.id)
  assert(taskTodoOwner(general,f.store));assert(!taskTodoOwner(soldier,f.store))
  await assert.rejects(oldTools.find(t=>t.name==='legion_task_stop')!.execute('stale',{reason:'stale',state:'stale'}),/ownership transferred/)
  assert.throws(()=>f.scoped.addStep(f.p.id,{role:'general',taskKey:'A',description:'duplicate',sourceIds:[f.graph.originId]}),/Invalid benchmark role/)
  assert(!graphTools(planner,()=>{}).some(t=>/^(submit_|http_|knowledge_|resource_|bash|shell|browser|mcp__)/.test(t.name)))
  assert('plannerRound' in snapshot)
})

test('Max Step counts claimed executions, never Planner or Pending; parallel Steps queue cleanly',async t=>{
  const f=fixture(t),general=f.add(),ctx=f.context(general);f.store.stepLimit=()=>3
  const tools=legionTools(f.scoped,ctx.run.id,f.p.id,3,()=>{},f.config),queue=tools.find(t=>t.name==='legion_step')!
  assert.equal(tools.find(t=>t.name==='legion_steps'),undefined)
  const children:Step[]=[]
  for(let i=0;i<10;i++)children.push(((await queue.execute('queue-'+i,{steps:[{description:'angle '+i,sourceIds:[f.graph.originId],goalId:f.graph.goalId}]})).details as {steps:Step[]}).steps[0])
  assert.equal(f.scoped.nodeCount(f.p.id,'step'),10);assert.equal(f.scoped.planningCapacity(f.p.id).activeSteps,0)
  for(const step of children.slice(0,3))f.context(step)
  assert.equal(f.scoped.planningCapacity(f.p.id).activeSteps,3);assert.throws(()=>f.context(children[3]),/Step limit/)
  await assert.rejects(queue.execute('invalid',{steps:[{description:'invalid',sourceIds:['missing'],goalId:f.graph.goalId}]}));assert.equal(f.scoped.nodeCount(f.p.id,'step'),10)
  const first=f.store.latestRun(f.p.id,children[0].id)!;f.fact(first.id);f.store.finishRun(first.id,'succeeded');f.context(children[3]);assert.equal(f.scoped.planningCapacity(f.p.id).activeSteps,3)
})

test('Planner and three Workers overlap, event processing commits only on success and quiet heartbeat never wakes LLM',async t=>{
 const f=fixture(t),general=f.add();f.config.maxSteps=3
 const launched:Run[]=[],held=new Map<string,()=>void>()
 const scheduler=new Scheduler(f.store,f.config,async ctx=>{launched.push(ctx.run);if(ctx.run.activity==='plan'){const payload=launchContext(ctx.store,ctx.run.id) as any;const tools=graphTools(ctx,()=>{});if(!ctx.store.nodeCount(f.p.id,'step'))for(const description of ['A','B','C','D'])await tools.find(t=>t.name==='legion_step')!.execute('dispatch-'+description,{steps:[{description,sourceIds:[f.graph.originId],goalId:f.graph.goalId}]});await tools.find(t=>t.name==='legion_plan_done')!.execute('done',{state:'queued four independent directions'})}else await new Promise<void>(r=>{held.set(ctx.run.id,r);ctx.signal.addEventListener('abort',()=>r(),{once:true})})})
 try{scheduler.start();await settle();assert.equal(launched.filter(r=>r.activity==='execute').length,3);assert.equal(f.scoped.planningCapacity(f.p.id).activeSteps,3);assert.equal(f.scoped.nodeCount(f.p.id,'step'),4)
 await new Promise(r=>setTimeout(r,950));await settle();const rounds=launched.filter(r=>r.activity==='plan').length
 await new Promise(r=>setTimeout(r,950));await settle();assert.equal(launched.filter(r=>r.activity==='plan').length,rounds,'quiet Planner stays asleep')
 const running=launched.find(r=>r.activity==='execute')!;f.fact(running.id);held.get(running.id)!();await settle();assert.equal(launched.filter(r=>r.activity==='execute').length,4,'release automatically dispatches queue')
 await new Promise(r=>setTimeout(r,2600));await settle();assert(launched.filter(r=>r.activity==='plan').length>rounds)
 }finally{await scheduler.close()}
})

test('Planner round end commits its new STATE and only processed delivered events and does not spin on the same trigger',async t=>{
 const f=fixture(t),general=f.add(),ctx=f.context(general)
 let finished=false
 const tools=legionTools(f.scoped,ctx.run.id,f.p.id,null,()=>{finished=true},f.config),done=tools.find(t=>t.name==='legion_plan_done')!
 assert(!tools.some(t=>t.name==='legion_wait'),'no way to end a round on stale STATE')
 const child=((await tools.find(t=>t.name==='legion_step')!.execute('queue',{steps:[{description:'local fixture work',sourceIds:[f.graph.originId],goalId:f.graph.goalId}]})).details as {steps:Step[]}).steps[0]
 const planner=()=>f.store.projectGraph(f.p.id,f.graph.id).planner!
 const delivered=f.store.plannerEvents(planner()).cursor
 await done.execute('processed',{state:'round STATE'});assert.equal(finished,true);assert.equal(planner().handoff,'round STATE')
 assert.equal(planner().cursor.acknowledged,0,'acknowledgement commits only when the round succeeds')
 f.store.finishRun(ctx.run.id,'succeeded');assert.equal(planner().cursor.acknowledged,delivered)
 assert.equal(f.store.plannerWakeAt(planner()),Infinity,'quiet round must not replay its old Step trigger')
 const worker=f.context(child);f.fact(worker.run.id);f.store.finishRun(worker.run.id,'succeeded')
 assert(Number.isFinite(f.store.plannerWakeAt(planner())),'completed Worker still wakes Planner')
 f.store.plannerEvents(planner());const paused=planner();paused.retryAfter=0;f.store.savePlanner(paused)
 f.store.db.prepare("UPDATE events SET created_at='2000-01-01T00:00:00Z' WHERE project_id=?").run(f.p.id)
 const second=f.context(paused),again=legionTools(f.scoped,second.run.id,f.p.id,null,()=>{},f.config).find(t=>t.name==='legion_plan_done')!
 f.store.plannerEvents(planner());await again.execute('paused',{state:'paused STATE'});f.store.finishRun(second.run.id,'paused')
 assert.equal(planner().cursor.acknowledged,delivered,'paused rounds never acknowledge pending evidence')
})

test('failed Worker retains literal Trace/Output and partial progress for the next Planner round',async t=>{
  const f=fixture(t),general=f.add(),planner=f.context(general),tools=graphTools(planner,()=>{})
  const child=((await tools.find(t=>t.name==='legion_step')!.execute('dispatch',{steps:[{description:'inspect local service',sourceIds:[f.graph.originId],goalId:f.graph.goalId}]})).details as {steps:Step[]}).steps[0]
  const ctx=f.context(child),proof=f.fact(ctx.run.id),run=f.store.run(ctx.run.id);run.failureCode='TRANSPORT';f.store.saveRun(run)
  f.store.audit({id:run.id,project_id:f.p.id,graph_id:f.graph.id},[{kind:'tool.completed',call_id:'probe',content:'literal stdout: partial progress'},{kind:'error',content:'transport interrupted'}])
  f.store.finishRun(run.id,'failed','transport interrupted')
  const result=(await tools.find(t=>t.name==='legion_read_run')!.execute('read',{runId:run.id})).details as any
  assert.equal(result.run.status,'failed');assert.equal(result.run.failureCode,'TRANSPORT');assert(result.events.some((e:any)=>e.summary==='literal stdout: partial progress'));const event=result.events.find((e:any)=>e.summary==='literal stdout: partial progress');const detail=(await tools.find(t=>t.name==='legion_read_run')!.execute('detail',{runId:run.id,eventId:event.id})).details as any;assert.equal(detail.event.content,'literal stdout: partial progress')
  assert.deepEqual(f.store.node<Step>(f.p.id,child.id).factIds,[proof.id]);assert.equal(f.legion.planningTodos(f.p.id).list(f.graph.id)[0].status,'pending')
  const snapshot=launchContext(f.scoped,planner.run.id) as any
  const saved=f.store.projectGraph(f.p.id,f.graph.id).planner!;saved.retryAfter=Date.now()+2000;f.store.savePlanner(saved)
  f.store.finishRun(planner.run.id,'paused');assert(f.store.plannerWakeAt(f.store.projectGraph(f.p.id,f.graph.id).planner!)>Date.now(),'General recovery observes backoff too')
  assert(snapshot.plannerRound.workers.some((w:any)=>w.id===run.id&&w.error==='transport interrupted'));assert(!JSON.stringify(snapshot).includes('literal stdout: partial progress'),'raw traces stay on demand')
})

test('shipped DSH host registers planning-only General and executing Specialists, then accepts real retained Fact evidence',{timeout:60000},async()=>{
  const {execFile}=await import('node:child_process'),{promisify}=await import('node:util')
  const result=await promisify(execFile)(process.execPath,[new URL('./artex-planner-native.fixture.mjs',import.meta.url).pathname],{timeout:50000,maxBuffer:2*1024*1024})
  assert.match(result.stdout,/ARTEX_NATIVE=true/);assert.match(result.stdout,/planner_no_attack_tools=true/);assert.match(result.stdout,/worker_trace_read=true/)
})


test('exhausted Planner task stops honestly and remains visibly exhausted, never achieved',async t=>{
  const f=fixture(t),general=f.add(),ctx=f.context(general),tools=graphTools(ctx,()=>{})
  f.store.stepLimit=()=>1
  const stop=await tools.find(t=>t.name==='legion_task_stop')!.execute('exhausted',{reason:'Max Step leaves no executable allowance and there is no target proof',state:'Preserve pending objective and all evidence'})
  assert.equal((stop.details as any).status,'cancelled');assert.equal(f.scoped.node<Goal>(f.p.id,f.graph.goalId,'goal').status,'cancelled')
  assert.equal(f.legion.tactics(f.p.id)[0].recommendation,'exhausted');assert(f.legion.boardSummary().lines.some(line=>line.includes('exhausted')))
  assert.equal(f.legion.planningTodos(f.p.id).list(f.graph.id)[0].status,'pending');assert.equal(f.store.project(f.p.id).status,'active')
})


test('Finding report queues even when execution slots are full',t=>{
 const f=fixture(t),soldier=f.add('soldier'),ctx=f.context(soldier),proof=f.fact(ctx.run.id);f.store.stepLimit=()=>1
 const finding=f.scoped.addFinding(f.p.id,{title:'local verified finding',description:'fixture',type:'fixture',severity:'low',factIds:[proof.id],runId:ctx.run.id})
 assert.equal(f.scoped.nodeCount(f.p.id,'step'),1);const report=f.scoped.requestFindingReport(f.p.id,finding.id);assert.equal(f.scoped.nodeCount(f.p.id,'step'),2);assert.equal(report.sourceIds[0],finding.id);assert.throws(()=>f.context(report),/Step limit/)
})

test('legacy completed Todos without Fact acceptance are durably reopened for review without losing the attack chain',t=>{
  const f=fixture(t),general=f.add(),ctx=f.context(general),proof=f.fact()
  const legacy=[{content:'old untraceable completion',status:'completed',stepIds:[general.id]},{content:'verified phase',status:'completed',acceptance:'literal proof',factIds:[proof.id]},{content:'next phase',status:'pending'}]
  f.store.db.prepare('UPDATE commander_todos SET data=? WHERE project_id=? AND graph_id=?').run(JSON.stringify(legacy),f.p.id,f.graph.id)
  f.store.db.prepare("DELETE FROM metadata WHERE key='todo-fact-acceptance'").run()
  const reopened=new Store(f.root+'/engine.db')
  try{
    const actual=new CommanderTodos(reopened,f.p.id).list(f.graph.id)
    assert.deepEqual(actual,[{...legacy[0],status:'in_progress'},legacy[1],legacy[2]])
    const row=reopened.db.prepare('SELECT data FROM commander_todos WHERE project_id=? AND graph_id=?').get(f.p.id,f.graph.id)!
    assert.deepEqual(JSON.parse(String(row.data)),actual);assert.equal(reopened.node(f.p.id,proof.id,'fact').id,proof.id)
  }finally{reopened.close()}
})

test('quiet Planner keeps its reusable route despite unrelated load when that route still has capacity',async t=>{
 const f=fixture(t),general=f.add(),first=f.context(general),initial=launchContext(f.scoped,first.run.id) as any
 f.store.completePlanning(first.run.id,initial.plannerRound.triggers.cursor,'initial plan retained');f.store.finishRun(first.run.id,'succeeded')
 const other=f.store.createGraph(f.p.id,{taskKey:'B',title:'B',origin:'local',goal:'verify'}),poolA={...worker,maxRunning:2},poolB={...worker,name:'spare',maxRunning:2}
 f.store.forGraph(f.p.id,other.id).addStep(f.p.id,{role:'soldier',taskKey:'B',description:'unrelated work',sourceIds:[other.originId]})
 const plans:Run[]=[],scheduler=new Scheduler(f.store,{...f.config,workers:[poolA,poolB]},async ctx=>{
  if(ctx.run.activity==='plan'){plans.push(ctx.run);const payload=launchContext(ctx.store,ctx.run.id) as any;ctx.store.completePlanning(ctx.run.id,payload.plannerRound.triggers.cursor,'processed new evidence')}
  else await new Promise<void>(resolve=>ctx.signal.addEventListener('abort',()=>resolve(),{once:true}))
 })
 try{
  scheduler.start();await settle();assert.equal(f.store.runsByStatus('running').find(r=>r.activity==='execute')!.worker,poolA.name)
  f.scoped.addFinding(f.p.id,{title:'finding 1',description:'proof',factIds:[f.fact().id]});f.store.db.prepare("UPDATE events SET created_at='2000-01-01T00:00:00Z' WHERE project_id=?").run(f.p.id);await settle()
  assert.equal(plans.length,1);assert.equal(plans[0].worker,first.run.worker);assert.equal(plans[0].predecessorRunId,first.run.id,'quiet Planner keeps its preferred route while starting a fresh Session')
  scheduler.update({...f.config,workers:[{...poolA,maxRunning:1},poolB]});f.scoped.addFinding(f.p.id,{title:'finding 2',description:'proof',factIds:[f.fact().id]});f.store.db.prepare("UPDATE events SET created_at='2000-01-01T00:00:00Z' WHERE project_id=?").run(f.p.id);await settle()
  assert.equal(plans.length,2);assert.equal(plans[1].worker,poolB.name,'a full preferred route must not serialize available capacity')
 }finally{await scheduler.close()}
})

test('Planner wake ignores its own actions and inert Facts, while Worker Facts wake it',async t=>{
  const root=mkdtempSync(path.join(os.tmpdir(),'planner-wake-')),store=new Store(root+'/engine.db')
  t.after(()=>{store.close();rmSync(root,{recursive:true,force:true})})
  const p=store.createProject({mode:'standard',title:'Wake',origin:'authorized fixture',goal:'verify'}).project
  const graph=store.projectGraphs(p.id)[0],scoped=store.forGraph(p.id,graph.id)
  const w={name:'std-planner',backend:'mock' as const,provider:'fixture',model:'fixture',enabled:true,roles:['planner','worker'] as ('planner'|'worker')[],priority:0,maxRunning:4}
  const wake=()=>store.plannerWakeAt(store.projectGraph(p.id,graph.id).planner!)
  const first=scoped.claim(p.id,'plan',w),initial=launchContext(scoped,first.id) as any
  const tools=legionTools(scoped,first.id,p.id,null,()=>{},{workers:[w],providers:{},maxProjectWorkers:4,maxRunningProjects:1,maxSteps:null,workspaceRoot:root} as EngineConfig)
  const call=async(name:string,args:object)=>(await tools.find(t=>t.name===name)!.execute(name,args)).details as any
  const [a,b]=(await call('legion_step',{steps:[{description:'a',sourceIds:[graph.originId]},{description:'b',sourceIds:[graph.originId]}]})).steps as Step[]
  const ra=store.claim(p.id,'execute',w,a.id),rb=store.claim(p.id,'execute',w,b.id)
  const goal=await call('legion_goal',{description:'sub'})
  await call('legion_update_goal',{id:goal.id,status:'cancelled'})
  await call('legion_message',{receiver:ra.id,type:'MESSAGE',content:'extra context'})
  await call('legion_update_step',{id:a.id,op:'cancel'})
  store.finishRun(ra.id,'cancelled')
  store.finishRun(rb.id,'paused')
  await call('legion_update_step',{id:b.id,op:'replace',description:'b2'})
  store.completePlanning(first.id,initial.plannerRound.triggers.cursor,'handoff');store.finishRun(first.id,'succeeded')
  assert.equal(wake(),Infinity,'goal/message/cancel/replace done by the Planner itself must not wake it')
  for(const creator of [INERT_SCAN_CREATOR]){scoped.addFact(p.id,'noise from '+creator,{creator,evidence:[]});assert.equal(wake(),Infinity,creator+' Facts must not wake the Planner')}
  scoped.addFact(p.id,'worker proof',{evidence:[]})
  assert(Number.isFinite(wake()),'a Worker Fact wakes the Planner')
})

test('a Worker handoff (cancelled Run of a handoffPending Step) does not wake the Planner, a real failure does',()=>{
  const root=mkdtempSync(path.join(os.tmpdir(),'planner-handoff-')),store=new Store(root+'/engine.db')
  try{
    const p=store.createProject({mode:'standard',title:'Handoff',origin:'authorized fixture',goal:'verify'}).project
    const graph=store.projectGraphs(p.id)[0],scoped=store.forGraph(p.id,graph.id)
    const w={name:'std-planner',backend:'mock' as const,provider:'fixture',model:'fixture',enabled:true,roles:['planner','worker'] as ('planner'|'worker')[],priority:0,maxRunning:4}
    const wake=()=>store.plannerWakeAt(store.projectGraph(p.id,graph.id).planner!)
    const first=scoped.claim(p.id,'plan',w);store.completePlanning(first.id,(launchContext(scoped,first.id) as any).plannerRound.triggers.cursor,'handoff');store.finishRun(first.id,'succeeded')
    const step=scoped.addStep(p.id,{description:'long task',sourceIds:[graph.originId]}),run=store.claim(p.id,'execute',w,step.id)
    const running=scoped.node<Step>(p.id,step.id);running.handoffPending=true;scoped.saveNode(running)
    store.finishRun(run.id,'cancelled')
    assert.equal(wake(),Infinity,'a handoff is not a result for the Planner')
    store.finishRun(store.claim(p.id,'execute',w,scoped.addStep(p.id,{description:'other',sourceIds:[graph.originId]}).id).id,'failed','boom')
    assert(Number.isFinite(wake()),'a real Worker failure wakes it')
  }finally{store.close();rmSync(root,{recursive:true,force:true})}
})

test('events read through legion_triggers are acknowledged by legion_plan_done and do not wake the Planner again',async t=>{
  const root=mkdtempSync(path.join(os.tmpdir(),'planner-ack-')),store=new Store(root+'/engine.db')
  t.after(()=>{store.close();rmSync(root,{recursive:true,force:true})})
  const p=store.createProject({mode:'standard',title:'Ack',origin:'authorized fixture',goal:'verify'}).project
  const graph=store.projectGraphs(p.id)[0],scoped=store.forGraph(p.id,graph.id)
  const w={name:'std-planner',backend:'mock' as const,provider:'fixture',model:'fixture',enabled:true,roles:['planner','worker'] as ('planner'|'worker')[],priority:0,maxRunning:4}
  const wake=()=>store.plannerWakeAt(store.projectGraph(p.id,graph.id).planner!)
  const first=scoped.claim(p.id,'plan',w)
  const tools=legionTools(scoped,first.id,p.id,null,()=>{},{workers:[w],providers:{},maxProjectWorkers:4,maxRunningProjects:1,maxSteps:null,workspaceRoot:root} as EngineConfig)
  const call=async(name:string,args:object)=>(await tools.find(t=>t.name===name)!.execute(name,args)).details as any
  const step=scoped.addStep(p.id,{description:'probe',sourceIds:[graph.originId]})
  store.finishRun(store.claim(p.id,'execute',w,step.id).id,'failed','boom')
  scoped.addFact(p.id,'mid-round proof',{evidence:[]})
  await call('legion_triggers',{after:999999})
  await call('legion_plan_done',{state:'handoff'})
  store.finishRun(first.id,'succeeded')
  assert.equal(wake(),Infinity,'events delivered and acknowledged in the round must not wake the next one')
  scoped.addFact(p.id,'after the round',{evidence:[]})
  assert(Number.isFinite(wake()),'events after the acknowledged cursor still wake it')
})

test('standard mode Planner uses ARTEX-style fresh Session, batch legion_step, completion-triggered wake with inline facts, and coldDigest',async t=>{
  const root=mkdtempSync(path.join(os.tmpdir(),'artex-std-planner-')),store=new Store(root+'/engine.db')
  t.after(()=>{store.close();rmSync(root,{recursive:true,force:true})})
  const p=store.createProject({mode:'standard',title:'StdPlanner',origin:'authorized fixture',goal:'verify'}).project
  const graph=store.projectGraphs(p.id)[0],scoped=store.forGraph(p.id,graph.id)
  const stdWorker={name:'std-planner',backend:'mock' as const,provider:'fixture',model:'fixture',enabled:true,roles:['planner','worker'] as ('planner'|'worker')[],priority:0,maxRunning:4}
  const first=scoped.claim(p.id,'plan',stdWorker)
  const tools=legionTools(scoped,first.id,p.id,null,()=>{},{workers:[stdWorker],providers:{},maxProjectWorkers:4,maxRunningProjects:1,maxSteps:null,workspaceRoot:root} as EngineConfig)
  const batchRes=(await tools.find(t=>t.name==='legion_step')!.execute('batch',{steps:[{description:'probe /admin',sourceIds:[graph.originId]},{description:'probe /api',sourceIds:[graph.originId]}]})).details as {steps:Step[]}
  assert.equal(batchRes.steps.length,2,'legion_step supports batch steps[]')
  const initial=launchContext(scoped,first.id) as any
  store.completePlanning(first.id,initial.plannerRound.triggers.cursor,'round 1 handoff')
  store.finishRun(first.id,'succeeded')
  scoped.addStep(p.id,{description:'dispatched step',sourceIds:[graph.originId]})
  assert.equal(store.plannerWakeAt(store.projectGraph(p.id,graph.id).planner!),Infinity,'step.added must not re-wake standard Planner')
  const wRun=store.claim(p.id,'execute',stdWorker,batchRes.steps[0].id)
  scoped.addFact(p.id,'discovered /admin login',{runId:wRun.id,evidence:[{description:'literal stdout'}]})
  const factWakeAt=store.plannerWakeAt(store.projectGraph(p.id,graph.id).planner!)
  assert(Number.isFinite(factWakeAt)&&factWakeAt<=Date.now()+500,'a Worker fact.added wakes the standard Planner after a short debounce')
  store.finishRun(wRun.id,'succeeded')
  assert.equal(store.plannerWakeAt(store.projectGraph(p.id,graph.id).planner!),factWakeAt,'later events do not push the wake time back')
  // Create 10 extra settled steps so coldDigest folds the older ones beyond the hot 8
  for(let i=0;i<10;i++){
    const s=scoped.addStep(p.id,{description:'old angle '+i,sourceIds:[graph.originId]})
    const r=store.claim(p.id,'execute',stdWorker,s.id)
    scoped.addFact(p.id,'old fact '+i,{runId:r.id,evidence:[{description:'stdout'}]})
    store.finishRun(r.id,'succeeded')
  }
  store.db.prepare("UPDATE events SET created_at='2000-01-01T00:00:00Z' WHERE project_id=?").run(p.id)
  const second=scoped.claim(p.id,'plan',stdWorker)
  assert.notEqual(second.id,first.id,'standard Planner must start a fresh Session each round')
  assert.equal(second.predecessorRunId,first.id)
  assert.equal(second.handoff,'round 1 handoff')
  const nextCtx=launchContext(scoped,second.id) as any
  assert.equal(nextCtx.plannerRound.state,'round 1 handoff')
  assert(nextCtx.plannerRound.triggers.completedSteps.some((c:any)=>c.stepId===batchRes.steps[0].id&&c.facts[0]?.title==='discovered /admin login'),'inline completedSteps includes worker fact summary')
  assert.equal(nextCtx.plannerRound.overview.coldDigest.collapsedSteps,3,'coldDigest folds settled steps beyond hot 8')
  assert.equal(nextCtx.plannerRound.overview.coldDigest.uncoveredStepIds.length,3,'coldDigest exposes uncoveredStepIds before LLM digest')
  assert.equal(scoped.readNode(p.id,nextCtx.plannerRound.overview.coldDigest.uncoveredStepIds[0]).kind,'step','collapsed step remains directly readable on demand')
  assert.equal(nextCtx.plannerRound.overview.steps.collapsedCount,3)
  // Trigger background LLM semantic digest compaction (off hot path)
  const revBefore=store.project(p.id).planningRevision
  const compactor=new ColdCompactor(async prompt=>{assert(prompt.includes('old fact'));return '语义摘要：已完成早期探测并归档旧路径。'},{hotCount:8,minBatch:3,cooldownMs:0})
  const done=compactor.maybeCompact(store,p.id,graph.id)
  assert(done,'compactor triggers when uncovered cold steps reach minBatch')
  assert.equal(await done,true)
  assert.equal(store.project(p.id).planningRevision,revBefore,'background cold compaction must not bump planningRevision')
  const afterCompact=launchContext(scoped,second.id) as any
  assert.equal(afterCompact.plannerRound.overview.coldDigest.digests.length,1)
  assert.equal(afterCompact.plannerRound.overview.coldDigest.digests[0].memberIds.length,3)
  assert(afterCompact.plannerRound.overview.coldDigest.digests[0].summary.includes('语义摘要'))
  assert.equal(afterCompact.plannerRound.overview.coldDigest.uncoveredStepIds,undefined,'covered cold steps are no longer listed as uncovered')
  assert.equal(scoped.readNode(p.id,afterCompact.plannerRound.overview.coldDigest.digests[0].memberIds[0]).kind,'step','digested cold step remains readable by memberId on demand')
})

test('completePlanning rejects stale cursor with delivered wake events, NO_COMPLETION trips 3-failure fuse, Benchmark skips recoverable execute.failed, and ColdCompactor obeys failure cooldown', async t => {
  const f = fixture(t), general = f.add(), first = f.context(general)
  const initial = launchContext(f.scoped, first.run.id) as any
  f.store.completePlanning(first.run.id, initial.plannerRound.triggers.cursor, 'round 1')
  f.store.finishRun(first.run.id, 'succeeded')

  // Trigger a wake event, deliver it, then try to acknowledge the old cursor -> rejected instead of spinning at 0ms.
  f.scoped.addFact(f.p.id, 'new fact', { evidence: [] })
  f.store.db.prepare("UPDATE events SET created_at='2000-01-01T00:00:00Z' WHERE project_id=?").run(f.p.id)
  const second = f.context(f.store.projectGraph(f.p.id, f.graph.id).planner!)
  const round2 = launchContext(f.scoped, second.run.id) as any
  const prevAck = f.store.projectGraph(f.p.id, f.graph.id).planner!.cursor.acknowledged
  assert.throws(() => f.store.completePlanning(second.run.id, prevAck, 'forgot cursor'), /already-delivered wake events/)
  f.store.completePlanning(second.run.id, round2.plannerRound.triggers.cursor, 'acknowledged properly')
  f.store.finishRun(second.run.id, 'succeeded')

  // Benchmark Planner ignores recoverable execute.failed waiting for Watchdog, while waking on non-recoverable failure.
  const step = f.scoped.addStep(f.p.id, { role: 'soldier', taskKey: 'T', description: 'probe', sourceIds: [f.graph.originId], goalId: f.graph.goalId })
  const wr = f.store.claim(f.p.id, 'execute', worker, step.id)
  wr.failureCode = 'RATE_LIMIT'; f.store.saveRun(wr)
  f.store.finishRun(wr.id, 'failed', '429 rate limited')
  assert.equal(f.store.plannerWakeAt(f.store.projectGraph(f.p.id, f.graph.id).planner!), Infinity, 'recoverable execute.failed awaiting Watchdog must not wake Benchmark General')

  // 3 consecutive NO_COMPLETION failures block the Planner instead of looping forever.
  f.scoped.addInput(f.p.id, 'hint', 'wake for fuse test')
  f.store.db.prepare("UPDATE events SET created_at='2000-01-01T00:00:00Z' WHERE project_id=?").run(f.p.id)
  for (let i = 0; i < 3; i++) {
    const p = f.store.projectGraph(f.p.id, f.graph.id).planner!; p.retryAfter = 0; f.store.savePlanner(p)
    const run = f.scoped.claim(f.p.id, 'plan', worker)
    run.failureCode = 'NO_COMPLETION'; f.store.saveRun(run)
    f.store.finishRun(run.id, 'failed', 'Activity ended without a structured completion')
  }
  assert.equal(f.store.projectGraph(f.p.id, f.graph.id).planner!.status, 'blocked')

  // ColdCompactor applies cooldown even after a failed summarize call.
  for (let i = 0; i < 12; i++) {
    const s = f.scoped.addStep(f.p.id, { role: 'soldier', taskKey: 'T', description: 'cold ' + i, sourceIds: [f.graph.originId], goalId: f.graph.goalId })
    const r = f.store.claim(f.p.id, 'execute', worker, s.id)
    f.scoped.addFact(f.p.id, 'fact ' + i, { runId: r.id, evidence: [] })
    f.store.finishRun(r.id, 'succeeded')
  }
  let calls = 0
  const compactor = new ColdCompactor(async () => { calls++; return null }, { hotCount: 8, minBatch: 3, cooldownMs: 60_000 })
  assert.equal(await compactor.maybeCompact(f.store, f.p.id, f.graph.id), false)
  assert.equal(compactor.maybeCompact(f.store, f.p.id, f.graph.id), null, 'failed compaction still respects cooldown')
  assert.equal(calls, 1)
})

test('only messages addressed to the Planner wake it; Commander notices and Commander-to-Worker messages do not', async t => {
  const f = fixture(t), first = f.context(f.add())
  f.store.completePlanning(first.run.id, (launchContext(f.scoped, first.run.id) as any).plannerRound.triggers.cursor, 'round 1')
  f.store.finishRun(first.run.id, 'succeeded')
  const step = f.scoped.addStep(f.p.id, { role: 'soldier', taskKey: 'T', description: 'probe', sourceIds: [f.graph.originId], goalId: f.graph.goalId })
  const run = f.store.claim(f.p.id, 'execute', worker, step.id), legion = new LegionStore(f.store, f.p.id)
  const wake = () => f.store.plannerWakeAt(f.store.projectGraph(f.p.id, f.graph.id).planner!)
  legion.message(f.p.id, 'commander', 'commander', 'REPORT', 'notice about another task')
  legion.message(f.p.id, 'commander', run.id, 'MESSAGE', 'steer the Worker')
  legion.message(f.p.id, run.id, 'commander', 'REPORT', 'status')
  assert.equal(wake(), Infinity)
  legion.message(f.p.id, run.id, first.run.id, 'MESSAGE', 'evidence for the Planner')
  assert(Number.isFinite(wake()))
})
