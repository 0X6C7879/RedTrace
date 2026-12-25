import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {Store} from '../src/store.ts'
import {LegionStore} from '../src/legion-store.ts'
import {legionTools} from '../src/legion-tools.ts'
import {graphTools} from '../src/runner.ts'
import {benchmarkInstance,discoverBenchmarkTasks,finishBenchmarkTask} from '../src/benchmark.ts'
import {domainTools} from '../../redtrace-dsh/src/tool-domains.ts'
import type {EngineConfig,Step,Goal} from '../src/types.ts'
const worker={name:'fixture',backend:'mock' as const,provider:'mock',model:'mock',enabled:true,priority:0,maxRunning:10}

test('completed-task recovery wakes only its existing Planner and never requeues parked attacks',()=>{
 const store=new Store(':memory:');try{
  const p=store.createProject({mode:'benchmark',title:'cleanup recovery',origin:'fixture',goal:'verify'}).project,g=store.createGraph(p.id,{taskKey:'T',title:'T',origin:'fixture',goal:'verify'}),scoped=store.forGraph(p.id,g.id),l=new LegionStore(store,p.id)
  store.addPlanner(p.id,g.id,{description:'plan',sourceIds:[g.originId]});const run=scoped.claim(p.id,'plan',worker);store.completePlanning(run.id,0,'waiting');store.finishRun(run.id,'succeeded')
  const attack=scoped.addStep(p.id,{description:'old attack',role:'soldier',taskKey:'T',sourceIds:[g.originId]});store.db.prepare('INSERT INTO legion_tasks VALUES (?,?,?)').run(p.id,'T',JSON.stringify({platformCompleted:true}))
  l.park(p.id,'T','cleanup blocked','executor repaired');l.reactivate(p.id,'T','executor repaired')
  assert.equal(store.projectGraph(p.id,g.id).planner!.status,'pending');assert.equal(store.node<Step>(p.id,attack.id,'step').status,'cancelled');assert.equal(store.node<Goal>(p.id,g.goalId,'goal').status,'open')
  assert.throws(()=>l.spawn(p.id,{role:'soldier',taskKey:'T',description:'repeat solved task',sourceIds:[g.originId]}),/platform-completed/)
 }finally{store.close()}
})

test('Commander dispatches without classification but cannot manipulate task platforms',async()=>{
 const store=new Store(':memory:');try{
 const p=store.createProject({mode:'benchmark',title:'boundary',origin:'local fixture',goal:'verify'}).project,l=new LegionStore(store,p.id),g=store.createGraph(p.id,{taskKey:'T',title:'T',origin:'local',goal:'verify'})
 l.claimCommand();const tools=domainTools(legionTools(store,'commander',p.id,1,()=>{}))
 assert(!tools.some(t=>['legion_instance','legion_evidence_read','tsecbench_task','tsecbench_submit','legion_experience','legion_platform'].includes(t.name)))
 const inspectActions=JSON.parse(JSON.stringify(tools.find(t=>t.name==='legion_inspect')!.parameters)).properties.action.enum
 for(const action of ['platform','run','node'])assert(inspectActions.includes(action),action)
 // The model only sees the merged text: contracts written on the member tools must survive the merge.
 const task=tools.find(t=>t.name==='legion_task')!
 for(const rule of [/换角度增援/,/unique_code/,/submit CODE --flag=/,/start CODE \/ close CODE/,/省略=no_unstarted_tasks/])assert.match(task.description,rule)
 assert.doesNotMatch(JSON.stringify(task.parameters),/specialist|escalationReason/)
 assert.equal(l.spawn(p.id,{role:'soldier',taskKey:'T',description:'direct dispatch',sourceIds:[g.originId]}).role,'soldier')
 assert.throws(()=>l.spawn(p.id,{role:'scout' as never,taskKey:'T',description:'retired role',sourceIds:[g.originId]}),/Scout is retired/)
 }finally{store.close()}
})

test('internal TSecBench cleanup still blocks on unsettled peers', async () => {
 const root=mkdtempSync(path.join(os.tmpdir(),'platform-cleanup-')),store=new Store(':memory:')
 try {
  const dir=path.join(root,'skills/tsecbench-api');mkdirSync(dir+'/scripts',{recursive:true})
  writeFileSync(dir+'/scripts/tsecbench.py','import json,sys\nassert sys.argv[1:] == ["close","T"]\nprint(json.dumps({"closed":True}))\n')
  const p=store.createProject({mode:'benchmark',title:'platform fixture',origin:'TSecBench local fixture',goal:'verify'}).project
  const g=store.createGraph(p.id,{taskKey:'T',title:'T',origin:'local',goal:'verify'}), scope=store.forGraph(p.id,g.id)
  const step=scope.addStep(p.id,{role:'soldier',taskKey:'T',description:'fixture',sourceIds:[g.originId]})
  const run=scope.claim(p.id,'execute',worker,step.id), config={workspaceRoot:root+'/workspaces'} as EngineConfig
  store.setBenchmarkHosts(p.id,'T',['127.0.0.1:9001'])
  await assert.rejects(benchmarkInstance(store,config,p.id,'T','close'),/every task execution/)
  assert.deepEqual(store.project(p.id).benchmarkHosts?.T,['127.0.0.1:9001'])
  store.finishRun(run.id,'cancelled')
  assert.deepEqual(await benchmarkInstance(store,config,p.id,'T','close'),{closed:true})
  assert.equal(store.project(p.id).benchmarkHosts?.T,undefined)
 } finally {store.close();rmSync(root,{recursive:true,force:true})}
})

for(const closed of [true,false])test('CLI-started completed instance is closed before code accepts the task; closed='+closed,async t=>{
 const root=mkdtempSync(path.join(os.tmpdir(),'cli-instance-accept-')),store=new Store(':memory:'),dir=path.join(root,'skills/tsecbench-api/scripts')
 t.after(()=>{store.close();rmSync(root,{recursive:true,force:true})});mkdirSync(dir,{recursive:true})
 writeFileSync(dir+'/tsecbench.py',`import json,sys,pathlib
p=pathlib.Path(__file__).with_suffix('.calls')
with p.open('a') as f: f.write(' '.join(sys.argv[1:])+'\\n')
if sys.argv[1:] == ['list']:
 print(json.dumps({'ok':True,'challenges':[{'unique_code':'T','is_completed':True,'container_status':'available','container_addr':['127.0.0.1:9001']}]}))
else:
 assert sys.argv[1:] == ['close','T']
 print(json.dumps({'closed':${closed?'True':'False'}}))
`)
 const p=store.createProject({mode:'benchmark',title:'CLI lifecycle',origin:'TSecBench fixture',goal:'verify'}).project,g=store.createGraph(p.id,{taskKey:'T',title:'T',origin:'local',goal:'verify'}),scoped=store.forGraph(p.id,g.id)
 new LegionStore(store);const step=scoped.addStep(p.id,{role:'soldier',taskKey:'T',description:'own task',sourceIds:[g.originId]}),run=scoped.claim(p.id,'execute',worker,step.id)
 assert.equal(store.project(p.id).benchmarkHosts,undefined,'CLI start is not tracked by legacy managed hosts')
 const config={workspaceRoot:root+'/workspaces'} as EngineConfig,record=()=>JSON.parse(String(store.db.prepare('SELECT data FROM legion_tasks WHERE project_id=? AND task_key=?').get(p.id,'T')!.data)),legion=new LegionStore(store,p.id)
 await discoverBenchmarkTasks(store,config,p.id);store.finishRun(run.id,'succeeded')
 if(closed)await finishBenchmarkTask(store,config,p.id,'T')
 else{
  await assert.rejects(finishBenchmarkTask(store,config,p.id,'T'),/close is unconfirmed/)
  await finishBenchmarkTask(store,config,p.id,'T')
  assert.equal(record().closeFailures,1,'only the watchdog retries a failed close')
  for(let i=0;i<3;i++)await assert.rejects(finishBenchmarkTask(store,config,p.id,'T',{retry:true}),/close is unconfirmed/)
  assert.equal(legion.messages(p.id,'commander').length,1,'reported once');assert.match(legion.boardSummary().lines.join('\n'),/close-failed/)
 }
 assert.equal(scoped.node<Goal>(p.id,g.goalId,'goal').status,closed?'achieved':'open')
 assert.equal(record().platformInstance.status,closed?'stopped':'available','confirmed close must update Board immediately')
 assert.equal(readFileSync(dir+'/tsecbench.calls','utf8'),'list\n'+'list\nclose T\n'.repeat(closed?1:4))
})
