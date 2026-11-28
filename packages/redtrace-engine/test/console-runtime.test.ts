import test from 'node:test'
import assert from 'node:assert/strict'
const { runtimeCatalog } = await import(new URL('../compat/console.mjs',import.meta.url).href)

test('management inventory reads the live global and Agent tool registry, including Commander restrictions',async()=>{
  const commander={model:{current:()=>({provider:'fixture',model:'fixture'})},session:{id:'commander-session'}},worker={model:{current:()=>({provider:'fixture',model:'fixture'})},session:{id:'worker-session'}}
  const definition=(name:string,extra={})=>({name,description:name,parameters:{type:'object',properties:{}},...extra})
  const tools={getAll:(scope?:unknown)=>scope===commander?[definition('legion_board',{redtrace:true})]:scope===worker?[definition('bash'),definition('submit_fact',{redtrace:true}),definition('mcp__echo__echo')]:[definition('read')]}
  const root={catalog:(scope?:unknown)=>scope===worker?[...tools.getAll(scope),{name:'disabled_fixture',description:'Disabled but manageable'}]:tools.getAll(scope)}
  const value=await runtimeCatalog({get:(name:string)=>name==='tools'?tools:name==='redtraceToolRegistry'?root:{list:()=>[commander,worker]}})
  assert.ok(value.tools.some((t:any)=>t.name==='legion_board'&&t.scope==='commander-session'&&t.source==='RedTrace'))
  assert.ok(value.tools.some((t:any)=>t.name==='mcp__echo__echo'&&t.source==='MCP'))
  assert.ok(!value.tools.some((t:any)=>t.name==='bash'&&t.scope==='commander-session'))
  assert.equal(value.tools.find((tool:any)=>tool.name==='disabled_fixture')?.visible,false)
  assert.equal(value.runs.find((run:any)=>run.runId==='worker-session')?.visibleSchemas,3)
})
