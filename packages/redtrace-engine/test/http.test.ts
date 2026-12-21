import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { Configuration, serveEngine } from '../src/index.ts'
import type { Step } from '../src/types.ts'

test('native Step creation and Worker conclusion survive reopening the database', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'redtrace-api-'))
  let engine = await serveEngine({ root, port: 0, autoStart: false })
  const request = async (pathname: string, method = 'GET', body?: unknown) => {
    const address = engine.server.address() as { port: number }
    const response = await fetch(`http://127.0.0.1:${address.port}${pathname}`, { method, ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) })
    return { status: response.status, data: response.status === 204 ? null : await response.json() as any }
  }
  try {
    assert.equal((await request('/projects', 'POST', {mode:'standard', title: 'Retired creation', origin: 'Input', goal: 'Verified result' })).status, 405)
    assert.equal((await request('/v2/projects')).status, 405)
    assert.equal((await request('/v2/projects', 'POST', {mode:'standard', title: '' })).status, 422)
    const created = await request('/v2/projects', 'POST', {mode:'standard', title: 'Test', origin: 'Input', goal: 'Verified result' })
    assert.equal(created.status, 201); const id = created.data.project.id, base = `/projects/${id}`
    assert.equal((await request(base)).status, 405)
    assert.equal((await request(`${base}/title`, 'PUT', { title: 'Retired title' })).status, 404)
    assert.equal((await request(`${base}/status`, 'PUT', { status: 'stopped' })).status, 404)
    assert.equal((await request(`${base}/hints`, 'POST', { content: 'Retired Hint', creator: 'human' })).status, 404)
    assert.equal((await request(`${base}/intents`, 'POST', { from: ['origin'], description: 'Retired creation', creator: 'human' })).status, 404)
    const scoped = engine.store.forGraph(id, engine.store.projectGraphs(id)[0].id)
    for (const kind of ['steps', 'facts', 'findings', 'observations']) assert.ok([404, 405].includes((await request(`/v2${base}/${kind}`, 'POST', { sourceIds: ['origin'], description: 'Users cannot write the FGS directly', creator: 'human' })).status))
    const step = scoped.addStep(id, { sourceIds: ['origin'], description: 'Check input', creator: 'human' })
    const run = engine.store.claim(id, 'execute', { name: 'w1', backend: 'dsh' }, step.id)
    assert.ok([404, 405].includes((await request(`${base}/intents/${step.id}/conclude`, 'POST', { worker: 'w1', description: 'Users cannot conclude a Mission' })).status))
    const detail = await request(`/v2${base}`)
    assert.equal(detail.status, 200); assert.equal(detail.data.facts.length, 1); assert.equal(detail.data.goals.length, 1)
    const fact = scoped.addFact(id, 'Input checked', { runId: run.id, creator: 'w1' }); scoped.finishRun(run.id, 'succeeded')
    assert.equal(scoped.node<Step>(id, step.id, 'step').status, 'done')
    assert.ok([404, 405].includes((await request(`${base}/complete`, 'POST', { from: [fact.id], description: 'Result verified', worker: 'w1' })).status))
    scoped.updateGoal(id, 'goal', { status: 'achieved', evidenceIds: [fact.id] })
    assert.equal((await request(`/v2${base}/hints`, 'POST', { content: 'Review later', creator: 'human' })).status, 201)
    const beforeReopen = engine.store.graph(id), runsBeforeReopen = engine.store.runs(id).length
    const reopened = await request(`${base}/reopen`, 'POST', { description: 'One more check', creator: 'human' })
    assert.equal(reopened.status, 200); assert.equal(reopened.data.hint.content, 'One more check')
    assert.equal(reopened.data.fact, undefined); assert.equal(reopened.data.intent, undefined)
    assert.equal(engine.store.graph(id).facts.length, beforeReopen.facts.length)
    assert.equal(engine.store.graph(id).steps.length, beforeReopen.steps.length)
    assert.equal(engine.store.runs(id).length, runsBeforeReopen)
    assert.equal(engine.store.project(id).status, 'active')
    assert.equal(engine.store.graph(id).goals[0].status, 'open')
    const graph = (await request(`/v2${base}/graph`)).data
    assert.equal(graph.goals[0].kind, 'goal'); assert.equal(graph.facts.some((f: any) => f.id === 'goal'), false)
    const replayed = await request(`/v2${base}/graph?revision=${graph.project.revision}`)
    assert.equal(replayed.status, 422); assert.match(replayed.data.detail, /history has been removed/)
    assert.ok(graph.nodes.every((n: any) => ['scope', 'fact', 'finding', 'subgoal', 'goal'].includes(n.nodeType)))
    assert.equal((await request(`/v2${base}/graph?revision=1`)).status, 422)
    assert.equal((await request(`/v2${base}/graph?includeInactive=true`)).status, 422)
    assert.equal((await request(`/v2${base}/facts?includeInactive=false`)).status, 422)
    for (const operation of ['archive', 'restore']) {
      const old = await request(`/v2${base}/evidence/manage`, 'POST', { operation, id: fact.id, expectedVersion: 1, reason: 'Old client' })
      assert.ok([404,405].includes(old.status))
    }
    assert.equal((await request(`/v2${base}/graph?revision=999999`)).status, 422)
    const runs = (await request(`/v2${base}/steps/${step.id}/runs`)).data
    assert.equal(runs.length, 1)
    engine.store.runEvent(runs[0].id, 'assistant.message', { content: 'Traceable execution' })
    const logs = (await request(`/v2${base}/runs/${runs[0].id}/events`)).data
    assert.ok(logs.some((event: any) => JSON.stringify(event).includes('Traceable execution')))
    const other = (await request('/v2/projects', 'POST', { mode:'standard', title: 'Other', origin: 'Other scope', goal: 'Other goal' })).data.project.id
    assert.equal((await request(`/v2/projects/${other}/runs/${runs[0].id}/events`)).status, 404)
    await engine.close(); engine = await serveEngine({ root, port: 0, autoStart: false })
    const afterRestart = (await request(`/v2${base}/graph`)).data
    // A restart folds the open active segment and starts a new one; everything else must survive reopening unchanged.
    Object.assign(afterRestart.project, { activeMs: graph.project.activeMs, segmentStartedAt: graph.project.segmentStartedAt })
    assert.deepEqual(afterRestart, graph)
  } finally { await engine.close(); rmSync(root, { recursive: true, force: true }) }
})

test('standalone mock executes an explicit Soldier Mission but never impersonates Commander acceptance',async()=>{const root=mkdtempSync(path.join(os.tmpdir(),'redtrace-loop-')),config=new Configuration(root);config.initialize();config.commit(config.read().revision,raw=>{raw.workers=[{name:'mock',provider:'mock',roles:['soldier','worker'],max_running:4}]});const engine=await serveEngine({root,port:0});try{const p=engine.store.createProject({title:'Mock',origin:'Fixture',goal:'Verified output',bootstrap:true}).project;engine.store.addStep(p.id,{description:'Planner assigned',sourceIds:['origin'],creator:'planner'});for(let i=0;i<200&&!engine.store.runs(p.id).some(r=>r.status==='succeeded');i++)await new Promise(r=>setTimeout(r,10));const graph=engine.store.graph(p.id);assert.equal(graph.project.status,'active');assert.equal(graph.steps[0].role,'worker');assert.equal(graph.findings.length,1);assert.equal(graph.goals[0].status,'open');assert.ok(engine.store.runs(p.id).every(r=>r.activity==='execute'&&r.status==='succeeded'))}finally{await engine.close();rmSync(root,{recursive:true,force:true})}})

