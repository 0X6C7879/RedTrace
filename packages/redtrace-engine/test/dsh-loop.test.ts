const {domainFixtureRequest}=await import(new URL('./domain-fixture.mjs',import.meta.url).href)
import assert from'node:assert/strict'
import test from'node:test'
import{spawn}from'node:child_process'
import{createServer}from'node:http'
import{mkdtempSync,symlinkSync,rmSync,readFileSync}from'node:fs'
import path from'node:path'
import os from'node:os'
import{setTimeout as delay}from'node:timers/promises'
import{Configuration}from'../src/config.ts'
const root=path.resolve(import.meta.dirname,'../../..')
test('native isolated Soldier pauses and resumes the SAME Session without replaying a confirmed side effect',{timeout:90000},async()=>{const work=mkdtempSync(path.join(os.tmpdir(),'legion-native-pause-'));symlinkSync(root+'/static',work+'/static');let child:any,held=false,paused=false,logs='',ended=false;const responses=new Set<any>();let shellCalls=0;const model=createServer(async(req,res)=>{responses.add(res);res.on('close',()=>responses.delete(res));let raw='';for await(const b of req)raw+=b;const body=domainFixtureRequest(JSON.parse(raw),res),calls=body.messages.flatMap((m:any)=>m.tool_calls??[]).map((c:any)=>c.function.name);const shell=process.platform==='win32'?'pwsh':'bash';let name,args;if(!calls.includes(shell)){shellCalls++;name=shell;args={command:process.platform==='win32'?"Add-Content -LiteralPath counter.txt -Value once; Get-Content counter.txt":"printf 'once\\n' >> counter.txt; cat counter.txt",description:'One confirmed local side effect'}}else if(!held){held=true;return}else if(!calls.includes('submit_fact')){name='submit_fact';args={title:'Session resumed',description:'Native resumed without replaying side effect',evidence:[{path:'counter.txt',description:'one line once'}]}}else{name='finish_step';args={summary:'native resume verified'}}res.writeHead(200,{'Content-Type':'text/event-stream'});res.end('data: '+JSON.stringify({id:'fixture',object:'chat.completion.chunk',created:1,model:'fixture',choices:[{index:0,delta:{tool_calls:[{index:0,id:'call-'+Date.now(),type:'function',function:{name,arguments:JSON.stringify(args)}}]},finish_reason:'tool_calls'}]})+'\n\ndata: [DONE]\n\n')});try{await new Promise<void>(r=>model.listen(0,'127.0.0.1',r));const cfg=new Configuration(work);cfg.initialize();cfg.commit(cfg.read().revision,raw=>{raw.providers={fixture:{api:'openai-completions',base_url:'http://127.0.0.1:'+(model.address() as any).port+'/v1',api_key:'fixture',models:[{id:'fixture',context_window:50000,max_tokens:2000,reasoning:'off',reasoning_efforts:false}]}};raw.workers=[{name:'soldier',roles:['worker'],provider:'fixture',model:'fixture'}];raw.tasks={worker:{timeout:30,conclude_timeout:3}}});const reserve=createServer();await new Promise<void>(r=>reserve.listen(0,'127.0.0.1',r));const port=(reserve.address() as any).port;await new Promise<void>(r=>reserve.close(()=>r()));const base='http://127.0.0.1:'+port;child=spawn(process.execPath,[root+'/scripts/run-redtrace-node.mjs','--root',work,'--port',String(port)],{cwd:root,env:{...process.env,DSH_HOME:work+'/.dsh',REDTRACE_DATA_ROOT:work+'/.redtrace'},stdio:['ignore','pipe','pipe']});child.on('close',()=>ended=true);for(const stream of[child.stdout,child.stderr])stream.on('data',(b:any)=>logs+=b);const until=async<T>(fn:()=>Promise<T>,ready:(v:T)=>boolean)=>{for(let i=0;i<600;i++){const v=await fn();if(ready(v))return v;await delay(50)}throw Error('Native fixture did not settle: '+logs)};await until(async()=>{try{return(await fetch(base+'/runtime/config')).ok}catch{return false}},Boolean);const call=async(p:string,method='GET',body?:any)=>{const r=await fetch(base+p,{method,...(body?{headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{})});const v=await r.json();assert.ok(r.ok,JSON.stringify(v));return v as any};const p=await call('/v2/projects','POST',{mode:'standard',title:'native pause',origin:'local fixture only',goal:'verify',bootstrap:false}),prefix='/v2/projects/'+p.project.id,step=await call(prefix+'/steps','POST',{description:'native pause fixture',sourceIds:['origin'],role:'worker',taskKey:'pause',executionProfile:'isolated'});await until(async()=>held,Boolean);await call(prefix+'/status','PUT',{status:'stopped'});const prior=await until(()=>call(prefix+'/steps/'+step.id+'/runs'),r=>r[0]?.status==='paused');assert.deepEqual(prior[0].pendingTools,[]);paused=true;await call(prefix+'/status','PUT',{status:'active'});const next=await until(()=>call(prefix+'/steps/'+step.id+'/runs'),r=>r[0]?.status==='succeeded');assert.equal(next.length,1);assert.equal(next[0].id,prior[0].id);assert.equal(shellCalls,1);assert.equal(readFileSync(next[0].workspaceRoot+'/counter.txt','utf8').trim(),'once');assert.equal(next[0].checkpoint.sessionId,next[0].id);assert.ok(paused)}finally{if(child&&!ended){child.kill('SIGTERM');await new Promise(r=>child.once('close',r))}for(const r of responses)r.destroy();await new Promise<void>(r=>model.close(()=>r()));rmSync(work,{recursive:true,force:true})}})

test('non-timeout early stop uses non-timeout conclude prompt and records PROCESS_EXIT instead of TIMEOUT', { timeout: 90000 }, async () => {
  const work = mkdtempSync(path.join(os.tmpdir(), 'legion-early-stop-'))
  symlinkSync(root + '/static', work + '/static')
  let child: any, logs = '', ended = false
  const prompts: string[] = []
  const model = createServer(async (req, res) => {
    let raw = ''
    for await (const b of req) raw += b
    const body = domainFixtureRequest(JSON.parse(raw), res)
    const userTexts = body.messages.filter((m: any) => m.role === 'user').map((m: any) => typeof m.content === 'string' ? m.content : JSON.stringify(m.content))
    if (userTexts.length) prompts.push(userTexts.at(-1)!)
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta: { content: 'Stopping without calling finish_step.' }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n')
  })
  try {
    await new Promise<void>(r => model.listen(0, '127.0.0.1', r))
    const cfg = new Configuration(work)
    cfg.initialize()
    cfg.commit(cfg.read().revision, raw => {
      raw.providers = { fixture: { api: 'openai-completions', base_url: 'http://127.0.0.1:' + (model.address() as any).port + '/v1', api_key: 'fixture', models: [{ id: 'fixture', context_window: 50000, max_tokens: 2000, reasoning: 'off', reasoning_efforts: false }] } }
      raw.workers = [{ name: 'soldier', roles: ['worker'], provider: 'fixture', model: 'fixture' }]
      raw.tasks = { worker: { timeout: 30, conclude_timeout: 5 } }
    })
    const reserve = createServer()
    await new Promise<void>(r => reserve.listen(0, '127.0.0.1', r))
    const port = (reserve.address() as any).port
    await new Promise<void>(r => reserve.close(() => r()))
    const base = 'http://127.0.0.1:' + port
    child = spawn(process.execPath, [root + '/scripts/run-redtrace-node.mjs', '--root', work, '--port', String(port)], { cwd: root, env: { ...process.env, DSH_HOME: work + '/.dsh', REDTRACE_DATA_ROOT: work + '/.redtrace' }, stdio: ['ignore', 'pipe', 'pipe'] })
    child.on('close', () => { ended = true })
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (b: any) => { logs += b })
    const until = async <T>(fn: () => Promise<T>, ready: (v: T) => boolean) => {
      for (let i = 0; i < 600; i++) { const v = await fn(); if (ready(v)) return v; await delay(50) }
      throw Error('Early-stop fixture did not settle: ' + logs)
    }
    await until(async () => { try { return (await fetch(base + '/runtime/config')).ok } catch { return false } }, Boolean)
    const call = async (p: string, method = 'GET', body?: any) => {
      const r = await fetch(base + p, { method, ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) })
      const v = await r.json(); assert.ok(r.ok, JSON.stringify(v)); return v as any
    }
    const p = await call('/v2/projects', 'POST', { mode: 'standard', title: 'early stop', origin: 'local fixture only', goal: 'verify', bootstrap: false })
    const prefix = '/v2/projects/' + p.project.id
    const step = await call(prefix + '/steps', 'POST', { description: 'early stop fixture', sourceIds: ['origin'], role: 'worker', taskKey: 'early-stop' })
    const runs = await until(() => call(prefix + '/steps/' + step.id + '/runs'), r => r[0]?.status === 'failed')
    assert.equal(runs[0].failureCode, 'PROCESS_EXIT')
    assert.equal(runs[0].timedOut, false)
    assert.ok(prompts.length >= 2, 'expected initial + conclude turn prompts')
    assert.match(prompts.at(-1)!, /尚未调用收尾工具结束本轮/)
    assert.doesNotMatch(prompts.at(-1)!, /已进入超时收尾/)
  } finally {
    if (child && !ended) { child.kill('SIGTERM'); await new Promise(r => child.once('close', r)) }
    model.closeAllConnections()
    await new Promise<void>(r => model.close(() => r()))
    rmSync(work, { recursive: true, force: true })
  }
})
