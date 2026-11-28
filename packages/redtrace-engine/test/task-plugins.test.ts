import{LegionStore}from'../src/legion-store.ts'
import{legionTools}from'../src/legion-tools.ts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Store } from '../src/store.ts'
import { serveEngine } from '../src/index.ts'
import type { Step, Worker } from '../src/types.ts'

const worker: Worker = { name: 'fixture', backend: 'mock', provider: 'mock', model: '', enabled: true, reason: true, explore: true, bootstrap: true, maxRunning: 4, priority: 0 }
const input = { description: 'Analyze fixture', sourceIds: ['origin'], plugins: ['redtrace-reverse'] }

test('retired task declarations are not stored in new Steps', t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'redtrace-step-plugins-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  let store = new Store(path.join(root, 'state.db'))
  try {
    const id = store.createProject({ title: 'Tasks', origin: 'Scope', goal: 'Analyze', bootstrap: false }).project.id
    const step = store.addStep(id, input)
    store.close(); store = new Store(path.join(root, 'state.db'))
    assert.equal(Object.hasOwn(store.node<Step>(id, step.id, 'step'), 'plugins'), false)
  } finally { store.close() }
})

test('paused Steps retain their execution and real replacements retain lifecycle checks', () => {
  const store = new Store(':memory:')
  try {
    const id = store.createProject({ title: 'Tasks', origin: 'Scope', goal: 'Analyze', bootstrap: false }).project.id
    const step = store.addStep(id, input), run = store.claim(id, 'execute', worker, step.id)
    store.finishRun(run.id, 'paused')
    assert.equal(store.claim(id, 'execute', worker, step.id).id, run.id)
    const current = store.node<Step>(id, step.id, 'step')
    const next = store.updateStep(id, step.id, { description: 'Retry same task', mode: 'replace', expectedVersion: current.version })
    assert.equal(next.replacementPending, true)
    store.finishRun(run.id, 'cancelled')
    assert.equal(store.node<Step>(id, next.id, 'step').status, 'pending')
  } finally { store.close() }
})

test('Commander Mission schemas do not select plugins and preserve native FGS routing',async()=>{const store=new Store(':memory:');try{const id=store.createProject({title:'Task',origin:'Scope',goal:'Analyze'}).project.id;new LegionStore(store).claimCommand();const tools=legionTools(store,'commander',store.projects()[0].id,null,()=>{}),spawn=tools.find(t=>t.name==='legion_step')!;const schema=JSON.parse(JSON.stringify(spawn.parameters)).properties;assert.equal(schema.plugins,undefined);assert.equal(schema.requires,undefined);const result=await spawn.execute('create',{projectId:id,description:'Analyze fixture',sourceIds:['origin']});assert.equal(Object.hasOwn(result.details as Step,'plugins'),false);assert.ok(!tools.some(t=>/mcp__rea__|reverse_tools|start_plugin/.test(t.name)))}finally{store.close()}})


test('Step HTTP contracts ignore retired declarations and validate active fields', async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'redtrace-step-plugins-api-'))
  const engine = await serveEngine({ root, port: 0, autoStart: false })
  t.after(async () => { await engine.close(); rmSync(root, { recursive: true, force: true }) })
  const port = (engine.server.address() as { port: number }).port
  const request = async (url: string, method: string, data: unknown) => {
    const r = await fetch(`http://127.0.0.1:${port}${url}`, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) })
    return { status: r.status, data: await r.json() as Step & { project: { id: string } } }
  }
  const project = await request('/v2/projects', 'POST', { mode:'general', title: 'Task', origin: 'Scope', goal: 'Analyze', bootstrap: false })
  const base = `/v2/projects/${project.data.project.id}/steps`
  const step = await request(base, 'POST', input)
  assert.equal(step.status, 201); assert.equal(Object.hasOwn(step.data, 'plugins'), false)
  assert.equal((await request(base, 'POST', { ...input, plugins: null, requires: {} })).status, 201)
  assert.equal((await request(base, 'POST', { ...input, sourceIds: [] })).status, 422)
  const cleared = await request(`${base}/${step.data.id}`, 'PATCH', { plugins: [], expectedVersion: step.data.version })
  assert.equal(cleared.status, 200); assert.equal(Object.hasOwn(cleared.data, 'plugins'), false)
  const legacy = await request(`/projects/${project.data.project.id}/intents`, 'POST', { from: ['origin'], description: input.description, creator: 'human', plugins: input.plugins })
  assert.equal(legacy.status, 201); assert.equal(Object.hasOwn(legacy.data, 'plugins'), false)
})
