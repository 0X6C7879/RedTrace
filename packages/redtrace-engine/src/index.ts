import { executionRole } from '../../redtrace-dsh/src/roles.ts'
import { parkResumeWhenSchema } from './graph-contracts.ts'
import { HttpError } from './types.ts'
import { Type } from 'typebox'
import { LegionExperience } from './legion-experience.ts'
import { createServer } from 'node:http'
import { readFile, realpath, stat } from 'node:fs/promises'
import { watch } from 'node:fs'
import path from 'node:path'
import { Store } from './store.ts'
import { workbenchRoutes, projectWorkbench } from './workbench.ts'
import { ChatStore, chatRoutes, conversationWorker, configuredConversationModels } from './chat.ts'
import { LegionStore } from './legion-store.ts'
import { ProjectEvidence } from './project-evidence.ts'
import { Configuration } from './config.ts'
import { Scheduler } from './scheduler.ts'
import { ColdCompactor, createOpenAISummarizer } from './cold-compactor.ts'
import type { RunTask, SelectWorker } from './scheduler.ts'
import type { ProbeModel, DiscoverModels } from './config-api.ts'
import { Router, send, queryNumber, body } from './http.ts'
import { graphRoutes } from './graph-api.ts'
import { configRoutes } from './config-api.ts'
import { auditRoutes } from './audit-api.ts'
import { Capabilities, capabilityRoutes } from './capabilities.ts'
import { Operations, operationRoutes } from './operations.ts'
import { verbRoutes } from './capability-verbs.ts'
import { ProjectDeletion, deletionRoutes } from './deletion.ts'
import { consoleRoutes } from './console-api.ts'
import type { RuntimeCatalog } from './console-api.ts'
import { dshUpdateRoutes } from './dsh-update.ts'
import { ProbeRegistry, ProbeRunner, defaultRegistry } from './probe.ts'
import { probeRoutes } from './probe-api.ts'
import { AutoEnricher } from './enrich.ts'

export { Store, Scheduler, Configuration, Router, LegionStore, ProjectEvidence, ProbeRegistry, ProbeRunner, defaultRegistry, AutoEnricher }
export type { Probe, SurfaceDraft, Handle, OperationTaskSpec, ProbeRunResult } from './probe.ts'
export type * from './types.ts'
export type { ProbeModel, DiscoverModels } from './config-api.ts'
export type { StepUpdate } from './store.ts'
export type { TaskContext, RunTask } from './scheduler.ts'

export async function createEngine(options: { root: string; database?: string; configuration?: string; runTask?: RunTask; selectWorker?: SelectWorker; autoStart?: boolean; probeModel?: ProbeModel; discoverModels?: DiscoverModels; runtimeCatalog?: (namesOnly?: boolean) => RuntimeCatalog | Promise<RuntimeCatalog>; commanderEvents?: (offset:number,limit:number,signal:AbortSignal,projectId?:string,sessionId?:string)=>Promise<unknown>; adapterAvailability?: () => (adapter: string) => boolean }) {
  const [major, minor, patch] = process.versions.node.split('.').map(Number)
  if (major < 24 || major === 25 || (major === 24 && (minor < 22 || minor === 22 && patch < 3)) || (major === 26 && (minor < 13 || minor === 13 && patch < 1))) throw new Error('RedTrace requires Node 24.22.3+ or 26.13.1+')
  const root = path.resolve(options.root), configuration = new Configuration(root, options.configuration)
  const managed = path.dirname(configuration.filename), staticRoot = path.resolve(import.meta.dirname, '../../../static')
  configuration.initialize()
  // Reject an invalid configuration before the scheduler starts.
  const config = configuration.resolvedSnapshot().config
  const store = new Store(options.database ?? path.join(root, '.redtrace/engine.db'))
  const legion = new LegionStore(store), evidence = new ProjectEvidence(store, configuration.workspaceRoot)
  const adapterGate = options.adapterAvailability?.()
  const runTask: RunTask = async context => {
    try {
      const task = { ...context, operations, currentMaxSteps: () => configuration.resolvedSnapshot().config.maxSteps }
      if (options.runTask) return await options.runTask(task)
      const runner = await import('./runner.ts')
      if (task.run.backend === 'mock') return runner.runMock(task)
      throw new Error('DSH execution requires the DSH host; no alternate Agent executor is available')
    } finally { operations.releaseRunLeases(context.run.id) }
  }
  const coldCompactor = new ColdCompactor(createOpenAISummarizer(() => config))
  const scheduler = new Scheduler(store,config,runTask,options.selectWorker,coldCompactor), router = new Router()
  const enricher = new AutoEnricher(store, () => configuration.resolvedSnapshot().config)
  enricher.start()
  store.stepLimit = () => configuration.resolvedSnapshot().config.maxSteps
  store.tactics = () => configuration.resolvedSnapshot().config.tactics!
  const experience = new LegionExperience(store,configuration.workspaceRoot)
  router.add('GET', '/v2/legion', c => {const id=c.url.searchParams.get('projectId');return id?{...new LegionStore(store,id).board(),transfers:experience.transfers(id)}:{projects:store.projects().map(p=>({id:p.id,title:p.title,mode:p.mode,status:p.status}))}})
  router.add('GET','/v2/projects/:project/commander',c=>{
    const id=c.params.project, summary=c.url.searchParams.get('summary')==='1'
    const workbench=projectWorkbench(store,legion,id,summary,c.url.searchParams.get('selectedRun')??undefined)
    return {...new LegionStore(store,id).board(summary?workbench:undefined),workbench:{...workbench,input:chats.entry(id),...(workbench.project.mode==='standard'?{chief:chats.chief(id)}:{})},transfers:experience.transfers(id)}
  })
  router.add('GET','/v2/legion/session/events',c=>{const id=c.url.searchParams.get('projectId')??undefined,campaign=legion.campaign(id);if(options.commanderEvents)return options.commanderEvents(queryNumber(c.url,'offset',0),queryNumber(c.url,'limit',100,1,500),c.signal,id,c.url.searchParams.get('sessionId')??undefined);if(campaign.hasSession)throw new HttpError(503,'Commander history requires the DSH host');return {sessionId:campaign.sessionId,available:false,events:[],nextOffset:0,hasMore:false}})
  workbenchRoutes(router,store,legion)
  const chats=new ChatStore(store);chatRoutes(router,chats,()=>configuration.resolvedSnapshot().config)
  const text=Type.String({minLength:1}),refs=Type.Array(text,{minItems:1})
  router.add('POST','/v2/legion/message',async c=>{
    const b=await body(c.req,Type.Object({projectId:text,receiver:Type.Literal('commander'),type:Type.Union(['HELP','REPORT','MESSAGE'].map(v=>Type.Literal(v))),content:Type.String(),worker:Type.Optional(Type.Union([text,Type.Null()])),reasoning:Type.Optional(Type.Union([text,Type.Null()])),attachmentIds:Type.Optional(Type.Array(text,{uniqueItems:true}))}))
    const uploads=chats.owned(chats.entry(b.projectId).id,b.attachmentIds??[])
    if(!b.content.trim()&&!uploads.length)throw new HttpError(422,'Message or attachment required')
    const config=configuration.resolvedSnapshot().config
    if(b.worker&&!conversationWorker(config,b.worker,store.project(b.projectId).mode))throw new HttpError(422,'Select an enabled DSH conversation model route')
    if(b.reasoning){const route=b.worker??legion.campaign(b.projectId).nextWorker,choices=chats.models?await chats.models(store.project(b.projectId).mode):configuredConversationModels(config,store.project(b.projectId).mode);if(!route||!choices.find(w=>w.name===route)?.reasoningEfforts.includes(b.reasoning))throw new HttpError(422,'Selected model does not support this reasoning effort')}
    return store.transaction(()=>{
      if(b.worker!==undefined||b.reasoning!==undefined){const campaign=legion.campaign(b.projectId);if(b.worker!==undefined)campaign.nextWorker=b.worker??undefined;if(b.reasoning!==undefined)campaign.reasoning=b.reasoning??undefined;legion.saveCampaign(campaign)}
      return store.commanderInput(b.projectId,b.content||'用户上传了附件','human',undefined,uploads.map(u=>({type:u.type,attachment:u.attachment})))
    })
  })
  router.add('POST','/v2/projects/:project/legion/park',async c=>{const b=await body(c.req,Type.Object({taskKey:text,reason:text,resumeCondition:text,resumeWhen:Type.Optional(parkResumeWhenSchema)}));return legion.park(c.params.project,b.taskKey,b.reason,b.resumeCondition,b.resumeWhen)})
  router.add('POST','/v2/projects/:project/legion/reactivate',async c=>{const b=await body(c.req,Type.Object({taskKey:text,reason:text}));return legion.reactivate(c.params.project,b.taskKey,b.reason)})
  router.add('POST','/v2/legion/experience',async c=>{const b=await body(c.req,Type.Object({projectId:text,family:text,title:text,body:text,factIds:refs}));return experience.capture(b.projectId,b)})
  router.add('POST','/v2/legion/transfer',async c=>{const b=await body(c.req,Type.Object({sourceId:Type.Integer({minimum:1}),targetProject:text,taskKey:text,brief:text}));return experience.transfer(b.sourceId,b.targetProject,b.taskKey,b.brief)})
  router.add('POST','/v2/legion/transfer/:id/confirm',async c=>{const b=await body(c.req,Type.Object({projectId:text,factIds:refs}));return experience.confirm(c.params.id,b.projectId,b.factIds)})
  router.add('POST','/v2/legion/reassign',async c=>{const b=await body(c.req,Type.Object({projectId:text,runId:text,nextWorker:text,summary:text})),run=store.run(b.runId);if(run.projectId!==b.projectId||!run.stepId)throw new HttpError(403,'Run does not belong to Project');const step=store.node<import('./types.ts').Step>(b.projectId,run.stepId,'step');if(!configuration.resolvedSnapshot().config.workers.some(w=>w.name===b.nextWorker&&w.enabled&&w.roles?.includes(executionRole(store.project(step.projectId).mode,step.role))))throw new HttpError(422,'Model route does not support the same role');return legion.requestHandoff(run.id,b.summary,b.nextWorker)})
  router.add('GET','/v2/legion/experience',c=>experience.search(c.url.searchParams.get('query')??'',c.url.searchParams.get('family')??undefined))
  graphRoutes(router, store, (projectId, graphId) => legion.planningTodos(projectId).list(graphId), configuration.workspaceRoot)
  router.add('GET', '/v2/projects/:project/evidence/:artifact', c => new ProjectEvidence(c.url.searchParams.has('graphId')?store.forGraph(c.params.project,c.url.searchParams.get('graphId')!):store.forProject(c.params.project),configuration.workspaceRoot).readPage(c.params.project, c.params.artifact, queryNumber(c.url, 'offset', 0), queryNumber(c.url, 'length', 7600, 1, 7600), c.signal))
  router.add('GET', '/health', () => ({ status: 'ok', engine: 'fgs', node: process.versions.node, schema: 2 }))
  configRoutes(router, configuration, options.probeModel, options.discoverModels)
  const dshUpdate = await dshUpdateRoutes(router, path.resolve(process.env.REDTRACE_SOURCE_ROOT || root), scheduler)
  auditRoutes(router, store, configuration.workspaceRoot)
  const capabilities = new Capabilities(managed, root)
  capabilities.initialize(root)
  capabilityRoutes(router, capabilities)
  consoleRoutes(router, store, configuration, options.runtimeCatalog)
  const operations = new Operations(store, root, adapterGate)
  operationRoutes(router, operations)
  probeRoutes(router, operations, store)
  verbRoutes(router, operations, adapterGate)
  const deletion = new ProjectDeletion(store, operations, root, configuration.workspaceRoot)
  deletion.stopRuntime=id=>scheduler.stopProject(id)
  deletionRoutes(router, deletion)
  const watcher = watch(path.dirname(configuration.filename), (_event, filename) => {
    if (filename && String(filename) !== path.basename(configuration.filename)) return
    try { scheduler.update(configuration.resolvedSnapshot().config) } catch { console.error('Configuration reload failed; keeping the last valid configuration') }
  })
  const handler = async (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => {
    if (await router.handle(req, res)) return
    let pathname: string
    try { pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://localhost').pathname) } catch { send(res, { detail: 'Invalid path' }, 400); return }
    if (req.method === 'GET' && (pathname === '/' || pathname.startsWith('/static/'))) {
      try {
        const filename = await realpath(path.join(staticRoot, pathname === '/' ? 'index.html' : pathname.slice('/static/'.length)))
        const relative = path.relative(await realpath(staticRoot), filename)
        if (relative.startsWith('..') || path.isAbsolute(relative) || !(await stat(filename)).isFile()) throw new Error()
        const mime: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' }
        res.writeHead(200, { 'Content-Type': `${mime[path.extname(filename)] ?? 'application/octet-stream'}; charset=utf-8` }); res.end(await readFile(filename)); return
      } catch { send(res, { detail: 'Not Found' }, 404); return }
    }
    send(res, { detail: 'Not Found' }, 404)
  }
  if (options.autoStart !== false) scheduler.start()
  return { store, legion, chats, evidence, scheduler, enricher, configuration, capabilities, operations, deletion, router, handler, async close() { watcher.close(); await enricher.close(); await dshUpdate.close(); await scheduler.close(); await operations.close(); await deletion.settle(); store.close() } }
}
export async function serveEngine(options: Parameters<typeof createEngine>[0] & { host?: string; port?: number }) {
  const engine = await createEngine(options)
  const server = createServer((req, res) => { void engine.handler(req, res).catch(() => { if (!res.headersSent) send(res, { detail: 'Internal server error' }, 500); else res.destroy() }) })
  try { await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(options.port ?? 8000, options.host ?? '127.0.0.1', () => { server.off('error', reject); resolve() }) }) }
  catch (error) { await engine.close(); throw error }
  return { ...engine, server, async close() { const closed = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); server.closeAllConnections(); await closed; await engine.close() } }
}
