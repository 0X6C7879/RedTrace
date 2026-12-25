import {domainAction,domainTools,originalTool,TOOL_DOMAINS} from '../lib/tool-domains.js'
import {request,query} from '../lib/api-utils.js'
import assert from 'node:assert/strict'
import test from 'node:test'

import { apply as webshellApply } from '../lib/webshell.js'
import { apply as c2Apply } from '../lib/c2.js'
import { initState, disposeState } from '../lib/state.js'

test('every domain action round-trips and returned mappings remain independent', () => {
  for (const [domain, actions] of Object.entries(TOOL_DOMAINS)) for (const [action, original] of Object.entries(actions)) {
    assert.deepEqual(domainAction(original), {domain, action})
    assert.equal(originalTool(domain, action), original)
    domainAction(original).action = 'changed by caller'
    assert.deepEqual(domainAction(original), {domain, action})
  }
  assert.equal(domainAction('read'), undefined)
  assert.equal(domainAction('bash'), undefined)
})

function collector() {
  const tools = []
  return { tools, ctx: { tools: { register(tool) { tools.push(tool) } } } }
}

function withTask(probe) {
  const shared = initState()
  const execution = { agent: { id: 'family-fixture' } }
  const task = { type: 'soldier', projectId: 'proj/1', worker: 'explorer', server: 'http://redtrace.test', intentId: 'i001' }
  shared.tasks.set(execution.agent.id, task)
  const observed = []
  const previousFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    observed.push({ url: String(url), body: init?.body === undefined ? null : JSON.parse(init.body) })
    const value = probe(observed.length)
    return new Response(JSON.stringify(value), { status: 201, headers: { 'content-type': 'application/json' } })
  }
  return {
    observed, execution, task,
    done() {
      disposeState()
      globalThis.fetch = previousFetch
    },
  }
}

function actionTool(tools,name){const {domain,action}=domainAction(name),tool=tools.find(t=>t.name===domain);return {...tool,parameters:{...tool.parameters,required:[...(tool.parameters.required||[]),...(tool.parameters.anyOf?.find(b=>b.properties.action.const===action||b.properties.action.enum?.includes(action))?.required||[])].filter(k=>k!=='action')},execute:(args,execution)=>tool.execute({action,...args},execution)}}

test('webshell plugin registers structured registration and the connectivity probe', async () => {
  const { tools, ctx } = collector()
  await webshellApply(ctx)
  assert.deepEqual(tools.map(tool => tool.name), ['webshell_manage'])
  for (const tool of tools) {
    assert.equal(tool.parameters.type, 'object')
    assert.ok(tool.description.length > 0)
  }
  assert.deepEqual(actionTool(tools,'webshell_register').parameters.required, ['target'])
  assert.deepEqual(actionTool(tools,'webshell_test').parameters.required, ['target'])
})

test('webshell_register posts the full connection form with its secret', async () => {
  const { tools, ctx } = collector()
  await webshellApply(ctx)
  const register = actionTool(tools,'webshell_register')
  const harness = withTask(() => ({ resource: { id: 'ws_1' } }))
  try {
    const value = await register.execute(
      { target: 'http://target.test/shell.php', password: 's3cret', shell_type: 'php', protocol: 'raw', command_param: 'cmd' },
      harness.execution,
    )
    assert.deepEqual(value, { resource: { id: 'ws_1' } })
    assert.equal(harness.observed.length, 1)
    assert.equal(harness.observed[0].url, 'http://redtrace.test/projects/proj%2F1/resources')
    assert.deepEqual(harness.observed[0].body, {
      kind: 'webshell',
      name: 'http://target.test/shell.php',
      target: 'http://target.test/shell.php',
      summary: '',
      metadata: {
        command_param: 'cmd',
        password_param: '',
        shell_type: 'php',
        protocol: 'raw',
        os: 'auto',
        encoding: 'auto',
        method: 'POST',
        verify_tls: false,
      },
      secret: { password: 's3cret' },
      actor_type: 'worker',
      actor: 'explorer',
      worker: 'explorer',
      intent_id: 'i001',
      publish_fact: false,
    })
  } finally {
    harness.done()
  }
})

test('c2 plugin registers listener, session, credential, profile, payload and session tools', async () => {
  const { tools, ctx } = collector()
  await c2Apply(ctx)
  assert.deepEqual(tools.map(tool => tool.name), ['c2_manage','c2_payload'])
  for (const tool of tools) {
    assert.equal(tool.parameters.type, 'object')
    assert.ok(tool.description.length > 0)
  }
  assert.deepEqual(actionTool(tools,'c2_listener_create').parameters.required, ['listener_type', 'name'])
  assert.deepEqual(actionTool(tools,'c2_session_create').parameters.required, ['shell_type', 'target'])
  assert.deepEqual(actionTool(tools,'c2_credential_create').parameters.required, ['name', 'secret'])
  assert.deepEqual(actionTool(tools,'c2_payload_external').parameters.required, ['listener_id'])
})

test('c2 listener creation posts the resource contract with worker provenance', async () => {
  const { tools, ctx } = collector()
  await c2Apply(ctx)
  const create = actionTool(tools,'c2_listener_create')
  const harness = withTask(() => ({ resource: { id: 'lis_1' } }))
  try {
    const value = await create.execute(
      { listener_type: 'tcp_reverse', name: 'pivot', bind_port: 4444, callback_host: '10.0.0.5', profile_id: 'prf_1' },
      harness.execution,
    )
    assert.deepEqual(value, { resource: { id: 'lis_1' } })
    assert.equal(harness.observed.length, 1)
    assert.equal(harness.observed[0].url, 'http://redtrace.test/projects/proj%2F1/resources')
    assert.deepEqual(harness.observed[0].body, {
      kind: 'c2_listener',
      name: 'pivot',
      target: '127.0.0.1:4444',
      summary: '',
      metadata: { listener_type: 'tcp_reverse', bind_host: '127.0.0.1', bind_port: 4444, callback_host: '10.0.0.5', profile_id: 'prf_1' },
      actor_type: 'worker',
      actor: 'explorer',
      worker: 'explorer',
      intent_id: 'i001',
      publish_fact: false,
    })
  } finally {
    harness.done()
  }
})

test('c2 session creation carries the connection material into the secret', async () => {
  const { tools, ctx } = collector()
  await c2Apply(ctx)
  const create = actionTool(tools,'c2_session_create')
  const harness = withTask(() => ({ resource: { id: 'ses_1' } }))
  try {
    await create.execute(
      { shell_type: 'ssh', target: '10.0.0.8', username: 'root', secret_type: 'password', secret: 'toor', port: 2222 },
      harness.execution,
    )
    assert.equal(harness.observed.length, 1)
    assert.deepEqual(harness.observed[0].body, {
      kind: 'c2_session',
      name: 'ssh:10.0.0.8',
      target: '10.0.0.8',
      summary: '',
      metadata: { shell_type: 'ssh', connection_type: 'direct', username: 'root', port: 2222 },
      secret: { password: 'toor' },
      actor_type: 'worker',
      actor: 'explorer',
      worker: 'explorer',
      intent_id: 'i001',
      publish_fact: false,
    })
  } finally {
    harness.done()
  }
})

test('every family action is reachable and missing/wrong action fields fail before HTTP',async()=>{
 const {tools,ctx}=collector();webshellApply(ctx);c2Apply(ctx);const harness=withTask(()=>({ok:true,resource:{id:'fixture'}}))
 const inputs={webshell_manage:{test:{target:'http://target.test/shell'},register:{target:'http://target.test/shell'}},c2_manage:{listener:{listener_type:'tcp_reverse',name:'local'},session:{shell_type:'ssh',target:'127.0.0.1'},credential:{name:'known',secret:'fixture'},profile:{name:'local'},kinds:{listener_id:'fixture'}},c2_payload:{oneliner:{listener_id:'fixture',kind:'bash'},build:{listener_id:'fixture',os:'linux',arch:'amd64'},external:{listener_id:'fixture'}}}
 try{for(const tool of tools)for(const [action,args]of Object.entries(inputs[tool.name]))await tool.execute({action,...args},harness.execution);assert.equal(harness.observed.length,10);const before=harness.observed.length;for(const args of [{action:'session',target:'local'},{action:'session',target:3,shell_type:'ssh'},{action:'missing'},{action:'profile',name:'x',secret:'wrong-action'}])await assert.rejects(async()=>tools.find(t=>t.name==='c2_manage').execute(args,harness.execution));assert.equal(harness.observed.length,before)}finally{harness.done()}
})

test('family tools require the live Agent task and its Engine server even with ambient identity', async () => {
  const { tools, ctx } = collector(); webshellApply(ctx)
  const harness = withTask(() => ({ ok: true }))
  const tool = tools[0], args = { action: 'test', target: 'http://target.test/shell' }
  const env = { REDTRACE_TASK_TYPE: 'soldier', REDTRACE_PROJECT_ID: 'ambient', REDTRACE_WORKER: 'ambient', REDTRACE_SERVER: 'http://ambient.test', REDTRACE_INTENT_ID: 'ambient' }
  const previous = Object.fromEntries(Object.keys(env).map(name => [name, process.env[name]]))
  Object.assign(process.env, env)
  try {
    for (const execution of [{}, { agent: { id: 'unknown' } }]) await assert.rejects(tool.execute(args, execution), /no live task/)
    harness.task.type = 'general'
    await assert.rejects(tool.execute(args, harness.execution), /tools are not available to general/)
    harness.task.type = 'soldier'; delete harness.task.server
    await assert.rejects(tool.execute(args, harness.execution), /missing its Engine server/)
    disposeState()
    await assert.rejects(tool.execute(args, harness.execution), /no live task/)
    assert.equal(harness.observed.length, 0)
  } finally {
    for (const [name, value] of Object.entries(previous)) { if (value === undefined) delete process.env[name]; else process.env[name] = value }
    harness.done()
  }
})

test('domain tools propagate action-level isConcurrencySafe and honor dynamic toolEnabled gates', () => {
  let kindsEnabled = true
  const { tools, ctx } = collector()
  c2Apply(ctx, { toolEnabled: name => name !== 'c2_listener_kinds' || kindsEnabled })
  const manage = tools.find(t => t.name === 'c2_manage')
  assert.equal(typeof manage.isConcurrencySafe, 'function')
  assert.equal(manage.isConcurrencySafe({ action: 'kinds', listener_id: 'lis_1' }), true)
  assert.equal(manage.isConcurrencySafe({ action: 'listener', listener_type: 'tcp_reverse', name: 'x' }), false)
  assert.equal(manage.isConcurrencySafe({ action: 'unknown' }), false)
  assert.equal(manage.isConcurrencySafe(null), false)
  kindsEnabled = false
  assert.equal(manage.isConcurrencySafe({ action: 'kinds', listener_id: 'lis_1' }), false)
})

test('api-utils preserves HTTP status and raw text on non-JSON or empty error responses', async () => {
  const previousFetch = globalThis.fetch
  const task = { type: 'soldier', projectId: 'proj_1', worker: 'explorer', server: 'http://redtrace.test' }
  try {
    globalThis.fetch = async () => new Response('Bad Gateway Upstream', { status: 502, statusText: 'Bad Gateway' })
    await assert.rejects(request('http://redtrace.test', '/fail', {}), /RedTrace API 502: Bad Gateway Upstream/)
    await assert.rejects(query(task, '/fail'), /RedTrace API 502: Bad Gateway Upstream/)
    globalThis.fetch = async () => new Response('', { status: 500, statusText: 'Internal Server Error' })
    await assert.rejects(request('http://redtrace.test', '/empty', {}), /RedTrace API 500: Internal Server Error/)
  } finally {
    globalThis.fetch = previousFetch
  }
})

test('domainTools propagates maximum timeoutMs across member tools', () => {
  const make = (name, timeoutMs) => ({
    name,
    description: name,
    parameters: { type: 'object', properties: { target: { type: 'string' } }, required: ['target'] },
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    execute: async () => ({}),
  })
  const aggregated = domainTools([make('webshell_test', 45_000), make('webshell_register', 310_000)])
  assert.equal(aggregated.length, 1)
  assert.equal(aggregated[0].timeoutMs, 310_000)
})

test('domainTools strips empty sibling-action placeholders without weakening non-empty or unknown key validation', () => {
  const seen = []
  const tools = domainTools([
    { name: 'legion_inbox', description: 'read', parameters: { type: 'object', properties: {}, required: [] }, execute: args => { seen.push(args); return [] } },
    { name: 'legion_message', description: 'send', parameters: { type: 'object', properties: { receiver: { type: 'string' }, content: { type: 'string' } }, required: ['receiver', 'content'] }, execute: args => args },
  ])
  const messages = tools.find(t => t.name === 'legion_messages')
  assert.deepEqual(messages.execute({ action: 'read', receiver: '', content: '' }), [])
  assert.deepEqual(seen, [{}])
  assert.throws(() => messages.execute({ action: 'read', receiver: 'non-empty' }), /Invalid arguments/)
  assert.throws(() => messages.execute({ action: 'read', unknown: '' }), /Invalid arguments/)
})
