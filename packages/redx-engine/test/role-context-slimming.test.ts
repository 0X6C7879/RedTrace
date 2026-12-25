import test from 'node:test'
import assert from 'node:assert/strict'
import {Store} from '../src/store.ts'
import {graphTools,launchContext,livePlan} from '../src/runner.ts'
import {verbTools} from '../src/capability-verbs.ts'
import type {EngineConfig,Fact} from '../src/types.ts'

test('executors keep dependencies, references and messaging, not roster, experience or scheduling capacity',async()=>{
 const store=new Store(':memory:'),worker={name:'fixture',backend:'mock' as const,provider:'mock',model:'mock',enabled:true,maxRunning:4,priority:0},config={workspaceRoot:'/tmp/role-context-fixture',maxSteps:4} as EngineConfig
 try{for(const mode of ['standard','benchmark'] as const){
 const p=store.createProject({mode,title:'fixture',origin:'scope constraint',goal:'goal constraint',bootstrap:false}).project
 const g=mode==='benchmark'?store.createGraph(p.id,{taskKey:'task',title:'task',origin:'task scope',goal:'task goal'}):store.projectGraphs(p.id)[0],s=store.forGraph(p.id,g.id)
 if(mode==='benchmark')store.addPlanner(p.id,g.id,{description:'general',sourceIds:[g.originId]})
 const fact=s.addFact(p.id,'important dependency',{evidence:[{description:'retained source'}]})
 const step=s.addStep(p.id,{role:mode==='benchmark'?'soldier':'worker',taskKey:'task',description:'execute constraint',sourceIds:[g.originId,fact.id],goalId:g.goalId,...(mode==='benchmark'?{specialist:{name:'specialist',responsibilities:'proof',capabilities:['shell'],scope:'local'}}:{})})
 s.addInput(p.id,'hint','generic hint');s.addInput(p.id,'hint','step hint','user',step.id)
 const run=store.claim(p.id,'execute',worker,step.id),ctx={store:s,run,worker,config,signal:new AbortController().signal},tools=graphTools(ctx,()=>{}),names=tools.map(t=>t.name)
 for(const n of ['legion_roster','legion_experience_search','legion_experience_capture','TodoWrite','legion_step'])assert(!names.includes(n),n)
 for(const n of ['submit_fact','project_evidence_read','evidence_read','legion_message','legion_inbox','legion_state','legion_wait'])assert(names.includes(n),n)
 assert.equal(names.includes('submit_finding'),mode==='standard')
 const launch=launchContext(store,run.id);assert(!('planningCapacity' in launch));assert(!('step' in launch));assert.equal(launch.dependencies?.[0].id,fact.id);assert.equal(launch.hints?.items[0].content,'step hint');assert(livePlan(store,run.id).includes('execute constraint'))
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
 const specialist={name:'specialist',responsibilities:'proof',capabilities:['shell'],scope:'local' as const}
 const stepA=s.addStep(p.id,{role:'soldier',taskKey:'task',description:'work on A',sourceIds:[g.originId],goalId:goalA.id,specialist})
 const stepB=s.addStep(p.id,{role:'soldier',taskKey:'task',description:'work on B',sourceIds:[g.originId],goalId:goalB.id,specialist})
 s.addFact(p.id,'evidence under A',{stepId:stepA.id,evidence:[{description:'A src'}]})
 s.addFact(p.id,'evidence under B',{stepId:stepB.id,evidence:[{description:'B src'}]})
 s.addFact(p.id,'project-level seed',{evidence:[{description:'seed src'}]})
 // store-level slice: steps by goalId, facts by producing step's goal; producer-less nodes (graph origin 'task scope', seed) stay visible
 const factTitles=(goalScope?:string)=>s.nodes<Fact>(p.id,['fact'],{goalScope}).map(f=>f.title)
 assert.deepEqual(factTitles(goalA.id).sort(),['evidence under A','project-level seed','task scope'])
 assert.deepEqual(factTitles(goalB.id).sort(),['evidence under B','project-level seed','task scope'])
 assert.equal(factTitles().length,4)
 assert.equal(s.nodeCount(p.id,'fact',false,[],goalA.id),3);assert.equal(s.nodeCount(p.id,'fact',false,[]),4)
 assert.deepEqual(s.nodes(p.id,['step'],{goalScope:goalA.id}).map(n=>n.id),[stepA.id])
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

test('read_graph leaves a graph planner unscoped: whole-graph Fact index across SubGoals',async()=>{
 const store=new Store(':memory:'),worker={name:'fixture',backend:'mock' as const,provider:'mock',model:'mock',enabled:true,maxRunning:4,priority:0},config={workspaceRoot:'/tmp/subgoal-slice-planner',maxSteps:4} as EngineConfig
 try{
 const p=store.createProject({mode:'benchmark',title:'fixture',origin:'scope',goal:'root goal',bootstrap:false}).project
 const g=store.createGraph(p.id,{taskKey:'task',title:'task',origin:'task scope',goal:'task goal'}),s=store.forGraph(p.id,g.id)
 store.addPlanner(p.id,g.id,{description:'general',sourceIds:[g.originId]})
 const goalA=s.addGoal(p.id,'subgoal A',g.goalId),goalB=s.addGoal(p.id,'subgoal B',g.goalId)
 const specialist={name:'specialist',responsibilities:'proof',capabilities:['shell'],scope:'local' as const}
 const stepA=s.addStep(p.id,{role:'soldier',taskKey:'task',description:'work on A',sourceIds:[g.originId],goalId:goalA.id,specialist})
 const stepB=s.addStep(p.id,{role:'soldier',taskKey:'task',description:'work on B',sourceIds:[g.originId],goalId:goalB.id,specialist})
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
 const specialist={name:'specialist',responsibilities:'proof',capabilities:['shell'],scope:'local' as const}
 const stepA=s.addStep(p.id,{role:'soldier',taskKey:'task',description:'work on A',sourceIds:[g.originId],goalId:goalA.id,specialist})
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
 const testedFact=s.addFact(p.id,'tested 10.0.0.1',{stepId:stepA.id,evidence:[{description:'probe'}],surfaces:[{handle:'ip:10.0.0.1',status:'done'}]})

 const planAfter=JSON.parse((await planTools.find(t=>t.name==='read_graph')!.execute('after',{}) as any).content[0].text)
 const solAfter=JSON.parse((await solTools.find(t=>t.name==='read_graph')!.execute('after',{}) as any).content[0].text)
 assert.equal(planAfter.facts.length,planBefore.facts.length+1)
 assert.equal(solAfter.facts.length,solBefore.facts.length+1)

 const readSurface=planTools.find(t=>t.name==='read_surface')!
 const full=await readSurface.execute('all',{}) as any
 assert.equal(full.details.nodes.length,120)
 assert.match(full.content[0].text,new RegExp(`- ip:10\\.0\\.0\\.1 \\[done\\] <- ${testedFact.id}`))
 const filtered=(await readSurface.execute('done',{status:['done']}) as any).details
 assert.deepEqual(filtered.nodes.map((n:any)=>n.handle),['ip:10.0.0.1'])
 }finally{store.close()}
})
