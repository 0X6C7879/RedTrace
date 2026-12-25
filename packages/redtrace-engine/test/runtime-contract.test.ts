import{LegionStore}from'../src/legion-store.ts'
import{legionTools}from'../src/legion-tools.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, symlinkSync, rmSync } from 'node:fs'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { Store } from '../src/store.ts'
import { graphTools, launchContext } from '../src/runner.ts'
import { serveEngine } from '../src/index.ts'
import { executionResult } from '../src/execution-result.ts'
import { resourceTools, verbTask } from '../src/capability-verbs.ts'
import { HttpError } from '../src/types.ts'
import type { EngineConfig, Worker } from '../src/types.ts'
const { executionEvidenceReadGuard } = await import(new URL('../compat/cordis.mjs', import.meta.url).href)
const worker: Worker = {name:'fixture',backend:'mock',provider:'mock',model:'',enabled:true,reason:true,explore:true,bootstrap:false,maxRunning:4,priority:0}

test('Planner respects Mission capacity and Worker cannot complete without confirmed Facts',async()=>{const store=new Store(':memory:');try{const project=store.createProject({title:'fixture',origin:'scope',goal:'check'}).project,g=store.projectGraphs(project.id)[0],planRun=store.forGraph(project.id,g.id).claim(project.id,'plan',worker);const tools=legionTools(store,planRun.id,project.id,2,()=>{}),spawn=tools.find(t=>t.name==='legion_step')!,mission={description:'one',sourceIds:['origin']};await spawn.execute('one',mission);await spawn.execute('two',{...mission,description:'two'});await spawn.execute('queued',{...mission,description:'three'});const step=store.nodes<import('../src/types.ts').Step>(project.id,['step'])[0],run=store.claim(project.id,'execute',worker,step.id),exec=graphTools({store,run,worker,config:{maxSteps:2} as EngineConfig,signal:new AbortController().signal},()=>{});await assert.rejects(exec.find(t=>t.name==='finish_step')!.execute('no',{summary:'no Fact'}),/at least one Fact/);await exec.find(t=>t.name==='submit_fact')!.execute('yes',{title:'Fixture verified',description:'local fixture verified',evidence:[{description:'literal fixture output'}]});await exec.find(t=>t.name==='finish_step')!.execute('done',{summary:'verified'});assert.equal(store.finishRun(run.id,'succeeded').status,'succeeded')}finally{store.close()}})


test('Execute recovery guard and evidence_read retain real-path containment and producer integrity', async () => {
 const root=mkdtempSync(path.join(tmpdir(),'redtrace-read-contract-')),store=new Store(':memory:')
 try {
  const project=store.createProject({title:'fixture',origin:'scope',goal:'check',bootstrap:false}).project
  const foreign=store.createProject({title:'foreign',origin:'scope',goal:'check',bootstrap:false}).project
  const producerStep=store.addStep(project.id,{description:'produce',sourceIds:['origin']}),producer=store.claim(project.id,'execute',worker,producerStep.id)
  const foreignStep=store.addStep(foreign.id,{description:'foreign',sourceIds:['origin']}),foreignRun=store.claim(foreign.id,'execute',worker,foreignStep.id)
  const run=store.claim(project.id,'execute',worker,store.addStep(project.id,{description:'Legion read-only fixture',sourceIds:['origin'],role:'worker',taskKey:'fixture'}).id),cwd=path.join(root,project.id);run.workspaceRoot=cwd;mkdirSync(cwd)
  const output=Buffer.from('{"fixture":"verified"}'),sha=createHash('sha256').update(output).digest('hex'),id='ev-'+sha
  const evidence=path.join(cwd,'.redtrace-output','evidence',producer.id);mkdirSync(evidence,{recursive:true});writeFileSync(path.join(evidence,id+'.json'),output)
  const guard=executionEvidenceReadGuard(path.join(root,'missing-spill'),cwd),read=(file:string)=>guard({name:'read',arguments:{file_path:file}})
  assert.equal(read(path.join(evidence,id+'.json')),undefined)
  mkdirSync(path.join(cwd,'.redtrace-secrets'));writeFileSync(path.join(cwd,'.redtrace-secrets','secret'),'private')
  assert.ok(read(path.join(cwd,'.redtrace-secrets','secret')))
  const outside=path.join(root,'foreign.txt');writeFileSync(outside,'foreign');symlinkSync(outside,path.join(cwd,'escape.txt'))
  assert.ok(read(outside));assert.ok(read(path.join(cwd,'escape.txt')))
  // Planning read guard admits sibling Soldier evidence inside the same task directory while denying other tasks and secrets.
  const taskDir=path.join(cwd,'agents','task-a'),generalCwd=path.join(taskDir,'run-general'),soldierDir=path.join(taskDir,'run-soldier','evidence'),otherTaskFile=path.join(cwd,'agents','task-b','run-other','secret.txt')
  mkdirSync(generalCwd,{recursive:true});mkdirSync(soldierDir,{recursive:true});mkdirSync(path.dirname(otherTaskFile),{recursive:true})
  const siblingEvidence=path.join(soldierDir,'probe.txt'),siblingSecret=path.join(soldierDir,'.env')
  writeFileSync(siblingEvidence,'ok');writeFileSync(siblingSecret,'TOKEN=1');writeFileSync(otherTaskFile,'other')
  const planningGuard=executionEvidenceReadGuard(path.join(root,'missing-spill'),generalCwd,taskDir)
  assert.equal(planningGuard({name:'read',arguments:{file_path:siblingEvidence}}),undefined)
  assert.ok(planningGuard({name:'read',arguments:{file_path:siblingSecret}}))
  assert.ok(planningGuard({name:'read',arguments:{file_path:otherTaskFile}}))
  const tools=graphTools({store,run,worker,config:{workspaceRoot:root,maxSteps:null} as EngineConfig,signal:new AbortController().signal},()=>{}),tool=tools.find(t=>t.name==='evidence_read')!
  const result:any=await tool.execute('read',{run_id:producer.id,id})
  assert.match(result.content[0].text,/verified/)
  await assert.rejects(tool.execute('foreign',{run_id:foreignRun.id,id}),/another Project/)
  writeFileSync(path.join(evidence,id+'.json'),'tampered')
  await assert.rejects(tool.execute('tamper',{run_id:producer.id,id}),/hash mismatch/)
  rmSync(path.join(evidence,id+'.json'));writeFileSync(outside,output);symlinkSync(outside,path.join(evidence,id+'.json'))
  await assert.rejects(tool.execute('escape',{run_id:producer.id,id}),/escapes producer/)
 } finally {store.close();rmSync(root,{recursive:true,force:true})}
})

test('Resource APIs, task polling and routing stay Project-scoped; accepted large results remain complete', async () => {
 const root=mkdtempSync(path.join(tmpdir(),'redtrace-scope-contract-')),engine=await serveEngine({root,port:0,autoStart:false})
 try {
  const a=engine.store.createProject({title:'a',origin:'scope',goal:'check',bootstrap:false}).project,b=engine.store.createProject({title:'b',origin:'scope',goal:'check',bootstrap:false}).project
  const shell=(pid:string|null)=>engine.operations.create(pid,{kind:'webshell',name:'fixture',target:'http://127.0.0.1:9',metadata:{},secret:{},actor_type:'human',actor:'fixture'}).resource
  const own=shell(a.id),foreign=shell(b.id),global=shell(null)
  const task=engine.operations.createTask(a.id,own.id,{action:'command',actor_type:'human',actor:'fixture',arguments:{command:'not-executed'}})
  const output='X'.repeat(2*1024*1024+100)+'END'
  engine.operations.finish(task.id,executionResult(output,0))
  const result:any=engine.store.db.prepare('SELECT * FROM operation_results WHERE task_id=?').get(task.id)
  assert.equal(result.content,output);assert.equal(result.size_bytes,Buffer.byteLength(output));assert.equal(result.sha256,createHash('sha256').update(output).digest('hex'))
  const file=path.join(engine.operations.outputRoot,'webshell','results',`${task.id}-${result.id}.txt`)
  for(let i=0;i<100;i++){try{if(readFileSync(file,'utf8')===output)break}catch{}await new Promise(r=>setTimeout(r,10))}
  assert.equal(readFileSync(file,'utf8'),output)
  assert.throws(()=>engine.operations.createTask(a.id,foreign.id,{action:'command',arguments:{command:'never'},actor_type:'soldier',actor:'fixture'}),/not found in this Project/)
  assert.throws(()=>engine.operations.createTask(a.id,global.id,{action:'command',arguments:{command:'never'},actor_type:'soldier',actor:'fixture'}),/not found in this Project/)
  await assert.rejects(verbTask({operations:engine.operations},task.id,b.id),/not found in this Project/)
  const run=engine.store.claim(a.id,'execute',worker,engine.store.addStep(a.id,{description:'Resource isolation fixture',sourceIds:['origin']}).id),list=resourceTools({store:engine.store,run,worker,config:{} as EngineConfig,signal:new AbortController().signal},{operations:engine.operations})
  assert.equal((await list.find(t=>t.name==='resource_list')!.execute('list',{}) as any).details.resources.length,1)
  await assert.rejects(list.find(t=>t.name==='resource_get')!.execute('foreign',{resource_id:foreign.id}),/not found in this Project/)
  const url=`http://127.0.0.1:${(engine.server.address() as {port:number}).port}`
  for(const route of [`/projects/${b.id}/resources/${own.id}`,`/projects/${b.id}/operations/tasks/${task.id}`,`/projects/${b.id}/operations/results/${result.id}`]) assert.equal((await fetch(url+route)).status,404)
  assert.equal((await fetch(url+'/projects/_global/resources',{headers:{'x-redtrace-worker':'fixture'}})).status,403)
  const inventory:any=await (await fetch(url+'/projects/_global/resources')).json();assert.equal(inventory.resources.length,3)
  const scoped:any=await (await fetch(url+`/projects/${a.id}/resources`)).json();assert.equal(scoped.resources.length,1)
  const events:any=await (await fetch(url+`/projects/${b.id}/operations/audit`)).json();assert.ok(events.events.every((e:any)=>e.project_id===b.id))
  const addAudit=(project:string,action:string)=>engine.operations.audit(project,null,null,{actor:'fixture'},action,'succeeded')
  addAudit(a.id,'c2.fixture');addAudit(b.id,'c2.fixture');addAudit(a.id,'operation.fixture');addAudit(b.id,'operation.fixture')
  const bC2=Number(engine.store.db.prepare("SELECT MAX(id) id FROM resource_audit_events WHERE project_id=? AND action='c2.fixture'").get(b.id)!.id)
  assert.equal((await fetch(`${url}/projects/${a.id}/operations/audit/${bC2}`,{method:'DELETE'})).status,404)
  assert.equal(Number(engine.store.db.prepare('SELECT COUNT(*) n FROM resource_audit_events WHERE id=?').get(bC2)!.n),1)
  const clearProject=await fetch(`${url}/projects/${a.id}/operations/audit`,{method:'DELETE'}),projectResult:any=await clearProject.json()
  assert.equal(projectResult.deleted,1)
  assert.equal(Number(engine.store.db.prepare("SELECT COUNT(*) n FROM resource_audit_events WHERE action='c2.fixture'").get()!.n),1)
  assert.equal(Number(engine.store.db.prepare("SELECT COUNT(*) n FROM resource_audit_events WHERE action='operation.fixture'").get()!.n),2)
  const clearGlobal:any=await (await fetch(`${url}/projects/_global/operations/audit`,{method:'DELETE'})).json()
  assert.equal(clearGlobal.deleted,1)
  assert.equal(Number(engine.store.db.prepare("SELECT COUNT(*) n FROM resource_audit_events WHERE action='c2.fixture'").get()!.n),0)
 } finally {await engine.close();rmSync(root,{recursive:true,force:true})}
})
