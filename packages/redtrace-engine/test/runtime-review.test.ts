import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import {readFileSync} from 'node:fs'
import {Store} from '../src/store.ts'
import {LegionStore,executionTime} from '../src/legion-store.ts'
import {tokenUsage} from '../src/token-usage.ts'
import {createPlanGuard} from '../src/plan-guard.ts'
import {graphTools} from '../src/runner.ts'
import type {EngineConfig,Run,Step} from '../src/types.ts'

function fixture(t:any){const store=new Store(':memory:'),p=store.createProject({mode:'benchmark',title:'fixture',origin:'local',goal:'proof'}).project,g=store.createGraph(p.id,{taskKey:'A',title:'A',origin:'local',goal:'proof A'});t.after(()=>store.close());const scoped=store.forGraph(p.id,g.id),step=scoped.addStep(p.id,{role:'soldier',taskKey:'A',description:'solve A',sourceIds:[g.originId]}),worker={name:'fixture',backend:'mock' as const},run=store.claim(p.id,'execute',worker,step.id);return{store,p,g,scoped,step,worker,run}}

test('active execution excludes three hours offline and overlapping workers do not multiply stagnation',()=>{
 const run=(start:number,end:number|null,status='succeeded')=>({startedAt:new Date(start).toISOString(),endedAt:end===null?null:new Date(end).toISOString(),status}) as Run
 const minute=60000,runs=[run(0,10*minute),run(5*minute,12*minute),run(190*minute,null,'running')]
 assert.equal(executionTime(runs,195*minute),17*minute)
 assert.equal(executionTime(runs,195*minute,190*minute),5*minute)
 assert.equal(executionTime([run(0,null,'paused')],195*minute),0)
})

test('coordinator campaign usage replaces its duplicate audit subtotal; task roles and cache buckets stay disjoint',t=>{
 const f=fixture(t),legion=new LegionStore(f.store,f.p.id)
 f.store.audit({id:'command',project_id:f.p.id,task_type:'commander',input_tokens:10,output_tokens:2,cache_read_tokens:100},[])
 f.store.audit({id:f.run.id,project_id:f.p.id,graph_id:f.g.id,task_type:'soldier',input_tokens:20,output_tokens:3,cache_read_tokens:200},[])
 legion.saveCampaign({...legion.campaign(),usage:{inputTokens:10,outputTokens:2,cacheReadTokens:100,cacheWriteTokens:0}})
 const global=tokenUsage(f.store),task=tokenUsage(f.store,f.p.id,f.g.id)
 assert.equal(global.total,335);assert.equal(global.breakdown.commander.total,112);assert.equal(task.total,223);assert.equal(task.breakdown.soldier.cacheRead,200);assert.equal(task.breakdown.commander.total,0)
})

test('usage separates historical Standard-mode roles from identically named Benchmark roles',t=>{
 const store=new Store(':memory:');t.after(()=>store.close())
 const project=store.createProject({mode:'standard',title:'documents',origin:'local',goal:'proofread'}).project
 const graph=store.projectGraphs(project.id)[0],ledger=new LegionStore(store,project.id)
 const audit={project_id:project.id,graph_id:graph.id}
 store.audit({...audit,id:'old-a',task_type:'general',phase:'decide',input_tokens:7,cache_read_tokens:30},[])
 store.audit({...audit,id:'old-b',task_type:'general',phase:'decide',input_tokens:3,cache_write_tokens:4,output_tokens:1},[])
 store.audit({...audit,id:'old-c',task_type:'soldier',phase:'execute',input_tokens:5},[])
 store.audit({...audit,id:'current-plan',task_type:'planner',phase:'plan',input_tokens:11},[])
 const benchmark=store.createProject({mode:'benchmark',title:'review',origin:'local',goal:'grade'}).project
 store.audit({id:'b1',project_id:benchmark.id,task_type:'general',phase:'plan',input_tokens:13},[])
 store.audit({id:'b2',project_id:benchmark.id,task_type:'soldier',phase:'execute',input_tokens:17},[])
 const original=store.db.prepare('SELECT data FROM audit_runs ORDER BY id').all()
 assert.equal(tokenUsage(store,project.id).total,61)
 ledger.saveCampaign({...ledger.campaign(),usage:{inputTokens:12,outputTokens:1,cacheReadTokens:30,cacheWriteTokens:4}})
 const usage=tokenUsage(store)
 assert.equal(usage.total,93)
 assert.deepEqual(usage.breakdown.main,{input:12,output:1,cacheRead:30,cacheWrite:4,total:47})
 assert.deepEqual([usage.breakdown.general.total,usage.breakdown.soldier.total,usage.breakdown.planner.total,usage.breakdown.worker.total],[13,17,11,5])
 assert.equal(tokenUsage(store,project.id).total,63)
 assert.equal(tokenUsage(store,project.id,graph.id).total,61)
 assert.equal(tokenUsage(store,project.id,graph.id,'old-a').breakdown.main.total,37)
 assert.deepEqual(store.db.prepare('SELECT data FROM audit_runs ORDER BY id').all(),original)
})

test('usage respects a scoped store and includes unlabelled audit records',t=>{
 const store=new Store(':memory:');t.after(()=>store.close())
 const first=store.createProject({mode:'standard',title:'one',origin:'local',goal:'proofread'}).project
 const second=store.createProject({mode:'standard',title:'two',origin:'local',goal:'translate'}).project
 const graph=store.projectGraphs(first.id)[0],ledger=new LegionStore(store,second.id)
 ledger.saveCampaign({...ledger.campaign(),usage:{inputTokens:211,outputTokens:0,cacheReadTokens:0,cacheWriteTokens:0}})
 store.audit({id:'unlabelled',project_id:first.id,graph_id:graph.id,input_tokens:7},[])
 store.audit({id:'project-only',project_id:first.id,task_type:'main',input_tokens:11},[])
 assert.equal(tokenUsage(store).total,229)
 assert.equal(tokenUsage(store.forProject(first.id)).total,18)
 assert.equal(tokenUsage(store.forProject(first.id),second.id).total,0)
 assert.equal(tokenUsage(store.forGraph(first.id,graph.id)).total,7)
})

test('FGS planner owns Todos without gating tools; Step revisions and stopped activities still block execution',t=>{
 const f=fixture(t),guard=createPlanGuard(f.store,f.run.id);guard.beginTurn()
 for(const name of ['skill','bash'])assert.equal(guard.check({name,rootCallId:'placeholder-'+name}),undefined)
 new LegionStore(f.store,f.p.id).planningTodos(f.p.id).replace(f.g.id,[])
 for(const name of ['skill','bash'])assert.equal(guard.check({name,rootCallId:'empty-'+name}),undefined)
 const step=f.scoped.node<Step>(f.p.id,f.step.id);step.planVersion=(step.planVersion??1)+1;f.scoped.saveNode(step)
 for(const name of ['skill','bash'])assert.match(guard.check({name,rootCallId:'stale-'+name})!,/Plan changed/)
 const run=f.store.run(f.run.id);run.boundStepVersion=step.planVersion;f.store.saveRun(run);guard.beginTurn()
 for(const name of ['skill','bash'])assert.equal(guard.check({name,rootCallId:'synced-'+name}),undefined)
 f.store.finishRun(f.run.id,'cancelled')
 assert.equal(guard.check({name:'skill',rootCallId:'stopped'}),'Activity has stopped')
})

test('autonomous Soldier uses task acceptance or stop without an Executor completion tool',async t=>{
 const f=fixture(t);f.scoped.addFact(f.p.id,'partial verified result',{runId:f.run.id,evidence:[{description:'local fixture'}]})
 const tools=graphTools({store:f.scoped,run:f.run,worker:f.worker as any,config:{maxSteps:null,workspaceRoot:'/tmp'} as EngineConfig,signal:new AbortController().signal},()=>{})
 assert(!tools.some(t=>t.name==='finish_step'))
 assert(tools.some(t=>t.name==='legion_update_goal'))
 assert(!tools.some(t=>t.name==='legion_accept'))
 assert.equal(f.store.run(f.run.id).status,'running')
 await tools.find(t=>t.name==='legion_task_stop')!.execute('stop',{reason:'tested directions exhausted',state:'partial proof retained'})
 assert.equal(f.scoped.node<any>(f.p.id,f.g.goalId).status,'cancelled')
})

test('Executor can report a known failure without a Fact while successful completion still requires evidence',async t=>{
 const store=new Store(':memory:');t.after(()=>store.close())
 const project=store.createProject({title:'failure fixture',origin:'local',goal:'proof'}).project
 const step=store.addStep(project.id,{description:'assigned Step',sourceIds:['origin']})
 const worker={name:'fixture',backend:'mock' as const},run=store.claim(project.id,'execute',worker,step.id)
 const completion:{called:boolean;error?:string}={called:false}
 const tools=graphTools({store,run,worker:worker as any,config:{maxSteps:null,workspaceRoot:'/tmp'} as EngineConfig,signal:new AbortController().signal},error=>{completion.called=true;completion.error=error})
 const finish=tools.find(t=>t.name==='finish_step')!
 await assert.rejects(finish.execute('unproven',{summary:'no evidence'}),/at least one Fact/)
 assert.equal(completion.called,false)
 const reason='Platform API unavailable; no target observations'
 const result=await finish.execute('failed',{status:'failed',summary:reason})
 assert.equal(result.terminate,true);assert.deepEqual(completion,{called:true,error:reason})
 const ended=store.finishRun(run.id,'failed',completion.error)
 assert.equal(ended.status,'failed');assert.equal(ended.error,reason)
 assert.equal(store.node<Step>(project.id,step.id).status,'blocked')
 assert.equal(store.node<Step>(project.id,step.id).factIds.length,0)
})

test('conversation token rows reflect selected task roles and cannot leak Commander or another task',()=>{
 const c=vm.createContext({window:{}});vm.runInContext(readFileSync(new URL('../../../static/workbench.js',import.meta.url),'utf8'),c)
 const app=c.window.redtraceWorkbench;app.workbench={project:{mode:'benchmark'},usage:{breakdown:{commander:{total:99,input:1,output:2,cacheRead:96,cacheWrite:0}}}};app.conversationId='commander';assert.equal(app.conversationTokenRows()[0].total,99)
 app.conversationId='A';app.conversationUsage={breakdown:{commander:{total:99},soldier:{total:5},general:{total:3}}};assert.deepEqual(Array.from(app.conversationTokenRows(),(r:any)=>r.role),['general','soldier'])
 // Standard mode: the Planner conversation reports its own 'planner' bucket (not 'general'), and 'chief' reports the 'main' coordinator.
 app.workbench={project:{mode:'standard'},usage:{breakdown:{main:{total:46},planner:{total:14},worker:{total:13}}}}
 // Each conversation's badge reports only its own role's usage: the Planner conversation shows 'planner', the chief shows 'main'.
 app.conversationId='commander';assert.deepEqual(Array.from(app.conversationTokenRows(),(r:any)=>r.role),['planner'])
 app.conversationId='chief';assert.deepEqual(Array.from(app.conversationTokenRows(),(r:any)=>r.role),['main'])
})

test('Standard Planner shows planning audit while Main ingress and Benchmark Commander keep their own histories',()=>{
 const c=vm.createContext({window:{}});vm.runInContext(readFileSync(new URL('../../../static/workbench.js',import.meta.url),'utf8'),c)
 const app=c.window.redtraceWorkbench;app.conversationId='commander';app.workbench={project:{mode:'standard'},workers:[{id:'planner-run',activity:'plan',role:'planner',label:'Planner'}]}
 app.conversationEvents=[{event_uid:'planner-audit',run_id:'planner-run',kind:'assistant.message',task_type:'planner',content:'planning',timestamp:'2026-01-01T00:00:00Z'}]
 app.commanderHistory=[{event_uid:'main-session',kind:'assistant.message',content:'Main coordination',timestamp:'2026-01-01T00:00:00Z'}]
 app.legion={messages:[{id:'m1',receiver:'commander',sender:'you',content:'go',createdAt:'2026-01-01T00:00:01Z'}]}
 assert.deepEqual(Array.from(app.conversationRows(),(r:any)=>r.task_type),['planner']);assert.deepEqual(Array.from(app.conversationRows(),(r:any)=>r.content),['planning'])
 app.conversationId='chief';app.workbench.chief={id:'chief-1'};app.chiefEvents=[{event_uid:'c1',kind:'assistant.message',content:'relayed',timestamp:'2026-01-01T00:00:00Z'}]
 assert.deepEqual(Array.from(app.conversationRows(),(r:any)=>r.task_type),['main'])
 app.conversationId='commander';app.workbench.project.mode='benchmark'
 assert.deepEqual(Array.from(app.conversationRows(),(r:any)=>r.task_type),['commander','commander'])
})

test('native Commander patrol requests remain bounded while one Session retains complete raw tool audit',{timeout:40000},async()=>{
 const {execFile}=await import('node:child_process'),{promisify}=await import('node:util')
 const {stdout}=await promisify(execFile)(process.execPath,[new URL('./commander-patrol-boundary.fixture.mjs',import.meta.url).pathname],{timeout:30000,maxBuffer:1024*1024,env:{...process.env,REDTRACE_LEGACY_STATE_PROBE:'1'}})
 const result=JSON.parse(stdout.trim().split('\n').at(-1)!);assert(result.native);assert.equal(result.requests,16);assert.equal(result.rawToolCalls,16);console.log(JSON.stringify(result))
})

test('same native Run pause/resume also excludes the offline interval from scheduling recommendations',t=>{
 const f=fixture(t),minute=60000,at=Date.now(),iso=(offset:number)=>new Date(at+offset*minute).toISOString()
 const run=f.store.run(f.run.id);run.startedAt=iso(-186);f.store.saveRun(run)
 f.store.db.prepare("UPDATE events SET created_at=? WHERE type='execute.started' AND json_extract(data,'$.runId')=?").run(iso(-186),run.id)
 f.store.event(f.p.id,'execute.paused',f.step,{runId:run.id});f.store.db.prepare('UPDATE events SET created_at=? WHERE id=(SELECT MAX(id) FROM events)').run(iso(-185))
 f.store.event(f.p.id,'execute.started',f.step,{runId:run.id});f.store.db.prepare('UPDATE events SET created_at=? WHERE id=(SELECT MAX(id) FROM events)').run(iso(-5))
 const task=new LegionStore(f.store,f.p.id).tactics(f.p.id,at)[0]
 assert.equal(task.elapsedMs,6*minute);assert.equal(task.stalledMinutes,6);assert.equal(task.recommendation,'tactical')
 f.store.audit({id:run.id,project_id:f.p.id,graph_id:f.g.id,task_type:'soldier'},[{kind:'tool.completed',timestamp:iso(-1),content:'last confirmed resumed activity'}])
 f.store.finishRun(run.id,'unknown','Process stopped before run completion')
 assert.equal(new LegionStore(f.store,f.p.id).tactics(f.p.id,at)[0].elapsedMs,5*minute)
})

test('crash detection time is not charged as three hours of verified work',t=>{
 const f=fixture(t),minute=60000,at=Date.now(),iso=(offset:number)=>new Date(at+offset*minute).toISOString(),run=f.store.run(f.run.id)
 run.startedAt=iso(-186);f.store.saveRun(run);f.store.db.prepare("UPDATE events SET created_at=? WHERE type='execute.started' AND json_extract(data,'$.runId')=?").run(iso(-186),run.id)
 f.store.audit({id:run.id,project_id:f.p.id,graph_id:f.g.id,task_type:'soldier'},[{kind:'tool.completed',timestamp:iso(-185),content:'last confirmed fixture activity'}])
 f.store.finishRun(run.id,'unknown','Process stopped before run completion')
 assert.equal(new LegionStore(f.store,f.p.id).tactics(f.p.id,at)[0].elapsedMs,minute)
})

test('a user-stopped project is not rendered as an unexpected Commander scheduling failure',()=>{
 const c=vm.createContext({window:{}});vm.runInContext(readFileSync(new URL('../../../static/workbench.js',import.meta.url),'utf8'),c)
 const app=c.window.redtraceWorkbench;app.legion={campaign:{status:'stopped',error:'Project stopped or deleted'}};app.workbench={project:{status:'stopped'}};assert.equal(app.commanderError(),'')
 app.workbench.project.status='active';app.legion.campaign.error='route expired';assert.equal(app.commanderError(),'route expired')
 app.conversationId='A';app.conversationGraphId=()=> 'A';app.conversationTodos=()=>[{content:'proof A',status:'completed'}];app.workbench.goals=[{graphId:'A',description:'proof A'}];assert.equal(app.todoPlaceholder(),true)
})
