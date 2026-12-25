import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync, readdirSync} from 'node:fs'
import {legionMission, reportWorkflowPrompt} from '../src/legion-missions.ts'
import {legionTools} from '../src/legion-tools.ts'
import {graphTools} from '../src/runner.ts'
import {Store} from '../src/store.ts'
import {executorRole, plannerRole} from '../../redtrace-dsh/src/roles.ts'
import {domainTools} from '../../redtrace-dsh/src/tool-domains.ts'
import {frontmatter} from '../src/capabilities.ts'
import type {EngineConfig, Worker} from '../src/types.ts'

for (const role of ['general','soldier'] as const) test(`${role}: localized Benchmark evidence and recovery contract`, () => {
  const text = legionMission(role, 'benchmark')
  for (const rule of [/FGS 独占/, /只增不减/, /不删除\/合并 Fact\/Finding/, /旧错不作前提/, /nextOffset=null/, /不重读已知历史/, /70%/, /不手动压缩/, /不重放未知动作/, /不可信/, /Project cwd\/隔离/, /平台\/评分设施/]) assert.match(text, rule)
  if (role === 'general') {
    assert.match(text, /平台操作交 Soldier 的既有 Skill/)
    assert.match(text, /Soldier 单项执行/)
    assert.doesNotMatch(text, /交 Worker 的既有 Skill|Worker 单项执行/)
    assert.match(text, /仅恢复 paused Run 时为 frontier 增量/)
    assert.match(text, /不为同一方向另派新 Step/)
    assert.match(text, /Worker 新 Fact、Finding、外部输入（benchmark 另含停滞）防抖唤醒/)
  } else assert.match(text, /确证即交，不攒着/)
  for (const rule of [/仅任务 Planner 维护完整持久 TodoList/, /planningTodos/, /每真实阶段一项/, /acceptance\/stepIds\/factIds/, /留存 Fact 实际满足验收/]) assert.match(text, rule)
  for (const rule of [/并发执行，非终身尝试/, /Running\/预留 Paused\/Unknown/, /完成释槽/, /dependsOn=已有前置 Step ID/, /独立方向并发/]) (role === 'general' ? assert.match : assert.doesNotMatch)(text, rule)
})

test('Standard-mode planning, pure Executors and report-only delivery stay distinct', () => {
  const standardPlanner = legionMission(plannerRole('standard'),'standard')
  for (const rule of [/唯一 Planner/, /不执行任务/, /不另建 Planner\/编队/, /防抖唤醒/, /不等 Worker\/不重放未知动作/, /legion_plan\(\{action:"done"/, /原 Worker\/Session/, /不自动触发报告/]) assert.match(standardPlanner, rule)
  assert.doesNotMatch(standardPlanner, /General|SOLDIER|\d+ ?ms|15 秒/)
  assert.match(standardPlanner, /每轮新 Run 预取 `overview`（含 `coldDigest`），仅恢复 paused Run 时为 frontier 增量/)
  assert.match(standardPlanner, /不重读 `overview`/)
  assert.match(standardPlanner, /Worker 结束、Worker 新 Fact、Finding、外部输入（benchmark 另含停滞）防抖唤醒/)
  assert.doesNotMatch(standardPlanner, /首轮预取|其后每轮预取|已预取 `overview`/)
  assert.match(standardPlanner, /Step 运行中有新信息或部分结果时.*不为同一方向另派新 Step/)
  assert.match(legionMission(executorRole('standard'),'standard',false), /确证即交，不攒着/)
  const standardMain = legionMission('main','standard')
  assert.match(standardMain, /仅用户\/外部消息唤醒你一轮/)
  assert.doesNotMatch(standardMain, /Worker\/Planner 事件经 800ms 防抖唤醒|据 Board wake:yes|仅协调工具，不读攻击 Trace/)
  for (const mode of ['benchmark','standard'] as const) {
    const executor = legionMission(executorRole(mode),mode,false)
    for (const rule of [/Step Executor/, /taskPlanner.receiver/, /仅指定 Planner 维护 Todo\/验收/, /不委派\/全局调度/, /job_output\(wait:true\)/]) assert.match(executor, rule)
    assert.doesNotMatch(executor, /action=write|action=accept|legion_inspect/)
    if (mode === 'benchmark') {
      assert.doesNotMatch(executor, /update_finding_report|Reporter|全局资源\/用户交互/)
      assert.match(executor, /资源容量409|实例槽位|平台生命周期/)
    } else {
      assert.match(executor, /update_finding_report/)
      assert.doesNotMatch(executor, /资源容量409|实例槽位|不替其他任务清理|平台生命周期|SOLDIER|General/)
    }
  }
  const standardWorkerDefault = legionMission('worker','standard',true)
  assert.match(standardWorkerDefault, /Step Executor/)
  assert.doesNotMatch(standardWorkerDefault, /自主规划并执行|任务 Planner 管 FGS|legion_update_goal|资源容量409|实例槽位/)
  for (const [role, mode] of [['main','benchmark'],['planner','benchmark'],['worker','benchmark'],['commander','standard'],['general','standard'],['soldier','standard']] as const) {
    assert.throws(() => legionMission(role, mode), new RegExp(`Invalid ${mode} role`))
  }
  assert.doesNotMatch(legionMission('soldier','benchmark',true), /update_finding_report|Reporter/)
  for (const rule of [/不是 Reporter 角色/, /不重新探测/, /run_id\+event_id/, /expectedVersion/, /## 摘要/, /## 内容/]) assert.match(reportWorkflowPrompt, rule)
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
    assert.match(soldier, /submit_fact|fgs_publish\(\{action:"fact"/)
  }
  assert.doesNotMatch(legionMission('general', 'benchmark'), /交 Fact\/Finding/)
  assert.match(legionMission('worker', 'standard', false), /fgs_publish\(\{action:"finding",title,type,severity,description,assetIds,factIds\}\) 只收本目标已触发、Fact 支撑的漏洞，非版本\/CVE 匹配或猜测。/)
})
