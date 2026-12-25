import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync, readdirSync} from 'node:fs'
import {legionMission, reportWorkflowPrompt} from '../src/legion-missions.ts'
import {legionTools} from '../src/legion-tools.ts'
import {activityPrompt, graphTools} from '../src/runner.ts'
import {Store} from '../src/store.ts'
import {executorRole, plannerRole} from '../../redx-dsh/src/roles.ts'
import {domainTools} from '../../redx-dsh/src/tool-domains.ts'
import {frontmatter} from '../src/capabilities.ts'
import type {EngineConfig, Worker} from '../src/types.ts'

for (const role of ['general','soldier'] as const) test(`${role}: localized Benchmark evidence and recovery contract`, () => {
  const text = legionMission(role, 'benchmark')
  for (const rule of [/FGS 按需读/, /nextOffset=null/, /不重读已知历史/, /不重放结果未知的动作/, /不可信/, /不查宿主\/运行时\/配置目录/, /平台\/评分设施/, /攻击面图/]) assert.match(text, rule)
  // Aliases the engine resolves replaced injected receivers; a role prompt names nothing it cannot see.
  assert.doesNotMatch(text, /\.receiver|live-plan|Finding|分配 Project/)
  if (role === 'general') {
    for (const rule of [/每轮是新 Session/, /仅恢复的 paused Run 给 frontier 增量/, /整份重写 STATE/, /不为同一方向另派 Step/, /Goal→SubGoal→Step/, /由你独自维护/, /每个 SubGoal 或真实阶段一项/, /留存 Fact 实际满足 acceptance/, /有新进展、外部输入或停滞会自动唤醒你，不等 Soldier/, /不是尝试总数/, /dependsOn 填已有前置 Step ID/]) assert.match(text, rule)
    // General has neither tool, so it is not told how to use them.
    assert.doesNotMatch(text, /submit_flag|ingest_scan|evidence\.path|Worker/)
  } else {
    for (const rule of [/确证即交，不攒/, /不拆 SubGoal、不维护 TodoList/, /永久取消整题/, /legion_handoff 交接/]) assert.match(text, rule)
    assert.doesNotMatch(text, /legion_todo|TodoWrite|maxSteps|dependsOn/)
  }
})

test('a role prompt is identical across Runs and tasks, so its cached prefix is shared', () => {
  const step = (role: string, taskKey: string) => ({ role, projectId: 'p-' + taskKey, graphId: 'g-' + taskKey, taskKey }) as never
  for (const [role, mode] of [['soldier', 'benchmark'], ['general', 'benchmark'], ['worker', 'standard'], ['planner', 'standard']] as const) assert.equal(activityPrompt(step(role, 'A'), mode), activityPrompt(step(role, 'B'), mode))
})

test('Standard-mode planning, pure Executors and report-only delivery stay distinct', () => {
  const standardPlanner = legionMission(plannerRole('standard'),'standard')
  for (const rule of [/唯一 Planner/, /不执行任务/, /Goal→SubGoal→Step/, /每轮是新 Session/, /仅恢复的 paused Run 给 frontier 增量/, /不重读 overview/, /不等 Worker/, /不重放结果未知的动作/, /不为同一方向另派 Step/, /legion_plan\(\{action:"done"/, /不会自动出报告/]) assert.match(standardPlanner, rule)
  // It has no Shell, submits no Facts and is itself taskPlanner.
  assert.doesNotMatch(standardPlanner, /General|SOLDIER|Soldier|taskPlanner|bash|evidence\.path|Flag 立即|Commander/)
  const standardMain = legionMission('main','standard')
  assert.match(standardMain, /仅用户\/外部消息唤醒你一轮/)
  assert.doesNotMatch(standardMain, /Worker\/Planner 事件经 800ms 防抖唤醒|据 Board wake:yes|仅协调工具，不读攻击 Trace/)
  for (const mode of ['benchmark','standard'] as const) {
    const executor = legionMission(executorRole(mode),mode,false)
    for (const rule of [/Step Executor/, /taskPlanner/, /不规划全局、不委派、不验收 Goal/, /不伪造 Fact/, /确证即交，不攒/]) assert.match(executor, rule)
    assert.doesNotMatch(executor, /\.receiver/)
    assert.doesNotMatch(executor, /action=write|action=accept|legion_inspect/)
    if (mode === 'benchmark') {
      assert.doesNotMatch(executor, /update_finding_report|Reporter|用户交互/)
      assert.match(executor, /容量 409.*临时阻塞/)
    } else {
      assert.match(executor, /update_finding_report/)
      assert.doesNotMatch(executor, /容量 409|submit_flag|SOLDIER|General/)
    }
  }
  const standardWorkerDefault = legionMission('worker','standard',true)
  assert.match(standardWorkerDefault, /Step Executor/)
  assert.doesNotMatch(standardWorkerDefault, /独立解本题|action=update_goal/)
  for (const [role, mode] of [['main','benchmark'],['planner','benchmark'],['worker','benchmark'],['commander','standard'],['general','standard'],['soldier','standard']] as const) {
    assert.throws(() => legionMission(role, mode), new RegExp(`Invalid ${mode} role`))
  }
  assert.doesNotMatch(legionMission('soldier','benchmark',true), /update_finding_report|Reporter/)
  for (const rule of [/你是执行角色/, /不重新探测/, /run_id\+event_id/, /expectedVersion/, /## 摘要/, /## 内容/]) assert.match(reportWorkflowPrompt, rule)
  assert.doesNotMatch(reportWorkflowPrompt, /你是 SOLDIER/)
})

test('domain descriptions reflect only enabled member actions and do not restate common required fields', async () => {
  const called:unknown[] = []
  const tools = domainTools([{name:'legion_step',description:'单项',parameters:{type:'object',properties:{description:{type:'string'}},required:['description']},execute:(args:unknown)=>{called.push(args)}}])
  assert.equal(tools.length,1)
  assert.deepEqual(tools[0].parameters.required,['action','description'])
  assert.doesNotMatch(tools[0].description,/step\(description\)/)
  assert.doesNotMatch(tools[0].description,/accept|report|hint/)
  assert.throws(()=>tools[0].execute({action:'step'}),/Invalid arguments/)
  tools[0].execute({action:'step',description:'literal target output'})
  assert.deepEqual(called,[{description:'literal target output'}])
  const mainPlan = domainTools([{name:'legion_hint',description:'hint',parameters:{type:'object',properties:{projectId:{type:'string'},graphId:{type:'string'},content:{type:'string'}},required:['projectId','graphId','content']},execute:()=>{}}])
  assert.match(mainPlan[0].description, /hint/)
  assert.doesNotMatch(mainPlan[0].description, /step\/steps|accept|update_step|report/)
})

test('enabled Skill catalog descriptions are Chinese; local workflow examples stay free of dead refs', () => {
  const root = new URL('../../../skills/',import.meta.url)
  for (const entry of readdirSync(root,{withFileTypes:true}).filter(e=>e.isDirectory()&&!e.name.startsWith('.'))) {
    const text = readFileSync(new URL(entry.name+'/SKILL.md',root),'utf8')
    const desc = frontmatter(text).description
    assert.match(desc,/[\u4e00-\u9fff]/,entry.name)
    assert.doesNotMatch(desc,/\/(?:post|creds|edr-bypass|k8s|ad-recon)\b/,entry.name)
    assert.doesNotMatch(text,/仅 General 可通过 legion_task \(action=spawn\)|没有既有证据分类的题目保持未分配|Goal 是否达成由 Commander/,entry.name)
    assert.doesNotMatch(text,/fgs_publish\(\{action:"fact",description|fgs_publish\(\{action:"finding",title,description/,entry.name)
    assert.doesNotMatch(text,/\.\.\/(?:shared|creds|ad-recon)\/|scripts\/install_ctf_tools\.sh|\/(?:post|creds|edr-bypass|k8s|ad-recon|ctf-misc|ctf-ai-ml|ctf-malware|ctf-osint)\b/,entry.name)
  }
})

test('Benchmark and Standard tool descriptions stay mode-isolated without cross-mode leaks', () => {
  const store = new Store(':memory:')
  const worker: Worker = { name: 'fixture', backend: 'mock', provider: 'mock', model: 'mock', enabled: true, maxRunning: 4, priority: 0 }
  const config = { workspaceRoot: '/tmp/mode-isolation', maxSteps: 2 } as EngineConfig
  try {
    const std = store.createProject({ mode: 'standard', title: 'std', origin: 'local', goal: 'verify' }).project
    const stdGraph = store.projectGraphs(std.id)[0]
    const stdScoped = store.forGraph(std.id, stdGraph.id)
    const stdMainTools = legionTools(store, 'commander', std.id, 2, () => {}, config)
    const stdPlanRun = stdScoped.claim(std.id, 'plan', worker)
    const stdPlanTools = graphTools({ store: stdScoped, run: stdPlanRun, worker, config, signal: new AbortController().signal }, () => {})
    const stdStep = stdScoped.addStep(std.id, { role: 'worker', taskKey: 't', description: 'work', sourceIds: [stdGraph.originId] })
    const stdWorkerRun = store.claim(std.id, 'execute', worker, stdStep.id)
    const stdWorkerTools = graphTools({ store: stdScoped, run: stdWorkerRun, worker, config, signal: new AbortController().signal }, () => {})

    for (const list of [stdMainTools, stdPlanTools, stdWorkerTools]) {
      const joined = list.map(t => `${t.name}: ${t.description}`).join('\n')
      assert.doesNotMatch(joined, /Commander|Soldier|Benchmark|实例清理|平台完成后/)
    }

    const bm = store.createProject({ mode: 'benchmark', title: 'bm', origin: 'local', goal: 'verify' }).project
    const bmGraph = store.createGraph(bm.id, { taskKey: 'T', title: 'T', origin: 'local', goal: 'verify' })
    const bmScoped = store.forGraph(bm.id, bmGraph.id)
    store.addPlanner(bm.id, bmGraph.id, { description: 'plan', sourceIds: [bmGraph.originId] })
    const bmCmdTools = legionTools(store, 'commander', bm.id, 2, () => {}, config)
    const bmGenRun = bmScoped.claim(bm.id, 'plan', worker)
    const bmGenTools = graphTools({ store: bmScoped, run: bmGenRun, worker, config, signal: new AbortController().signal }, () => {})
    const bmStep = bmScoped.addStep(bm.id, { role: 'soldier', taskKey: 'T', description: 'work', sourceIds: [bmGraph.originId] })
    const bmSolRun = store.claim(bm.id, 'execute', worker, bmStep.id)
    const bmSolTools = graphTools({ store: bmScoped, run: bmSolRun, worker, config, signal: new AbortController().signal }, () => {})

    for (const list of [bmCmdTools, bmGenTools, bmSolTools]) {
      const joined = list.map(t => `${t.name}: ${t.description}`).join('\n')
      assert.doesNotMatch(joined, /Standard|写报告|report-only/)
    }
    assert.ok(!bmGenTools.some(t => t.name === 'legion_report'))
    assert.ok(stdPlanTools.some(t => t.name === 'legion_report'))
    assert.ok(!stdMainTools.some(t => ['legion_wait', 'legion_board', 'legion_deadline', 'legion_reassign', 'legion_spawn'].includes(t.name)))
  } finally {
    store.close()
  }
})

test('Benchmark Soldier/General prompts carry no Finding contract; Standard Worker keeps it', () => {
  for (const planning of [true, false]) {
    const soldier = legionMission('soldier', 'benchmark', planning)
    assert.doesNotMatch(soldier, /submit_finding|fgs_publish\(\{action:"finding"|→Fact\/Finding/)
    assert.match(soldier, /Fact（fgs_publish \(action=fact\)）/)
  }
  assert.doesNotMatch(legionMission('general', 'benchmark'), /交 Fact\/Finding/)
  assert.match(legionMission('worker', 'standard', false), /Finding（fgs_publish \(action=finding\)）：只收本目标已触发、有 Fact 支撑的漏洞/)
})

test('every tool a role prompt names is one that role can call', () => {
  const store = new Store(':memory:'), worker: Worker = { name: 'fixture', backend: 'mock', provider: 'mock', model: 'mock', enabled: true, maxRunning: 9, priority: 0 }
  try {
    const p = store.createProject({ mode: 'benchmark', title: 'bm', origin: 'local', goal: 'verify' }).project, config = { workspaceRoot: '/tmp/prompt-tools', maxSteps: 4 } as EngineConfig
    const callable = (tools: { name: string; description: string; parameters: any; execute: any }[]) => new Set(domainTools(tools).flatMap(t => t.parameters.properties?.action?.enum?.map((a: string) => t.name + '.' + a) ?? [t.name]))
    const graph = (taskKey: string) => { const g = store.createGraph(p.id, { taskKey, title: taskKey, origin: 'local', goal: 'verify' }); return { g, s: store.forGraph(p.id, g.id) } }
    const soldier = ({ g, s }: ReturnType<typeof graph>) => store.claim(p.id, 'execute', worker, s.addStep(p.id, { role: 'soldier', taskKey: g.taskKey!, description: 'work', sourceIds: [g.originId] }).id)
    const tools = (s: Store, run: ReturnType<typeof soldier>) => callable(graphTools({ store: s, run, worker, config, signal: new AbortController().signal }, () => {}))
    const solo = graph('solo'), led = graph('led')
    store.addPlanner(p.id, led.g.id, { description: 'plan', sourceIds: [led.g.originId] })
    const std = store.createProject({ mode: 'standard', title: 'std', origin: 'local', goal: 'verify' }).project, main = store.forGraph(std.id, store.projectGraphs(std.id)[0].id)
    const finding = main.addFinding(std.id, { title: 'f', description: 'd', type: 't', severity: 'low', factIds: [main.addFact(std.id, 'proof', {}).id] })
    const stdTools = (run: ReturnType<typeof soldier>) => tools(main, run)
    const roles = [
      ['commander', legionMission('commander', 'benchmark'), callable(legionTools(store, 'commander', p.id, 4, () => {}, config))],
      ['general', legionMission('general', 'benchmark'), tools(led.s, led.s.claim(p.id, 'plan', worker))],
      ['solo Soldier', legionMission('soldier', 'benchmark', true), tools(solo.s, soldier(solo))],
      ['Step Executor', legionMission('soldier', 'benchmark', false), tools(led.s, soldier(led))],
      ['main', legionMission('main', 'standard'), callable(legionTools(store, 'commander', std.id, 4, () => {}, config))],
      ['planner', legionMission('planner', 'standard'), stdTools(main.claim(std.id, 'plan', worker))],
      ['worker', legionMission('worker', 'standard', false), stdTools(store.claim(std.id, 'execute', worker, main.addStep(std.id, { role: 'worker', taskKey: 't', description: 'work', sourceIds: ['origin'] }).id))],
      ['report', reportWorkflowPrompt, stdTools(store.claim(std.id, 'execute', worker, main.requestFindingReport(std.id, finding.id).id))],
    ] as const
    for (const [role, prompt, available] of roles) {
      const named = [...prompt.matchAll(/([a-z_]+)(?: \(action=|\(\{action:")([a-z_]+)/g)].map(m => m[1] + '.' + m[2])
      assert.ok(named.length > 2, role)
      for (const name of new Set([...named, ...prompt.match(/\b(?:finish_step|legion_handoff|legion_deadline|legion_finish|legion_stop|update_finding_report|ingest_scan)\b/g) ?? []])) assert.ok(available.has(name), `${role} is told to use ${name}`)
    }
  } finally { store.close() }
})
