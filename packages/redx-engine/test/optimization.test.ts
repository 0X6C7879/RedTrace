import {spawnTask} from './task-fixture.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {Store} from '../src/store.ts'
import {projectFgs} from '../src/fgs.ts'
import {LegionStore} from '../src/legion-store.ts'
import {Scheduler} from '../src/scheduler.ts'
import {launchContext} from '../src/runner.ts'
import {domainTools,TOOL_DOMAINS,domainAction} from '../../redx-dsh/src/tool-domains.ts'
import {toolAllowed} from '../src/console-api.ts'
import {Configuration} from '../src/config.ts'
import type {EngineConfig,GraphPlanner,Step} from '../src/types.ts'
const worker={name:'fixture',backend:'mock' as const,provider:'mock',model:'mock',roles:['general','soldier','scout','worker'] as ('general'|'soldier'|'scout'|'worker')[],enabled:true,priority:0,maxRunning:100}
const settle=async()=>{for(let i=0;i<30;i++)await new Promise(r=>setImmediate(r))}
const config={workers:[worker],providers:{},maxSteps:3,maxProjectWorkers:100,maxRunningProjects:10,maxBenchmarkTasks:10,workspaceRoot:os.tmpdir()} as EngineConfig

test('ten Benchmark Graphs each claim three of ten queued Steps; Standard has identical per-Graph semantics',async()=>{
 for(const mode of ['benchmark','standard'] as const){const store=new Store(':memory:'),p=store.createProject({mode,title:mode,origin:'local',goal:'verify'}).project
 const graphs=mode==='benchmark'?Array.from({length:10},(_,i)=>store.createGraph(p.id,{taskKey:String(i),title:String(i),origin:'local',goal:'verify'})):store.projectGraphs(p.id)
 for(const graph of graphs)for(let i=0;i<10;i++)store.forGraph(p.id,graph.id).addStep(p.id,{description:'queued '+i,sourceIds:[graph.originId],priority:i,role:mode==='benchmark'?'soldier':'worker',taskKey:graph.taskKey??graph.id})
 const scheduler=new Scheduler(store,config,async({signal})=>new Promise<void>(r=>signal.addEventListener('abort',()=>r(),{once:true})))
 try{scheduler.start();await settle();assert.equal(scheduler.activeRuns.length,graphs.length*3);for(const graph of graphs){assert.equal(store.planningCapacity(p.id,3,graph.id).activeSteps,3);assert.equal(store.forGraph(p.id,graph.id).nodeCount(p.id,'step'),10);const priorities=scheduler.activeRuns.filter(r=>r.graphId===graph.id).map(r=>store.node<Step>(p.id,r.stepId!,'step').priority).sort((a,b)=>b-a);assert.deepEqual(priorities,[9,8,7])}}finally{await scheduler.close();store.close()}}
})

test('paused claims reserve, resume their own slot, unknown results block replacement until confirmed, explicit cancellation frees',()=>{
 const store=new Store(':memory:'),p=store.createProject({title:'reservation',origin:'local',goal:'verify'}).project;store.stepLimit=()=>1
 try{const a=store.addStep(p.id,{description:'A',sourceIds:['origin']}),b=store.addStep(p.id,{description:'B',sourceIds:['origin']}),run=store.claim(p.id,'execute',worker,a.id)
 store.finishRun(run.id,'paused');assert.equal(store.planningCapacity(p.id).activeSteps,1);assert.throws(()=>store.claim(p.id,'execute',worker,b.id),/Step limit/)
 assert.equal(store.claim(p.id,'execute',worker,a.id).id,run.id);store.finishRun(run.id,'unknown');assert.throws(()=>store.claim(p.id,'execute',worker,b.id),/Step limit/)
 store.resolveUnknown(run.id,'fixture confirms terminal cancellation; no outstanding tool');const next=store.claim(p.id,'execute',worker,b.id);store.finishRun(next.id,'paused');store.updateStep(p.id,b.id,{status:'cancelled'});assert.equal(store.planningCapacity(p.id).activeSteps,0)
 }finally{store.close()}
})

test('Max Step=1 allows a Graph Planner plus one execution Worker; role identity never consumes capacity',()=>{
 const store=new Store(':memory:'),p=store.createProject({mode:'benchmark',title:'general',origin:'local',goal:'verify'}).project,graph=store.createGraph(p.id,{taskKey:'A',title:'A',origin:'local',goal:'verify'}),legion=new LegionStore(store),scope=store.forGraph(p.id,graph.id);store.stepLimit=()=>1
 try{spawnTask(legion,p.id,{role:'general',taskKey:'A',description:'plan',sourceIds:[graph.originId]});const planner=scope.claim(p.id,'plan',worker);assert.equal(planner.stepId,null);assert.equal(scope.planningCapacity(p.id).activeSteps,0)
 const step=spawnTask(legion,p.id,{role:'soldier',taskKey:'A',description:'recon',sourceIds:[graph.originId]}) as Step;store.claim(p.id,'execute',worker,step.id);assert.equal(scope.planningCapacity(p.id).activeSteps,1);assert.equal(scope.nodeCount(p.id,'step'),1)
 }finally{store.close()}
})

test('persistent Planner delivery is not processing; failure/reopen/handoff keep unprocessed events and the same TodoList',()=>{
 const root=mkdtempSync(path.join(os.tmpdir(),'planner-cursor-'));let store=new Store(root+'/db')
 try{const p=store.createProject({mode:'benchmark',title:'events',origin:'local',goal:'verify'}).project,g=store.createGraph(p.id,{taskKey:'A',title:'A',origin:'local',goal:'verify'}),scope=store.forGraph(p.id,g.id),legion=new LegionStore(store)
 spawnTask(legion,p.id,{role:'general',taskKey:'A',description:'plan',sourceIds:[g.originId]});const run=scope.claim(p.id,'plan',worker),payload=launchContext(scope,run.id) as any,through=payload.plannerRound.triggers.cursor
 store.completePlanning(run.id,through,'tentative round');store.finishRun(run.id,'failed','fixture transport');assert.equal(store.projectGraph(p.id,g.id).planner!.cursor.acknowledged,0)
 store.close();store=new Store(root+'/db');let planner=store.projectGraph(p.id,g.id).planner!;planner.retryAfter=0;store.savePlanner(planner)
 const retry=store.forGraph(p.id,g.id).claim(p.id,'plan',worker);assert.notEqual(retry.id,run.id,'failed round retries as a fresh Run');assert.equal(JSON.parse(String(store.db.prepare('SELECT data FROM audit_runs WHERE id=?').get(retry.id)!.data)).status,'running','fresh Run opens its own audit');const redelivery=store.plannerEvents(store.projectGraph(p.id,g.id).planner!);assert(redelivery.events.some(e=>e.id===through))
 assert.throws(()=>store.completePlanning(retry.id,through+100,'skip'),/Acknowledgement/);store.completePlanning(retry.id,redelivery.cursor,'confirmed');store.finishRun(retry.id,'succeeded');assert.equal(store.projectGraph(p.id,g.id).planner!.cursor.acknowledged,redelivery.cursor)
 assert.equal(store.plannerWakeAt(store.projectGraph(p.id,g.id).planner!),Infinity,'quiet Planner has no heartbeat model call')
 store.forGraph(p.id,g.id).addInput(p.id,'hint','new evidence direction');store.db.prepare("UPDATE events SET created_at=? WHERE type='hint.added'").run(new Date(Date.now()-1000).toISOString());const active=store.forGraph(p.id,g.id).claim(p.id,'plan',worker)
 new LegionStore(store).requestHandoff(active.id,'confirmed chain and next action','upgraded');store.finishRun(active.id,'cancelled');planner=store.projectGraph(p.id,g.id).planner!;assert.equal(planner.status,'pending');assert.equal(planner.cursor.acknowledged,redelivery.cursor);assert.equal(new LegionStore(store).planningTodos(p.id).list(g.id).length,1)
 }finally{store.close();rmSync(root,{recursive:true,force:true})}
})

test('domain Schemas validate action requirements and preserve role/config denial, including stale dispatch',async()=>{
 const {Type}=await import('typebox'),{Check}=await import('typebox/value');let enabled=true,calls=0
 const original=[{name:'resource_list',description:'list',parameters:Type.Object({kind:Type.Optional(Type.String())},{additionalProperties:false}),execute:async(_id:string,_args:unknown)=>++calls},{name:'resource_register',description:'register',parameters:Type.Object({kind:Type.String(),name:Type.String()},{additionalProperties:false}),execute:async(_id:string,_args:unknown)=>++calls}]
 const tools=domainTools(original,name=>name!=='resource_register'||enabled),tool=tools[0]
 assert.equal(tool.name,'resource_manage');await assert.rejects(async()=>tool.execute('id',{action:'register',kind:'file'}),/required: kind,name/);assert(Check(tool.parameters,{action:'register',kind:'file',name:'proof'}));assert(!Check(tool.parameters,{action:'nope'}));await tool.execute('id',{action:'list'});enabled=false;await assert.rejects(async()=>tool.execute('id',{action:'register',kind:'file',name:'proof'}),/disabled/);assert.equal(calls,1)
 const readonly=domainTools(original.slice(0,1))[0];assert.deepEqual((readonly.parameters as any).properties.action.enum,['list']);assert(!Object.keys(readonly.parameters.properties).includes('name'),'role aggregation cannot grant missing write action')
 const settings={resource_manage:{enabled:true,actions:{register:{enabled:false}}}};assert(!toolAllowed(settings,'resource_list','scout'));assert(toolAllowed(settings,'resource_list','soldier'));assert(!toolAllowed(settings,'resource_register','soldier'));assert(!domainAction('bash'));assert(Object.keys(TOOL_DOMAINS).length>10)
})

test('legacy per-tool settings migrate to domain action policy without enabling denied actions',()=>{
 const root=mkdtempSync(path.join(os.tmpdir(),'domain-settings-')),c=new Configuration(root);c.initialize()
 try{c.commit(c.read().revision,raw=>{raw.tool_settings={webshell_test:{enabled:true,roles:['soldier']},webshell_register:{enabled:false}}})
 const raw=c.read().raw;assert(!raw.tool_settings?.webshell_register);assert.equal(raw.tool_settings?.webshell_manage.actions?.register.enabled,false);assert(toolAllowed(raw.tool_settings,'webshell_test','soldier'));assert(!toolAllowed(raw.tool_settings,'webshell_test','scout'));assert(!toolAllowed(raw.tool_settings,'webshell_register','soldier'))
 c.commit(c.read().revision,()=>{});assert.deepEqual(c.read().raw.tool_settings,raw.tool_settings)
 }finally{rmSync(root,{recursive:true,force:true})}
})

test('legacy General Step migrates once into Graph actor without losing Session, STATE, Todos, evidence or delegation lineage',()=>{
 const root=mkdtempSync(path.join(os.tmpdir(),'planner-migration-'));let store=new Store(root+'/db')
 try{const p=store.createProject({mode:'benchmark',title:'legacy',origin:'local',goal:'verify'}).project,g=store.createGraph(p.id,{taskKey:'A',title:'A',origin:'local',goal:'verify'}),scope=store.forGraph(p.id,g.id)
 const legacy=scope.addStep(p.id,{role:'soldier',taskKey:'A',description:'legacy General',sourceIds:[g.originId]}),run=store.claim(p.id,'execute',worker,legacy.id);const child=scope.addStep(p.id,{role:'soldier',taskKey:'A',description:'delegate',sourceIds:[g.originId]}) as Step & {parentStepId?:string};child.parentStepId=legacy.id;store.saveNode(child);
 const fact=scope.addFact(p.id,'Retained observation',{runId:run.id});
 const finding=scope.addFinding(p.id,{title:'Retained finding',description:'Fixture record',factIds:[fact.id],runId:run.id});
 legacy.role='general';legacy.handoff='retain exact next action';store.saveNode(legacy);new LegionStore(store).planningTodos(p.id).replace(g.id,[{content:'multi-stage chain',status:'in_progress'}]);store.close()
 store=new Store(root+'/db');const planner=store.projectGraph(p.id,g.id).planner!
 const reopened = store.forGraph(p.id,g.id)
 const retained = reopened.node(p.id,fact.id,'fact')
 reopened.saveNode(retained)
 reopened.saveNode(reopened.node(p.id,finding.id,'finding'))
 const edges=projectFgs(reopened.graph(p.id)).edges
 assert(edges.some(edge => edge.target===fact.id && edge.relation==='derived' && edge.stepIds.includes(legacy.id)))
 assert(edges.some(edge => edge.source===finding.id && edge.relation==='pursues' && edge.stepIds.includes(legacy.id)))
 assert.equal(planner.handoff,'retain exact next action');assert.equal(store.run(run.id).id,run.id);assert.equal(store.run(run.id).activity,'plan');assert.equal(store.run(run.id).stepId,null);assert.equal(store.forGraph(p.id,g.id).nodeCount(p.id,'step'),1);assert.equal(store.node<Step>(p.id,child.id).plannerId,planner.id);assert.equal(store.readNode(p.id,legacy.id,'doc').description,'legacy General');assert.equal(store.planningCapacity(p.id,1,g.id).activeSteps,0)
 const todos=new LegionStore(store).planningTodos(p.id);todos.replace(g.id,todos.list(g.id));assert.equal(todos.list(g.id)[0].content,'multi-stage chain');store.close();store=new Store(root+'/db');assert.equal(store.projectGraph(p.id,g.id).planner!.legacyAssignments!.length,1)
 }finally{store.close();rmSync(root,{recursive:true,force:true})}
})

test('Trace index excludes Thinking/parameters, preserves totals/search/pages and expands literal original events',async()=>{
 const {readRunTrace}=await import('../src/run-trace.ts'),store=new Store(':memory:'),p=store.createProject({title:'audit',origin:'local',goal:'verify'}).project,s=store.addStep(p.id,{description:'collect',sourceIds:['origin']}),r=store.claim(p.id,'execute',worker,s.id)
 try{store.audit({id:r.id,project_id:p.id},[{kind:'thinking.message',content:'private reasoning '.repeat(1000)},{kind:'tool.started',call_id:'A',arguments:{payload:'large argument '.repeat(1000)}},{kind:'tool.completed',call_id:'A',content:'unique-chain-token proof'},{kind:'assistant.message',content:'next stage'}]);const first=readRunTrace(store,p.id,r.id,{limit:1});assert(!JSON.stringify(first).includes('private reasoning'));assert(!JSON.stringify(first).includes('large argument'));assert.equal(first.total,4);assert(first.hasMore)
 const search=readRunTrace(store,p.id,r.id,{query:'unique-chain-token'});assert.equal(search.matching,1);const exact=readRunTrace(store,p.id,r.id,{eventId:search.events![0].id});assert.equal(exact.event!.content,'unique-chain-token proof');const next=readRunTrace(store,p.id,r.id,{after:first.nextAfter!,limit:1});assert(next.events![0].id>first.events![0].id)
 }finally{store.close()}
})

test('Planner handoff waits for its own tool result and starts a fresh Session only after confirmed stop',()=>{
 const store=new Store(':memory:'),p=store.createProject({mode:'benchmark',title:'relay',origin:'local',goal:'verify'}).project,g=store.createGraph(p.id,{taskKey:'A',title:'A',origin:'local',goal:'verify'}),scope=store.forGraph(p.id,g.id),legion=new LegionStore(store)
 try{spawnTask(legion,p.id,{role:'general',taskKey:'A',description:'plan',sourceIds:[g.originId]});const run=scope.claim(p.id,'plan',worker);store.toolStarted(run.id,'relay',{name:'legion_handoff'});legion.queueHandoff(run.id,'retain full chain','upgraded');legion.settleHandoff(run.id);assert.equal(store.projectGraph(p.id,g.id).planner!.status,'running');store.toolEnded(run.id,'relay',{});legion.settleHandoff(run.id);assert.equal(store.projectGraph(p.id,g.id).planner!.status,'parked');store.finishRun(run.id,'cancelled');const next=scope.claim(p.id,'plan',{name:'upgraded',backend:'mock'});assert.notEqual(next.id,run.id);assert.equal(next.predecessorRunId,run.id);assert.equal(next.handoff,'retain full chain');assert.equal(scope.planningCapacity(p.id,1).activeSteps,0)
 }finally{store.close()}
})

test('native stale/nested domain calls cannot bypass per-action role policy',async()=>{
 const {serveEngine}=await import('../src/index.ts'),{load,mount}=await import(new URL('../../redx-dsh/lib/loader.js',import.meta.url).href),{mountToolSettings}=await import(new URL('../compat/console.mjs',import.meta.url).href)
 const root=mkdtempSync(path.join(os.tmpdir(),'domain-native-')),engine=await serveEngine({root,autoStart:false,port:0}),{Context}=await load('vendor/deepseek-harness/vendor/cordis/lib/index.js'),ctx=new Context()
 try{for(const module of ['vendor/deepseek-harness/packages/session/session-data-persisted/lib/index.js','vendor/deepseek-harness/packages/session/session-projection/lib/index.js','vendor/deepseek-harness/packages/subprocess/subprocess-local/lib/index.js','packages/redx-dsh/lib/core.js'])await mount(ctx,module)
 await mountToolSettings(ctx,engine);const p=engine.store.createProject({title:'policy',origin:'local',goal:'verify'}).project,step=engine.store.addStep(p.id,{description:'execute',sourceIds:['origin']}),run=engine.store.claim(p.id,'execute',worker,step.id),{buildSessionHeader,SessionId}=await load('vendor/deepseek-harness/packages/core/session/lib/index.js'),{createScope}=await load('vendor/deepseek-harness/packages/core/scope/lib/index.js'),carrier=ctx.plugin({inject:['tools','systemPrompt'],apply(){}});await carrier.await()
 const session=ctx.sessions.prepare(await ctx.sessionData.create(buildSessionHeader(SessionId(run.id),{cwd:root})),{mode:'create'});ctx.sessions.enter(session);ctx.sessions.announce(session)
 const agent:any={options:{},session},scope=createScope(carrier.ctx,agent);agent.ctx=scope.ctx
 let calls=0;const tool=domainTools([{name:'resource_list',description:'read',parameters:{type:'object',properties:{}},execute:async(_args:any,_execution:any)=>({ran:++calls})},{name:'resource_register',description:'write',parameters:{type:'object',properties:{name:{type:'string'}},required:['name']},execute:async(_args:any,_execution:any)=>({ran:++calls})}])[0]
 scope.ctx.tools.register({...tool,redx:true,output:{schema:{type:'object',additionalProperties:true},render:()=>[{type:'text',text:'ran'}]},execute:(args:any)=>tool.execute(args,{})})
 const {ToolStep}=await load('vendor/deepseek-harness/packages/core/tools/lib/pipeline.js'),stale=ToolStep.capture(ctx.tools,agent);engine.configuration.commit(engine.configuration.read().revision,raw=>{raw.tool_settings={resource_manage:{enabled:true,actions:{register:{enabled:true,roles:['general']}}}}})
 const {ToolExecutionPipeline}=await load('vendor/deepseek-harness/packages/core/tools/lib/pipeline.js'),pipeline=new ToolExecutionPipeline(ctx,{get(name:string,agent:any,toolStep:any){const tool=ctx.tools.get(name,agent);return tool&&(!toolStep||toolStep.declares(tool))?tool:undefined}}),blocked=await pipeline.prepare({name:'resource_manage',callId:'nested',rootCallId:'root',arguments:{action:'register',name:'fixture'},agent,toolStep:stale,parent:{},signal:new AbortController().signal})
 assert.equal(blocked.kind,'post-result');assert.equal(calls,0);await scope.dispose();await carrier.dispose()
 }finally{await ctx.fiber.dispose();await engine.close();rmSync(root,{recursive:true,force:true})}
})

test('Graph Planner debounce is anchored at the earliest unacknowledged event; later events do not push it back',()=>{
 const store=new Store(':memory:'),p=store.createProject({mode:'benchmark',title:'debounce',origin:'local',goal:'verify'}).project,g=store.createGraph(p.id,{taskKey:'A',title:'A',origin:'local',goal:'verify'}),scope=store.forGraph(p.id,g.id)
 try{spawnTask(new LegionStore(store),p.id,{role:'general',taskKey:'A',description:'plan',sourceIds:[g.originId]});const run=scope.claim(p.id,'plan',worker),changes=store.plannerEvents(store.projectGraph(p.id,g.id).planner!);store.completePlanning(run.id,changes.cursor,'wait for evidence');store.finishRun(run.id,'succeeded');const first=scope.addInput(p.id,'hint','first'),last=scope.addInput(p.id,'hint','latest')
 store.db.prepare('UPDATE events SET created_at=? WHERE node_id=?').run(new Date(Date.now()-2000).toISOString(),first.id);store.db.prepare('UPDATE events SET created_at=? WHERE node_id=?').run(new Date(Date.now()-100).toISOString(),last.id)
 assert(store.plannerWakeAt(store.projectGraph(p.id,g.id).planner!)<=Date.now())
 }finally{store.close()}
})

test('local Watchdog ignores healthy tool activity and emits one stall trigger per idle interval',async()=>{
 const store=new Store(':memory:'),p=store.createProject({mode:'benchmark',title:'watchdog',origin:'local',goal:'verify'}).project,g=store.createGraph(p.id,{taskKey:'A',title:'A',origin:'local',goal:'verify'}),scope=store.forGraph(p.id,g.id)
 spawnTask(new LegionStore(store),p.id,{role:'general',taskKey:'A',description:'plan',sourceIds:[g.originId]});scope.addStep(p.id,{description:'execute',sourceIds:[g.originId]})
 let rounds=0;const scheduler=new Scheduler(store,config,async ctx=>{if(ctx.run.activity==='plan'){rounds++;const changes=store.plannerEvents(store.projectGraph(p.id,g.id).planner!);store.completePlanning(ctx.run.id,changes.cursor,'Workers continue')}else await new Promise<void>(r=>ctx.signal.addEventListener('abort',()=>r(),{once:true}))})
 try{scheduler.start();await settle();const run=store.runsByStatus('running',p.id).find(r=>r.activity==='execute')!;run.startedAt=new Date(Date.now()-10*60_000).toISOString();store.saveRun(run);const metadata=JSON.parse(String(store.db.prepare('SELECT data FROM audit_runs WHERE id=?').get(run.id)!.data));store.audit(metadata,[{kind:'tool.completed',timestamp:new Date().toISOString(),call_id:'healthy',content:'ongoing tool activity'}]);scheduler.watchdog();await settle();assert.equal(rounds,1);assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM events WHERE type='planner.stalled'").get()!.n,0)
 store.db.prepare("UPDATE audit_events SET data=json_set(data,'$.timestamp',?) WHERE run_id=?").run(new Date(Date.now()-6*60_000).toISOString(),run.id);scheduler.watchdog();scheduler.watchdog();assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM events WHERE type='planner.stalled'").get()!.n,1)
 }finally{await scheduler.close();store.close()}
})

test('tool statistics fold immutable legacy names into domain/action without rewriting Audit',async()=>{
 const {toolStatistics}=await import('../src/tool-stats.ts'),store=new Store(':memory:'),p=store.createProject({title:'stats',origin:'local',goal:'verify'}).project,step=store.addStep(p.id,{description:'execute',sourceIds:['origin']}),run=store.claim(p.id,'execute',worker,step.id)
 try{const metadata=JSON.parse(String(store.db.prepare('SELECT data FROM audit_runs WHERE id=?').get(run.id)!.data));store.audit(metadata,[{kind:'tool.started',title:'http_batch',call_id:'legacy',arguments:{requests:[]}},{kind:'tool.completed',title:'http_batch',call_id:'legacy',content:'old'},{kind:'tool.started',title:'http_session',call_id:'current',arguments:{action:'batch',requests:[]}},{kind:'tool.completed',title:'http_session',call_id:'current',content:'new'}]);const stats=toolStatistics(store,new URL('http://fixture/?tool=http_session'),['http_session']);assert.equal(stats.stats.calls,2);assert.equal(stats.tools[0].name,'http_session');assert.equal(stats.actions[0].action,'batch');assert.equal(stats.actions[0].calls,2);assert(stats.history.some(h=>h.original_name==='http_batch'));assert(store.db.prepare("SELECT 1 FROM audit_events WHERE json_extract(data,'$.title')='http_batch'").get())
 }finally{store.close()}
})

test('a domain call missing a field is told only the chosen action contract; the original tool still validates values',async()=>{
 const {validateToolArguments}=await import('../src/tool-validation.ts')
 const update={type:'object',properties:{id:{type:'string'},evidenceIds:{type:'array',items:{type:'string'},minItems:1}},required:['id','evidenceIds'],additionalProperties:false}
 const [tool]=domainTools([
  {name:'legion_update_goal',description:'Update or accept goal',parameters:update,execute:(args:unknown)=>validateToolArguments('legion_update_goal',update,args)},
  {name:'legion_goal',description:'Create stage',parameters:{type:'object',properties:{description:{type:'string',minLength:1}},required:['description'],additionalProperties:false},execute:()=>{}}
 ])
 tool.execute({action:'update_goal',id:'goal',evidenceIds:['f1']})
 assert.throws(()=>tool.execute({action:'update_goal',id:'goal'}),error=>{assert.match(String(error),/legion_plan\.update_goal; required: id,evidenceIds/);assert(!String(error).includes('description'));return true})
 assert.throws(()=>tool.execute({action:'update_goal',id:'goal',evidenceIds:[42]}),/Invalid tool arguments for legion_update_goal/)
 assert(!('anyOf' in tool.parameters),'each contract reaches the model once, in the description')
 assert.match(tool.description,/update_goal\(id,evidenceIds\)/)
})

test('delivery and scheduler share one deliverable-event filter: audit bookkeeping is recorded but never delivered',()=>{
 const store=new Store(':memory:')
 try{
  const p=store.createProject({mode:'benchmark',title:'t',origin:'o',goal:'g',bootstrap:false}).project
  const g=store.createGraph(p.id,{taskKey:'t',title:'t',origin:'o',goal:'g'}),scoped=store.forGraph(p.id,g.id)
  const cur=store.graphDelta(p.id,0,100).cursor
  // run.fingerprint (and peers) are audit bookkeeping a patrol emits into its own Project; they must not
  // re-deliver as unprocessed work, or every Commander stays perpetually pending (regression guard).
  for(const type of ['run.fingerprint','run.completed','step.completed','task.started','task.completed']){
   store.event(p.id,type,null,{graphId:g.id,runId:'r'})
   const d=store.graphDelta(p.id,cur,100)
   assert.equal(d.events.length,0,type+' must not be delivered')
   assert.equal(d.hasMore,false,type+' must not advance hasMore')
  }
  assert.ok(Number(store.db.prepare('SELECT COUNT(*) AS n FROM events WHERE project_id=? AND type=?').get(p.id,'run.fingerprint')!.n)>=1,'audit event is recorded, only filtered from delivery')
  const before=store.graphDelta(p.id,cur,100).cursor
  scoped.addFact(p.id,'real change',{evidence:[{description:'e'}]})
  const after=store.graphDelta(p.id,cur,100)
  assert.ok(after.events.length>0&&after.cursor>before,'a real deliverable change advances the delivery cursor')
 }finally{store.close()}
})

test('read-only RedX tools declare isConcurrencySafe, domainTools forwards it by action, and verb/chat tools report field-level validation errors',async()=>{
 const {graphTools}=await import('../src/runner.ts'),{verbTools,resourceTools}=await import('../src/capability-verbs.ts'),{chatTools}=await import('../src/chat.ts'),{Operations}=await import('../src/operations.ts')
 const store=new Store(':memory:'),ops=new Operations(store,os.tmpdir())
 try{
  const p=store.createProject({mode:'benchmark',title:'concurrency',origin:'local',goal:'verify'}).project
  const g=store.createGraph(p.id,{taskKey:'A',title:'A',origin:'local',goal:'verify'}),scoped=store.forGraph(p.id,g.id)
  const step=scoped.addStep(p.id,{role:'soldier',taskKey:'A',description:'work',sourceIds:[g.originId]}),run=scoped.claim(p.id,'execute',worker,step.id)
  const ctx={store,run,worker:{...worker,roles:['soldier' as const]},config,signal:new AbortController().signal},runtime={operations:ops}
  const {knowledgeTools}=await import('../src/knowledge.ts')
  const all=[...graphTools(ctx,()=>{}),...knowledgeTools('',ctx),...resourceTools(ctx,runtime),...verbTools(ctx,runtime)]
  const domains=domainTools(all)
  const find=(name:string)=>domains.find(t=>t.name===name)!
  assert.equal(find('fgs_query').isConcurrencySafe?.({action:'overview'}),true)
  assert.equal(find('fgs_query').isConcurrencySafe?.({action:'changes'}),true)
  assert.equal(find('fgs_publish').isConcurrencySafe?.({action:'fact',title:'t',description:'d',evidence:[{description:'e'}]}),false)
  assert.equal(find('knowledge_query').isConcurrencySafe?.({action:'search',query:'nginx'}),true)
  assert.equal(find('resource_manage').isConcurrencySafe?.({action:'list'}),true)
  assert.equal(find('resource_manage').isConcurrencySafe?.({action:'get',resource_id:'r1'}),true)
  assert.equal(find('resource_manage').isConcurrencySafe?.({action:'register',kind:'file',name:'n'}),false)
  assert.equal(find('pivot_manage').isConcurrencySafe?.({action:'paths',target:'10.0.0.1'}),true)
  assert.equal(find('pivot_manage').isConcurrencySafe?.({action:'close',via:'p1'}),false)
  assert.equal(find('legion_messages').isConcurrencySafe?.({action:'read'}),false)
  assert.equal(find('evidence_query').isConcurrencySafe?.({action:'run',id:'ev-'+'0'.repeat(64)}),true)
  assert.equal(find('evidence_query').isConcurrencySafe?.({action:'project',artifact_id:'artifact-'+'0'.repeat(64)}),true)
  assert.equal(find('evidence_query').isConcurrencySafe?.({action:'execution'}),true)
  const chats=chatTools(store)
  assert.equal(chats.find(t=>t.name==='projects')!.isConcurrencySafe?.({}),true)
  assert.equal(chats.find(t=>t.name==='project_query')!.isConcurrencySafe?.({projectId:p.id,kind:'graphs'}),true)
  assert.equal(chats.find(t=>t.name==='project_hint')!.isConcurrencySafe,undefined)
  assert.equal(chats.find(t=>t.name==='commander_message')!.isConcurrencySafe,undefined)
  // Field-level validation errors on verb/resource and chat tools.
  await assert.rejects(resourceTools(ctx,runtime).find(t=>t.name==='resource_get')!.execute('c',{resource_id:''}),error=>{assert.match(String(error),/resource_get.*required: resource_id.*allowed: resource_id.*"path":"\/resource_id"/);return true})
  await assert.rejects(chats.find(t=>t.name==='project_query')!.execute('c',{projectId:p.id,kind:'invalid' as any}),error=>{assert.match(String(error),/project_query.*required: projectId,kind.*allowed:.*"path":"\/kind"/);return true})
 }finally{store.close()}
})

test('evidence_query aggregates run/project/legion reads, PlanGuard allows project reads, single-action domains omit tail signature, and livePlan localizes graph revision',async()=>{
 const {graphTools,livePlan}=await import('../src/runner.ts'),{legionTools}=await import('../src/legion-tools.ts'),{ProjectEvidence}=await import('../src/project-evidence.ts'),{createPlanGuard}=await import('../src/plan-guard.ts')
 const {createHash}=await import('node:crypto'),{mkdirSync,writeFileSync}=await import('node:fs')
 const root=mkdtempSync(path.join(os.tmpdir(),'redx-batch2-opt-')),store=new Store(path.join(root,'engine.db'))
 try{
  const p=store.createProject({mode:'benchmark',title:'batch2',origin:'local',goal:'verify'}).project
  const gA=store.createGraph(p.id,{taskKey:'A',title:'A',origin:'local',goal:'verify'}),gB=store.createGraph(p.id,{taskKey:'B',title:'B',origin:'local',goal:'verify'})
  const scopedA=store.forGraph(p.id,gA.id),scopedB=store.forGraph(p.id,gB.id)
  const stepA1=scopedA.addStep(p.id,{role:'soldier',taskKey:'A',description:'step A1',sourceIds:[gA.originId]})
  const stepA2=scopedA.addStep(p.id,{role:'soldier',taskKey:'A',description:'step A2',sourceIds:[gA.originId]})
  const runA=scopedA.claim(p.id,'execute',worker,stepA1.id)
  const ws=path.join(root,p.id);mkdirSync(path.join(ws,'.redx-output','evidence',runA.id),{recursive:true})
  const evBytes=Buffer.from('run-evidence-payload\nline-2\n'),evId='ev-'+createHash('sha256').update(evBytes).digest('hex')
  writeFileSync(path.join(ws,'.redx-output','evidence',runA.id,`${evId}.json`),evBytes)
  const artifact=new ProjectEvidence(scopedA,root).publish(p.id,Buffer.from('project-evidence-payload'),{description:'proof',runId:runA.id})

  const tools=domainTools(graphTools({store:scopedA,run:runA,worker:{...worker,roles:['soldier']},config:{...config,workspaceRoot:root},signal:new AbortController().signal},()=>{}))
  const eq=tools.find(t=>t.name==='evidence_query')!
  assert.ok(eq,'evidence_query domain exposed')
  assert.equal(tools.some(t=>['evidence_read','project_evidence_read','read_execution'].includes(t.name)),false)
  assert.deepEqual((eq.parameters as any).properties.action.enum,['run','project','execution'])
  assert.match(eq.description,/^run\(/)
  assert.match(eq.description,/\nproject\(/)

  const runRead=await eq.execute('ev1',{action:'run',id:evId}) as any
  assert.match(runRead.content[0].text,/run-evidence-payload/)
  const projRead=await eq.execute('ev2',{action:'project',artifact_id:artifact.id}) as any
  assert.equal(projRead.details.content,'project-evidence-payload')

  // Single-action domain (Standard Commander evidence_query=legion only) omits redundant tail signature.
  const std=store.createProject({mode:'standard',title:'std',origin:'local',goal:'verify'}).project
  new LegionStore(store,std.id).claimCommand()
  const cmdDomains=domainTools(legionTools(store,'commander',std.id,null,()=>{},{...config,workspaceRoot:root}))
  const state=cmdDomains.find(t=>t.name==='legion_state')!
  assert.equal(state.isConcurrencySafe?.({}),true)
  assert.equal(state.isConcurrencySafe?.({summary:'save state'}),false)
  const cmdEq=cmdDomains.find(t=>t.name==='evidence_query')!
  assert.deepEqual((cmdEq.parameters as any).properties.action.enum,['legion'])
  assert.doesNotMatch(cmdEq.description,/\nlegion\(/)

  // PlanGuard allows evidence_query(action=project) after planVersion advances, while blocking mutating tools.
  const guard=createPlanGuard(scopedA,runA.id)
  const curStep=scopedA.node<Step>(p.id,stepA1.id,'step')
  scopedA.updateStep(p.id,stepA1.id,{description:'amended step A1',expectedVersion:curStep.version,mode:'amend'})
  assert.equal(guard.check({name:'evidence_query',rootCallId:'r1',arguments:{action:'project',artifact_id:artifact.id}}),undefined)
  assert.equal(guard.check({name:'evidence_query',rootCallId:'r1',arguments:{action:'run',id:evId}}),undefined)
  assert.match(guard.check({name:'bash',rootCallId:'r1'})!,/Plan changed/)

  // livePlan: sibling status transitions & foreign-graph mutations do not churn the snapshot.
  const snap1=livePlan(store,runA.id)
  const parsed1=JSON.parse(snap1.split('：')[1]!)
  assert.deepEqual(parsed1.parallelSteps,[{id:stepA2.id,scope:'step A2'}])
  assert.equal('status' in parsed1.parallelSteps[0],false)
  scopedB.addFact(p.id,'unrelated graph B fact')
  assert.equal(livePlan(store,runA.id),snap1,'foreign graph event keeps cache hit')
  scopedA.claim(p.id,'execute',worker,stepA2.id) // pending -> running
  assert.equal(livePlan(store,runA.id),snap1,'sibling status transition does not churn livePlan text')
 }finally{store.close();rmSync(root,{recursive:true,force:true})}
})
