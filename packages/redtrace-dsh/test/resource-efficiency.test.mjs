import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import path from 'node:path'
import { createServer } from 'node:http'
import { EventEmitter } from 'node:events'
import { mountSystemLogs } from '../../redtrace-engine/compat/console.mjs'
import { Router } from '../../redtrace-engine/src/http.ts'
const root=path.resolve(import.meta.dirname, '../../..')
test('plugin page polls only while selected and keeps one timer through rapid switches',async()=>{
 let calls=0,seq=0,resolve
 const timers=new Map()
 const c=vm.createContext({window:{},document:{hidden:false},setInterval:fn=>{timers.set(++seq,fn);return seq},clearInterval:id=>timers.delete(id),clearTimeout(){},capabilityRequest:async()=>{calls++;return {plugins:[]}}})
 vm.runInContext(readFileSync(path.join(root,'static/plugins.js'),'utf8'),c)
 const page=c.window.pluginsPage()
 // Alpine must mount the page without auto-starting polling.
 if(page.init)await page.init()
 assert.equal(calls,0)
 assert.match(readFileSync(path.join(root,'static/index.html'),'utf8'),/x-data="pluginsPage\(\)" x-effect="setActive\(appPage === 'plugins'\)"/)
 await page.setActive(true);assert.equal(calls,1);assert.equal(timers.size,1)
 await page.setActive(false)
 for(let i=0;i<12;i++)for(const fn of timers.values())fn()
 assert.equal(calls,1)
 c.capabilityRequest=()=>new Promise(r=>{resolve=r})
 const pending=page.setActive(true);await page.setActive(false);resolve({plugins:[]});await pending;assert.equal(timers.size,0)
 c.capabilityRequest=async()=>({plugins:[]})
 await page.setActive(true);await page.setActive(true);assert.equal(timers.size,1)
 page.destroy();assert.equal(timers.size,0)
})
test('logs use conditional full windows, preserve unconditional arrays, and invalidate redaction and restart',async()=>{
 const router=new Router(),buffer=Array.from({length:500},(_,i)=>({sn:i+1,ts:1700000000000+i,type:'info',name:'fixture',args:['plain-secret status '+i]}))
 let secret='plain-secret'
 const context={logger:{buffer},effect(){}}
 const engine={router,store:{projects:()=>[],changes:new EventEmitter()},configuration:{resolvedSnapshot:()=>({config:{providers:{fixture:{apiKey:secret}}}})}}
 await mountSystemLogs(context,engine)
 const server=createServer((req,res)=>void router.handle(req,res));await new Promise(r=>server.listen(0,'127.0.0.1',r))
 const url='http://127.0.0.1:'+server.address().port+'/console/logs'
 try {
  let response=await fetch(url);let entries=await response.json();assert.equal(entries.length,500);assert(!JSON.stringify(entries).includes(secret))
  let etag=response.headers.get('etag');assert.ok(etag)
  let bytes=0
  for(let i=0;i<30;i++){response=await fetch(url,{headers:{'If-None-Match':etag}});assert.equal(response.status,304);bytes+=Buffer.byteLength(await response.text())}
  assert.equal(bytes,0)
  buffer.push({sn:501,ts:1700000000501,type:'info',name:'fixture',args:['new']})
  response=await fetch(url,{headers:{'If-None-Match':etag}});assert.equal(response.status,200);entries=await response.json();assert.equal(entries.length,501);etag=response.headers.get('etag')
  buffer.shift();response=await fetch(url,{headers:{'If-None-Match':etag}});assert.equal(response.status,200);assert.equal((await response.json())[0].id,2);etag=response.headers.get('etag')
  secret='other-secret';response=await fetch(url,{headers:{'If-None-Match':etag}});assert.equal(response.status,200);assert((await response.json())[0].message.includes('plain-secret'));etag=response.headers.get('etag')
  buffer.splice(0,buffer.length,{sn:1,ts:1800000000000,type:'info',name:'restart',args:['restarted']})
  response=await fetch(url,{headers:{'If-None-Match':etag}});assert.equal(response.status,200);assert.equal((await response.json())[0].source,'restart')
  assert(Array.isArray(await(await fetch(url)).json()))
  console.log('500 rows / 30 unchanged reads: 0 body bytes; append: full 501 rows; rotation, redaction, restart: refreshed')
 }finally{server.closeAllConnections();await new Promise(r=>server.close(r))}
})
test('log view retains entries on 304 and replaces the full window on 200',async()=>{
 let count=0
 const c=vm.createContext({window:{},fetch:async(url,options)=>{count++;if(count===1)return Response.json([{id:1}],{headers:{ETag:'"one"'}});assert.equal(options.headers['If-None-Match'],'"one"');return count===2?new Response(null,{status:304}):Response.json([{id:2}],{headers:{ETag:'"two"'}})}})
 vm.runInContext(readFileSync(path.join(root,'static/console.js'),'utf8'),c)
 const page=c.window.systemLogsPage();await page.load();assert.equal(page.entries[0].id,1)
 await page.load();assert.equal(page.entries[0].id,1);assert.equal(page.error,'')
 await page.load();assert.equal(page.entries.length,1);assert.equal(page.entries[0].id,2)
})
test('Docker excludes profiler files without removing local recordings',()=>{
 assert.ok(readFileSync(path.join(root,'.dockerignore'),'utf8').split('\n').includes('.fast'))
})
