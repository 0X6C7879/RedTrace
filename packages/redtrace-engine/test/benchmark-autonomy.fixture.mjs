import {activateAgent} from '../../redtrace-dsh/lib/agent.js'
import {taskTodoOwner} from '../src/legion-todos.ts'
import {domainFixtureRequest} from './domain-fixture.mjs'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {mkdtempSync,rmSync,mkdirSync,writeFileSync} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {Store} from '../src/store.ts'
import {LegionStore} from '../src/legion-store.ts'
import {Configuration} from '../src/config.ts'
import {Scheduler} from '../src/scheduler.ts'
import {graphTools,activityPrompt,launchContext} from '../src/runner.ts'
import {providerProfiles} from '../src/models.ts'
import {createCommanderController} from '../compat/legion.mjs'
import {load} from '../../redtrace-dsh/lib/loader.js'
const ownerRole=process.argv[2]==='hard'?'general':'soldier',difficulty=ownerRole==='general'?'hard':'easy'
const work=mkdtempSync(path.join(os.tmpdir(),'benchmark-autonomy-')),configuration=new Configuration(work);configuration.initialize()
const store=new Store(work+'/engine.db'),legion=new LegionStore(store),p=store.createProject({mode:'benchmark',title:'local autonomy',origin:'authorized local protocol fixture',goal:'verify task'}).project
const realTimeout=globalThis.setTimeout,realInterval=globalThis.setInterval,realClear=globalThis.clearTimeout,realClearInterval=globalThis.clearInterval,realNow=Date.now,base=realNow(),timers=new Set()
let clock=0,ctx,controller,scheduler,requests=0,modelError,invalidCommander=false,invalidWorker=false,diagnostics=new Set(),acceptanceSettled=false;const roles=new Set(),commanderTools=new Set(),workerTools=new Set()
const timer=(fn,delay,interval)=>{const t={fn,delay,at:clock+delay,interval,unref(){return this}};timers.add(t);return t}
const settle=async predicate=>{for(let i=0;i<1000;i++){if(modelError)throw modelError;if(predicate())return;await new Promise(r=>realTimeout(r,5))}throw Error('fixture did not settle: '+JSON.stringify(legion.board().projects[0]))}
const advance=async ms=>{const end=clock+ms;for(const t of [...timers].sort((a,b)=>a.at-b.at)){if(t.at>end)continue;clock=t.at;if(t.interval)t.at+=t.delay;else timers.delete(t);t.fn();await new Promise(r=>realTimeout(r,5))}clock=end}
const text=m=>typeof m.content==='string'?m.content:(m.content??[]).map(b=>b.text??'').join('')
const server=createServer(async(req,res)=>{try{
 let raw='';for await(const b of req)raw+=b;const body=domainFixtureRequest(JSON.parse(raw),res),system=body.messages.filter(m=>m.role==='system').map(text).join('\n'),role=['COMMANDER','SOLDIER','GENERAL'].find(r=>system.includes('你是 '+r));assert.ok(role);roles.add(role);requests++
 if(process.env.REDTRACE_INVALID_ACTION_PROBE)for(const m of body.messages.filter(m=>m.role==='tool')){const value=text(m);if(value.includes('must be string'))diagnostics.add('commander');if(value.includes('evidence')&&value.includes('Invalid tool arguments'))diagnostics.add('soldier')}
 const names=body.tools.map(t=>t.function.name);for(const n of names)(role==='COMMANDER'?commanderTools:workerTools).add(n)
 let name,args
 if(role==='COMMANDER'){
  assert(!names.includes('legion_accept'));assert(!names.includes('legion_classify'))
  const calls=body.messages.flatMap(m=>m.tool_calls??[]).map(c=>c.function.name)
  if(ownerRole==='general'&&!calls.includes('legion_set_platform')){name='legion_set_platform';args={script:'platform.py'}}
  else if(ownerRole==='soldier'&&!calls.includes('legion_set_tasks')){name='legion_set_tasks';args={tasks:[{taskKey:'T',title:'local',description:'solve locally and prove it'}],final:true}}
  else{name='legion_wait';args={through:legion.campaign(p.id).cursors[p.id]?.acknowledged??0}}
 }else{
  const calls=body.messages.flatMap(m=>m.tool_calls??[]).map(c=>c.function.name),run=store.runsByStatus('running',p.id).find(r=>store.assignment(r)?.role===role.toLowerCase()),step=store.assignment(run)
  if(role==='GENERAL'){
   assert(!names.includes('submit_fact'));assert(!names.includes('http_request'));assert(!names.includes('bash'));assert(!names.includes('submit_flag'))
   const child=store.nodes(p.id,['step']).find(s=>s.plannerId===step.id),childRun=child&&store.latestRun(p.id,child.id)
   if(!child){name='legion_step';args={description:'verify target objective',sourceIds:step.sourceIds}}
   else if(childRun&&!calls.includes('legion_read_run')){name='legion_read_run';args={runId:childRun.id}}
   else{name='legion_plan_done';args={state:'Worker dispatched; the engine finishes on platform confirmation',through:store.projectGraph(p.id,run.graphId).planner.cursor.delivered}}
  }else if(ownerRole==='general'){const sent=calls.filter(c=>c==='submit_flag').length;name='submit_flag';args={flag:['a','b'][sent]}}
  else if(!step.factIds.length){mkdirSync(run.workspaceRoot,{recursive:true});writeFileSync(path.join(run.workspaceRoot,'proof.txt'),'actual deterministic local protocol stdout');name='submit_fact';args={title:'task result verified',description:'Local deterministic protocol evidence',evidence:[{description:'actual local fixture result',path:'proof.txt'}]}}
  else{name='legion_update_goal';args={id:step.goalId,status:'achieved',expectedVersion:store.node(p.id,step.goalId,'goal').version,evidenceIds:step.factIds}}
 }
 if(process.env.REDTRACE_INVALID_ACTION_PROBE&&role==='COMMANDER'&&!invalidCommander){invalidCommander=true;name='legion_board';args={taskKey:17}}
 if(process.env.REDTRACE_INVALID_ACTION_PROBE&&role==='SOLDIER'&&!invalidWorker){invalidWorker=true;name='submit_fact';args={title:'fixture invalid call',description:'must retain validation',evidence:[]}}
 assert(names.includes(name),role+' missing '+name)
 const delta={tool_calls:[{index:0,id:'call-'+requests,type:'function',function:{name,arguments:JSON.stringify(args)}}]};res.writeHead(200,{'Content-Type':'text/event-stream'});res.end('data: '+JSON.stringify({id:'fixture',object:'chat.completion.chunk',created:1,model:'fixture',choices:[{index:0,delta,finish_reason:'tool_calls'}]})+'\n\ndata: [DONE]\n\n')
}catch(error){modelError=error;res.writeHead(500);res.end(String(error))}})
try{
 await new Promise(r=>server.listen(0,'127.0.0.1',r));configuration.commit(configuration.read().revision,raw=>{raw.runtime={max_project_workers:4,max_running_projects:1};raw.providers={fixture:{api:'openai-completions',base_url:'http://127.0.0.1:'+server.address().port+'/v1',api_key:'fixture',models:[{id:'fixture',context_window:100000,max_tokens:512,reasoning:'off',reasoning_efforts:false}]}};raw.workers=['commander','soldier','general'].map(role=>({name:role,roles:[role],provider:'fixture',model:'fixture',max_running:1}))})
 const script=path.join(configuration.resolvedSnapshot().config.workspaceRoot,p.id,'platform.py');mkdirSync(path.dirname(script),{recursive:true});writeFileSync(script,`import json,sys,pathlib
db=pathlib.Path(__file__).with_suffix('.json');got=json.loads(db.read_text()) if db.exists() else []
if sys.argv[1]=='submit':
 got.append(sys.argv[3][7:]);db.write_text(json.dumps(got));print(json.dumps({'correct':True,'correct_flag_count':len(got),'total_flag_count':2}))
else:
 print(json.dumps({'challenges':[{'unique_code':'T','title':'local','flag_count':2,'correct_flag_count':len(got),'is_completed':len(got)==2}]}))
`)
 const{Context}=await load('vendor/deepseek-harness/vendor/cordis/lib/index.js');ctx=new Context()
 for(const file of ['vendor/deepseek-harness/packages/session/session-data-persisted/lib/index.js','vendor/deepseek-harness/packages/session/session-projection/lib/index.js','packages/redtrace-dsh/lib/core.js']){const m=await load(file);await ctx.plugin(m.default??m).await()}
 const persist=await load('vendor/deepseek-harness/packages/session/session-persistence-jsonl/lib/index.js');await ctx.plugin(persist,{root:work+'/sessions'}).await();const llm=await import('../compat/llm.mjs');await ctx.plugin(llm,{providers:providerProfiles(configuration.resolvedSnapshot().config).providers,credentialSource:{root:work,filename:configuration.filename,revision:configuration.read().revision}}).await()
 const{createUserMessage}=await load('vendor/deepseek-harness/packages/llm/llm/lib/index.js'),{SessionId}=await load('vendor/deepseek-harness/packages/core/session/lib/index.js')
 scheduler=new Scheduler(store,configuration.resolvedSnapshot().config,async context=>{
  const step=store.assignment(context.run);let handle,finished=false
  const tools=graphTools(context,()=>{finished=true}),setup=async scoped=>{
   scoped.tools.restrict({allow:[]});scoped.systemPrompt.section({name:'fixture-role',order:0,text:()=>activityPrompt(step,'benchmark',taskTodoOwner(step,store))})
   const accepting=new Set();scoped.on('session/event',(_s,e)=>{if(e.type==='tool/call'){store.toolStarted(context.run.id,String(e.data.callId),e.data,false);if(e.data.name===(ownerRole==='general'?'submit_flag':'legion_update_goal'))accepting.add(String(e.data.callId))}if(e.type==='tool/result'&&e.data.message?.source?.callId){store.toolEnded(context.run.id,String(e.data.message.source.callId),e.data);if(accepting.has(String(e.data.message.source.callId))){assert(!e.data.error&&!e.data.isError&&!e.data.message.isError,'acceptance result must not be aborted');acceptanceSettled=true}}})
   for(const tool of tools)scoped.tools.register({name:tool.name,description:tool.description,parameters:JSON.parse(JSON.stringify(tool.parameters)),output:{schema:{type:'object',additionalProperties:true},render:(_a,v)=>v.content},async execute(args,execution){const output=await tool.execute(execution.callId,args,execution.signal);if(output.terminate)execution.concludeTurn();return output}})
  }
  const cancel=()=>handle.agent.cancel({kind:'hook',reason:'fixture contract stopped'})
  try{handle=await activateAgent(ctx.get('agents'),SessionId(context.run.id),work,{agentOptions:{provider:'fixture',model:'fixture'},setup},!!await ctx.get('sessionPersistence').stat(SessionId(context.run.id)));context.signal.addEventListener('abort',cancel,{once:true});handle.agent.followup(createUserMessage({content:[{type:'text',text:JSON.stringify(launchContext(store,context.run.id))}],source:{kind:'user'}}));await handle.agent.whenIdle();assert(finished||context.signal.aborted)}finally{context.signal.removeEventListener('abort',cancel);if(handle){await ctx.get('sessions').flush(handle.agent.session);await handle.dispose()}}
 })
 globalThis.setTimeout=(fn,delay,...args)=>[60000,90000].includes(delay)?timer(()=>fn(...args),delay,false):realTimeout(fn,delay,...args);globalThis.setInterval=(fn,delay,...args)=>delay===15000?timer(()=>fn(...args),delay,true):realInterval(fn,delay,...args);globalThis.clearTimeout=t=>timers.has(t)?timers.delete(t):realClear(t);globalThis.clearInterval=t=>timers.has(t)?timers.delete(t):realClearInterval(t);Date.now=()=>realNow()+clock
 const engine={store,legion,configuration,scheduler};controller=createCommanderController(ctx,engine);scheduler.start();controller.start()
 await settle(()=>store.project(p.id).status==='completed');
 assert.deepEqual([...roles].sort(),(ownerRole==='general'?['COMMANDER','GENERAL','SOLDIER']:['COMMANDER','SOLDIER']).sort());assert(!commanderTools.has('legion_update_goal'));assert.equal(store.projectGraphs(p.id)[0].status,'completed');assert.equal(legion.campaign(p.id).endgame,'all tasks completed')
 await settle(()=>store.runs(p.id).every(r=>r.status!=='running'));assert(acceptanceSettled,'the completing tool call must record a successful native tool result');
 const runs=store.runs(p.id);assert(runs.every(r=>!r.pendingTools.length&&(r.status==='succeeded'||r.activity==='plan'&&r.status==='cancelled')),JSON.stringify(runs));assert(runs.length>=(ownerRole==='general'?2:1))
 if(ownerRole==='general'){const goal=store.node(p.id,store.projectGraphs(p.id)[0].goalId,'goal');assert.equal(store.node(p.id,goal.evidenceIds[0],'fact').creator,'platform');assert(!workerTools.has('legion_spawn'))}
 if(process.env.REDTRACE_INVALID_ACTION_PROBE){assert(diagnostics.has('commander')&&diagnostics.has('soldier'),JSON.stringify([...diagnostics]));console.log('NATIVE_ACTION_DIAGNOSTICS=true')}
 console.log('BENCHMARK_AUTONOMY=true; deterministic_task_init=true; metadata_routing=true; operator_FGS_acceptance=true; all_tasks_complete=true; no_unknown_tool_outcome=true; native_roles='+[...roles].join(','))
}finally{await controller?.close();await scheduler?.close();Date.now=realNow;globalThis.setTimeout=realTimeout;globalThis.setInterval=realInterval;globalThis.clearTimeout=realClear;globalThis.clearInterval=realClearInterval;await ctx?.fiber.dispose();store.close();server.closeAllConnections();await new Promise(r=>server.close(r));rmSync(work,{recursive:true,force:true})}
