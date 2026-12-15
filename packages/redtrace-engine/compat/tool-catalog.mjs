import {domainTools} from '../../redtrace-dsh/lib/tool-domains.js'
import { MODE_ROLES, coordinatorRole, plannerRole, executorRole } from '../../redtrace-dsh/lib/roles.js'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Store } from '../src/store.ts'
import { graphTools, efficiencyToolAvailable } from '../src/runner.ts'
import { legionTools } from '../src/legion-tools.ts'
import { CommanderTodos } from '../src/legion-todos.ts'
import { chatTools, ChatStore } from '../src/chat.ts'
import { resourceTools, verbTools, verbToolAvailable } from '../src/capability-verbs.ts'
import { load, mount } from '../../redtrace-dsh/lib/loader.js'
import { mountExecutionTools } from '../../redtrace-dsh/lib/execution-tools.js'
import { toolAllowed } from '../src/console-api.ts'

/** Inspect the real factories in a disposable registry, not model sessions or audit history. */
export async function inspectToolCatalog(ctx, engine, manager, runtime) {
  const { config, raw } = engine.configuration.resolvedSnapshot()
  const available = id => manager.availableForTask(id)
  const executionRoles = ['soldier']
  const rows = []
  const add = (tools, { role, assistant }, enabled = () => true) => {
    for (const tool of domainTools(tools)) rows.push({ name: tool.name, description: tool.description, parameters: JSON.parse(JSON.stringify(tool.parameters)),
      source: tool.name.startsWith('mcp__') ? 'MCP' : tool.redtrace === false ? 'DSH' : 'RedTrace', role, assistant, scope: role?'catalog':'assistant', status: 'available',
      enabled: enabled(tool) && toolAllowed(raw.tool_settings, tool.name, role) })
  }
  const verbs = { operations: engine.operations, isAdapterAvailable: id => manager.running(id) }
  let store, cwd, carrier
  try {
    store = new Store(':memory:')
    cwd = await mkdtemp(path.join(os.tmpdir(), 'redtrace-schema-'))
    carrier = ctx.plugin({ inject: ['systemPrompt'], apply() {} })
    await carrier.await()
    const inspection = carrier.ctx.isolate('tools').isolate('redtraceToolRegistry').isolate('systemPrompt')
    await mount(inspection, 'vendor/deepseek-harness/packages/core/system-prompt/lib/index.js', { includeHarnessIdentity: false, includeRuntimeContext: false })
    await mount(inspection, 'vendor/deepseek-harness/packages/core/tools/lib/index.js')
    await mount(inspection, 'packages/redtrace-dsh/lib/tool-registry.js')
    const toolScope = inspection.plugin({ inject: ['systemPrompt', 'tools'], apply() {} })
    await toolScope.await()
    // This mounts definitions only; no Agent, model call, CLI or analysis backend is started.
    await mountExecutionTools(toolScope.ctx, { task: { type: 'soldier', executionProfile: 'direct' }, cwd,
      sessionRoot: cwd, skillsDir: runtime.skillsDir, available: () => true,
      onSchemas(plugin, tools) {
        for (const role of executionRoles) add(tools.map(tool => ({ ...tool, redtrace: !!tool.redtrace })), { role },
          () => plugin === 'redtrace-core' || available(plugin))
      } })
    for (const mode of ['standard', 'benchmark']) {
      const project = store.createProject({ mode, title: 'Schema inspection', origin: 'tsecbench Schema inspection', goal: 'Inspect definitions', bootstrap: false }).project
      add(legionTools(store, 'commander', project.id, config.maxSteps, () => {}, config, new CommanderTodos(store, project.id)), { role: coordinatorRole(mode) })
      for (const role of MODE_ROLES[mode].slice(1)) {
        const graph = mode === 'benchmark' ? store.createGraph(project.id, { taskKey: role, title: role, origin: 'Schema inspection', goal: 'Inspect definitions' }) : store.projectGraphs(project.id)[0]
        const step = role===plannerRole(mode)?(mode==='benchmark'?store.addPlanner(project.id,graph.id,{description:'Inspect definitions',sourceIds:[graph.originId]}):null):store.forGraph(project.id, graph.id).addStep(project.id, { role, taskKey: role, description: 'Inspect definitions', sourceIds: [graph.originId], goalId: graph.goalId })
        const worker = { name: 'schema', backend: 'mock' }
        const run = role===plannerRole(mode)?store.forGraph(project.id,graph.id).claim(project.id,'plan',worker):store.claim(project.id, 'execute', worker, step.id)
        const context = { store, run, worker, config, signal: new AbortController().signal, featureAvailable: available }
        const graphSchemas = graphTools(context, () => {})
        add(graphSchemas, { role }, tool => efficiencyToolAvailable(context, tool.name))
        if (role !== plannerRole(mode)) {
          add(resourceTools(context, verbs), { role })
          add(verbTools(context, verbs), { role }, tool => verbToolAvailable(verbs, tool.name))
        }
        store.finishRun(run.id, 'cancelled')
      }
      if (mode==='standard') {
        const graph=store.projectGraphs(project.id)[0]
        const step=store.addStep(project.id,{role:executorRole(mode),reportFindingId:'finding-schema',taskKey:'report',description:'Report workflow',sourceIds:[graph.originId],goalId:graph.goalId})
        const worker={name:'schema',backend:'mock'},run=store.claim(project.id,'execute',worker,step.id)
        add(graphTools({store,run,worker,config,signal:new AbortController().signal},()=>{}),{role:executorRole(mode)})
        store.finishRun(run.id,'cancelled')
        add(chatTools(store.forProject(project.id), { id: 'schema', projectId: project.id }, new ChatStore(store)), { assistant: 'chief' })
      }
    }
    add(chatTools(store, { id: 'schema' }, new ChatStore(store)), { assistant: 'global' })
    return rows
  } finally {
    try { await carrier?.dispose() }
    finally {
      try { store?.close() }
      finally { if (cwd) await rm(cwd, { recursive: true, force: true }) }
    }
  }
}
