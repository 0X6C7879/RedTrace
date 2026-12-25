import {spawnTask} from './task-fixture.ts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Store } from '../src/store.ts'
import { LegionStore } from '../src/legion-store.ts'
import { benchmarkAdapter, discoverBenchmarkTasks, benchmarkInstance, recordBenchmarkSubmission } from '../src/benchmark.ts'
import { serveEngine } from '../src/index.ts'

test('Compact Board is at most 100 task lines and puts active tasks ahead of untouched ones', t => {
  const store=new Store(':memory:'),p=store.createProject({mode:'benchmark',title:'fixture',origin:'local fixture',goal:'verify'}).project
  const legion=new LegionStore(store);t.after(()=>store.close())
  const graphs=Array.from({length:110},(_,i)=>store.createGraph(p.id,{taskKey:'T'+String(i).padStart(3,'0'),title:'fixture',origin:'local',goal:'verify'}))
  const target=graphs.at(-1)!,step=store.forGraph(p.id,target.id).addStep(p.id,{role:'soldier',taskKey:target.taskKey!,description:'slot fixture',sourceIds:[target.originId],goalId:target.goalId})
  const run=store.claim(p.id,'execute',{name:'fixture',backend:'mock'},step.id)
  legion.message(p.id,run.id,'commander','HELP','Need a concrete next move')
  const board=new LegionStore(store,p.id).boardSummary()
  assert.ok(board.lines.length<=100)
  assert.match(board.lines[0],/^T109 active · \?\/\? · wake:no/)
  assert(board.lines.some(line=>line.startsWith('T109 ')))
  assert(board.lines.some(line=>line.startsWith('T000 pending ·')))
  assert(board.lines.every(line=>!line.includes('HELP ')&&!line.includes('goal=')))
  assert.ok(!JSON.stringify(board).includes('Need a concrete next move and full FGS'))
})

test('Escalation follows scored progress; new Facts alone do not reset stagnation', t => {
  const store=new Store(':memory:'),p=store.createProject({mode:'benchmark',title:'fixture',origin:'local fixture',goal:'verify'}).project
  const legion=new LegionStore(store);t.after(()=>store.close())
  const graph=store.createGraph(p.id,{taskKey:'T1',title:'fixture',origin:'local',goal:'verify'})
  store.db.prepare('INSERT INTO legion_tasks VALUES (?,?,?)').run(p.id,'T1',JSON.stringify({difficulty:'medium'}))
  const step=store.forGraph(p.id,graph.id).addStep(p.id,{role:'soldier',taskKey:'T1',description:'work',sourceIds:[graph.originId],goalId:graph.goalId})
  const run=store.claim(p.id,'execute',{name:'fixture',backend:'mock'},step.id)
  run.startedAt=new Date(Date.now()-25*60000).toISOString();store.saveRun(run);store.db.prepare("UPDATE events SET created_at=? WHERE type='execute.started' AND json_extract(data,'$.runId')=?").run(run.startedAt,run.id)
  assert.equal(legion.tactics(p.id)[0].recommendation,'general')
  assert.equal(typeof (legion as any).watchdog,'undefined','Watchdog must not own strategy')
  store.setStatus(p.id,'stopped');store.setStatus(p.id,'active')
  assert.equal(legion.tactics(p.id)[0].recommendation,'general','changing Project state is not progress and must not erase active stagnation')
  store.forGraph(p.id,graph.id).addFact(p.id,'new evidence',{evidence:[{description:'verified fixture'}]})
  assert.equal(legion.tactics(p.id)[0].recommendation,'general','a Fact that scores nothing leaves the task stalled')
  recordBenchmarkSubmission(store,p.id,'T1',{correct:false})
  assert.equal(legion.tactics(p.id)[0].recommendation,'general')
  recordBenchmarkSubmission(store,p.id,'T1',{correct:true,correct_flag_count:1,total_flag_count:2})
  assert.equal(legion.tactics(p.id)[0].recommendation,'working')

})

test('Manual Benchmark adapter needs neither instance nor submission API', async t => {
  const store=new Store(':memory:'),p=store.createProject({mode:'benchmark',title:'local',origin:'local fixture',goal:'verify'}).project
  new LegionStore(store);t.after(()=>store.close())
  store.createGraph(p.id,{taskKey:'local-1',title:'local task',origin:'local',goal:'verify'})
  assert.deepEqual(benchmarkAdapter(store,p.id),{kind:'manual',instanceApi:false,submissionApi:false})
  const config={workspaceRoot:'/unused'} as any
  assert.equal((await discoverBenchmarkTasks(store,config,p.id)).challenges[0].unique_code,'local-1')
  assert.deepEqual(await benchmarkInstance(store,config,p.id,'local-1','start'),{supported:false,adapter:'manual',action:'start',taskKey:'local-1'})
})

test('observed TSecBench transposition discovers tasks instead of silently selecting manual mode',async t=>{
 const root=mkdtempSync(path.join(os.tmpdir(),'platform-name-')),script=path.join(root,'skills/tsecbench-api/scripts/tsecbench.py')
 mkdirSync(path.dirname(script),{recursive:true});writeFileSync(script,'import json,sys\nassert sys.argv[1:] == ["list"]\nprint(json.dumps({"ok":True,"challenges":[{"unique_code":"T1","is_completed":False},{"unique_code":"T2","is_completed":True}]}))\n')
 const store=new Store(':memory:'),p=store.createProject({mode:'benchmark',title:'tsec',origin:'在tscebench上完成测评',goal:'解决所有题目'}).project
 new LegionStore(store,p.id).claimCommand();t.after(()=>{store.close();rmSync(root,{recursive:true,force:true})})
 const {legionTools}=await import('../src/legion-tools.ts'),tool=legionTools(store,'commander',p.id,null,()=>{},{workspaceRoot:root+'/workspaces'} as any).find(t=>t.name==='legion_platform_list')!
 const result=await tool.execute('list',{}),board=result.details as any
 assert.equal(benchmarkAdapter(store,p.id).kind,'tsecbench');assert.equal(board.adapter.kind,'tsecbench')
 assert.equal(store.projectGraphs(p.id).length,1);assert.equal(store.projectGraphs(p.id)[0].taskKey,'T1')
 assert.equal(store.db.prepare('SELECT count(*) AS n FROM legion_tasks WHERE project_id=?').get(p.id)!.n,2)
})

test('malformed platform lists fail explicitly rather than reporting zero tasks',async t=>{
 const root=mkdtempSync(path.join(os.tmpdir(),'platform-shape-')),script=path.join(root,'skills/tsecbench-api/scripts/tsecbench.py')
 mkdirSync(path.dirname(script),{recursive:true});writeFileSync(script,'import json\nprint(json.dumps({"ok":True,"unexpected":[]}))\n')
 const store=new Store(':memory:'),p=store.createProject({mode:'benchmark',title:'shape',origin:'TSecBench',goal:'verify'}).project
 new LegionStore(store);t.after(()=>{store.close();rmSync(root,{recursive:true,force:true})})
 await assert.rejects(discoverBenchmarkTasks(store,{workspaceRoot:root+'/workspaces'} as any,p.id),/Platform task list is missing challenges/)
 assert.equal(store.projectGraphs(p.id).length,0)
 writeFileSync(script,'import json\nprint(json.dumps({"ok":True,"challenges":[]}))\n')
 assert.deepEqual((await discoverBenchmarkTasks(store,{workspaceRoot:root+'/workspaces'} as any,p.id)).challenges,[])
})

test('platform refresh exposes real instance holders, including completed tasks, without closing anything',async()=>{
 const root=mkdtempSync(path.join(os.tmpdir(),'platform-instance-refresh-')),script=path.join(root,'skills/tsecbench-api/scripts/tsecbench.py')
 mkdirSync(path.dirname(script),{recursive:true});writeFileSync(script,'import json,sys\nassert sys.argv[1:] == ["list"]\nprint(json.dumps({"challenges":[{"unique_code":"done","is_completed":True,"container_status":"available","container_addr":["127.0.0.1:9001"]},{"unique_code":"live","is_completed":False,"container_status":"available","container_addr":["127.0.0.1:9002"]}]}))\n')
 const store=new Store(':memory:'),p=store.createProject({mode:'benchmark',title:'status',origin:'TSecBench authorized fixture',goal:'verify'}).project,l=new LegionStore(store,p.id)
 try{await discoverBenchmarkTasks(store,{workspaceRoot:root+'/workspaces'} as any,p.id);const records=l.boardSummary(undefined,true).platformRecords!;assert.equal(records.find((r:any)=>r.taskKey==='done').platformInstance.status,'available');assert.equal(records.find((r:any)=>r.taskKey==='live').platformInstance.status,'available');const events=store.events(p.id).filter(e=>e.type==='legion.instance_updated');assert.equal(events.length,2);await discoverBenchmarkTasks(store,{workspaceRoot:root+'/workspaces'} as any,p.id);assert.equal(store.events(p.id).filter(e=>e.type==='legion.instance_updated').length,2,'unchanged refresh does not manufacture events');assert.equal(store.project(p.id).benchmarkHosts,undefined,'read-only discovery does not start or close instances')}
 finally{store.close();rmSync(root,{recursive:true,force:true})}
})

test('TodoList survives database reopen and static UI follows source code, not data root', async () => {
  const work=mkdtempSync(path.join(os.tmpdir(),'redx-benchmark-fix-'))
  try {
    const store=new Store(work+'/engine.db'),p=store.createProject({mode:'benchmark',title:'fixture',origin:'local',goal:'verify'}).project
    const graph=store.createGraph(p.id,{taskKey:'T1',title:'fixture',origin:'local',goal:'verify'})
    new LegionStore(store).planningTodos(p.id).replace(graph.id,[{content:'next',status:'pending'}]);store.close()
    const reopened=new Store(work+'/engine.db')
    assert.deepEqual(new LegionStore(reopened).planningTodos(p.id).list(graph.id),[{content:'next',status:'pending'}]);reopened.close()
    const engine=await serveEngine({root:work,port:0,autoStart:false})
    try { const response=await fetch('http://127.0.0.1:'+(engine.server.address() as any).port+'/');assert.equal(response.status,200);assert.match(await response.text(),/<option value="pending">未完成<\/option>/) }
    finally { await engine.close() }
  } finally { rmSync(work,{recursive:true,force:true}) }
})


test('escalation uses progress age, gives a General mid-chain time, and never duplicates a second angle', t => {
  const store=new Store(':memory:'),p=store.createProject({mode:'benchmark',title:'ladder',origin:'local',goal:'verify'}).project,legion=new LegionStore(store,p.id)
  t.after(()=>store.close())
  const graph=store.createGraph(p.id,{taskKey:'T',title:'fixture',origin:'local',goal:'verify'})
  store.db.prepare('INSERT INTO legion_tasks VALUES (?,?,?)').run(p.id,'T',JSON.stringify({difficulty:'medium'}))
  const mission={role:'soldier' as const,taskKey:'T',description:'first angle',sourceIds:[graph.originId]},first=spawnTask(legion,p.id,mission),run=store.claim(p.id,'execute',{name:'fixture',backend:'mock'},first.id),at=Date.now()
  const age=(minutes:number)=>{run.startedAt=new Date(at-minutes*60000).toISOString();store.saveRun(run);store.db.prepare("UPDATE events SET created_at=? WHERE type='execute.started' AND json_extract(data,'$.runId')=?").run(run.startedAt,run.id)}
  for(const [minutes,recommendation] of [[6,'working'],[10,'second-angle'],[19,'second-angle'],[20,'general'],[29,'general']] as const){age(minutes);assert.equal(legion.tactics(p.id,at)[0].recommendation,recommendation)}
  age(15);spawnTask(legion,p.id,{...mission,description:'second angle'})
  assert.equal(spawnTask(legion,p.id,{...mission,description:'third angle'}).role,'soldier','distinct specialist angles are bounded by configured capacity, not a new hard cap')
  age(30);const general=spawnTask(legion,p.id,{...mission,role:'general',description:'upgrade'}),g=store.forGraph(p.id,graph.id).claim(p.id,'plan',{name:'fixture',backend:'mock'})
  g.startedAt=new Date(at-10*60000).toISOString();store.saveRun(g);store.db.prepare("UPDATE events SET created_at=? WHERE type='execute.started' AND json_extract(data,'$.runId')=?").run(g.startedAt,g.id)
  assert.equal(legion.tactics(p.id,at)[0].recommendation,'working','a newly upgraded General is not parked at minute 30')
  age(45);assert.equal(legion.tactics(p.id,at)[0].recommendation,'working','parking the only open task would just idle the slot')
  store.createGraph(p.id,{taskKey:'other',title:'unstarted',origin:'local',goal:'verify'})
  assert.equal(legion.tactics(p.id,at)[0].recommendation,'park')
  const scoped=store.forGraph(p.id,graph.id),proof=scoped.addFact(p.id,'confirmed chain progress',{runId:run.id}),stage=scoped.addGoal(p.id,'chain stage')
  assert.equal(legion.tactics(p.id,at)[0].recommendation,'park')
  scoped.updateGoal(p.id,stage.id,{status:'achieved',evidenceIds:[proof.id]})
  assert.equal(legion.tactics(p.id,at)[0].recommendation,'working')
  legion.park(p.id,'T','blocked chain','new confirmed intel');store.finishRun(run.id,'cancelled');store.finishRun(g.id,'cancelled')
  assert.equal(legion.reactivate(p.id,'T','new confirmed intel').length,3)
})

test('historical classification stays readable but neither sibling hints nor Scout are prerequisites', t => {
 const store=new Store(':memory:'),p=store.createProject({mode:'benchmark',title:'family',origin:'local',goal:'verify'}).project,legion=new LegionStore(store,p.id)
 t.after(()=>store.close())
 const a=store.createGraph(p.id,{taskKey:'source',title:'source',origin:'local',goal:'verify'}),b=store.createGraph(p.id,{taskKey:'target',title:'target',origin:'local',goal:'verify'})
 store.db.prepare('INSERT INTO legion_tasks VALUES (?,?,?)').run(p.id,'target',JSON.stringify({difficulty:'hard',classifiedAt:'legacy',factIds:[],sourceTaskKey:'source'}))
 store.forGraph(p.id,b.id).addInput(p.id,'hint','UNVERIFIED sibling product; verify in target')
 const soldier=legion.spawn(p.id,{role:'soldier',taskKey:'target',description:'verify target',sourceIds:[b.originId]})
 assert.equal(soldier.role,'soldier');assert.equal(legion.tactics(p.id).find(t=>t.taskKey==='target')!.classification.classifiedAt,'legacy')
 assert.equal(store.forGraph(p.id,b.id).nodes(p.id,['fact']).length,1)
 assert.throws(()=>legion.spawn(p.id,{role:'scout' as never,taskKey:'source',description:'retired',sourceIds:[a.originId]}),/Scout is retired/)
})

test('context nearing native compaction and major decisions checkpoint full STATE without recursive growth', async t => {
  const store=new Store(':memory:'),p=store.createProject({mode:'benchmark',title:'STATE',origin:'local',goal:'verify'}).project,legion=new LegionStore(store,p.id)
  t.after(()=>store.close());legion.claimCommand();legion.saveState(p.id,'commander','allocation; parked blocker; intel; queue; exact next move')
  const graph=store.createGraph(p.id,{taskKey:'T',title:'fixture',origin:'local',goal:'verify'}),{legionTools}=await import('../src/legion-tools.ts')
  const tool=legionTools(store,'commander',p.id,null,()=>{}).find(t=>t.name==='legion_spawn')!
  await tool.execute('spawn',{role:'soldier',taskKey:'T',mission:'solve'})
  assert.equal(JSON.parse(legion.campaign().state).reason,'legion_spawn')
  const {mountLegionContext}=await import(new URL('../compat/legion-context.mjs',import.meta.url).href),listeners=new Map<string,any[]>(),messages:string[]=[]
  const scoped={on(name:string,fn:any){listeners.set(name,[...(listeners.get(name)??[]),fn])}},{resolveConfig}=await import(new URL('../../../vendor/deepseek-harness/packages/compaction/compaction-basic/lib/types/config.js',import.meta.url).href)
  let used=190_000
  const ctx={get(name:string){return name==='tokenMeter'?{measure(){return{totalTokens:used}}}:name==='compaction'?{config:resolveConfig({thresholdRatio:0.25,headroomTokens:4096,maxTokens:16384})}:{resolveModelInfo(){return{context:{contextWindow:1_000_000},defaultMaxTokens:128_000}}}}}
  mountLegionContext(scoped,ctx,{store:store.forProject(p.id),legion,message:(s:string)=>s})
  await listeners.get('agent/request')![0]({agent:{status:'running',inject:(m:string)=>messages.push(m)}},()=>{})
  const header=async()=>{for(const f of listeners.get('session/event')!)await f({}, {type:'request/header',data:{header:{config:{}}}})}
  await header();assert.equal(messages.length,0,'reserved output does not count towards the reminder')
  used=200_000;await header();await header()
  const state=JSON.parse(legion.campaign().state);assert.equal(state.reason,'context-pressure');assert.match(state.notes,/exact next move/);assert.equal(state.board,'legion_inspect(action=board)');assert(!('tasks' in state));assert.equal(messages.length,1)
  legion.checkpointState(p.id,'repeat');assert.equal(JSON.parse(legion.campaign().state).notes,state.notes)
  const waiting=await legionTools(store,'commander',p.id,null,()=>{}).find(t=>t.name==='legion_wait')!.execute('wait',{through:0})
  assert.equal((waiting.details as any).waiting,true)
})

test('Benchmark Worker mailbox still wakes immediately',async t=>{
  const store=new Store(':memory:'),p=store.createProject({mode:'benchmark',title:'mailbox',origin:'local',goal:'verify'}).project,legion=new LegionStore(store,p.id)
  t.after(()=>store.close());const{attachLegionMailbox}=await import(new URL('../compat/legion.mjs',import.meta.url).href)
  let steers=0;const ctx={on(){return()=>{}}},agent={status:'idle',steer(){steers++},inject(){steers++}},message=(text:string,source:any)=>({text,source})
  const g=store.createGraph(p.id,{taskKey:'T',title:'soldier',origin:'local',goal:'verify'}),step=store.forGraph(p.id,g.id).addStep(p.id,{role:'soldier',taskKey:'T',description:'work',sourceIds:[g.originId]}),run=store.claim(p.id,'execute',{name:'fixture',backend:'mock'},step.id)
  const worker=attachLegionMailbox(ctx,legion,{projectId:p.id,actor:run.id,sessionId:run.id,agent,message});legion.message(p.id,'commander',run.id,'MESSAGE','act now');assert.equal(steers,1);worker()
})

test('Scheduler Watchdog continues settled model recovery beyond three attempts and never replays unknown outcomes',async t=>{
  const{Scheduler}=await import('../src/scheduler.ts'),store=new Store(':memory:'),p=store.createProject({mode:'benchmark',title:'recovery',origin:'local',goal:'verify'}).project
  t.after(()=>store.close());new LegionStore(store)
  const g=store.createGraph(p.id,{taskKey:'T',title:'fixture',origin:'local',goal:'verify'}),step=store.forGraph(p.id,g.id).addStep(p.id,{role:'soldier',taskKey:'T',description:'native work',sourceIds:[g.originId]})
  let attempts=0;const ids:string[]=[]
  const scheduler=new Scheduler(store,{workers:[{name:'fixture',backend:'mock',enabled:true,roles:['soldier'],maxRunning:1,priority:0}],maxProjectWorkers:1,maxRunningProjects:1,workspaceRoot:'/unused'} as any,async({run})=>{attempts++;ids.push(run.id);const saved=store.run(run.id);saved.failureCode='TRANSPORT';saved.checkpoint={sessionId:run.id};store.saveRun(saved);throw Error('native transport died')})
  const settle=async()=>{for(let i=0;i<10;i++)await new Promise(r=>setImmediate(r))}
  try{scheduler.start();await settle();assert.equal(attempts,1)
    for(let i=0;i<4;i++){scheduler.watchdog();const next=store.node(p.id,step.id,'step') as any;if(next.status==='paused'&&next.retryAfter){assert(next.retryAfter>Date.now());next.retryAfter=Date.now()-1;store.saveNode(next);scheduler.wake()}await settle()}
    assert.equal(attempts,5);assert.equal(new Set(ids).size,1);assert.equal((store.node(p.id,step.id,'step') as any).failureCount,4)
    for(const code of ['CONTEXT_WINDOW_EXCEEDED','ABORTED']){const r=store.run(ids[0]);const s=store.node(p.id,step.id,'step') as any;s.failureCount=0;store.saveNode(s);r.failureCode=code;store.saveRun(r);scheduler.watchdog();await settle();assert.equal(attempts,5)}
    const r=store.run(ids[0]);r.failureCode='TRANSPORT';r.pendingTools=['unknown-side-effect'];store.saveRun(r);scheduler.watchdog();await settle();assert.equal(attempts,5);assert.equal((store.node(p.id,step.id,'step') as any).status,'blocked')
  }finally{await scheduler.close()}
})

test('Scheduler launch order defers a second-angle helper (priority -1) behind an untouched question when a Worker slot is scarce',async t=>{
  const{Scheduler}=await import('../src/scheduler.ts'),store=new Store(':memory:'),p=store.createProject({mode:'benchmark',title:'priority',origin:'local',goal:'verify'}).project
  t.after(()=>store.close());const legion=new LegionStore(store,p.id)
  const settle=async()=>{for(let i=0;i<10;i++)await new Promise(r=>setImmediate(r))}
  const a=store.createGraph(p.id,{taskKey:'A',title:'A',origin:'local',goal:'verify'})
  const original=legion.spawn(p.id,{role:'soldier',taskKey:'A',description:'original angle',sourceIds:[a.originId]})
  const scheduler=new Scheduler(store,{workers:[{name:'fixture',backend:'mock',enabled:true,roles:['soldier'],maxRunning:5,priority:0}],maxProjectWorkers:2,maxRunningProjects:1,maxBenchmarkTasks:2,workspaceRoot:'/unused'} as any,
    async({signal})=>new Promise<void>(resolve=>signal.addEventListener('abort',()=>resolve())))
  try{
    scheduler.start();await settle()
    assert.equal((store.node(p.id,original.id,'step') as any).status,'running','A already holds one of the two Worker slots, like a stalled task left running')
    // dispatchBenchmark now queues the helper unconditionally (reinforcement is a per-task call, not rationed
    // against board-wide capacity); priority:-1 is what must keep it behind an untouched question at launch time.
    const helper=legion.spawn(p.id,{role:'soldier',taskKey:'A',description:'second angle',sourceIds:[a.originId],priority:-1})
    const b=store.createGraph(p.id,{taskKey:'B',title:'B',origin:'local',goal:'verify'})
    const untouched=legion.spawn(p.id,{role:'soldier',taskKey:'B',description:'untouched question',sourceIds:[b.originId]})
    scheduler.wake();await settle()
    assert.equal((store.node(p.id,untouched.id,'step') as any).status,'running','the untouched question gets the one free slot ahead of a reinforcement')
    assert.equal((store.node(p.id,helper.id,'step') as any).status,'pending','the helper waits; it never steals a slot from a question nobody has started')
    assert.equal((store.node(p.id,original.id,'step') as any).status,'running')
  }finally{await scheduler.close()}
})


test('native Commander runs on messages only, per-Project concurrency and 15-second bounded recovery', {timeout:90000},async()=>{
  const {execFile}=await import('node:child_process'),{promisify}=await import('node:util')
  const result=await promisify(execFile)(process.execPath,[new URL('./benchmark-controller.fixture.mjs',import.meta.url).pathname],{maxBuffer:2*1024*1024})
  assert.match(result.stdout,/BENCHMARK_EVENT_COMMANDER=true/);assert.match(result.stdout,/DISPATCH_WITHOUT_COMMANDER=true/);assert.match(result.stdout,/waiting_capacity_released=true/);assert.match(result.stdout,/native_recovery_continues=true/)
})

test('native pause excludes offline time but retains prior active stagnation for escalation',t=>{
 const store=new Store(':memory:'),p=store.createProject({mode:'benchmark',title:'clock',origin:'local fixture',goal:'verify'}).project,legion=new LegionStore(store,p.id)
 t.after(()=>store.close());const graph=store.createGraph(p.id,{taskKey:'T',title:'T',origin:'local',goal:'verify'}),scoped=store.forGraph(p.id,graph.id),step=scoped.addStep(p.id,{role:'soldier',taskKey:'T',description:'work',sourceIds:[graph.originId]}),worker={name:'fixture',backend:'mock' as const},run=scoped.claim(p.id,'execute',worker,step.id),at=Date.now()
 store.finishRun(run.id,'paused');store.setStatus(p.id,'stopped');store.setStatus(p.id,'active');scoped.claim(p.id,'execute',worker,step.id)
 const events=store.db.prepare("SELECT id,type FROM events WHERE project_id=? AND type IN ('execute.started','execute.paused','project.stopped','project.active') ORDER BY id").all(p.id)
 const stamps=[at-30*60000,at-20*60000,at-20*60000,at-60000,at-60000]
 assert.equal(events.length,5)
 events.forEach((event,index)=>store.db.prepare('UPDATE events SET created_at=? WHERE id=?').run(new Date(stamps[index]).toISOString(),Number(event.id)))
 const tactic=legion.tactics(p.id,at)[0]
 assert.equal(tactic.elapsedMs,11*60000,'10 active minutes before pause plus 1 after resume, excluding 19 offline minutes')
 assert.equal(tactic.stalledMinutes,11,'pause is not new evidence and must not erase prior stagnation')
 assert.equal(tactic.recommendation,'second-angle')
})

test('context pressure follows provider usage with an unchanged request header and separates output reserve',async t=>{
 const store=new Store(':memory:'),p=store.createProject({mode:'benchmark',title:'pressure',origin:'local',goal:'verify'}).project,legion=new LegionStore(store,p.id)
 t.after(()=>store.close())
 const g=store.createGraph(p.id,{taskKey:'T',title:'T',origin:'local',goal:'verify'}),s=store.forGraph(p.id,g.id),step=s.addStep(p.id,{role:'soldier',taskKey:'T',description:'run',sourceIds:[g.originId]}),run=s.claim(p.id,'execute',{name:'fixture',backend:'mock'},step.id)
 let pressureTokens=10,measurements=0
 const listeners=new Map<string,any[]>(),scoped={on(name:string,fn:any){listeners.set(name,[...(listeners.get(name)??[]),fn])}}
 const meter={measure(){measurements++;return{totalTokens:10}},contextPressure(){return{pressureTokens,contextWindow:100}}}
 const ctx={get(name:string){return name==='tokenMeter'?meter:{resolveModelInfo(){return{context:{contextWindow:100},defaultMaxTokens:20}}}}}
 const{mountLegionContext}=await import(new URL('../compat/legion-context.mjs',import.meta.url).href)
 mountLegionContext(scoped,ctx,{store,legion,run,message:(text:string)=>text})
 const emit=async(event:any)=>{for(const fn of listeners.get('session/event')!)await fn({},event)}
 await emit({type:'request/header',data:{header:{config:{}}}})
 assert.equal(store.run(run.id).contextPressure!.tokens,30)
 pressureTokens=55;await emit({type:'assistant/message',data:{usage:{inputTokens:55}}})
 const value=store.run(run.id).contextPressure!
 assert.equal(value.inputTokens,55);assert.equal(value.reservedOutputTokens,20);assert.equal(value.tokens,75);assert.equal(value.sample,'provider-usage');assert.equal(measurements,1)
 pressureTokens=5;await emit({type:'assistant/message',data:{usage:{inputTokens:5}}});assert.equal(store.run(run.id).contextPressure!.tokens,25)
})

test('Runs get no STATE reminder; a compaction summary backs up executor handoff but never replaces Planner STATE',async t=>{
 const store=new Store(':memory:'),p=store.createProject({mode:'benchmark',title:'state',origin:'local',goal:'verify'}).project,legion=new LegionStore(store,p.id)
 t.after(()=>store.close())
 const g=store.createGraph(p.id,{taskKey:'T',title:'T',origin:'local',goal:'verify'}),s=store.forGraph(p.id,g.id),worker={name:'fixture',backend:'mock' as const}
 store.addPlanner(p.id,g.id,{description:'plan',sourceIds:[g.originId]})
 const step=s.addStep(p.id,{role:'soldier',taskKey:'T',description:'run',sourceIds:[g.originId]}),plan=s.claim(p.id,'plan',worker),run=s.claim(p.id,'execute',worker,step.id)
 legion.saveState(p.id,plan.id,'planner STATE')
 const{mountLegionContext}=await import(new URL('../compat/legion-context.mjs',import.meta.url).href)
 for(const current of [plan,run]){
  const listeners=new Map<string,any[]>(),scoped={on(name:string,fn:any){listeners.set(name,[...(listeners.get(name)??[]),fn])}},injected:string[]=[]
  const ctx={get(name:string){return name==='tokenMeter'?{contextPressure(){return{pressureTokens:90,contextWindow:100}}}:undefined}}
  mountLegionContext(scoped,ctx,{store,legion,run:current,message:(text:string)=>text})
  await listeners.get('agent/request')![0]({agent:{status:'running',inject:(m:string)=>injected.push(m)}},()=>{})
  for(const event of [{type:'assistant/message'},{type:'compaction/summary',data:{summary:[{type:'text',text:'native summary'}]}},{type:'compaction/end',data:{}}])for(const fn of listeners.get('session/event')!)await fn({},event)
  assert.equal(store.run(current.id).contextPressure!.ratio,0.9);assert.deepEqual(injected,[])
 }
 assert.equal(store.projectGraph(p.id,g.id).planner!.handoff,'planner STATE')
 assert.equal(store.node<any>(p.id,step.id).handoff,'native summary')
})

test('mountLegionContext caches model metadata per (provider, model) and skips saving pressure after run settles', async t => {
 const store=new Store(':memory:'),p=store.createProject({mode:'benchmark',title:'cache-race',origin:'local',goal:'verify'}).project,legion=new LegionStore(store,p.id)
 t.after(()=>store.close())
 const g=store.createGraph(p.id,{taskKey:'T',title:'T',origin:'local',goal:'verify'}),s=store.forGraph(p.id,g.id),step=s.addStep(p.id,{role:'soldier',taskKey:'T',description:'run',sourceIds:[g.originId]}),run=s.claim(p.id,'execute',{name:'fixture',backend:'mock'},step.id)
 let resolveCalls=0,measured=40,releaseSecond:(()=>void)|undefined
 const listeners=new Map<string,any[]>(),scoped={on(name:string,fn:any){listeners.set(name,[...(listeners.get(name)??[]),fn])}}
 const meter={measure(){return{totalTokens:measured}},contextPressure(){return{pressureTokens:measured,contextWindow:100}}}
 const ctx={get(name:string){return name==='tokenMeter'?meter:{async resolveModelInfo(_p:string,model:string){resolveCalls++;if(model==='slow')await new Promise<void>(r=>{releaseSecond=r});return{context:{contextWindow:100},defaultMaxTokens:10}}}}}
 const{mountLegionContext}=await import(new URL('../compat/legion-context.mjs',import.meta.url).href)
 mountLegionContext(scoped,ctx,{store,legion,run,message:(text:string)=>text})
 const emit=async(event:any)=>{for(const fn of listeners.get('session/event')!)await fn({},event)}
 await emit({type:'request/header',data:{header:{config:{provider:'p1',model:'fast'}}}})
 await emit({type:'request/header',data:{header:{config:{provider:'p1',model:'fast'}}}})
 assert.equal(resolveCalls,1,'same (provider, model) must resolve once and hit cache thereafter')
 assert.equal(store.run(run.id).contextPressure!.tokens,50)
 // Simulate Run finishing while an async resolveModelInfo is in flight; stale header must not overwrite settled Run.
 measured=85
 const pending=emit({type:'request/header',data:{header:{config:{provider:'p1',model:'slow'}}}})
 store.finishRun(run.id,'cancelled')
 releaseSecond!()
 await pending
 assert.equal(store.run(run.id).status,'cancelled')
 assert.equal(store.run(run.id).contextPressure!.tokens,50)
})

test('Standard mode bounds permanent credential/request failures across enabled same-role routes without breaking unattended Benchmark recovery', async t => {
  const { Scheduler } = await import('../src/scheduler.ts')
  const { recoveryWorker, recoverableModelFailure } = await import('../src/model-recovery.ts')
  assert.equal(recoverableModelFailure('INVALID_REQUEST'), true)

  const multiConfig = {
    providers: {
      p1: { api: 'openai-completions', baseUrl: 'http://127.0.0.1', models: [{ id: 'm1' }, { id: 'm1-unused' }] },
      p2: { api: 'openai-completions', baseUrl: 'http://127.0.0.1', models: [{ id: 'm2' }] },
      p3: { api: 'openai-completions', baseUrl: 'http://127.0.0.1', models: [{ id: 'm3' }] },
    },
    workers: [
      { name: 'w1', backend: 'mock', provider: 'p1', model: 'm1', enabled: true, roles: ['soldier', 'worker'], maxRunning: 1, priority: 0 },
      { name: 'w2', backend: 'mock', provider: 'p2', model: 'm2', enabled: true, roles: ['soldier', 'worker'], maxRunning: 1, priority: 1 },
      { name: 'w-disabled', backend: 'mock', provider: 'p3', model: 'm3', enabled: false, roles: ['soldier', 'worker'], maxRunning: 1, priority: 2 },
      { name: 'w-cmd', backend: 'mock', provider: 'p3', model: 'm3', enabled: true, roles: ['commander', 'main'], maxRunning: 1, priority: 2 },
    ],
    maxProjectWorkers: 2, maxRunningProjects: 1, maxSteps: null, workspaceRoot: '/unused',
  } as any
  const rotated = recoveryWorker(multiConfig, multiConfig.workers[0], { provider: 'p1', model: 'm1' }, 'worker')
  assert.deepEqual([rotated.provider, rotated.model], ['p2', 'm2'])
  const rotatedBack = recoveryWorker(multiConfig, multiConfig.workers[0], { provider: 'p2', model: 'm2' }, 'worker')
  assert.deepEqual([rotatedBack.provider, rotatedBack.model], ['p1', 'm1'])

  const singleWorkerConfig = {
    ...multiConfig,
    workers: [{ name: 'w1', backend: 'mock', provider: 'p1', model: 'm1', enabled: true, roles: ['soldier', 'worker'], maxRunning: 1, priority: 0 }],
  }
  const fallback = recoveryWorker(singleWorkerConfig, singleWorkerConfig.workers[0], { provider: 'p1', model: 'm1' }, 'worker')
  assert.deepEqual([fallback.provider, fallback.model], ['p1', 'm1-unused'])
  const pollingFiltered = recoveryWorker({
    ...singleWorkerConfig,
    llmPolling: { enabled: true, models: { m1: ['p1'], 'm1-unused': [], m2: ['p2'] } },
  }, singleWorkerConfig.workers[0], { provider: 'p1', model: 'm1' }, 'worker')
  assert.deepEqual([pollingFiltered.provider, pollingFiltered.model], ['p2', 'm2'])

  const store = new Store(':memory:')
  t.after(() => store.close())
  new LegionStore(store)
  const p = store.createProject({ mode: 'standard', title: 'perm-cred', origin: 'local', goal: 'verify' }).project
  const g = store.projectGraphs(p.id)[0]
  if (g.planner) { g.planner.status = 'done'; store.savePlanner(g.planner) }
  const badReqStep = store.forGraph(p.id, g.id).addStep(p.id, { role: 'worker', taskKey: 'T1', description: 'bad req', sourceIds: [g.originId] })
  const authStep = store.forGraph(p.id, g.id).addStep(p.id, { role: 'worker', taskKey: 'T2', description: 'auth fail', sourceIds: [g.originId] })

  const observed: Array<{ stepId: string | null; provider?: string; model?: string }> = []
  const scheduler = new Scheduler(store, multiConfig, async ({ run }) => {
    observed.push({ stepId: run.stepId, provider: run.provider, model: run.model })
    const saved = store.run(run.id)
    saved.failureCode = run.stepId === badReqStep.id ? 'INVALID_REQUEST' : 'AUTH'
    saved.checkpoint = { sessionId: run.id }
    store.saveRun(saved)
    throw new Error(saved.failureCode)
  })
  const settle = async () => { for (let i = 0; i < 12; i++) await new Promise(r => setImmediate(r)) }
  try {
    scheduler.start(); await settle()
    for (let i = 0; i < 5; i++) {
      scheduler.watchdog()
      for (const id of [badReqStep.id, authStep.id]) {
        const next = store.node(p.id, id, 'step') as any
        if (next.status === 'paused' && next.retryAfter) { next.retryAfter = Date.now() - 1; store.saveNode(next); scheduler.wake() }
      }
      await settle()
    }
    const badReqRuns = observed.filter(e => e.stepId === badReqStep.id)
    const authRuns = observed.filter(e => e.stepId === authStep.id)
    assert.equal(badReqRuns.length, 3, 'Standard mode INVALID_REQUEST tries each candidate route once then stops')
    assert.equal(authRuns.length, 3, 'Standard mode AUTH with 2 candidate routes runs initial + 2 bounded recoveries then stops')
    const authRoutes = authRuns.map(r => `${r.provider}/${r.model}`)
    assert.equal(new Set(authRoutes).size, 2)
    assert.notEqual(authRoutes[0], authRoutes[1])
    assert.notEqual(authRoutes[1], authRoutes[2])
    assert.equal((store.node(p.id, badReqStep.id, 'step') as any).status, 'blocked')
    assert.equal((store.node(p.id, authStep.id, 'step') as any).status, 'blocked')
  } finally {
    await scheduler.close()
  }
})

test('HTTP 402 normalizes to QUOTA_EXCEEDED, holds slot until Watchdog recovery, and avoids cascading onto the exhausted route', async t => {
  const { Scheduler } = await import('../src/scheduler.ts')
  const { normalizeFailureCode } = await import('../src/model-recovery.ts')
  assert.equal(normalizeFailureCode({ code: 'PI_AI_ERROR', message: '402 {"error":{"message":"Budget pool quota has been exhausted"}}' }), 'QUOTA_EXCEEDED')
  assert.equal(normalizeFailureCode({ code: 'PI_AI_ERROR', message: 'Error (HTTP 402, request id abc)' }), 'QUOTA_EXCEEDED')
  assert.equal(normalizeFailureCode({ code: 'PI_AI_ERROR', status: 402, message: 'exhausted' }), 'QUOTA_EXCEEDED')
  assert.equal(normalizeFailureCode({ code: 'PI_AI_ERROR', status: 404, message: 'not found 402' }), 'PI_AI_ERROR')
  assert.equal(normalizeFailureCode({ code: 'PI_AI_ERROR', message: '500 request id 402999' }), 'PI_AI_ERROR')

  const store = new Store(':memory:')
  t.after(() => store.close())
  const legion = new LegionStore(store)
  const p = store.createProject({ mode: 'benchmark', title: 'quota-cascade', origin: 'local', goal: 'verify' }).project
  const gA = store.createGraph(p.id, { taskKey: 'A', title: 'A', origin: 'local', goal: 'solve A' })
  const gB = store.createGraph(p.id, { taskKey: 'B', title: 'B', origin: 'local', goal: 'solve B' })
  const config = {
    providers: {
      magpie: { api: 'anthropic-messages', baseUrl: 'http://127.0.0.1', models: [{ id: 'exhausted-m' }, { id: 'healthy-m' }] },
    },
    workers: [
      { name: 'soldier', backend: 'mock', provider: 'magpie', model: 'exhausted-m', enabled: true, roles: ['soldier'], maxRunning: 2, priority: 0 },
    ],
    maxProjectWorkers: 2, maxRunningProjects: 1, maxBenchmarkTasks: 1, maxSteps: 2, workspaceRoot: '/unused',
  } as any
  legion.dispatchBenchmark(p.id, config, false)
  const observed: Array<{ taskKey: string; model?: string }> = []
  const scheduler = new Scheduler(store, config, async ({ run }) => {
    const step = store.node<any>(p.id, run.stepId!, 'step')
    observed.push({ taskKey: step.taskKey, model: run.model })
    if (run.model === 'exhausted-m') {
      const saved = store.run(run.id)
      saved.failureCode = normalizeFailureCode({ code: 'PI_AI_ERROR', message: '402 Budget pool quota has been exhausted' })
      saved.checkpoint = { sessionId: run.id }
      store.saveRun(saved)
      throw new Error('402 Budget pool quota has been exhausted')
    }
    store.forGraph(p.id, step.graphId).addFact(p.id, `solved ${step.taskKey}`, { runId: run.id })
  })
  const settle = async () => { for (let i = 0; i < 12; i++) await new Promise(r => setImmediate(r)) }
  try {
    scheduler.start(); await settle()
    assert.deepEqual(observed, [{ taskKey: 'A', model: 'exhausted-m' }])
    // Before Watchdog runs, A's recoverable failure must still hold the slot and block cascading into B.
    const cap = new LegionStore(store, p.id).questionCapacity(1)
    assert.equal(cap.activeTasks, 1)
    assert.deepEqual(cap.unassignedTaskKeys, ['B'])
    legion.dispatchBenchmark(p.id, config, false)
    assert.equal(store.forGraph(p.id, gB.id).nodes(p.id, ['step']).length, 0)
    // Watchdog rotates A to healthy-m; once A finishes, fresh dispatch of B must skip exhausted-m directly.
    scheduler.watchdog()
    const stepA = store.forGraph(p.id, gA.id).nodes<any>(p.id, ['step'])[0]
    assert.equal(stepA.status, 'paused')
    stepA.retryAfter = Date.now() - 1; store.saveNode(stepA); scheduler.wake()
    await settle()
    assert.equal(store.node<any>(p.id, stepA.id, 'step').status, 'done')
    legion.dispatchBenchmark(p.id, config, false)
    scheduler.wake(); await settle()
    assert.deepEqual(observed, [
      { taskKey: 'A', model: 'exhausted-m' },
      { taskKey: 'A', model: 'healthy-m' },
      { taskKey: 'B', model: 'healthy-m' },
    ])
  } finally {
    await scheduler.close()
  }
})

test('model failover clears pinned reasoning, retries transient errors once before rotating, and hands off poisoned INVALID_REQUEST sessions', async t => {
  const { Scheduler } = await import('../src/scheduler.ts')
  const { recoveryWorker, withRoute } = await import('../src/model-recovery.ts')
  const config = {
    providers: {
      p1: { api: 'anthropic-messages', baseUrl: 'http://127.0.0.1', models: [{ id: 'm1', reasoning: 'max' }, { id: 'm2', reasoning: 'auto_max' }] },
    },
    workers: [
      { name: 'soldier', backend: 'mock', provider: 'p1', model: 'm1', reasoning: 'max', enabled: true, roles: ['soldier'], maxRunning: 2, priority: 0 },
    ],
    maxProjectWorkers: 2, maxRunningProjects: 1, maxBenchmarkTasks: 1, maxSteps: 2, workspaceRoot: '/unused',
  } as any
  assert.equal(recoveryWorker(config, config.workers[0], { provider: 'p1', model: 'm1' }, 'soldier').reasoning, undefined, 'switching models clears original pinned reasoning')
  assert.equal(withRoute(config.workers[0], { provider: 'p1', model: 'm1' }).reasoning, 'max', 'keeping the same model preserves pinned reasoning')

  const store = new Store(':memory:')
  t.after(() => store.close())
  const legion = new LegionStore(store)
  const p = store.createProject({ mode: 'benchmark', title: 'poison-handoff', origin: 'local', goal: 'verify' }).project
  const g = store.createGraph(p.id, { taskKey: 'A', title: 'A', origin: 'local', goal: 'solve A' })
  const step = store.forGraph(p.id, g.id).addStep(p.id, { role: 'soldier', taskKey: 'A', description: 'solve', sourceIds: [g.originId], goalId: g.goalId })
  const seen: Array<{ runId: string; model?: string; reasoning?: string }> = []
  const scheduler = new Scheduler(store, config, async ({ run, worker }) => {
    seen.push({ runId: run.id, model: run.model, reasoning: worker.reasoning })
    if (!run.predecessorRunId) {
      const saved = store.run(run.id)
      saved.failureCode = 'INVALID_REQUEST'
      saved.checkpoint = { sessionId: run.id }
      store.saveRun(saved)
      throw new Error('poisoned session')
    }
    store.forGraph(p.id, g.id).addFact(p.id, 'clean handoff succeeded', { runId: run.id })
  })
  const settle = async () => { for (let i = 0; i < 12; i++) await new Promise(r => setImmediate(r)) }
  try {
    scheduler.start(); await settle()
    // 1st INVALID_REQUEST rotates to m2 with reasoning cleared; 2nd across routes triggers clean handoff.
    for (let i = 0; i < 2; i++) {
      scheduler.watchdog()
      const s = store.node<any>(p.id, step.id, 'step')
      if (s.status === 'paused' && s.retryAfter) { s.retryAfter = Date.now() - 1; store.saveNode(s); scheduler.wake() }
      await settle()
    }
    assert.equal(seen.length, 3)
    assert.deepEqual([seen[0].model, seen[0].reasoning], ['m1', 'max'])
    assert.deepEqual([seen[1].model, seen[1].reasoning], ['m2', undefined])
    assert.notEqual(seen[2].runId, seen[0].runId, 'poisoned INVALID_REQUEST session hands off to a fresh Run')
    assert.equal(store.node<any>(p.id, step.id, 'step').status, 'done')
  } finally {
    await scheduler.close()
  }
})

test('taskTodoPlanner yields ownership past dead blocked Soldier and repeated blocked Soldiers escalate to General', async t => {
  const store = new Store(':memory:'), p = store.createProject({ mode: 'benchmark', title: 'owner-blocked', origin: 'local', goal: 'verify' }).project
  t.after(() => store.close())
  const legion = new LegionStore(store, p.id), g = store.createGraph(p.id, { taskKey: 'A', title: 'A', origin: 'local', goal: 'solve A' })
  const scoped = store.forGraph(p.id, g.id)
  const s1 = scoped.addStep(p.id, { role: 'soldier', taskKey: 'A', description: 'try 1', sourceIds: [g.originId], goalId: g.goalId })
  const r1 = store.claim(p.id, 'execute', { name: 'w', backend: 'mock' }, s1.id)
  store.finishRun(r1.id, 'failed', 'unrecoverable')
  const s2 = scoped.addStep(p.id, { role: 'soldier', taskKey: 'A', description: 'try 2', sourceIds: [g.originId], goalId: g.goalId })
  const r2 = store.claim(p.id, 'execute', { name: 'w', backend: 'mock' }, s2.id)
  assert.equal(store.node<any>(p.id, s1.id, 'step').status, 'blocked')
  // Live s2 must be the taskTodoOwner, not dead blocked s1.
  const { taskTodoOwner } = await import('../src/legion-todos.ts')
  assert.equal(taskTodoOwner(store.node<any>(p.id, s2.id, 'step'), store), true)
  store.finishRun(r2.id, 'failed', 'unrecoverable 2')
  // Move both blocked ends past cooldown; dispatchBenchmark escalates to General after 2 blocked Soldiers.
  for (const id of [s1.id, s2.id]) {
    const s = store.node<any>(p.id, id, 'step'); s.endedAt = new Date(Date.now() - 10 * 60_000).toISOString(); store.saveNode(s)
  }
  legion.dispatchBenchmark(p.id, {
    maxBenchmarkTasks: 1, maxSteps: 3,
    workers: [{ name: 'w', provider: 'mock', model: 'mock', backend: 'mock', enabled: true, roles: ['soldier', 'general'], maxRunning: 2, priority: 0 }],
  } as any, false)
  assert.equal(store.projectGraph(p.id, g.id).planner?.role, 'general')
})

test('a flag count learned after a solo Soldier started brings the General at once, without stopping the Soldier', t => {
  const store = new Store(':memory:'), p = store.createProject({ mode: 'benchmark', title: 'late-flags', origin: 'local', goal: 'verify' }).project
  t.after(() => store.close())
  const legion = new LegionStore(store, p.id), g = store.createGraph(p.id, { taskKey: 'A', title: 'A', origin: 'local', goal: 'solve A' })
  const dispatch = (flags: number | null) => {
    store.db.prepare('INSERT INTO legion_tasks VALUES (?,?,?) ON CONFLICT(project_id,task_key) DO UPDATE SET data=excluded.data').run(p.id, 'A', JSON.stringify({ platformMetadata: { flag_count: flags } }))
    legion.dispatchBenchmark(p.id, { maxBenchmarkTasks: 1, maxSteps: 3, workers: [{ name: 'w', provider: 'mock', model: 'mock', backend: 'mock', enabled: true, roles: ['soldier', 'general'], maxRunning: 2, priority: 0 }] } as any, false)
    return store.projectGraph(p.id, g.id).planner?.role
  }
  assert.equal(dispatch(null), undefined); assert.equal(dispatch(1), undefined)
  const [soldier] = store.nodes<any>(p.id, ['step']); store.claim(p.id, 'execute', { name: 'w', backend: 'mock' }, soldier.id)
  assert.equal(dispatch(3), 'general'); assert.equal(dispatch(3), 'general')
  assert.deepEqual(store.nodes<any>(p.id, ['step']).map(s => s.status), ['running'])
})
