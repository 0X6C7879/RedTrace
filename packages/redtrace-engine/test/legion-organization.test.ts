import {spawnTask} from './task-fixture.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Store } from '../src/store.ts'
import { LegionStore } from '../src/legion-store.ts'
import { benchmarkInstance } from '../src/benchmark.ts'
import { Scheduler } from '../src/scheduler.ts'
import { launchContext } from '../src/runner.ts'
import type { EngineConfig, Step } from '../src/types.ts'
import { executorRole } from '../../redtrace-dsh/src/roles.ts'
const worker={name:'soldier',roles:['soldier','worker'] as const,provider:'mock',model:'mock',backend:'mock' as const,enabled:true,maxRunning:2,priority:0}
const config=(root:string):EngineConfig=>({workers:[{...worker,roles:['soldier','worker']}],providers:{},maxProjectWorkers:3,maxRunningProjects:1,maxSteps:null,decideTimeout:10,executeTimeout:10,concludeTimeout:1,bootstrapTimeout:10,bootstrapConcludeTimeout:1,workspaceRoot:path.join(root,'workspaces')})
function fixture(t:any){const root=mkdtempSync(path.join(os.tmpdir(),'legion-organization-')),store=new Store(path.join(root,'engine.db')),legion=new LegionStore(store),project=store.createProject({title:'fixture',origin:'TSecBench authorized local platform fixture only',goal:'verified result'}).project;t.after(()=>{store.close();rmSync(root,{recursive:true,force:true})});return{root,store,legion,project}}

test('tactics use a union of actual Run intervals rather than double-counting simultaneous squads',t=>{
 const{store}=fixture(t),project=store.createProject({mode:'benchmark',title:'tactics',origin:'fixture',goal:'verify'}).project,legion=new LegionStore(store,project.id);store.createGraph(project.id,{taskKey:'a',title:'a',origin:'fixture',goal:'verify'});for(let i=0;i<2;i++){const step=spawnTask(legion,project.id,{role:'soldier',taskKey:'a',description:'squad '+i,sourceIds:['origin']}),run=store.claim(project.id,'execute',worker,step.id);run.startedAt='2026-01-01T00:00:00.000Z';run.endedAt='2026-01-01T00:10:00.000Z';run.status='cancelled';store.saveRun(run)}assert.equal(legion.tactics(project.id)[0].elapsedMs,600000)
})
test('historical classification is an observation, never a task admission gate',t=>{
 const{store}=fixture(t),p=store.createProject({mode:'benchmark',title:'routing',origin:'local',goal:'verify'}).project,l=new LegionStore(store,p.id),g=store.createGraph(p.id,{taskKey:'A',title:'A',origin:'local',goal:'verify'})
 store.db.prepare('INSERT INTO legion_tasks VALUES (?,?,?)').run(p.id,'A',JSON.stringify({difficulty:'hard',classifiedAt:'legacy',factIds:[]}))
 assert.equal(l.spawn(p.id,{role:'soldier',taskKey:'A',description:'direct',sourceIds:[g.originId]}).role,'soldier')
 assert.equal(l.tactics(p.id)[0].classification.difficulty,'hard')
})

for(const mode of ['standard','benchmark'] as const)test(`${mode} permits new Missions with ten minutes left and rejects them after the deadline`,t=>{
 const{store}=fixture(t),project=store.createProject({mode,title:'budget',origin:'fixture',goal:'verify'}).project,legion=new LegionStore(store,project.id)
 if(mode==='benchmark')store.createGraph(project.id,{taskKey:'a',title:'a',origin:'fixture',goal:'verify'})
 legion.setDeadline(Date.now()+10*60000);assert.equal(legion.budget().phase,'submission')
 assert.equal(spawnTask(legion,project.id,{role:executorRole(mode),taskKey:'a',description:'still useful',sourceIds:['origin']}).role,executorRole(mode))
 legion.saveCampaign({...legion.campaign(),deadline:Date.now()-1});assert.equal(legion.budget().phase,'ended')
 assert.throws(()=>spawnTask(legion,project.id,{role:executorRole(mode),taskKey:'a',description:'late',sourceIds:['origin']}),/Campaign has ended/)
})
test('instance close rejects live, pending and unknown task execution, then uses the actual SDK process',async t=>{
 const{root,store,legion,project}=fixture(t),dir=path.join(root,'skills/tsecbench-api/scripts');mkdirSync(dir,{recursive:true});writeFileSync(path.join(dir,'tsecbench.py'),"import sys,json\na=sys.argv[1];c=sys.argv[2] if len(sys.argv)>2 else '';print(json.dumps({'ok':True,a:({'unique_code':c,'container_addr':['127.0.0.1:9090']} if a=='start' else {'unique_code':c,'closed':True})}))\n")
 const cfg=config(root),started=await benchmarkInstance(store,cfg,project.id,'a','start');assert.deepEqual(started.container_addr,['127.0.0.1:9090']);const s=spawnTask(legion,project.id,{role:'worker',taskKey:'a',description:'work',sourceIds:['origin']});await assert.rejects(benchmarkInstance(store,cfg,project.id,'a','close'),/Park pending/);const r=store.claim(project.id,'execute',worker,s.id);await assert.rejects(benchmarkInstance(store,cfg,project.id,'a','close'),/stopped/);store.finishRun(r.id,'unknown');await assert.rejects(benchmarkInstance(store,cfg,project.id,'a','close'),/unknown/);const old=store.run(r.id);old.status='cancelled';store.saveRun(old);assert.equal((await benchmarkInstance(store,cfg,project.id,'a','close')).closed,true);assert.equal(store.project(project.id).benchmarkHosts?.a,undefined)
})
test('requested handoff waits for every tool result and the next Run receives STATE and predecessor',t=>{
 const{store,legion,project}=fixture(t),s=spawnTask(legion,project.id,{role:'worker',taskKey:'a',description:'relay',sourceIds:['origin']}),r=store.claim(project.id,'execute',worker,s.id);r.pendingTools=['call'];store.saveRun(r);legion.queueHandoff(r.id,'confirmed STATE');legion.settleHandoff(r.id);assert.equal(store.node<Step>(project.id,s.id).status,'running');r.pendingTools=[];store.saveRun(r);legion.settleHandoff(r.id);assert.equal(store.node<Step>(project.id,s.id).status,'parked');store.finishRun(r.id,'cancelled');legion.completeHandoff(project.id,s.id);const next=store.claim(project.id,'execute',worker,s.id);assert.notEqual(next.id,r.id);assert.equal(next.predecessorRunId,r.id);assert.equal((launchContext(store,next.id) as any).handoff.confirmedState,'confirmed STATE')
})
test('Scheduler automatically launches a fresh Run only after old relay execution has settled',async t=>{
 const{root,store,legion,project}=fixture(t),s=spawnTask(legion,project.id,{role:'worker',taskKey:'a',description:'relay',sourceIds:['origin']});let count=0;let done!:()=>void;const finished=new Promise<void>(r=>done=r);const scheduler=new Scheduler(store,config(root),async({run,signal})=>{count++;if(count===1){const stopped=new Promise<void>(r=>signal.addEventListener('abort',()=>r(),{once:true}));legion.requestHandoff(run.id,'known relay state');await stopped}else{store.addFact(project.id,'verified after relay',{runId:run.id});done()}});scheduler.start();await finished;await scheduler.close();const runs=store.runs(project.id);assert.equal(runs.length,2);assert.equal(runs[0].status,'cancelled');assert.equal(runs[1].predecessorRunId,runs[0].id)
})

test('an unconfirmed platform close retains the instance and reports the actual result',async t=>{const{root,store,project}=fixture(t),dir=path.join(root,'skills/tsecbench-api/scripts');mkdirSync(dir,{recursive:true});writeFileSync(path.join(dir,'tsecbench.py'),"import json\nprint(json.dumps({'ok':True,'close':{'unique_code':'a','closed':False}}))\n");store.setBenchmarkHosts(project.id,'a',['127.0.0.1:9090']);await assert.rejects(benchmarkInstance(store,config(root),project.id,'a','close'),/unconfirmed/);assert.deepEqual(store.project(project.id).benchmarkHosts?.a,['127.0.0.1:9090'])})

test('configured same-role model routes upgrade and downgrade via fresh Runs without changing capacity',async t=>{const{root,store,legion,project}=fixture(t);spawnTask(legion,project.id,{role:'worker',taskKey:'models',description:'configured model relay',sourceIds:['origin']});const cfg=config(root);cfg.workers=[{...worker,name:'low',model:'low-model',roles:['worker'],priority:0},{...worker,name:'high',model:'high-model',roles:['worker'],priority:1}];const selected:string[]=[];let finish!:()=>void;const done=new Promise<void>(r=>finish=r),scheduler=new Scheduler(store,cfg,async({run,worker,signal})=>{selected.push(worker.name);if(selected.length<3){const stopped=new Promise<void>(r=>signal.addEventListener('abort',()=>r(),{once:true}));legion.requestHandoff(run.id,'confirmed STATE '+selected.length,selected.length===1?'high':'low');await stopped}else{store.addFact(project.id,'verified after model downgrade',{runId:run.id});finish()}});try{scheduler.start();await done}finally{await scheduler.close()}assert.deepEqual(selected,['low','high','low']);const runs=store.runs(project.id);assert.equal(new Set(runs.map(r=>r.id)).size,3);assert.equal(runs[1].predecessorRunId,runs[0].id);assert.equal(runs[2].predecessorRunId,runs[1].id)})

test('Commander shares Worker capacity and releases it without reserving an extra slot',async t=>{const{root,store,legion,project}=fixture(t),cfg=config(root);cfg.workers=[{...worker,name:'shared',roles:['main','worker'],maxRunning:2}];for(let i=0;i<2;i++)spawnTask(legion,project.id,{role:'worker',taskKey:'capacity-'+i,description:'bounded work',sourceIds:['origin']});const c=legion.claimCommand();legion.saveCampaign({...c,workerName:'shared'});let release!:()=>void;const wait=new Promise<void>(r=>release=r),scheduler=new Scheduler(store,cfg,async()=>wait);try{scheduler.start();for(let i=0;i<20;i++)await new Promise(r=>setImmediate(r));assert.equal(scheduler.activeRuns.length,1);assert.equal(scheduler.commanderRunning,true);legion.finishCommand({},'release configured command capacity');scheduler.wake();for(let i=0;i<20;i++)await new Promise(r=>setImmediate(r));assert.equal(scheduler.activeRuns.length,2)}finally{release();await scheduler.close()}})
