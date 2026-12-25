import test from 'node:test'
import assert from 'node:assert/strict'
import {Store} from '../src/store.ts'
import {graphTools,launchContext,livePlan} from '../src/runner.ts'
import {eventViews,nodeView} from '../src/graph-content.ts'
import {verbTools} from '../src/capability-verbs.ts'
import type {EngineConfig,Fact} from '../src/types.ts'

test('executors keep dependencies, references and messaging, not roster, experience or scheduling capacity',async()=>{
 const store=new Store(':memory:'),worker={name:'fixture',backend:'mock' as const,provider:'mock',model:'mock',enabled:true,maxRunning:4,priority:0},config={workspaceRoot:'/tmp/role-context-fixture',maxSteps:4} as EngineConfig
 try{for(const mode of ['standard','benchmark'] as const){
 const p=store.createProject({mode,title:'fixture',origin:'scope constraint',goal:'goal constraint',bootstrap:false}).project
 const g=mode==='benchmark'?store.createGraph(p.id,{taskKey:'task',title:'task',origin:'task scope',goal:'task goal'}):store.projectGraphs(p.id)[0],s=store.forGraph(p.id,g.id)
 if(mode==='benchmark')store.addPlanner(p.id,g.id,{description:'general',sourceIds:[g.originId]})
 const fact=s.addFact(p.id,'important dependency',{evidence:[{description:'retained source'}]})
 const step=s.addStep(p.id,{role:mode==='benchmark'?'soldier':'worker',taskKey:'task',description:'execute constraint',sourceIds:[g.originId,fact.id],goalId:g.goalId})
 s.addInput(p.id,'hint','generic hint');s.addInput(p.id,'hint','step hint','user',step.id)
 const run=store.claim(p.id,'execute',worker,step.id),ctx={store:s,run,worker,config,signal:new AbortController().signal},tools=graphTools(ctx,()=>{}),names=tools.map(t=>t.name)
 for(const n of ['legion_roster','legion_experience_search','legion_experience_capture','TodoWrite','legion_step','legion_state'])assert(!names.includes(n),n)
 for(const n of ['submit_fact','project_evidence_read','evidence_read','legion_message','legion_inbox','legion_wait'])assert(names.includes(n),n)
 assert.equal(names.includes('submit_finding'),mode==='standard')
 const launch=launchContext(store,run.id);assert(!('planningCapacity' in launch));assert(!('step' in launch));assert.equal((launch.dependencies?.[0] as {id?:string}).id,fact.id);assert.equal(launch.hints?.items[0].content,'step hint');assert(livePlan(store,run.id).includes('execute constraint'))
 const result=await tools.find(t=>t.name==='read_graph')!.execute('read',{id:fact.id});assert(!JSON.stringify(result).includes('planningCapacity'))
 const verbs=verbTools(ctx,{operations:{} as any});assert(!verbs.some(t=>['remote_file_touch','remote_file_list','remote_file_mkdir','remote_file_stat','remote_file_hash','remote_file_move','remote_file_delete'].includes(t.name)));assert(verbs.some(t=>t.name==='remote_file_read'));assert(verbs.some(t=>t.name==='remote_file_write'))
 }}finally{store.close()}
})

test('Planner wake keeps active frontier and changed nodes instead of repeating initial historical overview',async()=>{
 const store=new Store(':memory:'),worker={name:'fixture',backend:'mock' as const,provider:'mock',model:'mock',enabled:true,maxRunning:4,priority:0}
 try{
 const p=store.createProject({mode:'benchmark',title:'fixture',origin:'scope',goal:'goal',bootstrap:false}).project,g=store.createGraph(p.id,{taskKey:'task',title:'task',origin:'scope',goal:'goal'}),s=store.forGraph(p.id,g.id)
 store.addPlanner(p.id,g.id,{description:'plan',sourceIds:[g.originId]});const run=s.claim(p.id,'plan',worker),first=launchContext(store,run.id) as any
 assert(first.plannerRound.overview);store.completePlanning(run.id,first.plannerRound.triggers.cursor,'confirmed state');store.finishRun(run.id,'succeeded')
 const fact=s.addFact(p.id,'new verified result',{evidence:[{description:'reference'}]});s.addFinding(p.id,{title:'verified finding',description:'proof',factIds:[fact.id]});store.db.prepare("UPDATE events SET created_at='2000-01-01T00:00:00Z' WHERE project_id=?").run(p.id);const next=s.claim(p.id,'plan',worker),wake=launchContext(store,next.id,null,true) as any
 assert(!wake.plannerRound.overview);assert(wake.plannerRound.frontier.changedNodes.some((n:any)=>n.id===fact.id));assert(wake.plannerRound.frontier.goals.length);assert.equal(wake.plannerRound.state,'confirmed state')
 }finally{store.close()}
})

test('read_graph scopes an executor to its SubGoal subtree (steps/facts), keeping project-level nodes, and honours an explicit goalId',async()=>{
 const store=new Store(':memory:'),worker={name:'fixture',backend:'mock' as const,provider:'mock',model:'mock',enabled:true,maxRunning:4,priority:0},config={workspaceRoot:'/tmp/subgoal-slice',maxSteps:4} as EngineConfig
 try{
 const p=store.createProject({mode:'benchmark',title:'fixture',origin:'scope',goal:'root goal',bootstrap:false}).project
 const g=store.createGraph(p.id,{taskKey:'task',title:'task',origin:'task scope',goal:'task goal'}),s=store.forGraph(p.id,g.id)
 store.addPlanner(p.id,g.id,{description:'general',sourceIds:[g.originId]})
 const goalA=s.addGoal(p.id,'subgoal A',g.goalId),goalB=s.addGoal(p.id,'subgoal B',g.goalId)
 const stepA=s.addStep(p.id,{role:'soldier',taskKey:'task',description:'work on A',sourceIds:[g.originId],goalId:goalA.id})
 const stepB=s.addStep(p.id,{role:'soldier',taskKey:'task',description:'work on B',sourceIds:[g.originId],goalId:goalB.id})
 s.addFact(p.id,'evidence under A',{stepId:stepA.id,evidence:[{description:'A src'}]})
 s.addFact(p.id,'evidence under B',{stepId:stepB.id,evidence:[{description:'B src'}]})
 s.addFact(p.id,'project-level seed',{evidence:[{description:'seed src'}]})
 // store-level slice: steps by goalId, facts by producing step's goal; producer-less nodes (graph origin 'task scope', seed) stay visible
 const factTitles=(goalId?:string)=>s.nodes<Fact>(p.id,['fact'],{goalScope:goalId?s.goalPath(p.id,goalId):undefined}).map(f=>f.title)
 assert.deepEqual(factTitles(goalA.id).sort(),['evidence under A','project-level seed','task scope'])
 assert.deepEqual(factTitles(goalB.id).sort(),['evidence under B','project-level seed','task scope'])
 assert.equal(factTitles().length,4)
 assert.equal(s.nodeCount(p.id,'fact',false,[],s.goalPath(p.id,goalA.id)),3);assert.equal(s.nodeCount(p.id,'fact',false,[]),4)
 assert.deepEqual(s.nodes(p.id,['step'],{goalScope:s.goalPath(p.id,goalA.id)}).map(n=>n.id),[stepA.id])
 // runner-level: a Soldier executing stepA reads only its SubGoal by default (page JSON rides in content[0].text)
 const run=store.claim(p.id,'execute',worker,stepA.id),tools=graphTools({store:s,run,worker,config,signal:new AbortController().signal},()=>{})
 const read=tools.find(t=>t.name==='read_graph')!,page=(r:any)=>JSON.parse(r.content[0].text)
 const scoped=page(await read.execute('read',{})),scopedFacts=scoped.facts.map((f:any)=>f.title)
 assert(scopedFacts.includes('evidence under A')&&scopedFacts.includes('project-level seed')&&!scopedFacts.includes('evidence under B'),'default scope = own SubGoal + project-level')
 assert(scoped.steps.some((n:any)=>n.id===stepA.id)&&!scoped.steps.some((n:any)=>n.id===stepB.id),'steps scoped to own SubGoal')
 // explicit goalId reaches a sibling SubGoal instead
 const toB=page(await read.execute('read',{goalId:goalB.id})).facts.map((f:any)=>f.title)
 assert(toB.includes('evidence under B')&&!toB.includes('evidence under A'),'explicit goalId overrides the default scope')
 }finally{store.close()}
})

test('read_graph path slice keeps root/ancestor recon facts visible to SubGoals while isolating siblings; root-level Soldiers read full graph',async()=>{
 const store=new Store(':memory:'),worker={name:'fixture',backend:'mock' as const,provider:'mock',model:'mock',enabled:true,maxRunning:4,priority:0},config={workspaceRoot:'/tmp/path-slice',maxSteps:4} as EngineConfig
 try{
 const p=store.createProject({mode:'benchmark',title:'fixture',origin:'scope',goal:'root goal',bootstrap:false}).project
 const g=store.createGraph(p.id,{taskKey:'task',title:'task',origin:'task scope',goal:'task goal'}),s=store.forGraph(p.id,g.id)
 // Single-flag pre-escalation Soldier explores on rootGoal
 const soloStep=s.addStep(p.id,{role:'soldier',taskKey:'task',description:'solo recon',sourceIds:[g.originId],goalId:g.goalId})
 s.addFact(p.id,'pre-escalation recon',{stepId:soloStep.id,evidence:[{description:'solo recon'}]})
 // Second-angle Soldier ("加人") on rootGoal reads full graph
 const peerStep=s.addStep(p.id,{role:'soldier',taskKey:'task',description:'second angle',sourceIds:[g.originId],goalId:g.goalId})
 // Escalate to General, split SubGoals A (with nested A1) and B
 store.addPlanner(p.id,g.id,{description:'general',sourceIds:[g.originId]})
 const goalA=s.addGoal(p.id,'subgoal A',g.goalId),goalA1=s.addGoal(p.id,'subgoal A1',goalA.id),goalB=s.addGoal(p.id,'subgoal B',g.goalId)
 const stepA=s.addStep(p.id,{role:'soldier',taskKey:'task',description:'work A',sourceIds:[g.originId],goalId:goalA.id})
 const stepA1=s.addStep(p.id,{role:'soldier',taskKey:'task',description:'work A1',sourceIds:[g.originId],goalId:goalA1.id})
 const stepB=s.addStep(p.id,{role:'soldier',taskKey:'task',description:'work B',sourceIds:[g.originId],goalId:goalB.id})
 s.addFact(p.id,'fact under A',{stepId:stepA.id,evidence:[{description:'A'}]})
 s.addFact(p.id,'fact under A1',{stepId:stepA1.id,evidence:[{description:'A1'}]})
 s.addFact(p.id,'fact under B',{stepId:stepB.id,evidence:[{description:'B'}]})
 const readTitles=async(stepId?:string)=>{
   const run=stepId?store.claim(p.id,'execute',worker,stepId):s.claim(p.id,'plan',worker)
   const tools=graphTools({store:s,run,worker,config,signal:new AbortController().signal},()=>{})
   const titles=JSON.parse((await tools.find(t=>t.name==='read_graph')!.execute('r',{}) as any).content[0].text).facts.map((f:any)=>f.title)
   store.finishRun(run.id,'cancelled')
   return titles as string[]
 }
 // Root-level added Soldier and General both read full graph
 for(const titles of [await readTitles(peerStep.id), await readTitles()]){
   for(const expected of ['pre-escalation recon','fact under A','fact under A1','fact under B'])assert(titles.includes(expected),expected)
 }
 // SubGoal A sees root recon + A + descendant A1, NOT sibling B
 const titlesA=await readTitles(stepA.id)
 assert(titlesA.includes('pre-escalation recon')&&titlesA.includes('fact under A')&&titlesA.includes('fact under A1')&&!titlesA.includes('fact under B'))
 // Nested SubGoal A1 sees root recon + parent A + A1, NOT sibling B
 const titlesA1=await readTitles(stepA1.id)
 assert(titlesA1.includes('pre-escalation recon')&&titlesA1.includes('fact under A')&&titlesA1.includes('fact under A1')&&!titlesA1.includes('fact under B'))
 // SubGoal B sees root recon + B, NOT sibling A / A1
 const titlesB=await readTitles(stepB.id)
 assert(titlesB.includes('pre-escalation recon')&&titlesB.includes('fact under B')&&!titlesB.includes('fact under A')&&!titlesB.includes('fact under A1'))
 }finally{store.close()}
})

test('sibling SubGoal Facts reach an executor only through dependsOn, never through the graph delta or live plan',async()=>{
 const store=new Store(':memory:'),worker={name:'fixture',backend:'mock' as const,provider:'mock',model:'mock',enabled:true,maxRunning:4,priority:0},config={workspaceRoot:'/tmp/path-leaks',maxSteps:4} as EngineConfig
 try{
 const p=store.createProject({mode:'benchmark',title:'fixture',origin:'scope',goal:'root goal',bootstrap:false}).project
 const g=store.createGraph(p.id,{taskKey:'task',title:'task',origin:'task scope',goal:'task goal'}),s=store.forGraph(p.id,g.id)
 store.addPlanner(p.id,g.id,{description:'general',sourceIds:[g.originId]})
 const goalA=s.addGoal(p.id,'subgoal A',g.goalId),goalB=s.addGoal(p.id,'subgoal B',g.goalId)
 const add=(description:string,goalId:string,dependsOn?:string[])=>s.addStep(p.id,{role:'soldier',taskKey:'task',description,sourceIds:[g.originId],goalId,dependsOn})
 const prerequisite=add('B recon',goalB.id),done=store.claim(p.id,'execute',worker,prerequisite.id)
 const needed=s.addFact(p.id,'prerequisite from B',{runId:done.id,evidence:[{description:'B'}]}),refuted=s.addFact(p.id,'refuted from B',{runId:done.id,evidence:[{description:'B'}]})
 store.finishRun(done.id,'succeeded');s.supersedeFact(p.id,refuted.id,{reason:'wrong'})
 const run=store.claim(p.id,'execute',worker,add('work A',goalA.id,[prerequisite.id]).id),other=store.claim(p.id,'execute',worker,add('work B',goalB.id).id)
 assert.deepEqual((launchContext(store,run.id) as any).dependencies.map((f:any)=>f.id),[needed.id])
 const sibling=s.addFact(p.id,'sibling discovery',{runId:other.id,evidence:[{description:'B'}]}),own=s.addFact(p.id,'own discovery',{runId:run.id,evidence:[{description:'A'}]})
 const page=async(tool:string)=>JSON.parse((await graphTools({store:s,run,worker,config,signal:new AbortController().signal},()=>{}).find(t=>t.name===tool)!.execute('r',{}) as any).content[0].text)
 assert.deepEqual((await page('read_graph')).goals.map((n:any)=>n.id),[g.goalId,goalA.id])
 const latest=Number(store.db.prepare('SELECT MAX(id) AS id FROM events WHERE project_id=?').get(p.id)!.id),delta=await page('read_graph_delta')
 assert(delta.nodes.some((n:any)=>n.id===own.id));assert(!JSON.stringify(delta).includes(sibling.id));assert.equal(delta.cursor,latest,'hidden events still advance the cursor')
 assert(!livePlan(store,run.id).includes('sibling discovery'));assert(s.graphDelta(p.id,run.deliveredGraphCursor).nodes.some(n=>n.id===sibling.id),'unscoped readers keep the whole graph')
 }finally{store.close()}
})

test('read_graph leaves a graph planner unscoped: whole-graph Fact index across SubGoals',async()=>{
 const store=new Store(':memory:'),worker={name:'fixture',backend:'mock' as const,provider:'mock',model:'mock',enabled:true,maxRunning:4,priority:0},config={workspaceRoot:'/tmp/subgoal-slice-planner',maxSteps:4} as EngineConfig
 try{
 const p=store.createProject({mode:'benchmark',title:'fixture',origin:'scope',goal:'root goal',bootstrap:false}).project
 const g=store.createGraph(p.id,{taskKey:'task',title:'task',origin:'task scope',goal:'task goal'}),s=store.forGraph(p.id,g.id)
 store.addPlanner(p.id,g.id,{description:'general',sourceIds:[g.originId]})
 const goalA=s.addGoal(p.id,'subgoal A',g.goalId),goalB=s.addGoal(p.id,'subgoal B',g.goalId)
 const stepA=s.addStep(p.id,{role:'soldier',taskKey:'task',description:'work on A',sourceIds:[g.originId],goalId:goalA.id})
 const stepB=s.addStep(p.id,{role:'soldier',taskKey:'task',description:'work on B',sourceIds:[g.originId],goalId:goalB.id})
 s.addFact(p.id,'evidence under A',{stepId:stepA.id,evidence:[{description:'A src'}]})
 s.addFact(p.id,'evidence under B',{stepId:stepB.id,evidence:[{description:'B src'}]})
 const run=s.claim(p.id,'plan',worker),tools=graphTools({store:s,run,worker,config,signal:new AbortController().signal},()=>{})
 const whole=JSON.parse((await tools.find(t=>t.name==='read_graph')!.execute('read',{}) as any).content[0].text).facts.map((f:any)=>f.title)
 assert(whole.includes('evidence under A')&&whole.includes('evidence under B'),'planner sees facts from every SubGoal')
 }finally{store.close()}
})

test('read_surface and mark_surface are shared by Planner and Soldier; surface nodes never bloat read_graph',async()=>{
 const store=new Store(':memory:'),worker={name:'fixture',backend:'mock' as const,provider:'mock',model:'mock',enabled:true,maxRunning:4,priority:0},config={workspaceRoot:'/tmp/surface-read-test',maxSteps:4} as EngineConfig
 try{
 const p=store.createProject({mode:'benchmark',title:'fixture',origin:'scope',goal:'root goal',bootstrap:false}).project
 const g=store.createGraph(p.id,{taskKey:'task',title:'task',origin:'task scope',goal:'task goal'}),s=store.forGraph(p.id,g.id)
 store.addPlanner(p.id,g.id,{description:'general',sourceIds:[g.originId]})
 const goalA=s.addGoal(p.id,'subgoal A',g.goalId)
 const stepA=s.addStep(p.id,{role:'soldier',taskKey:'task',description:'work on A',sourceIds:[g.originId],goalId:goalA.id})
 s.addFact(p.id,'real finding evidence',{stepId:stepA.id,evidence:[{description:'A src'}]})

 const planRun=s.claim(p.id,'plan',worker),planTools=graphTools({store:s,run:planRun,worker,config,signal:new AbortController().signal},()=>{})
 const solRun=store.claim(p.id,'execute',worker,stepA.id),solTools=graphTools({store:s,run:solRun,worker,config,signal:new AbortController().signal},()=>{})
 assert(planTools.some(t=>t.name==='read_surface')&&planTools.some(t=>t.name==='mark_surface'),'planner gets read_surface and mark_surface')
 assert(solTools.some(t=>t.name==='read_surface')&&solTools.some(t=>t.name==='mark_surface'),'soldier gets read_surface and mark_surface')
 assert(!planTools.some(t=>t.name==='read_frontier')&&!solTools.some(t=>t.name==='read_frontier'),'read_frontier is removed')
 const planBefore=JSON.parse((await planTools.find(t=>t.name==='read_graph')!.execute('before',{}) as any).content[0].text)
 const solBefore=JSON.parse((await solTools.find(t=>t.name==='read_graph')!.execute('before',{}) as any).content[0].text)

 // Record 120 surface nodes via mark_surface — zero FGS Facts added
 const items=Array.from({length:120},(_,i)=>({handle:`ip:10.0.${Math.floor(i/256)}.${i%256}`}))
 await solTools.find(t=>t.name==='mark_surface')!.execute('mark',{items})
 await solTools.find(t=>t.name==='mark_surface')!.execute('markDone',{items:[{handle:'ip:10.0.0.1',status:'done'}]})
 s.addFact(p.id,'tested 10.0.0.1',{stepId:stepA.id,evidence:[{description:'probe'}]})

 const planAfter=JSON.parse((await planTools.find(t=>t.name==='read_graph')!.execute('after',{}) as any).content[0].text)
 const solAfter=JSON.parse((await solTools.find(t=>t.name==='read_graph')!.execute('after',{}) as any).content[0].text)
 assert.equal(planAfter.facts.length,planBefore.facts.length+1)
 assert.equal(solAfter.facts.length,solBefore.facts.length+1)

 const readSurface=planTools.find(t=>t.name==='read_surface')!
 const full=await readSurface.execute('all',{}) as any
 assert.equal(full.details.nodes.length,120)
 assert.match(full.content[0].text,/- ip:10\.0\.0\.1 \[done\]/)
 const filtered=(await readSurface.execute('done',{status:['done']}) as any).details
 assert.deepEqual(filtered.nodes.map((n:any)=>n.handle),['ip:10.0.0.1'])
 }finally{store.close()}
})

test('model views carry no storage fields, empty fields or a round\'s own lifecycle events, and group repeated events',()=>{
 const event=(type:string,nodeId:string|null,payload:unknown={graphId:'g',evidenceSeq:1},message?:string)=>({type,nodeId,payload,...(message?{message}:{})})
 assert.deepEqual(eventViews([event('planner.started',null,{runId:'r'}),event('fact.added','f1'),event('fact.added','f2'),event('execute.failed','i1',{runId:'r1'}),event('fact.added','f3'),event('legion.message',null,{messageId:'m1'},JSON.stringify({id:'m1',sender:'commander',receiver:'r',type:'MESSAGE',content:'try SSRF',status:'pending'}))]),[
  {type:'fact.added',nodeIds:['f1','f2']},{type:'execute.failed',nodeIds:['i1'],payload:{runId:'r1'}},{type:'fact.added',nodeIds:['f3']},{type:'legion.message',message:{id:'m1',sender:'commander',type:'MESSAGE',content:'try SSRF'}}])
 assert.deepEqual(nodeView({kind:'fact',id:'f1',title:'t',version:3,projectId:'p',graphId:'g',creator:'w',createdAt:'x',stepId:null,hasDoc:false,evidence:[]}),{kind:'fact',id:'f1',title:'t'})
 assert.equal(nodeView({kind:'finding',id:'v1',version:3}).version,3,'saving a report requires the Finding version')
})

test('a General receives the mission it was assigned with',()=>{
 const store=new Store(':memory:'),worker={name:'fixture',backend:'mock' as const,provider:'mock',model:'mock',enabled:true,maxRunning:4,priority:0}
 try{
 const p=store.createProject({mode:'benchmark',title:'fixture',origin:'scope',goal:'goal'}).project,g=store.createGraph(p.id,{taskKey:'task',title:'task',origin:'scope',goal:'goal'}),s=store.forGraph(p.id,g.id)
 store.addPlanner(p.id,g.id,{description:'改走反序列化；SQL 注入已排除',sourceIds:[g.originId]})
 assert.equal(launchContext(store,s.claim(p.id,'plan',worker).id).mission,'改走反序列化；SQL 注入已排除')
 }finally{store.close()}
})
