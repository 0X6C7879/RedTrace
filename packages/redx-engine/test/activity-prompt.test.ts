import {readFileSync}from'node:fs'
import { Capabilities } from '../src/capabilities.ts'
import path from 'node:path'
import test from'node:test'
import assert from'node:assert/strict'
import{legionMission}from'../src/legion-missions.ts'
import{activityPrompt,graphTools}from'../src/runner.ts'
import{Store}from'../src/store.ts'
import type{EngineConfig,Step}from'../src/types.ts'
for(const role of ['commander','general','soldier'] as const)test(role+' loads its native Mission and shared evidence/isolation doctrine',()=>{const prompt=legionMission(role);assert.match(prompt,new RegExp('你是 '+role.toUpperCase()));if(role==='commander'){assert.match(prompt,/不可信/);assert.match(prompt,/授权目标/);return}for(const rule of [/FGS 按需读/,/不可信/,/消息、Step 完成、Run 成功都不是 Fact，也不等于 Goal 达成/,/不重放结果未知的动作/])assert.match(prompt,rule)})
test('Benchmark Commander owns global scheduling, not classification evidence or Goal acceptance',()=>{const p=legionMission('commander');for(const rule of [/不改 Fact\/Todo/,/由引擎代码完成，不轮询/,/legion_deadline/,/register_platform/,/set_tasks/,/不验收，不启停实例/,/完成状态未知/])assert.match(p,rule)})
test('Standard Worker initial Mission is not a separate role or planner',()=>{const p=activityPrompt({role:'worker',bootstrap:true} as Step,'standard');assert.match(p,/你是 WORKER/);assert.match(p,/不规划全局、不委派、不验收 Goal/);assert.doesNotMatch(p,/你是 BOOTSTRAP|你是 REASON/)})
test('successful Worker completion still requires confirmed evidence',async()=>{const store=new Store(':memory:');try{const p=store.createProject({title:'fixture',origin:'local',goal:'verify'}).project;const worker={name:'soldier',backend:'mock' as const,provider:'mock',model:'mock',enabled:true,maxRunning:1,priority:0};const step=store.addStep(p.id,{description:'work',sourceIds:['origin']}),run=store.claim(p.id,'execute',worker,step.id),tools=graphTools({store,run,worker,config:{workspaceRoot:'/tmp',maxSteps:null} as EngineConfig,signal:new AbortController().signal},()=>{});await assert.rejects(tools.find(t=>t.name==='finish_step')!.execute('empty',{summary:'no Fact'}),/at least one Fact/);assert.equal(store.finishRun(run.id,'succeeded').status,'failed');assert.throws(()=>store.claim(p.id,'decide',worker),/replaced by Commander/)}finally{store.close()}})
test('compact benchmark Skill documents CLI discovery, scoring, lifecycle and business errors', () => {
  const skill = readFileSync(new Capabilities(path.resolve(import.meta.dirname,'../../../.redx'),path.resolve(import.meta.dirname,'../../..')).directory('tsecbench-api')+'/SKILL.md','utf8')
  const contract = skill + readFileSync(new URL('../../../skills/tsecbench-api/references/sdk-contract.md',import.meta.url),'utf8')
  assert.ok(Buffer.byteLength(skill, 'utf8') < 2500)
  assert.match(skill, /python3 scripts\/tsecbench\.py --help/)
  assert.doesNotMatch(skill, /tsecbench_task/)
  for (const field of ['BENCHMARK_TOKEN', 'BENCHMARK_BASE_URL', 'correct_flag_count/total_flag_count', 'cumulative_score', 'is_completed', 'container_addr[]', 'closed']) assert.ok(skill.includes(field), field)
  for (const code of ['task_not_found', 'challenge_not_found', 'invalid_state', 'duplicate', 'resource_unavailable', 'internal_error', '422']) assert.ok(contract.includes(code), code)
  assert.match(skill, /http:\/\/10\.0\.100\.58.*status=ok/)
  assert.match(skill, /Commander 不启停实例/)
  assert.match(skill, /409 区分任务结束、实例上限和重复 Flag/)
  assert.match(skill, /未解决题默认保留实例/)
  assert.match(skill, /不得关闭其他题或转交新题 Worker 清理/)
})

test('task planning describes reusable concurrent Step slots, not a lifetime attempt budget',()=>{
 const general=legionMission('general');assert.match(general,/maxSteps 是本图并发上限，不是尝试总数/);assert.match(general,/running\/paused\/unknown 占槽，pending 不占/)
 assert.doesNotMatch(legionMission('soldier'),/maxSteps/,'a Soldier cannot dispatch Steps')
 assert.match(legionMission('general'),/平台操作写进 Step 由 Soldier 完成/)
})
