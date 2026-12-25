import test from 'node:test'
import assert from 'node:assert/strict'
import { Store } from '../src/store.ts'
import { LegionStore } from '../src/legion-store.ts'
import type { ParkTrigger } from '../src/legion-store.ts'
import { legionTools } from '../src/legion-tools.ts'
import { launchContext } from '../src/runner.ts'
import { legionMission } from '../src/legion-missions.ts'
import { executorRole } from '../../redx-dsh/src/roles.ts'
import type { Goal } from '../src/types.ts'

const worker={name:'fixture',backend:'mock' as const}
function fixture(t:any) {
  const store=new Store(':memory:'),p=store.createProject({mode:'benchmark',title:'fixture',origin:'local only',goal:'verify'}).project,legion=new LegionStore(store,p.id)
  const graph=store.createGraph(p.id,{taskKey:'b-02',title:'fixture',origin:'local',goal:'verify'})
  store.db.prepare('INSERT INTO legion_tasks VALUES (?,?,?)').run(p.id,'b-02',JSON.stringify({platformMetadata:{flag_count:6,correct_flag_count:4,is_completed:false},platformInstance:{status:'stopped',hosts:[]}}))
  const planner=legion.spawn(p.id,{role:'general',taskKey:'b-02',description:'fixture',sourceIds:[graph.originId]})
  const scoped=store.forGraph(p.id,graph.id)
  const park=(resumeWhen?:ParkTrigger[])=>legion.park(p.id,'b-02','original blocker','original resume text',resumeWhen)
  const record=()=>JSON.parse(String(store.db.prepare('SELECT data FROM legion_tasks WHERE project_id=? AND task_key=?').get(p.id,'b-02')!.data))
  const line=()=>legion.boardSummary('b-02').lines[0]
  const events=()=>store.events(p.id).filter(e=>e.type==='legion.park_ready')
  t.after(()=>store.close())
  return{store,p,legion,graph,planner,scoped,park,record,line,events}
}

test('4/6 + open Goal + other tasks terminal exposes one readiness edge; only Commander reactivates',async t=>{
  const f=fixture(t),other=f.store.createGraph(f.p.id,{taskKey:'other',title:'other',origin:'local',goal:'verify'})
  f.park(['other_tasks_terminal'])
  assert.equal(f.line(),'b-02 parked · 4/6 · wake:no · waiting:other-tasks-terminal')
  const goal=f.store.node<Goal>(f.p.id,other.goalId,'goal')
  f.store.updateGoal(f.p.id,other.goalId,{status:'cancelled',expectedVersion:goal.version??1})
  assert.equal(f.line(),'b-02 parked · 4/6 · wake:yes · trigger:other-tasks-terminal')
  assert.equal(f.legion.questionCapacity().unassignedTaskKeys.includes('b-02'),false)
  assert.equal(f.legion.tactics(f.p.id).find(t=>t.taskKey==='b-02')!.recommendation,'parked')
  assert.equal(f.events().length,1);f.line();new LegionStore(f.store,f.p.id).boardSummary();assert.equal(f.events().length,1)
  assert.equal(f.store.projectGraph(f.p.id,f.graph.id).planner!.status,'parked','Board cannot schedule the task')
  assert.throws(()=>f.scoped.claim(f.p.id,'plan',worker),/Planner is not ready/)
  f.legion.claimCommand()
  const tool=legionTools(f.store,'commander',f.p.id,null,()=>{}).find(t=>t.name==='legion_reactivate')!
  await tool.execute('wake',{taskKey:'b-02',reason:'observed readiness'})
  assert.equal(f.store.projectGraph(f.p.id,f.graph.id).planner!.status,'pending')
  assert.equal(f.store.node<Goal>(f.p.id,f.graph.goalId,'goal').status,'open')
})

for(const trigger of ['platform_progress','instance_changed','new_fact','manual'] as ParkTrigger[])test(trigger+' waits for its structured observation, not text/STATE/submissions',t=>{
  const f=fixture(t);f.park([trigger]);assert.match(f.line(),/wake:no/)
  f.legion.saveState(f.p.id,'commander','trigger satisfied: resume now')
  f.store.db.prepare("UPDATE legion_tasks SET data=json_set(data,'$.submissionAccepted',json('true'),'$.submissionAttemptedAt','now') WHERE project_id=?").run(f.p.id)
  assert.match(f.line(),/wake:no/);assert.equal(f.events().length,0)
  switch(trigger) {
    case 'platform_progress': f.store.db.prepare("UPDATE legion_tasks SET data=json_set(data,'$.platformMetadata.correct_flag_count',5) WHERE project_id=?").run(f.p.id);break
    case 'instance_changed': f.store.db.prepare("UPDATE legion_tasks SET data=json_set(data,'$.platformInstance.status','available') WHERE project_id=?").run(f.p.id);break
    case 'new_fact': f.scoped.addFact(f.p.id,'new observed fixture',{evidence:[{description:'local observation'}]});break
  }
  assert.match(f.line(),trigger==='manual'?/wake:no/:/wake:yes/)
  f.line();assert.equal(f.events().length,trigger==='manual'?0:1)
})

test('STATE cannot replace audit conditions; legacy Park without structured triggers is manual',t=>{
  const f=fixture(t),run=f.scoped.claim(f.p.id,'plan',worker)
  f.park(['platform_progress']);const original=f.record().park
  f.legion.saveState(f.p.id,run.id,'new STATE: wait for something different')
  f.legion.saveState(f.p.id,'commander','new allocation STATE')
  assert.deepEqual(f.record().park,original)
  const board=f.legion.boardSummary('b-02')
  assert.doesNotMatch(JSON.stringify(board),/original blocker|original resume text|handoff|Fact|goalId/)
  assert.deepEqual(f.legion.boardSummary('b-02',true).platformRecords![0].park,original)
  f.store.db.prepare("UPDATE legion_tasks SET data=json_remove(data,'$.park') WHERE project_id=?").run(f.p.id)
  f.scoped.addFact(f.p.id,'new fixture',{evidence:[{description:'observed'}]})
  assert.equal(f.line(),'b-02 parked · 4/6 · wake:no · waiting:manual')
})

test('General succeeded is a round boundary, not Goal acceptance; next Planner gets just platform progress',t=>{
  const f=fixture(t),first=f.scoped.claim(f.p.id,'plan',worker)
  f.store.finishRun(first.id,'succeeded')
  f.scoped.addFact(f.p.id,'next stage observation',{evidence:[{description:'observed locally'}]})
  f.store.db.prepare("UPDATE events SET created_at=? WHERE type='fact.added'").run(new Date(Date.now()-1000).toISOString())
  const next=f.scoped.claim(f.p.id,'plan',worker),context=launchContext(f.scoped,next.id) as any
  assert.notEqual(next.id,first.id,'completed round starts a fresh Planner Run');assert.equal(context.goal.status,'open')
  assert.equal(context.platformProgress,'4/6 (platform, not local submissions)')
  const incremental=launchContext(f.scoped,next.id,null,true) as any
  assert.equal(incremental.platformProgress,context.platformProgress)
  assert.equal(context.board,undefined);assert.equal(incremental.board,undefined)
})

test('effective Native missions require discriminating experiments and preserve Soldier session boundaries',()=>{
  for(const [role,mode] of [['general','benchmark'],['planner','standard'],['soldier','benchmark']] as const) {
    const prompt=legionMission(role,mode)
    const rules=[role==='soldier'?'每个目标先定':'每个未完 Todo 先定','验收条件','首个缺失的能力/权限/凭据/连接/目标状态','最便宜的区分实验','失败方法没有新假设不重做','超时和拒绝连接属传输失败，输出截断属执行不完整，都不是目标否定']
    for(const rule of [...rules,'传输失败/认证失败/执行不完整/目标否定/新证据/会话丢失'])assert(prompt.includes(rule),rule)
  }
  for(const mode of ['benchmark','standard'] as const)for(const planning of [false,true]) {
    const prompt=legionMission(executorRole(mode),mode,planning)
    for(const rule of ['需要交互 stdin 才用 terminal','不跨 Run','WebShell/SSH/TCP 通道直接复用','bash 一次性命令','长命令用 run_in_background'])assert(prompt.includes(rule),rule)
  }
})


test('Commander Park schema accepts structured triggers and rejects unknown or empty conditions',async t=>{
  const f=fixture(t);f.legion.claimCommand()
  const park=legionTools(f.store,'commander',f.p.id,null,()=>{}).find(t=>t.name==='legion_park')!
  const args={taskKey:'b-02',reason:'blocked',resumeCondition:'audit text'}
  for(const resumeWhen of [[],['unknown']])await assert.rejects(park.execute('invalid',{...args,resumeWhen}))
  await park.execute('park',{...args,resumeWhen:['platform_progress','new_fact']})
  assert.deepEqual(f.record().park.resumeWhen,['platform_progress','new_fact'])
  assert.match(f.line(),/wake:no/)
  f.store.db.prepare("UPDATE legion_tasks SET data=json_set(data,'$.platformMetadata.correct_flag_count',6,'$.platformMetadata.is_completed',json('true')) WHERE project_id=?").run(f.p.id)
  assert.equal(f.line(),'b-02 platform-completed · 6/6 · wake:yes · trigger:platform-progress')
  assert.equal(f.events().length,1)
})
