import { createHash } from 'node:crypto'
import { originalTool } from '../../redtrace-dsh/lib/tool-domains.js'
import { executionRole, coordinatorRole, plannerRole } from '../../redtrace-dsh/lib/roles.js'
import { toolAllowed } from '../src/console-api.ts'
import { state } from '../../redtrace-dsh/lib/state.js'
import { load } from '../../redtrace-dsh/lib/loader.js'

export async function mountSystemLogs(ctx, engine) {
  const { Logger } = await load('vendor/deepseek-harness/vendor/cordis/lib/index.js')
  const cursors=new Map(engine.store.projects().map(p=>[p.id,Number(engine.store.db.prepare('SELECT COALESCE(MAX(id),0) AS n FROM events WHERE project_id=?').get(p.id).n)]))
  const lifecycle=new Set(['project.created','project.active','project.stopped','project.completed','project.reopened','step.added','step.updated','step.revised','step.replacement','step.parked','step.reactivated','goal.added','goal.updated','fact.added','finding.added','finding.report_updated','execute.started','execute.succeeded','execute.failed','execute.paused','execute.cancelled','execute.unknown','legion.worker_restarted','step.handoff_requested','step.handoff_ready'])
  const changed=projectId=>{
    const project=engine.store.projects().find(p=>p.id===projectId);if(!project){cursors.delete(projectId);return}
    let rows
    do{
      rows=engine.store.events(projectId,cursors.get(projectId)??0,100)
      for(const event of rows){
        cursors.set(projectId,event.id)
        if(!lifecycle.has(event.type))continue
        const payload=event.payload??{},message=project.mode+' Project='+projectId+' '+event.type+(event.nodeId?' node='+event.nodeId:'')+(payload.runId?' Run='+payload.runId:'')
        if(['execute.failed','execute.unknown'].includes(event.type))ctx.logger.warn(message)
        else ctx.logger.info(message)
      }
    }while(rows.length===100)
  }
  engine.store.changes.on('change',changed)
  ctx.effect(()=>()=>engine.store.changes.off('change',changed))
  let cached
  engine.router.add('GET', '/console/logs', c => {
    const config = engine.configuration.resolvedSnapshot().config
    const secrets = [...Object.values(config.providers).map(p => p.apiKey ?? process.env[p.apiKeyEnv]), ...Object.entries(config.commonEnv ?? {}).filter(([name]) => /(?:^|_)(?:KEY|TOKEN|SECRET|PASSWORD)$/.test(name)).map(([,value]) => value)].filter(Boolean)
    const buffer = ctx.logger.buffer, secretKey = JSON.stringify(secrets)
    if (!cached || cached.secretKey !== secretKey || cached.messages.length !== buffer.length || buffer.some((entry, index) => entry !== cached.messages[index])) {
      const entries = buffer.map(entry => {
        let message = Logger.format({ colors: false }, entry)
        for (const secret of secrets) {
          if (message.includes(secret)) message = message.replaceAll(secret, '[REDACTED]')
        }
        if (/[?&]|bearer\s|https?:\/\//i.test(message)) {
          message = message.replace(/(Bearer\s+)\S+/gi, '$1[REDACTED]').replace(/([?&](?:api_key|key|token|access_token|password)=)[^&\s]+/gi, '$1[REDACTED]').replace(/(https?:\/\/)[^/\s@]+@/gi, '$1[REDACTED]@')
        }
        return { id: entry.sn, timestamp: entry.ts, level: entry.type, source: entry.name, message }
      })
      cached = { messages: [...buffer], secretKey, entries, etag: '"' + createHash('sha256').update(JSON.stringify(entries)).digest('hex') + '"' }
    }
    c.res.setHeader('ETag', cached.etag)
    if (c.req.headers['if-none-match'] === cached.etag) {
      c.res.writeHead(304, { 'Cache-Control': 'no-store' })
      c.res.end()
      return
    }
    return cached.entries
  })
}

export function platformToolEnabled(engine, name, role) {
  return toolAllowed(engine.configuration.resolvedSnapshot().raw.tool_settings, name, role)
}

export async function runtimeCatalog(ctx, engine, catalog = [], namesOnly = false) {
  const registry = ctx.get('tools'), root = ctx.get('redtraceToolRegistry'), agents = ctx.get('agents')?.list() ?? []
  const { projectToolSchema } = await load('vendor/deepseek-harness/packages/core/tools/lib/index.js')
  const campaigns = namesOnly ? [] : engine?.legion.campaigns() ?? [], chats = namesOnly ? [] : engine?.chats.all() ?? []
  const definitions = agent => (root?.catalog(agent) ?? []).filter(tool=>agent||tool.name.startsWith('mcp__'))
  const source = tool => tool.name.startsWith('mcp__') ? 'MCP' : tool.redtrace ? 'RedTrace' : 'DSH'
  const settings = engine?.configuration.resolvedSnapshot().raw.tool_settings
  const scopes = [{ scope: 'global', agent: undefined }, ...agents.map(agent => ({ scope: String(agent.session.id), agent }))]
  const runs=[]
  return {
    tools: [...catalog, ...(await Promise.all(scopes.map(async ({scope,agent}) => {
      const run = engine?.store.db.prepare('SELECT data FROM runs WHERE id=?').get(scope)
      const record = run && JSON.parse(run.data)
      const step = record && engine.store.assignment(record)
      if (step?.role === 'scout') return []
      if (namesOnly) return definitions(agent).map(tool=>({ name:tool.name, scope, status:'registered', source:source(tool) }))
      const campaign = campaigns.find(c => c.sessionId === scope)
      const chat = chats.find(c => c.sessionId === scope)
      const role = step ? executionRole(engine.store.project(record.projectId).mode,step.role) : campaign ? coordinatorRole(engine.store.project(campaign.projectId).mode) : undefined
      const projectId = record?.projectId ?? campaign?.projectId ?? chat?.projectId
      const mode = projectId ? engine.store.project(projectId).mode : undefined
      const selectedSchemas = agent ? registry.getAll(agent).map(tool => projectToolSchema(tool, false)) : []
      const visible = new Set(selectedSchemas.map(tool => tool.name))
      if(agent){const wire=JSON.stringify(selectedSchemas);runs.push({runId:scope,role,mode,visibleSchemas:visible.size,schemaBytes:Buffer.byteLength(wire),schemaEstimatedTokens:Math.ceil(wire.length/4),schemaTokenMethod:'ceil(serialized chars/4), not billing'})}
      return definitions(agent).flatMap(tool => (tool.name.startsWith('mcp__')&&!agent?['soldier']:[role]).map(binding=>({ name: tool.name, description: tool.description, parameters: tool.parameters,
        scope, role:binding, mode, assistant: chat && (chat.projectId ? 'chief' : 'global'), status: 'registered',
        enabled: toolAllowed(settings, tool.name, binding), visible: visible.has(tool.name),
        source: source(tool) })))
    }))).flat()],
    runs,
    mcp: state()?.mcpStatuses?.() ?? [],
  }
}
// User tool switches apply at native dispatch, including PTC and Commander calls.
function resolveAgentRole(engine, agent) {
  const id=String(agent?.session?.id??'')
  const row=engine.store.db.prepare('SELECT data FROM runs WHERE id=?').get(id),run=row&&JSON.parse(row.data)
  if(run?.activity==='plan')return plannerRole(engine.store.project(run.projectId).mode)
  if(run?.stepId){
    const role=engine.store.node(run.projectId,run.stepId,'step').role
    return role==='scout'?role:executionRole(engine.store.project(run.projectId).mode,role)
  }
  const campaign=engine.legion.campaigns().find(c=>c.sessionId===id)
  return campaign?coordinatorRole(engine.store.project(campaign.projectId).mode):undefined
}
export async function mountToolSettings(ctx, engine) {
  const tools = ctx.get('tools')
  const roleCache = new WeakMap()
  const agentRole = agent => {
    const key = agent?.session ?? agent
    if (key && typeof key === 'object') {
      const cached = roleCache.get(key)
      if (cached !== undefined) return cached
    }
    const role = resolveAgentRole(engine, agent)
    if (role && key && typeof key === 'object') roleCache.set(key, role)
    return role
  }
  const { configureToolVisibility } = await load('packages/redtrace-dsh/lib/tool-registry.js')
  ctx.effect(() => configureToolVisibility(ctx.get('redtraceToolRegistry'), agent => {
    const settings = engine.configuration.resolvedSnapshot().raw.tool_settings, role = agentRole(agent)
    return name => toolAllowed(settings, name, role)
  }))
  tools.guard(exec=>{const settings=engine.configuration.resolvedSnapshot().raw.tool_settings,role=agentRole(exec.agent),original=originalTool(exec.name,exec.arguments?.action);return toolAllowed(settings,exec.name,role)&&(!original||toolAllowed(settings,original,role))?undefined:'工具已在管理配置中停用或未绑定此角色'})
}

/** Keep native MCP definitions/ownership; refresh scoped registrations with each native remount. */
export function mountMcpRoleTools(scoped, global) {
  const active=new Map()
  const refresh=()=>{
    const definitions=new Map(global.get('redtraceToolRegistry').catalog().filter(t=>t.name.startsWith('mcp__')).map(t=>[t.name,t]))
    for(const [name,entry] of active)if(definitions.get(name)!==entry.definition){entry.dispose();active.delete(name)}
    for(const [name,definition] of definitions)if(!active.has(name))active.set(name,{definition,dispose:scoped.tools.register(definition)})
  }
  refresh()
  return refresh
}
