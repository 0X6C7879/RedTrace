import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdirSync,mkdtempSync,rmSync,unlinkSync,writeFileSync} from 'node:fs'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import {Configuration} from '../src/config.ts'
import {Store} from '../src/store.ts'
import {Scheduler} from '../src/scheduler.ts'
import {runMock} from '../src/runner.ts'
import {LegionStore} from '../src/legion-store.ts'
import type {GraphEvent,Step} from '../src/types.ts'

const worker={name:'mock',backend:'mock' as const}
const turn=()=>new Promise<void>(resolve=>setImmediate(resolve))
const payload=(event:GraphEvent)=>event.payload as Record<string,unknown>
const sha256=(value:string|Buffer)=>createHash('sha256').update(value).digest('hex')
async function fingerprint(store:Store,projectId:string,runId:string) {
  const deadline=Date.now()+5000
  let events:GraphEvent[]=[]
  do {
    events=store.events(projectId).filter(event=>event.type==='run.fingerprint'&&payload(event).runId===runId)
    if(events.length)break
    await new Promise(resolve=>setTimeout(resolve,5))
  } while(Date.now()<deadline)
  assert.equal(events.length,1,'one fingerprint completes for each Run')
  return payload(events[0])
}
function terminal(event:GraphEvent) {
  const value=payload(event)
  for(const key of ['status','failureCode','cancelReason','timedOut','endedAt'])assert(Object.hasOwn(value,key),`${event.type} missing ${key}`)
  assert.equal(typeof value.status,'string');assert.equal(typeof value.timedOut,'boolean')
  assert.equal(typeof value.endedAt,'string');assert(Number.isFinite(Date.parse(value.endedAt as string)))
  return value
}

for(const mode of ['standard','benchmark'] as const)test(`${mode} Mock execution persists fingerprints and complete lifecycle metadata`,async()=>{
  const root=mkdtempSync(path.join(os.tmpdir(),'redtrace-instrumentation-')),configuration=new Configuration(root)
  configuration.initialize();configuration.commit(configuration.read().revision,raw=>{raw.workers=[{name:'mock',provider:'mock',roles:['soldier','worker'],max_running:1}]})
  const store=new Store(path.join(root,'engine.db')),config=configuration.resolvedSnapshot().config,scheduler=new Scheduler(store,config,runMock)
  try {
    const project=store.createProject({mode,title:'Instrumentation fixture',origin:'PRIVATE_SCOPE_BODY',goal:'Verify deterministic output'}).project
    const graph=mode==='benchmark'?store.createGraph(project.id,{taskKey:'fixture-task',title:'Fixture task',origin:'PRIVATE_TASK_BODY',goal:'Verify deterministic output'}):store.projectGraphs(project.id)[0]
    const scoped=store.forGraph(project.id,graph.id),step=scoped.addStep(project.id,{description:'PRIVATE_COMMAND_BODY',sourceIds:[graph.originId]})
    scheduler.start()
    for(let i=0;i<100&&!store.runs(project.id).some(run=>run.status==='succeeded');i++)await turn()
    const [run]=store.runs(project.id)
    assert.equal(run?.status,'succeeded');assert.equal(store.node<Step>(project.id,step.id).status,'done')
    const observed=await fingerprint(store,project.id,run.id)
    assert.equal(observed.runId,run.id);assert.match(observed.commit as string,/^[a-f0-9]{40}$/)
    assert.equal(observed.reasoningEffort,null);assert.equal(observed.thinkingBudget,null)
    assert.equal(typeof observed.dirty,'boolean')
    for(const key of ['configHash','profileHash','treeHash','skillsHash'])assert.match(observed[key] as string,/^[a-f0-9]{64}$/)
    assert(Number.isFinite(Date.parse(observed.recordedAt as string)))
    const runEnd=terminal(store.events(project.id).find(event=>event.type==='run.completed')!)
    const stepEnd=terminal(store.events(project.id).find(event=>event.type==='step.completed')!)
    assert.equal(runEnd.status,'succeeded');assert.equal(stepEnd.status,'done')
    for(const value of [runEnd,stepEnd])assert.deepEqual([value.failureCode,value.cancelReason,value.timedOut],[null,null,false])
    scoped.updateGoal(project.id,graph.goalId,{status:'achieved',evidenceIds:[store.node<Step>(project.id,step.id).factIds[0]]})
    if(mode==='benchmark')for(const type of ['task.started','task.completed']) {
      const events=store.events(project.id).filter(event=>event.type===type)
      assert.equal(events.length,1)
      assert.deepEqual({...payload(events[0]),observedAt:null},{projectId:project.id,graphId:graph.id,taskKey:'fixture-task',accepted:null,observedAt:null})
      assert(Number.isFinite(Date.parse(payload(events[0]).observedAt as string)))
    }
    const observations=store.events(project.id).filter(event=>['run.fingerprint','run.completed','step.completed','task.started','task.completed'].includes(event.type))
    assert.doesNotMatch(JSON.stringify(observations),/PRIVATE_(?:SCOPE|TASK|COMMAND)_BODY/)
    console.log(JSON.stringify({mode,mock:true,runStatus:runEnd.status,stepStatus:stepEnd.status,events:observations.map(event=>event.type)}))
  } finally {await scheduler.close();store.close();rmSync(root,{recursive:true,force:true})}
})

for(const versioned of [true,false])test(`fingerprints sample current source and Skills for each Mock Run ${versioned?'in Git':'without Git'}`,async()=>{
  const root=mkdtempSync(path.join(os.tmpdir(),'redtrace-fingerprint-')),source=path.join(root,'source'),runtime=path.join(root,'runtime'),previousRoot=process.env.REDTRACE_SOURCE_ROOT
  mkdirSync(path.join(source,'profiles/redtrace'),{recursive:true});mkdirSync(path.join(source,'skills/fixture'),{recursive:true});mkdirSync(path.join(source,'packages/redtrace-engine/src'),{recursive:true})
  writeFileSync(path.join(source,'package.json'),'{}\n');writeFileSync(path.join(source,'profiles/redtrace/node.cordis.yml'),'plugins: {}\n');writeFileSync(path.join(source,'profiles/redtrace/dsh-packages.json'),'{}\n')
  const skill=path.join(source,'skills/fixture/SKILL.md');writeFileSync(skill,'Fixture skill v1\n');writeFileSync(path.join(source,'packages/redtrace-engine/src/fixture.ts'),'export const fixture=1\n')
  const gitBytes=(...args:string[])=>execFileSync('git',args,{cwd:source,stdio:['ignore','pipe','pipe']})
  const git=(...args:string[])=>gitBytes(...args).toString('utf8').trim()
  let firstCommit:string|null=null
  if(versioned){writeFileSync(path.join(source,'.gitignore'),'skills/fixture/ignored.md\nprofiles/redtrace/ignored.yml\n');git('init','-q');git('add','.');git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','Fixture v1');firstCommit=git('rev-parse','HEAD')}
  process.env.REDTRACE_SOURCE_ROOT=source
  const configuration=new Configuration(runtime);configuration.initialize();configuration.commit(configuration.read().revision,raw=>{raw.workers=[{name:'mock',provider:'mock',roles:['soldier','worker'],max_running:1}]})
  const store=new Store(path.join(runtime,'engine.db')),config=configuration.resolvedSnapshot().config,scheduler=new Scheduler(store,config,runMock)
  try {
    const execute=async()=>{
      const project=store.createProject({title:'Fingerprint fixture',origin:'Local fixture',goal:'Verify'}).project
      store.addStep(project.id,{description:'Verify fixture',sourceIds:['origin']})
      for(let i=0;i<100&&!store.runs(project.id).some(run=>run.status==='succeeded');i++)await turn()
      const [run]=store.runs(project.id);assert.equal(run?.status,'succeeded')
      const value=await fingerprint(store,project.id,run.id);assert.equal(value.runId,run.id)
      for(const key of ['treeHash','skillsHash'])assert.match(value[key] as string,/^[a-f0-9]{64}$/)
      return value
    }
    scheduler.start()
    const clean=await execute();assert.equal(clean.commit,firstCommit)
    assert.equal(clean.dirty,versioned?false:null)
    assert.equal(clean.skillsHash,sha256('Fixture skill v1\n'))
    if(versioned){
      assert.equal(clean.treeHash,sha256(''))
      writeFileSync(path.join(source,'skills/fixture/ignored.md'),'Ignored skill content\n');writeFileSync(path.join(source,'profiles/redtrace/ignored.yml'),'ignored: true\n')
      const ignored=await execute()
      for(const key of ['dirty','treeHash','skillsHash'])assert.equal(ignored[key],clean[key],`${key} ignores Git-ignored skills and profiles`)
    }
    writeFileSync(skill,'Fixture skill v2\n')
    const edited=await execute();assert.equal(edited.commit,firstCommit)
    assert.equal(edited.dirty,versioned?true:null)
    assert.notEqual(edited.treeHash,clean.treeHash);assert.notEqual(edited.skillsHash,clean.skillsHash)
    assert.equal(edited.skillsHash,sha256('Fixture skill v2\n'))
    if(versioned)assert.equal(edited.treeHash,sha256(gitBytes('diff','HEAD','--binary','--no-ext-diff','--no-textconv')))
    assert.equal(edited.configHash,clean.configHash);assert.equal(edited.profileHash,clean.profileHash)
    console.log(JSON.stringify({fingerprintFixture:versioned?'git':'no-git',clean,edited}))
    if(versioned){
      git('add','skills/fixture/SKILL.md')
      const staged=await execute();assert.equal(staged.dirty,true);assert.equal(staged.treeHash,edited.treeHash);assert.equal(staged.skillsHash,edited.skillsHash)
      git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','Fixture v2')
      const committed=await execute();assert.equal(committed.commit,git('rev-parse','HEAD'));assert.notEqual(committed.commit,clean.commit);assert.equal(committed.dirty,false)
      assert.equal(committed.treeHash,clean.treeHash);assert.equal(committed.skillsHash,edited.skillsHash)
      const extraProfile=path.join(source,'profiles/redtrace/fixture.yml');writeFileSync(extraProfile,'fixture: true\n')
      const profileAdded=await execute();assert.equal(profileAdded.dirty,true);assert.notEqual(profileAdded.treeHash,committed.treeHash);assert.equal(profileAdded.skillsHash,committed.skillsHash)
      assert.equal(profileAdded.treeHash,sha256('fixture: true\n'))
      unlinkSync(extraProfile)
      writeFileSync(path.join(source,'skills/fixture/EXTRA.md'),'Extra fixture skill\n')
      const skillAdded=await execute();assert.equal(skillAdded.dirty,true);assert.notEqual(skillAdded.treeHash,committed.treeHash);assert.notEqual(skillAdded.skillsHash,committed.skillsHash)
      assert.equal(skillAdded.treeHash,sha256('Extra fixture skill\n'));assert.equal(skillAdded.skillsHash,sha256('Extra fixture skill\nFixture skill v2\n'))
    }
  } finally {await scheduler.close();store.close();if(previousRoot===undefined)delete process.env.REDTRACE_SOURCE_ROOT;else process.env.REDTRACE_SOURCE_ROOT=previousRoot;rmSync(root,{recursive:true,force:true})}
})

test('audit returns before fingerprint IO and records one asynchronous failure',async()=>{
  const store=new Store(':memory:')
  try {
    const project=store.createProject({title:'Async fingerprint fixture',origin:'Local fixture',goal:'Verify'}).project
    const metadata={id:'unconfigured',project_id:project.id,status:'running'}
    assert.deepEqual(store.audit(metadata,[]),{accepted:0})
    const immediate=payload(store.events(project.id).find(event=>event.type==='run.fingerprint')!)
    for(const key of ['commit','dirty','treeHash','skillsHash','configHash','profileHash'])assert.equal(immediate[key],null)
    store.runFingerprint={sourceRoot:path.join(os.tmpdir(),'redtrace-missing-source-'+project.id),configHash:sha256('fixture')}
    const configured={...metadata,id:'configured',engine:'dsh',reasoningEffort:'max',thinkingBudget:16384}
    assert.deepEqual(store.audit(configured,[]),{accepted:0})
    assert(store.db.prepare('SELECT 1 FROM audit_runs WHERE id=?').get(configured.id),'audit state is available synchronously')
    assert.equal(store.events(project.id).filter(event=>event.type==='run.fingerprint'&&payload(event).runId===configured.id).length,0,'fingerprint IO starts after audit returns')
    store.audit(configured,[])
    const failed=await fingerprint(store,project.id,configured.id)
    assert.equal(typeof failed.error,'string');assert((failed.error as string).length>0);assert.equal(failed.configHash,sha256('fixture'))
    assert.equal(failed.reasoningEffort,'max');assert.equal(failed.thinkingBudget,16384)
    store.audit(configured,[]);await turn()
    assert.equal(store.events(project.id).filter(event=>event.type==='run.fingerprint'&&payload(event).runId===configured.id).length,1)
  } finally {store.close()}
})

test('DSH fingerprint waits for the resolved effort before recording request controls',()=>{
  const store=new Store(':memory:')
  try {
    const project=store.createProject({title:'Resolved reasoning fixture',origin:'Local fixture',goal:'Verify'}).project
    const metadata={id:'resolved',project_id:project.id,engine:'dsh',status:'running'}
    store.audit(metadata,[])
    assert.equal(store.events(project.id).filter(event=>event.type==='run.fingerprint').length,0)
    store.audit({...metadata,reasoningEffort:'high',thinkingBudget:16384},[])
    const observed=payload(store.events(project.id).find(event=>event.type==='run.fingerprint')!)
    assert.equal(observed.reasoningEffort,'high');assert.equal(observed.thinkingBudget,16384)
  } finally {store.close()}
})

test('late fingerprint work does not write after Store closure or Project deletion',()=>{
  const output=execFileSync(process.execPath,['--input-type=module','-e',`
    import assert from 'node:assert/strict'
    import {Store} from ${JSON.stringify(new URL('../src/store.ts',import.meta.url).href)}
    const closed=new Store(':memory:'),deleted=new Store(':memory:')
    for(const [index,store] of [closed,deleted].entries()){
      const project=store.createProject({title:'Late fingerprint fixture',origin:'Local fixture',goal:'Verify'}).project
      store.runFingerprint={sourceRoot:${JSON.stringify(path.join(os.tmpdir(),'redtrace-missing-source-lifecycle'))},configHash:'fixture'}
      store.audit({id:'late-'+index,project_id:project.id,status:'running'},[])
      if(index===0)store.close()
      else store.db.prepare('DELETE FROM projects WHERE id=?').run(project.id)
    }
    process.once('beforeExit',()=>{
      assert.equal(deleted.db.prepare("SELECT COUNT(*) AS count FROM events WHERE type='run.fingerprint'").get().count,0)
      deleted.close()
      console.log('closed and deleted fingerprint work exited cleanly')
    })
  `],{encoding:'utf8',stdio:['ignore','pipe','pipe']})
  assert.equal(output.trim(),'closed and deleted fingerprint work exited cleanly')
})

test('terminal metadata follows timeout, resume, resolution, replacement and Goal cancellation sources',()=>{
  const store=new Store(':memory:')
  try {
    const project=store.createProject({title:'Terminal fixture',origin:'Local fixture',goal:'Verify'}).project
    const start=(description:string,goalId?:string)=>{const step=store.addStep(project.id,{description,sourceIds:['origin'],goalId});return{step,run:store.claim(project.id,'execute',worker,step.id)}}
    const endings=(type:string,id:string)=>store.events(project.id).filter(event=>event.type===type&&(type==='step.completed'?payload(event).stepId:payload(event).runId)===id).map(terminal)
    const paused=start('Resume after engine stop')
    store.finishRun(paused.run.id,'paused',null,'Engine shutting down')
    assert.equal(endings('run.completed',paused.run.id).length,0)
    const resumed=store.claim(project.id,'execute',worker,paused.step.id)
    assert.equal(resumed.id,paused.run.id)
    store.addFact(project.id,'Verified',{runId:resumed.id,evidence:[{description:'Local fixture'}]});store.finishRun(resumed.id,'succeeded')
    for(const value of [...endings('run.completed',resumed.id),...endings('step.completed',paused.step.id)])assert.equal(value.cancelReason,null)

    const timeout=start('Timeout fixture');timeout.run.failureCode='TIMEOUT';store.saveRun(timeout.run);store.finishRun(timeout.run.id,'failed','Activity ended without a structured completion')
    for(const value of [...endings('run.completed',timeout.run.id),...endings('step.completed',timeout.step.id)])assert.deepEqual([value.failureCode,value.timedOut],['TIMEOUT',true])

    const concluded=start('Successful timeout conclusion');concluded.run.timedOut=true;store.saveRun(concluded.run)
    store.addFact(project.id,'Verified during conclusion',{runId:concluded.run.id,evidence:[{description:'Local fixture'}]});store.finishRun(concluded.run.id,'succeeded')
    for(const value of [...endings('run.completed',concluded.run.id),...endings('step.completed',concluded.step.id)])assert.deepEqual([value.failureCode,value.timedOut],[null,true])

    const unknown=start('Unknown fixture');store.finishRun(unknown.run.id,'unknown','Tool outcome unconfirmed');store.resolveUnknown(unknown.run.id,'Confirmed stopped')
    assert.deepEqual(endings('run.completed',unknown.run.id).map(value=>value.status),['unknown','cancelled'])
    assert.equal(endings('run.completed',unknown.run.id).at(-1)!.cancelReason,'unknown_resolved')
    assert.equal(endings('step.completed',unknown.step.id).at(-1)!.cancelReason,'unknown_resolved')

    const cancelled=store.addStep(project.id,{description:'Planner cancelled fixture',sourceIds:['origin']});store.updateStep(project.id,cancelled.id,{status:'cancelled'},'planner_cancelled')
    assert.equal(endings('step.completed',cancelled.id)[0].cancelReason,'planner_cancelled')

    const replaced=start('Replacement fixture');store.finishRun(replaced.run.id,'paused')
    store.updateStep(project.id,replaced.step.id,{description:'Replacement fixture revised',mode:'replace',expectedVersion:store.node<Step>(project.id,replaced.step.id).version})
    assert.equal(endings('run.completed',replaced.run.id)[0].cancelReason,'step_replaced')
    assert.equal(endings('step.completed',replaced.step.id)[0].cancelReason,'step_replaced')

    const goal=store.addGoal(project.id,'Cancelled branch'),closed=start('Goal closure fixture',goal.id)
    store.updateGoal(project.id,goal.id,{status:'cancelled'});store.finishRun(closed.run.id,'cancelled')
    assert.equal(endings('run.completed',closed.run.id)[0].cancelReason,'goal_cancelled')
    assert.equal(endings('step.completed',closed.step.id)[0].cancelReason,'goal_cancelled')
  } finally {store.close()}
})

test('a local benchmark task cancellation records completion once without platform acceptance',()=>{
  const store=new Store(':memory:')
  try {
    const project=store.createProject({mode:'benchmark',title:'Cancelled task fixture',origin:'Local fixture',goal:'Verify'}).project
    const graph=store.createGraph(project.id,{taskKey:'fixture',title:'Fixture',origin:'Local fixture',goal:'Verify'}),scoped=store.forGraph(project.id,graph.id)
    for(let i=0;i<2;i++)scoped.updateGoal(project.id,graph.goalId,{status:'cancelled'})
    const completions=store.events(project.id).filter(event=>event.type==='task.completed')
    assert.equal(completions.length,1)
    assert.deepEqual({...payload(completions[0]),observedAt:null},{projectId:project.id,graphId:graph.id,taskKey:'fixture',accepted:null,observedAt:null})
    assert(Number.isFinite(Date.parse(payload(completions[0]).observedAt as string)))
  } finally {store.close()}
})

test('metadata observations preserve graph revisions and do not wake runtime listeners',async()=>{
  const store=new Store(':memory:')
  try {
    const project=store.createProject({mode:'benchmark',title:'Observation fixture',origin:'Local fixture',goal:'Verify'}).project
    const graph=store.createGraph(project.id,{taskKey:'fixture',title:'Fixture',origin:'Local fixture',goal:'Verify'})
    const planner=store.addPlanner(project.id,graph.id,{description:'Fixture planning',sourceIds:[graph.originId]}),scoped=store.forGraph(project.id,graph.id),legion=new LegionStore(store,project.id)
    const commandCursor=legion.readCommandChanges(project.id).cursor,graphCursor=scoped.graphDelta(project.id).cursor,plannerCursor=store.plannerEvents(planner).cursor
    await turn()
    let wakes=0;store.changes.on('change',()=>wakes++)
    const beforeProject=store.project(project.id),beforeGraph=store.projectGraph(project.id,graph.id)
    store.transaction(()=>{for(const type of ['run.fingerprint','run.completed','step.completed','task.started','task.completed'])store.event(project.id,type,null,{graphId:graph.id,status:'fixture'})})
    await turn()
    assert.deepEqual(store.project(project.id),beforeProject);assert.deepEqual(store.projectGraph(project.id,graph.id),beforeGraph);assert.equal(wakes,0)
    for(const changes of [scoped.graphDelta(project.id,graphCursor),store.plannerEvents(planner,plannerCursor),legion.readCommandChanges(project.id,commandCursor)]) {
      assert.deepEqual(changes.events,[]);assert.equal(changes.hasMore,false)
    }
    assert.equal(store.events(project.id,commandCursor).length,5,'collector still reads every persisted observation')
  } finally {store.close()}
})
