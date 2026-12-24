import { domainAction, TOOL_DOMAINS } from '../../redtrace-dsh/src/tool-domains.ts'
import { FIXED_ROLES, MODE_ROLES, type FixedRole } from '../../redtrace-dsh/src/roles.ts'
import { skillStatistics, toolStatistics } from './tool-stats.ts'
import { createHash } from 'node:crypto'
import { Type } from 'typebox'
import { body } from './http.ts'
import { HttpError } from './types.ts'
import type { Configuration, RawConfig } from './config.ts'
import type { Router } from './http.ts'
import type { Store } from './store.ts'
import type { Finding } from './types.ts'

export interface RuntimeCatalog {
  tools: { name: string; description?: string; parameters?: Record<string, any>; source: string; scope: string; status: string; role?: string; assistant?: 'chief' | 'global'; enabled?: boolean; mode?: string; visible?: boolean }[]
  runs?: {runId:string;visibleSchemas:number}[]
  mcp: { name: string; state: string; toolCount?: number; lastError?: string }[]
}
export function toolAllowed(settings: RawConfig['tool_settings'], name: string, role?: string) {
  if (role && !FIXED_ROLES.some(value=>value===role)) return false
  const mapped=domainAction(name),setting=settings?.[mapped?.domain??name]
  const allowed=(value?:{enabled:boolean;roles?:NonNullable<RawConfig['tool_settings']>[string]['roles']})=>value?.enabled!==false&&(value?.roles===undefined||!!role&&value.roles.some(bound=>bound===role))
  if(!allowed(setting))return false
  return !mapped||allowed(setting?.actions?.[mapped.action])&&allowed(settings?.[name])
}
export function consoleRoutes(router: Router, store: Store, configuration: Configuration, runtime: (namesOnly?: boolean) => RuntimeCatalog | Promise<RuntimeCatalog> = () => ({ tools: [], mcp: [] })) {
  router.add('PUT', '/console/tools/:tool/settings', async c => {
    const b = await body(c.req, Type.Object({ expected_revision: Type.String({minLength:64,maxLength:64}), enabled: Type.Boolean(), roles: Type.Array(Type.Union(FIXED_ROLES.map(role=>Type.Literal(role))), {uniqueItems:true}), actions:Type.Optional(Type.Record(Type.String(),Type.Object({enabled:Type.Boolean(),roles:Type.Optional(Type.Array(Type.Union(FIXED_ROLES.map(role=>Type.Literal(role))),{uniqueItems:true}))},{additionalProperties:false}))) }))
    const registered = (await runtime()).tools.filter(tool => tool.name === c.params.tool)
    if (!registered.length) throw new HttpError(400, 'Tool Schema is not registered')
    const roles = [...new Set(registered.map(t=>t.role).filter((role):role is FixedRole=>FIXED_ROLES.includes(role as FixedRole)))].sort((a,b)=>FIXED_ROLES.indexOf(a)-FIXED_ROLES.indexOf(b))
    if (b.roles.some(role=>!roles.includes(role))) throw new HttpError(400, 'Role has no registration for this tool')
    if(b.actions)for(const [action,setting] of Object.entries(b.actions)){if(!TOOL_DOMAINS[c.params.tool]?.[action])throw new HttpError(422,'Unknown tool action');if(setting.roles?.some(role=>!registered.some(t=>t.role===role&&t.parameters?.properties?.action?.enum?.includes(action))))throw new HttpError(400,'Role has no registration for this action')}
    return configuration.commit(b.expected_revision, raw => {
      const settings = raw.tool_settings ??= {}
      if (b.enabled && b.roles.length === roles.length && !settings[c.params.tool]?.actions && !b.actions) delete settings[c.params.tool]
      else settings[c.params.tool] = {...(settings[c.params.tool]?.actions?{actions:settings[c.params.tool].actions}:{}),...(b.actions?{actions:b.actions}:{}),enabled:b.enabled, ...(b.roles.length === roles.length ? {} : {roles:b.roles})}
      if (!Object.keys(settings).length) delete raw.tool_settings
    })
  })
  router.add('GET', '/console/findings', c => {
    const projects = new Map(store.projects().map(p => [p.id, p]))
    const project=c.url.searchParams.get('projectId'),graph=c.url.searchParams.get('graphId');if(project){store.project(project);if(graph)store.projectGraph(project,graph)}
    return store.db.prepare("SELECT data FROM nodes WHERE kind='finding' AND COALESCE(json_extract(data,'$.deleted'),0)=0 AND COALESCE(json_extract(data,'$.lifecycle'),'active')='active' AND json_extract(data,'$.superseded') IS NULL"+(project?" AND project_id=?":"")+(graph?" AND graph_id=?":"")+" ORDER BY rowid DESC").all(...(project?[project]:[]),...(graph?[graph]:[])).map(row => {
      const f = JSON.parse(String(row.data)) as Finding, p = projects.get(f.projectId)!
      const { details: _, report: __, ...summary } = f
      return { ...summary, hasReport: !!f.report, projectTitle: p.title, projectStatus: p.status, mode: p.mode, graphTitle: f.graphId ? store.projectGraph(p.id, f.graphId).title : p.title }
    })
  })
  router.add('GET', '/console/findings/:project/:finding', c => {
    const finding = store.forProject(c.params.project).node<Finding>(c.params.project, c.params.finding, 'finding')
    return store.forGraph(c.params.project, finding.graphId!).readNode(c.params.project, finding.id, 'doc')
  })
  router.add('GET','/console/tool-stats',async c=>{
    const names = c.url.searchParams.has('names') ? c.url.searchParams.getAll('names').filter(Boolean) : [...new Set((await runtime(true)).tools.map(tool => tool.name))]
    return {...toolStatistics(store,c.url,names),projects:store.projects().map(p=>({id:p.id,title:p.title,mode:p.mode}))}
  })
  router.add('GET', '/console/skill-usage', () => skillStatistics(store))
  router.add('GET', '/console/tools', async () => {
    const live = await runtime()
    const {raw, revision} = configuration.resolvedSnapshot()
    const groups = Map.groupBy(live.tools, tool => JSON.stringify([tool.source, tool.name]))
    const tools = [...groups].map(([key, group]) => {
      // Two roles can share parameters but describe different uses of the same tool.
      const variants = Map.groupBy(group, ({name, description, parameters}) => JSON.stringify({name, description, parameters}))
      const versions = Array.from(variants, ([wire, rows]) => {
        const { description, parameters } = rows[0]
        const roles = [...new Set(rows.map(t => t.role).filter(Boolean))]
        const assistants = [...new Set(rows.map(t => t.assistant).filter(Boolean))]
        const schema = { roles, assistants, description, parameters, bytes: Buffer.byteLength(wire), estimatedTokens: Math.ceil(wire.length / 4) }
        return { tool: rows[0], schema, length: JSON.stringify(parameters)?.length ?? 0 }
      })
      // Preserve the catalog summary's largest-parameters rule, including first-on-tie.
      const { tool: { assistant, ...tool }, schema } = versions.reduce((a, b) => b.length > a.length ? b : a)
      const schemas = versions.map(v => v.schema)
      const setting = raw.tool_settings?.[tool.name]
      const roles = [...new Set(group.map(t=>t.role).filter((role):role is FixedRole=>FIXED_ROLES.includes(role as FixedRole)))].sort((a,b)=>FIXED_ROLES.indexOf(a)-FIXED_ROLES.indexOf(b))
      const bindings = setting?.roles ?? roles
      return { ...tool, schemas, contexts:[...new Set(group.map(t=>t.assistant||t.scope==='assistant'?'assistant':t.role?'task':'runtime'))],actions:[...new Set(group.flatMap(t=>t.parameters?.properties?.action?.enum??[]))], actionSettings:setting?.actions??{}, schemaBytes:schema.bytes, schemaEstimatedTokens:schema.estimatedTokens, id: createHash('sha256').update(key).digest('hex'), enabled: setting?.enabled !== false && group.some(t => t.enabled !== false),
        visibleScopes: [...new Set(group.filter(t => t.status === 'registered' && t.visible).map(t => t.scope))], roles,
        roleBindings: bindings.filter(r=>roles.includes(r)), manageable: roles.length>0,
        scopes: [...new Set(group.filter(t => t.status === 'registered').map(t => t.scope))] }
    })
    return { tools, revision, roleGroups: MODE_ROLES, runs: live.runs ?? [], mcp: live.mcp,
      schemaCounts: Object.fromEntries(['DSH','RedTrace','MCP'].map(source=>[source,tools.filter(t=>t.source===source).length])),
      note: '每个工具一行；角色版本的精确 Schema 在详情中查看。助手会话不属于任务角色。启停与角色绑定对新调用生效。' }
  })
}
