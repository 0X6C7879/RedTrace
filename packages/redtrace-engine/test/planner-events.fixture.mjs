import {domainFixtureRequest} from './domain-fixture.mjs'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {mkdtempSync,rmSync} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {Configuration} from '../src/config.ts'
import {Store} from '../src/store.ts'
import {LegionStore} from '../src/legion-store.ts'
import {providerProfiles} from '../src/models.ts'
import {load} from '../../redtrace-dsh/lib/loader.js'
import {createCommanderController} from '../compat/legion.mjs'

const root=mkdtempSync(path.join(os.tmpdir(),'main-events-')),configuration=new Configuration(root)
configuration.initialize()
const store=new Store(root+'/engine.db'),legion=new LegionStore(store),p=store.createProject({title:'events',origin:'local fixture',goal:'verify'}).project
let ctx,controller,error,calls=0,rounds=0,observed=[],throttled=false
const textOf=m=>typeof m.content==='string'?m.content:(m.content??[]).map(b=>b.text??'').join('')
const model=createServer(async(req,res)=>{
 try{
  let raw='';for await(const b of req)raw+=b
  if(!throttled){throttled=true;res.writeHead(429,{'Content-Type':'application/json'});res.end(JSON.stringify({error:{message:'429 fixture throttled'}}));return}
  const input=domainFixtureRequest(JSON.parse(raw),res),boundary=input.messages.findLastIndex(m=>(m.tool_calls??[]).some(c=>c.function.name==='legion_finish'))
  const tools=input.messages.slice(boundary+1).flatMap(m=>m.tool_calls??[]).map(c=>c.function.name)
  let name,args
  if(!tools.includes('legion_read_changes')){rounds++;name='legion_read_changes';args={projectId:p.id}}
  else{
   const result=JSON.parse(textOf(input.messages.filter(m=>m.role==='tool').at(-1)));observed.push(...result.events.map(e=>e.type))
   name='legion_finish';args={processed:{[p.id]:result.cursor},state:'Verified event cycle '+rounds}
  }
  res.writeHead(200,{'Content-Type':'text/event-stream'});res.end('data: '+JSON.stringify({id:'event-fixture',object:'chat.completion.chunk',created:1,model:'fixture',choices:[{index:0,delta:{tool_calls:[{index:0,id:'call-'+(++calls),type:'function',function:{name,arguments:JSON.stringify(args)}}]},finish_reason:'tool_calls'}]})+'\n\ndata: [DONE]\n\n')
 }catch(e){error=e;res.writeHead(500);res.end(String(e))}
})
const until=async predicate=>{for(let i=0;i<300;i++){if(error)throw error;if(predicate())return;await delay(10)}throw Error('Main event fixture did not settle')}
try{
 await new Promise(r=>model.listen(0,'127.0.0.1',r))
 configuration.commit(configuration.read().revision,raw=>{
  raw.providers={fixture:{api:'openai-completions',base_url:'http://127.0.0.1:'+model.address().port+'/v1',api_key:'fixture',models:[{id:'fixture',context_window:100000,max_tokens:1000,reasoning:'off',reasoning_efforts:false}]}}
  raw.workers=[{name:'main',roles:['main'],provider:'fixture',model:'fixture',max_running:2}]
 })
 const {Context}=await load('vendor/deepseek-harness/vendor/cordis/lib/index.js');ctx=new Context()
 for(const file of ['vendor/deepseek-harness/packages/session/session-data-persisted/lib/index.js','vendor/deepseek-harness/packages/session/session-projection/lib/index.js','packages/redtrace-dsh/lib/core.js']){const m=await load(file);await ctx.plugin(m.default??m).await()}
 const persistence=await load('vendor/deepseek-harness/packages/session/session-persistence-jsonl/lib/index.js');await ctx.plugin(persistence,{root:root+'/sessions'}).await()
 const llm=await import('../compat/llm.mjs');await ctx.plugin(llm,{providers:providerProfiles(configuration.resolvedSnapshot().config).providers,credentialSource:{root,filename:configuration.filename,revision:configuration.read().revision}}).await()
 controller=createCommanderController(ctx,{store,legion,configuration,scheduler:{maintenance:false,wake(){},watchdog(){}}});controller.start()
 // option A (ARTEX mainagent.go): Main is a human interface — it never auto-runs and never wakes on FGS/Worker/Finding events.
 await delay(900);assert.equal(rounds,0,'Main does not auto-run at startup');assert.equal(legion.campaign(p.id).status,'idle')
 const fact=store.addFact(p.id,'verified fixture',{evidence:[{description:'fixture'}]})
 const step=store.addStep(p.id,{description:'completed work',sourceIds:[fact.id]}),run=store.claim(p.id,'execute',{name:'pool',backend:'mock'},step.id)
 store.addFact(p.id,'Worker result',{runId:run.id,evidence:[{description:'fixture result'}]});store.finishRun(run.id,'succeeded')
 store.addFinding(p.id,{title:'new Finding',description:'fixture',type:'fixture',severity:'low',factIds:[fact.id]})
 await delay(900);assert.equal(rounds,0,'FGS/Worker/Finding bursts never wake Main (the scheduler-driven Planner owns them)');assert.equal(legion.campaign(p.id).status,'idle')
 // A user (Chief) message is the ONLY thing that wakes Main; one cycle consumes the whole accumulated backlog, then sleeps.
 store.commanderInput(p.id,'汇报当前进展','chief')
 await until(()=>rounds===1&&legion.campaign(p.id).status==='idle');await delay(900);assert.equal(rounds,1,'one Main cycle consumes the backlog, then sleeps')
 for(const type of ['fact.added','execute.succeeded','finding.added'])assert(observed.includes(type),type)
 const after=rounds;await controller.close();store.commanderInput(p.id,'after close','chief');await delay(900);assert.equal(rounds,after,'closed controller retains no timer and ignores new messages')
 console.log('MAIN_EVENTS=true; native_429_retry=true; chat_only_main=true; fgs_bursts_never_wake_main=true; backlog_consumed_on_message=true; closed_timer_clean=true; model=local-protocol-fixture')
}finally{await controller?.close();await ctx?.fiber.dispose();store.close();model.closeAllConnections();await new Promise(r=>model.close(r));rmSync(root,{recursive:true,force:true})}
