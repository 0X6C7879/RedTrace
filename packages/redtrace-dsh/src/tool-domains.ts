import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'

const require = createRequire(import.meta.url)
let loaded: {rewriteToolNames(text: string): string} | undefined
const native = () => loaded ??= require('../../redtrace-engine/src/native/redtrace_native.node') as {rewriteToolNames(text: string): string}

/** Domain aggregation changes model-facing names; original action bodies retain their contracts.
 * Single-purpose top-level tools (`ingest_scan`, `sync_step`, `finish_step`, `update_finding_report`,
 * `legion_state`, `legion_handoff`, `legion_deadline`, `legion_stop`, `legion_finish`) are
 * intentionally non-domained (有意不域化) because their input shapes and side-effect contracts do not
 * belong to a multi-action domain. */
export const TOOL_DOMAINS: Record<string, Record<string,string>> = JSON.parse(readFileSync(new URL('../../redtrace-engine/src/native/src/runtime/domain-catalog.json', import.meta.url), 'utf8'))
const domainActions = new Map(Object.entries(TOOL_DOMAINS).flatMap(([domain, actions]) => Object.entries(actions).map(([action, original]) => [original, {domain, action}] as const)))
export const domainAction = (name:string) => {
  const mapped = domainActions.get(name)
  return mapped ? {...mapped} : undefined
}
export const originalTool = (name:string,action:unknown) => typeof action==='string'?TOOL_DOMAINS[name]?.[action]:undefined
export const rewriteToolNames = (text: string): string => native().rewriteToolNames(text)
type Tool = {name:string;description:string;parameters:any;timeoutMs?:number;isConcurrencySafe?:(args:any)=>boolean;execute:(...args:any[])=>any}
/** Short per-action texts; an action absent here shows its own tool description, for contracts that must reach the model or differ by role. */
const actionDescriptions: Record<string, Record<string, string>> = {
  webshell_manage: { test: 'test 探测已知端点', register: 'register 共享已验证配置' },
  c2_manage: { listener: 'listener 创建监听', session: 'session 注册直连', credential: 'credential 存共享凭据', profile: 'profile 存通信配置', kinds: 'kinds 列监听类型' },
  c2_payload: { oneliner: 'oneliner 生成命令', build: 'build 编译 Go beacon', external: 'external 生成外部 adapter Payload' },
  fgs_query: { overview: 'overview 分页索引/单节点(detail=doc 展开证据)', changes: 'changes 增量元数据', surface: 'surface 中性读取完整攻击面结构图（四态全景，联表带出 Fact 标题）' },
  fgs_publish: { fact: 'fact 增量确证(含实测否定，非 API/工具故障；可选 surfaces 同事务锚定攻击面)', finding: 'finding 本目标已验证且有 Fact 支撑漏洞', surface: 'surface 幂等记录/更新攻击面节点与有向边（无 note，不触发唤醒）' },
  evidence_query: { run: 'run 读 Run 大结果(ev-*)', project: 'project 分页读校验 Artifact(artifact-*)', legion: 'legion 分页读 Project Artifact', execution: 'execution 查本 Graph producer Run/Trace(run_id+event_id 核对原文)' },
  legion_inspect: { board: 'board 精简全局板', roster: 'roster 活动 Run/性能', run: 'run 查 Run Trace(先摘要/搜索)', changes: 'changes 增量事件', node: 'node 读 FGS 节点(detail=doc 展开)', triggers: 'triggers 未处理 Graph 事件', platform: 'platform 立即刷新平台清单(引擎定期刷新，仅排查用)' },
  legion_task: { adjust: 'adjust 永久取消整题(让槽用 park)/按用户要求调优先级', reassign: 'reassign 结清后换模型', reactivate: 'reactivate 结清旧执行后恢复', set_tasks: 'set_tasks 录入题目' },
  legion_plan: { update_step: 'update_step 修订/重试/取消', goal: 'goal 建阶段 Goal', update_goal: 'update_goal 修订/验收阶段或根 Goal', done: 'done 存 STATE/确认事件结束本轮', stop: 'stop 仅攻击面耗尽永久取消整题(临时阻塞发 HELP)', report: 'report 按需交付报告' },
  legion_todo: { read: 'read 读任务 TodoList', write: 'write 替换完整 TodoList(完成须 Fact 验收)' },
  legion_messages: { read: 'read 持久收件箱', send: 'send 向授权 actor 发 HELP/REPORT/MESSAGE' },
  legion_models_manage: { list: 'list 配置内模型', select: 'select 选下轮协调模型' },
  legion_experience: { search: 'search 查确证源经验(非目标 Fact)', capture: 'capture 以确证 Fact 保存经验' },
  knowledge_query: { search: 'search 查离线 CVE/模板或按 id/candidate_id 核对版本与前提', read: 'read 分页读原文' },
  resource_manage: { list: 'list 列共享资源', get: 'get 读单资源/任务/审计', register: 'register 注册已验证通道/材料(secret 留服务端)' },
  remote_files: { read: 'read 读文件', write: 'write 写文本', upload: 'upload SFTP 上传 Artifact', download: 'download SFTP 下载为 Artifact' },
  pivot_manage: { socks: 'socks 建隧道', validate: 'validate 验路径', paths: 'paths 列路由', close: 'close 停路由' },
}
const domainNotes: Record<string, string> = {
  webshell_manage: '注册≠连通，不猜凭据。',
  c2_manage: '注册≠认证成功，保留来源证据。',
  c2_payload: '仅用授权 listener/目标。',
  fgs_query: '读取≠确认处理。',
  legion_inspect: '读取≠确认处理。',
  legion_messages: '送达≠处理/证据。',
  knowledge_query: '匹配≠漏洞确证。',
  resource_manage: '不批量猜凭据。',
  remote_files: '经已建立授权通道操作。',
  pivot_manage: '复用授权会话。',
}
function domainDescription(name: string, members: Array<{ action: string; tool: Tool }>, common: string[]): string {
  const byAction = actionDescriptions[name] ?? {}
  const summary = members.map(m => byAction[m.action] ?? m.action + ' ' + rewriteToolNames(m.tool.description).replace(/。$/, '')).join('；')
  const note = domainNotes[name]
  const head = summary + (note ? (summary ? '。' : '') + note : '')
  if (members.length <= 1) return head
  return head + members.map(({ action, tool }) => {
    const required = new Set(tool.parameters.required ?? [])
    const fields = Object.keys(tool.parameters.properties ?? {}).filter(key => !common.includes(key)).map(key => key + (required.has(key) ? '' : '?')).join(',')
    return fields ? '\n' + action + '(' + fields + ')' : ''
  }).join('')
}
/** Validate only the selected action; unrelated union branches are not repair instructions. */
export function actionParameters(parameters: any, input: any): any {
  const branch = parameters.anyOf?.find((schema: any) => schema.properties?.action?.const === input?.action || schema.properties?.action?.enum?.includes(input?.action))
  if (!branch) return parameters
  const { anyOf, ...root } = parameters
  return { ...root, properties: Object.fromEntries(Object.entries(branch.properties).map(([key, value]) => [key, { ...parameters.properties[key], ...value as object }])), required: [...new Set([...(parameters.required ?? []), ...(branch.required ?? [])])] }
}
/** Shared fields are serialized once; branches retain action-specific required fields and types. */
export function domainTools<T extends Tool>(tools:T[], allowed:(name:string)=>boolean=()=>true):T[] {
  const remaining=new Map(tools.map(t=>[t.name,t])),result:T[]=[]
  for(const [name,actions] of Object.entries(TOOL_DOMAINS)) {
    const members=Object.entries(actions).flatMap(([action,original])=>{const tool=remaining.get(original);if(!tool)return[];remaining.delete(original);return allowed(original)?[{action,tool}]:[]})
    if(!members.length)continue
    const properties:Record<string,any>={action:{type:'string',enum:members.map(m=>m.action)}},conflicts=new Set<string>()
    for(const {tool} of members)for(const [key,value] of Object.entries(tool.parameters.properties??{})) {
      if(key==='action')throw new Error('Domain action conflicts with '+tool.name)
      if(properties[key]&&JSON.stringify(properties[key])!==JSON.stringify(value))conflicts.add(key)
      else properties[key]=value
    }
    for(const key of conflicts) {
      const variants=[...new Map(members.filter(m=>m.tool.parameters.properties?.[key]).map(m=>{const schema=m.tool.parameters.properties[key];return[JSON.stringify(schema),schema]})).values()]
      properties[key]={anyOf:variants}
    }
    const common=(members[0].tool.parameters.required??[]).filter((key:string)=>members.every(m=>(m.tool.parameters.required??[]).includes(key)))
    const branches=new Map<string,{actions:string[];properties:Record<string,any>;required:string[]}>()
    for(const {action,tool} of members){const fields=Object.fromEntries(Object.entries(tool.parameters.properties??{}).map(([k,v])=>[k,conflicts.has(k)?v:{}])),required=(tool.parameters.required??[]).filter((key:string)=>!common.includes(key)),key=JSON.stringify([fields,required]);const branch=branches.get(key);if(branch)branch.actions.push(action);else branches.set(key,{actions:[action],properties:fields,required})}
    const anyOf=[...branches.values()].map(branch=>({type:'object',additionalProperties:false,properties:{action:branch.actions.length===1?{const:branch.actions[0]}:{enum:branch.actions},...branch.properties},...(branch.required.length?{required:branch.required}:{})}))
    const parameters={type:'object',properties,required:['action',...common],additionalProperties:false,...(branches.size>1||conflicts.size?{anyOf}:{})}
    const timeouts=members.map(m=>m.tool.timeoutMs).filter((ms):ms is number=>typeof ms==='number')
    const timeoutMs=timeouts.length?Math.max(...timeouts):undefined
    result.push({...members[0].tool,name,label:name,parameters,...(timeoutMs!==undefined?{timeoutMs}:{}),
      // Build descriptions only from enabled members so subset roles never see
      // unauthorized actions; fields hoisted into common top-level required are
      // omitted from branch signatures.
      description: domainDescription(name, members, common),
      isConcurrencySafe(input: unknown) {
        if (!input || typeof input !== 'object' || Array.isArray(input)) return false
        const { action, ...values } = input as Record<string, unknown>
        const member = members.find(m => m.action === action)
        return Boolean(member && allowed(member.tool.name) && member.tool.isConcurrencySafe?.(values))
      },
      execute(...args:any[]){
        const input=typeof args[0]==='string'?args[1]:args[0]
        if(!input||typeof input!=='object'||Array.isArray(input))throw new Error('Invalid tool arguments for '+name+'; required: action; allowed: '+Object.keys(properties).join(','))
        const {action,...rawValues}=input
        const member=members.find(m=>m.action===action)
        if(!member||!allowed(member.tool.name))throw new Error('Tool action is disabled or unavailable: '+name+'.'+action)
        const memberProps=member.tool.parameters.properties??{}
        // Models filling a merged flat domain schema often emit empty strings for unused sibling-action fields; drop only those empty sibling placeholders while still rejecting any non-empty or unknown key.
        const values=Object.fromEntries(Object.entries(rawValues).filter(([k,v])=>Object.hasOwn(memberProps,k)||!(Object.hasOwn(properties,k)&&(v===''||v===undefined||v===null))))
        if(Object.keys(values).some(k=>!Object.hasOwn(memberProps,k))||(member.tool.parameters.required??[]).some((k:string)=>values[k]===undefined))throw new Error('Invalid arguments for '+name+'.'+action+'; required: '+(member.tool.parameters.required??[]).join(',')+'; allowed: '+Object.keys(memberProps).join(','))
        if(typeof args[0]==='string')return member.tool.execute(args[0],values,...args.slice(2))
        return member.tool.execute(values,...args.slice(1))
      }} as T)
  }
  return [...[...remaining.values()].filter(t=>allowed(t.name)).map(t=>({...t,description:rewriteToolNames(t.description)})),...result]
}
