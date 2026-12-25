import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'

const require = createRequire(import.meta.url)
let loaded: {rewriteToolNames(text: string): string} | undefined
const native = () => loaded ??= require('../../redx-engine/src/native/redx_native.node') as {rewriteToolNames(text: string): string}

/** Domain aggregation changes model-facing names; original action bodies retain their contracts.
 * Single-purpose top-level tools (`ingest_scan`, `sync_step`, `finish_step`, `update_finding_report`,
 * `legion_state`, `legion_handoff`, `legion_deadline`, `legion_stop`, `legion_finish`) are
 * intentionally non-domained (有意不域化) because their input shapes and side-effect contracts do not
 * belong to a multi-action domain. */
export const TOOL_DOMAINS: Record<string, Record<string,string>> = JSON.parse(readFileSync(new URL('../../redx-engine/src/native/src/runtime/domain-catalog.json', import.meta.url), 'utf8'))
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
  webshell_manage: { test: '探测端点', register: '共享已验证配置' },
  c2_manage: { listener: '建监听', session: '建直连会话', credential: '存凭据', profile: '存流量配置', kinds: '列监听类型' },
  c2_payload: { oneliner: '生成命令', build: '编译 Go beacon', external: '生成外部 Payload' },
  fgs_query: { overview: '无 id 读 title 索引，有 id 读摘要(detail=doc 展开引用)', changes: '节点增量', surface: '卡住时回看攻击面图(五态)' },
  fgs_publish: { fact: '增量确证(含带条件否定，非工具故障)', finding: '本目标已验证漏洞', surface: '记攻击面节点 <prefix>:<identifier> 与边，省略 status 保留原态' },
  evidence_query: { run: '读 Run 大结果(ev-*)', project: '分页读 Artifact(artifact-*)', legion: '读 Project Artifact', execution: '查本 Graph Trace(run_id+event_id 核对原文)' },
  legion_inspect: { board: '全局板；taskKey+detail=true 看单题 Fact/攻击面/Todo/Run', roster: '活动 Run', run: '查 Run Trace', changes: '调度增量', node: '读 FGS 节点(detail=doc 展开)', triggers: '未处理事件', platform: '刷新平台清单(排查用)' },
  legion_task: { adjust: 'cancel=true 永久取消整题（让槽用 park）；missionId+priority 调优先级', reassign: '结清后换模型', reactivate: '结清后恢复', set_tasks: '录入题目' },
  legion_plan: { update_step: 'amend 修订、replace 重做、retry 重试(先查 Trace)、cancel 取消', done: '存 STATE 结束本轮', stop: '仅攻击面耗尽永久取消整题(临时阻塞发 HELP)' },
  legion_todo: { read: '读 TodoList', write: '替换完整 TodoList(完成须 Fact 验收)' },
  legion_messages: { read: '收件箱' },
  legion_models_manage: { list: '配置内模型', select: '选下轮协调模型' },
  legion_experience: { search: '查源经验(非目标 Fact)', capture: '以确证 Fact 存经验' },
  knowledge_query: { search: '查离线 CVE/模板或核对版本前提', read: '分页读原文' },
  resource_manage: { list: '列资源', get: '读资源/任务/审计', register: '注册已验证通道/材料(secret 留服务端)' },
  remote_files: { read: '读文件', write: '写文本', upload: 'SFTP 上传 Artifact', download: 'SFTP 下载为 Artifact' },
  pivot_manage: { socks: '建隧道', validate: '验路径', paths: '列路由', close: '停路由' },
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
/** One line per action: its signature (`?` marks optional fields) and purpose. A single action needs no signature; its schema says it all. */
function domainDescription(name: string, members: Array<{ action: string; tool: Tool }>): string {
  const describe = ({ action, tool }: { action: string; tool: Tool }) => actionDescriptions[name]?.[action] ?? rewriteToolNames(tool.description).replace(/。$/, '')
  const note = domainNotes[name] ?? ''
  if (members.length === 1) return describe(members[0]) + (note && '。' + note)
  return [...(note ? [note] : []), ...members.map(member => {
    const { properties = {}, required = [] } = member.tool.parameters
    return `${member.action}(${Object.keys(properties).map(key => key + (required.includes(key) ? '' : '?')).join(',')})：${describe(member)}`
  })].join('\n')
}
const withIgnoredFields = (result: any, action: string, ignored: string[]) => {
  const text = `Ignored fields not used by ${action}: ${ignored.join(',')}`
  return Array.isArray(result?.content) ? { ...result, content: [...result.content, { type: 'text', text }] } : result
}
/** Model-facing schema: literal unions become enums; `minLength: 1` and `uniqueItems` stay enforced by the original schema at execution. Unchanged nodes keep their identity. */
function compactSchema(node: any): any {
  if (!node || typeof node !== 'object') return node
  if (Array.isArray(node)) {
    let changed = false
    const next = node.map(item => { const folded = compactSchema(item); if (folded !== item) changed = true; return folded })
    return changed ? next : node
  }
  if (Array.isArray(node.anyOf) && node.anyOf.length > 0 && node.anyOf.every((x: any) => x && typeof x === 'object' && 'const' in x && typeof x.type === 'string' && x.type === node.anyOf[0].type && Object.keys(x).every(k => k === 'const' || k === 'type'))) {
    const { anyOf, ...rest } = node
    return { ...rest, type: anyOf[0].type, enum: anyOf.map((x: any) => x.const) }
  }
  let changed = false
  const entries = Object.entries(node).filter(([k, v]) => { const drop = k === 'minLength' && v === 1 || k === 'uniqueItems'; changed ||= drop; return !drop }).map(([k, v]) => { const folded = compactSchema(v); if (folded !== v) changed = true; return [k, folded] as const })
  return changed ? Object.fromEntries(entries) : node
}
/** Fields are serialized once; the description carries each action's own fields, and execute enforces them. */
export function domainTools<T extends Tool>(tools:T[], allowed:(name:string)=>boolean=()=>true):T[] {
  const remaining=new Map(tools.map(t=>[t.name,t])),result:T[]=[]
  for(const [name,actions] of Object.entries(TOOL_DOMAINS)) {
    const members=Object.entries(actions).flatMap(([action,original])=>{const tool=remaining.get(original);if(!tool)return[];remaining.delete(original);return allowed(original)?[{action,tool}]:[]})
    if(!members.length)continue
    const properties:Record<string,any>={action:{type:'string',enum:members.map(m=>m.action)}},conflicts=new Set<string>()
    for(const {tool} of members)for(const [key,rawValue] of Object.entries(tool.parameters.properties??{})) {
      if(key==='action')throw new Error('Domain action conflicts with '+tool.name)
      const value=compactSchema(rawValue)
      if(properties[key]&&JSON.stringify(properties[key])!==JSON.stringify(value))conflicts.add(key)
      else properties[key]=value
    }
    for(const key of conflicts) {
      const variants=[...new Map(members.filter(m=>m.tool.parameters.properties?.[key]).map(m=>{const schema=compactSchema(m.tool.parameters.properties[key]);return[JSON.stringify(schema),schema]})).values()]
      properties[key]={anyOf:variants}
    }
    const common=(members[0].tool.parameters.required??[]).filter((key:string)=>members.every(m=>(m.tool.parameters.required??[]).includes(key)))
    const parameters={type:'object',properties,required:['action',...common],additionalProperties:false}
    const timeouts=members.map(m=>m.tool.timeoutMs).filter((ms):ms is number=>typeof ms==='number')
    const timeoutMs=timeouts.length?Math.max(...timeouts):undefined
    result.push({...members[0].tool,name,label:name,parameters,...(timeoutMs!==undefined?{timeoutMs}:{}),
      // Only enabled members, so subset roles never see unauthorized actions.
      description: domainDescription(name, members),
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
        // Models filling a merged flat domain schema also fill sibling-action fields. Empty ones are dropped; bookkeeping domains
        // also leave out non-empty ones and name them in the result, while domains acting on targets and unknown keys stay strict.
        const empty=(v:unknown)=>v===''||v===undefined||v===null||Array.isArray(v)&&!v.length
        const siblings=Object.keys(rawValues).filter(k=>!Object.hasOwn(memberProps,k)&&Object.hasOwn(properties,k))
        const ignored=/^(fgs|evidence|legion)_/.test(name)?siblings.filter(k=>!empty(rawValues[k])):[]
        const values=Object.fromEntries(Object.entries(rawValues).filter(([k,v])=>!siblings.includes(k)||!empty(v)&&!ignored.includes(k)))
        if(Object.keys(values).some(k=>!Object.hasOwn(memberProps,k))||(member.tool.parameters.required??[]).some((k:string)=>values[k]===undefined))throw new Error('Invalid arguments for '+name+'.'+action+'; required: '+(member.tool.parameters.required??[]).join(',')+'; allowed: '+Object.keys(memberProps).join(','))
        const result=typeof args[0]==='string'?member.tool.execute(args[0],values,...args.slice(2)):member.tool.execute(values,...args.slice(1))
        return ignored.length?Promise.resolve(result).then(value=>withIgnoredFields(value,action,ignored)):result
      }} as T)
  }
  return [...[...remaining.values()].filter(t=>allowed(t.name)).map(t=>({...t,description:rewriteToolNames(t.description),parameters:compactSchema(t.parameters)})),...result]
}
