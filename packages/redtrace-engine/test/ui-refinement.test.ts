import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import {readFileSync,mkdtempSync,rmSync} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {serveEngine} from '../src/index.ts'
const root=path.resolve(import.meta.dirname,'../../..'),html=readFileSync(root+'/static/index.html','utf8')
function ui(){const c=vm.createContext({window:{},localStorage:{setItem(){}},console});for(const name of ['audit','workbench','console'])vm.runInContext(readFileSync(root+'/static/'+name+'.js','utf8'),c);return c}

test('operator logs preserve system prompts; user-facing global and Chief chats hide native context',()=>{
 const c=ui(),a={...c.window.redtraceWorkbench,workbench:{workers:[{id:'r',label:'Reporter1',role:'reporter'}],conversations:[{id:'g',graphId:'g'}]},legion:{messages:[]},conversationId:'g'}
 a.conversationEvents=[{event_uid:'s',kind:'system.prompt',run_id:'r',content:'prompt',timestamp:'1'},{event_uid:'c',kind:'user.message',run_id:'r',content:'mission',timestamp:'2'}];a.conversationGraphEvents=[{id:1,type:'graph.created'}]
 const rows=a.conversationRows();assert.equal(rows.length,2);assert.equal(rows[0].kind,'system.prompt');assert.equal(rows[0].actor,'Reporter1');assert.equal(rows[0].task_type,'reporter');assert.equal(rows[1].kind,'session.context')
 a.conversationId='commander';a.commanderHistory=[{kind:'system.prompt',content:'command prompt'},{kind:'user.message',content:'native context'}];assert.equal(a.conversationRows()[0].kind,'system.prompt');assert.equal(a.conversationRows()[1].kind,'session.context')
 a.conversationId='chief';a.chiefEvents=[{kind:'system.prompt',content:'chief prompt'}];assert.equal(a.conversationRows().length,0)
 a.chatEvents=[{kind:'system.prompt',content:'global prompt'}];assert.equal(a.globalChatRows().length,0)
})
test('conversation and graph timelines share audit pairing, skill, shell, MCP and thinking rendering',()=>{
 const c=ui(),a=c.runtimeLog(),events=[{id:1,run_id:'r',task_type:'reporter',kind:'tool.started',call_id:'shell',title:'bash',arguments:{command:'printf proof'}},{id:2,run_id:'r',task_type:'reporter',kind:'tool.completed',call_id:'shell',content:'proof'},{id:3,run_id:'r',task_type:'reporter',kind:'tool.started',call_id:'skill',title:'skill',arguments:{name:'sample'}},{id:4,run_id:'r',task_type:'reporter',kind:'tool.started',title:'mcp__example__read'},{id:5,run_id:'r',task_type:'reporter',kind:'thinking.message',content:'reasoning'},{id:6,run_id:'r',task_type:'reporter',kind:'system.prompt',content:'prompt'}]
 a.setRuntimeEvents(events,[{id:'r',role:'reporter',label:'Reporter1'}],'g');assert(!a.eventVisible(events[0]));assert(a.isCommand(events[1]));assert.equal(a.eventCommand(events[1]),'printf proof');assert(a.isSkill(events[2]));assert(a.isTool(events[3]));assert(a.isThinking(events[4]));assert(a.isSystemPrompt(events[5]));a.selectedRun='other';assert.equal(a.visibleEvents().length,0);a.setRuntimeEvents(events,[],'new');assert.equal(a.selectedRun,'all')
 assert.equal((html.match(/id="runtime-log-events"/g)||[]).length,1);assert(!html.includes('aria-label="项目运行态势"'));assert(!html.includes('aria-label="结构化事件记录"'));assert(html.includes("{id:'findings',title:'发现'}"));assert(html.includes('wb-reasoning-slider'))
})
test('Standard runtime shows every context, thought and paired tool record beyond the normal page size',()=>{
 const c=ui(),a=c.runtimeLog(),events=[
  {id:1,kind:'system.prompt',content:'full system prompt'},
  {id:2,kind:'session.context',content:'full native context'},
  {id:3,kind:'user.message',content:'user request'},
  {id:4,kind:'assistant.message',content:'assistant reply'},
  {id:5,kind:'thinking.message',content:'full reasoning'},
  {id:6,kind:'tool.started',call_id:'read',title:'read_graph',arguments:{id:'fact'}},
  {id:7,kind:'tool.completed',call_id:'read',title:'read_graph',content:'full result'},
  ...Array.from({length:160},(_,index)=>({id:index+8,kind:'assistant.message',content:'history '+index})),
 ].map(event=>({...event,event_uid:'event-'+event.id,run_id:'planner-run',task_type:'planner'}))
 a.setRuntimeEvents(events,[{id:'planner-run',role:'planner',label:'Planner',status:'succeeded'},{id:'other-run',role:'planner',label:'Planner2',status:'succeeded'}],'standard-history','p','g','standard')
 assert.equal(a.visibleEvents().length,events.length);assert.deepEqual(Array.from(a.visibleEvents(),(event:any)=>event.id),events.map(event=>event.id))
 for(const event of events.slice(0,7))assert(a.eventVisible(event),event.kind)
 assert.equal(a.eventStatus(events[5]),'已开始 · 结果已记录');assert.equal(a.eventStatus(events[6]),'已完成');assert.equal(a.eventStatus({...events[5],call_id:'unmatched'}),'未记录完成结果');assert.equal(a.eventStatus({...events[5],run_id:'other-run'}),'未记录完成结果')
 assert.equal(a.isEventOpen(events[4]),false);a.toggleEvent(events[4]);assert.equal(a.isEventOpen(events[4]),true);a.toggleEvent(events[4]);assert.equal(a.isEventOpen(events[4]),false)
 const skillStart={id:200,event_uid:'skill-start',run_id:'worker-run',task_type:'worker',kind:'tool.started',call_id:'sk1',title:'skill',arguments:'{"name":"tsecbench-api"}'}
 const skillDone={id:201,event_uid:'skill-done',run_id:'worker-run',task_type:'worker',kind:'tool.completed',call_id:'sk1',title:'skill',content:'<skill_content name="tsecbench-api">secret body</skill_content>'}
 a.setRuntimeEvents([skillStart,skillDone],[],'standard-skill','p','g','standard')
 assert.equal(a.eventVisible(skillStart),false);assert.equal(a.eventVisible(skillDone),true);assert.equal(a.displaySkillName(skillDone),'tsecbench-api')
})
test('Standard event drawers start closed and keep their chosen state across new messages and refreshed records',()=>{
 const a=ui().runtimeLog(),events=[
  {id:1,event_uid:'context',kind:'system.prompt',content:'system prompt'},
  {id:2,event_uid:'thinking',kind:'thinking.message',content:'reasoning'},
  {id:3,event_uid:'start',kind:'tool.started',call_id:'read',title:'read_graph',arguments:{id:'fact'}},
  {id:4,event_uid:'complete',kind:'tool.completed',call_id:'read',title:'read_graph',content:'result'},
 ].map(event=>({...event,run_id:'planner',task_type:'planner'}))
 a.setRuntimeEvents(events,[],'planner','p','g','standard');for(const event of events)assert.equal(a.isEventOpen(event),false)
 for(const event of events.slice(0,3))a.toggleEvent(event)
 const refreshed=events.map(event=>({...event,content:'updated '+(event.content||'tool')})),next={id:5,event_uid:'new-tool',kind:'tool.started',call_id:'next',title:'read_graph',run_id:'planner',task_type:'planner'}
 a.setRuntimeEvents([...refreshed,next],[],'planner','p','g','standard')
 for(const event of refreshed.slice(0,3))assert.equal(a.isEventOpen(event),true,event.kind)
 assert.equal(a.isEventOpen(refreshed[3]),false);assert.equal(a.isEventOpen(next),false)
 a.toggleEvent(refreshed[0]);a.setRuntimeEvents([...refreshed.map(event=>({...event})),{id:6,event_uid:'new-message',kind:'assistant.message',content:'new reply'}],[],'planner','p','g','standard')
 assert.equal(a.isEventOpen(refreshed[0]),false);assert.equal(a.isEventOpen(refreshed[1]),true);assert.equal(a.isEventOpen(refreshed[2]),true)
 a.setRuntimeEvents(refreshed,[],'other-planner','p','g','standard');for(const event of refreshed)assert.equal(a.isEventOpen(event),false)
})
test('Benchmark and unspecified runtime modes retain context hiding, paired starts and paging',()=>{
 const c=ui(),events=[
  {id:1,kind:'system.prompt',content:'system prompt'},
  {id:2,kind:'session.context',content:'native context'},
  {id:3,kind:'tool.started',call_id:'read',title:'read_graph',arguments:{id:'fact'}},
  {id:4,kind:'tool.completed',call_id:'read',title:'read_graph',content:'result'},
  {id:5,kind:'thinking.message',content:'reasoning'},
  ...Array.from({length:160},(_,index)=>({id:index+6,kind:'assistant.message',content:'history '+index})),
 ].map(event=>({...event,event_uid:'event-'+event.id,run_id:'general-run',task_type:'general'}))
 for(const mode of [undefined,'benchmark']){
  const a=c.runtimeLog();a.setRuntimeEvents(events,[],'legacy-'+mode,'p','g',mode)
  assert.equal(a.events.some((event:any)=>['system.prompt','session.context'].includes(event.kind)),false);assert.equal(a.eventVisible(events[2]),false);assert.equal(a.eventVisible(events[3]),true);assert.equal(a.isEventOpen(events[4]),false)
  const latest=Array.from(a.visibleEvents(),(event:any)=>event.id);assert.equal(latest.length,150);assert.equal(latest.at(-1),events.at(-1)!.id)
  a.runtimePage=1;assert.deepEqual(Array.from(a.visibleEvents(),(event:any)=>event.id),[4,5,...Array.from({length:10},(_,index)=>index+6)])
  const file={event_uid:'file',kind:'file.changed'};assert.equal(a.isEventOpen(file,true),true);a.toggleEvent(file,true);assert.equal(a.isEventOpen(file,true),false)
 }
})
test('Standard Chief retains complete native context and deduplicates persisted and live events',()=>{
 const c=ui(),a={...c.window.redtraceWorkbench,conversationId:'chief',workbench:{project:{mode:'standard'},chief:{id:'chief-p'}},chiefEvents:[
  {event_uid:'system',kind:'system.prompt',content:'chief system prompt'},
  {event_uid:'session',kind:'session.context',content:'chief session context'},
  {event_uid:'native',kind:'user.message',source:{kind:'runtime-context'},content:'chief native input'},
  {event_uid:'human',kind:'user.message',source:{kind:'user'},content:'human input'},
  {event_uid:'reply',kind:'assistant.message',content:'persisted reply'},
  {event_uid:'thought',kind:'thinking.message',content:'persisted reasoning'},
 ],liveChatEvents:{'chief-p':[{event_uid:'reply',kind:'assistant.message',content:'duplicate live reply'},{event_uid:'live',kind:'thinking.message',content:'live reasoning'}]}}
 const rows=a.conversationRows();assert.deepEqual(Array.from(rows,(event:any)=>event.content),['chief system prompt','chief session context','chief native input','human input','persisted reply','persisted reasoning','live reasoning']);assert(rows.every((event:any)=>event.task_type==='main'))
 a.workbench.project.mode='benchmark';assert.deepEqual(Array.from(a.conversationRows(),(event:any)=>event.content),['human input','persisted reply','persisted reasoning','live reasoning'])
 a.chatId='global';a.chatEvents=a.chiefEvents;assert.deepEqual(Array.from(a.globalChatRows(),(event:any)=>event.content),['human input','persisted reply','persisted reasoning'])
})
test('workspace roots use task names, isolate identical paths and remove deleted task rows and cache',async()=>{
 const c=ui();let projects=[{id:'proj_001',title:'First'},{id:'proj_002',title:'Second'}],calls:string[]=[]
 c.capabilityRequest=async(_method:string,url:string)=>{calls.push(url);if(url==='/audit/tasks?summary=names')return projects;return {entries:[{path:'same.txt',name:'same.txt',type:'file'}],nextOffset:null}}
 const a=c.window.filesPage();await a.setActive(true);assert.equal(a.rows.length,2);assert.equal(a.rows[0].name,'First');assert.equal(calls.length,1)
 await a.select(a.rows[0]);await a.select(a.rows.find((e:any)=>e.root&&e.projectId==='proj_002'));const files=a.rows.filter((e:any)=>!e.root);assert.equal(files.length,2);assert.notEqual(files[0].key,files[1].key);assert.equal(a.projectId,'proj_002');projects=projects.slice(0,1);await a.refresh();assert.equal(a.projectId,'');assert(!a.rows.some((e:any)=>e.projectId==='proj_002'));assert(!Object.keys(a.directories).some(k=>k.startsWith('proj_002:')))
 assert(!html.includes('aria-label="工作空间任务"'))
})
test('running questions precede completed questions, then ordinary sorting applies',()=>{
 const a={...ui().window.redtraceWorkbench,graphQuery:'',graphStatusFilter:'',graphSort:'title'}
 const graphs=['pending','completed','running','parked','also-running'].map((id,i)=>({id,type:'benchmark_task',title:String(i),taskKey:id}))
 const p={graphs,goals:[],platform:{completed:{is_completed:true}},steps:[
   {graphId:'running',role:'soldier',status:'running'},{graphId:'also-running',role:'soldier',status:'running'},{graphId:'parked',status:'parked'},
 ]}
 const order=()=>Array.from(a.filteredBenchmarkTasks(p),(task:any)=>task.taskKey)
 assert.deepEqual(order(),['running','also-running','completed','pending','parked'])
 a.graphStatusFilter='completed';assert.deepEqual(order(),['completed'])
})
test('project/FGS Finding tabs and token usage stay inside their requested graph',async()=>{
 const dir=mkdtempSync(path.join(os.tmpdir(),'ui-scope-')),e=await serveEngine({root:dir,port:0,autoStart:false}),url='http://127.0.0.1:'+(e.server.address() as {port:number}).port
 try{
 const p=e.store.createProject({mode:'benchmark',title:'one',origin:'local',goal:'verify'}).project,q=e.store.createProject({mode:'benchmark',title:'other',origin:'local',goal:'verify'}).project
 const graphs=[e.store.createGraph(p.id,{taskKey:'a',title:'A',origin:'local',goal:'verify'}),e.store.createGraph(p.id,{taskKey:'b',title:'B',origin:'local',goal:'verify'}),e.store.createGraph(q.id,{taskKey:'c',title:'C',origin:'local',goal:'verify'})]
 for(const [i,g] of graphs.entries()){const project=i===2?q:p,view=e.store.forGraph(project.id,g.id),fact=view.addFact(project.id,'proof');view.addFinding(project.id,{title:g.title,description:'proof',severity:'low',type:'fixture',factIds:[fact.id],assetIds:[],details:{content:'fixture method'}});e.store.audit({id:'r'+i,project_id:project.id,graph_id:g.id,task_type:'soldier',input_tokens:(i+1)*10},[])}
 const get=async(route:string)=>(await fetch(url+route)).json() as Promise<any>
 assert.equal((await get('/console/findings')).length,3);assert.equal((await get('/console/findings?projectId='+p.id)).length,2);assert.equal((await get('/console/findings?projectId='+p.id+'&graphId='+graphs[0].id)).length,1)
 assert.equal((await get('/audit/tasks/'+p.id+'/usage?graphId='+graphs[0].id)).total,10);assert.equal((await get('/audit/tasks/'+p.id+'/usage')).total,30);assert(html.includes('/usage?graphId=${encodeURIComponent(graphId)}'))
 assert.equal((await fetch(url+'/console/findings?projectId='+p.id+'&graphId='+graphs[2].id)).status,404)
 const llm=html.slice(html.indexOf('x-show="appPage === \'llm\'"'),html.indexOf('x-show="appPage === \'settings\'"'));assert(llm.includes('Worker 模型路线'));assert(!html.includes('aria-label="四角色模型路线"'))
 }finally{await e.close();rmSync(dir,{recursive:true,force:true})}
})

test('new native events follow only at the reading edge, and automatic reasoning pins the actual route',()=>{
 const c=ui(),a=c.runtimeLog(),scroller={scrollHeight:500,scrollTop:400,clientHeight:100};a.$el={closest:()=>scroller};a.$nextTick=(fn:()=>void)=>fn();a.setRuntimeEvents([{id:1}],[],'scope');assert.equal(scroller.scrollTop,500);scroller.scrollTop=100;a.setRuntimeEvents([{id:1},{id:2}],[],'scope');assert.equal(scroller.scrollTop,100);a.setRuntimeEvents([{id:0},{id:1},{id:2}],[],'scope');assert.equal(scroller.scrollTop,100)
 const b={...c.window.redtraceWorkbench,chatId:'chat',conversationModels:[{name:'route',reasoningEfforts:['low','high']}]};b.chooseReasoning('global','high');assert.equal(b.modelSelections.chat,'route');assert.equal(b.reasoningSelections.chat,'high')
})

test('both composers paste images through existing attachment uploads and leave ordinary text untouched',async()=>{
 const c=ui(),a=c.window.redtraceWorkbench,calls:any[]=[];a.uploadFiles=async(e:any,target:string)=>calls.push({files:e.target.files,target});let prevented=0;const image={type:'image/png',name:'clipboard.png'},text={type:'text/plain',name:'note.txt'}
 for(const target of ['global','workbench'])await a.pasteImages({clipboardData:{files:[image,text]},preventDefault(){prevented++}},target)
 assert.equal(calls.length,2);assert.equal(calls[0].target,'global');assert.equal(calls[1].target,'workbench');assert.equal(calls[0].files.length,1);assert.equal(calls[0].files[0],image);assert.equal(prevented,2)
 await a.pasteImages({clipboardData:{files:[]},preventDefault(){prevented++}},'workbench');assert.equal(calls.length,2);assert.equal(prevented,2)
 assert.equal((html.match(/@paste="pasteImages/g)||[]).length,2)
 assert(html.includes(":data-side=\"event.kind==='user.message'&&event.actor==='你'?'right':null\""));const css=readFileSync(root+'/static/workbench.css','utf8');assert(css.includes('.wb-messages .audit-event[data-side=right]'))
})

test('pasted images retain the existing upload request, pending attachment and server-error behavior',async()=>{
 const c=ui(),a=c.window.redtraceWorkbench,image={type:'image/png',name:'paste.png'},requests:any[]=[];a.workbench={input:{id:'input-fixture'}};a.uploadsByChat={'input-fixture':[]};a.workbenchCommand='keep draft';c.fetch=async(url:string,options:any)=>{requests.push({url,options});return {ok:true,json:async()=>({id:'u',attachment:{name:'paste.png'}})}}
 await a.pasteImages({clipboardData:{files:[image]},preventDefault(){}},'workbench');assert.equal(requests[0].url,'/v2/chats/input-fixture/attachments');assert.equal(requests[0].options.method,'POST');assert.equal(requests[0].options.body,image);assert.equal(requests[0].options.headers['Content-Type'],'image/png');assert.equal(a.pendingFiles('workbench')[0].id,'u');assert.equal(a.workbenchCommand,'keep draft');assert(!a.uploadingIds['input-fixture'])
 c.fetch=async()=>({ok:false,json:async()=>({detail:'image rejected'})});await a.pasteImages({clipboardData:{files:[image]},preventDefault(){}},'workbench');assert.equal(a.inputErrors['input-fixture'],'image rejected');assert.equal(a.pendingFiles('workbench').length,1);assert(!a.uploadingIds['input-fixture'])
})

test('native conversation streaming grows one bubble, replaces deltas, decodes split UTF-8 and rejects truncated replies',async()=>{
 const c=ui();c.TextDecoder=TextDecoder;const a={...c.window.redtraceWorkbench,liveChatEvents:{},chatId:'g',chatEvents:[]},encoder=new TextEncoder();let finish!:()=>void;
 const rows=[{event_uid:'s',kind:'system.prompt',content:'private prompt'},{event_uid:'u',kind:'user.message',source:{kind:'user'},content:'hello'},{event_uid:'c',kind:'user.message',source:{kind:'runtime-context'},content:'context'},{event_uid:'d1',kind:'assistant.delta',content:'你'},{event_uid:'d2',kind:'assistant.delta',content:'好'}];
 const bytes=encoder.encode(rows.map(e=>JSON.stringify(e)+'\n').join(''));
 c.fetch=async(_url:string,options:any)=>{assert.equal(options.headers.Accept,'application/x-ndjson');return new Response(new ReadableStream({async start(controller){for(let i=0;i<bytes.length;i+=7)controller.enqueue(bytes.slice(i,i+7));await new Promise<void>(r=>finish=r);controller.enqueue(encoder.encode(JSON.stringify({event_uid:'full',kind:'assistant.message',content:'你好'})+'\n'+JSON.stringify({kind:'chat.completed'})+'\n'));controller.close()}}))};
 const pending=a.streamChat('g',{content:'hello'});await new Promise(r=>setImmediate(r));const live=a.globalChatRows();assert.equal(live.length,2);assert.equal(live[1].content,'你好');assert.equal(live[1].kind,'assistant.delta');finish();await pending;assert.equal(a.globalChatRows().length,2);assert.equal(a.globalChatRows()[1].kind,'assistant.message');a.chatEvents=[{event_uid:'full',kind:'assistant.message',content:'你好'}];assert.equal(a.globalChatRows().filter((e:any)=>e.kind==='assistant.message').length,1);
 c.fetch=async()=>new Response('{"kind":"assistant.delta","content":"partial"}\n');await assert.rejects(a.streamChat('other',{}),/中断/);assert.equal(a.liveChatEvents.other[0].content,'partial');
});

test('conversation deletion uses the shared dialog; cancellation leaves all conversation state untouched',async()=>{
 const c=ui();let opened=0,closed=0,removed=0;const a={...c.window.redtraceWorkbench,$refs:{chatDeleteDialog:{showModal(){opened++},close(){closed++}}},chats:[{id:'a',title:'A'},{id:'b',title:'B'}],chatId:'a',chatEvents:[{content:'old'}],chatDrafts:{a:'draft'},uploadsByChat:{a:[],b:[{id:'keep'}]},pendingUploads:{a:[]},inputErrors:{a:[]},api:async()=>{removed++},selectChat:async()=>{}};c.localStorage.removeItem=()=>{};
 a.requestChatDeletion(a.chats[0]);assert.equal(opened,1);const cancel=html.match(/<button[^>]*@click="([^"]+)"[^>]*aria-label="取消删除对话"/)![1];vm.runInNewContext(cancel,{$refs:a.$refs});assert.equal(closed,1);assert.equal(removed,0);assert.equal(a.chatEvents.length,1);assert.equal(a.chatDrafts.a,'draft');a.requestChatDeletion(a.chats[0]);await a.deleteChat();assert.equal(removed,1);assert.equal(closed,2);assert.equal(a.chatEvents.length,0);assert.equal(a.chatDrafts.a,undefined);assert.equal(a.uploadsByChat.a,undefined);assert.equal(a.uploadsByChat.b[0].id,'keep');assert.equal(a.chatDeleting,false);assert(html.includes('aria-labelledby="chat-delete-title"'));assert(!sourceHasNativeConfirm());
 function sourceHasNativeConfirm(){return readFileSync(root+'/static/workbench.js','utf8').includes('confirm(')}
});

test('runtime settings expose both patrol intervals and submit them through the existing revisioned save',()=>{
 const c=ui();
 for(const field of ['inspection_interval','idle_inspection_interval']){assert(html.includes('runtimeTaskForm.tasks.commander.'+field));assert(html.includes(field+':Number(value.tasks.commander.'+field+')'))}
 const css=readFileSync(root+'/static/console.css','utf8');assert(css.includes('grid-template-rows:minmax(0,1fr) auto'));assert(css.includes('grid-column:1/-1;align-self:end'));assert(css.includes('.runtime-settings .runtime-task-grid{grid-template-columns:repeat(3,minmax(0,1fr))'));
});

test('late file and chat responses cannot replace the latest selection', async () => {
 const c=ui(), fileA=Promise.withResolvers<any>(), chatA=Promise.withResolvers<any>()
 c.capabilityRequest=async (_:string,url:string)=>url.endsWith('A')?fileA.promise:{path:'B'}
 const files=c.window.filesPage(), pick=(path:string)=>files.select({projectId:'proj_001',type:'file',path})
 const first=pick('A');await pick('B');fileA.resolve({path:'A'});await first
 assert.equal(files.preview.path,'B');assert.match(files.downloadUrl,/path=B$/)
 const chats={...c.window.redtraceWorkbench,chats:[{id:'A'},{id:'B'}],loadUploads:async()=>{},syncComposerModel(){},
   api:async (_:string,url:string)=>url.includes('/A')?chatA.promise:url.includes('/events')?{events:[{content:'B history'}],hasMore:false,nextOffset:1}:{id:'B'}}
 const old=chats.selectChat('A');await chats.selectChat('B');chatA.resolve({});await old
 assert.equal(chats.chatEvents[0].content,'B history');assert.equal(chats.chatId,'B')
})

test('global draft follows stream acceptance, not model completion',async()=>{
 const c=ui(),a=c.window.redtraceWorkbench;
 a.chatId='a';a.chatDrafts.a='first';a.pendingUploads.a=[{id:'file'}];a.loadChat=async()=>{};
 let stream!:ReadableStreamDefaultController;const encode=new TextEncoder();
 c.TextDecoder=TextDecoder;c.fetch=async()=>new Response(new ReadableStream({start(controller){stream=controller}}));
 const turn=a.sendChat();assert.equal(a.chatDrafts.a,'');assert.equal(a.globalSendState(),'sending');
 stream.enqueue(encode.encode('{"kind":"user.message","event_uid":"first","content":"first"}\n'));await new Promise(r=>setImmediate(r));
 assert.equal(a.globalSendState(),'replying');assert.equal(a.pendingUploads.a.length,0);
 a.chatDrafts.a='next';stream.enqueue(encode.encode('{"kind":"chat.error","error":"HTTP 429"}\n'));stream.close();await turn;
 assert.equal(a.chatDrafts.a,'next');assert.equal(a.inputErrors.a,'');assert.match(a.globalChatRows()[0].replyError,/429/);assert.equal(a.inputErrors[a.chatId]||a.chatError||'','');assert.equal(a.globalSendState(),'');
 a.chatEvents=[{kind:'user.message',event_uid:'first',content:'first'}];delete a.liveChatEvents.a;assert.match(a.globalChatRows()[0].replyError,/429/,'accepted stream errors survive loading persisted rows');
 c.fetch=async()=>new Response('{"detail":"not accepted"}',{status:409});
 const rejected=a.sendChat();a.chatId='b';a.chatDrafts.b='other';await rejected;
 assert.equal(a.chatDrafts.a,'next');assert.equal(a.chatDrafts.b,'other');assert.match(a.inputErrors.a,/草稿已保留.*not accepted/);
});

test('failed turns stay on their original human message after later replies and reload',async()=>{
 const a=ui().window.redtraceWorkbench;
 a.chatId='chat';a.chat={status:'idle'};
 a.chatEvents=[{kind:'user.message',event_uid:'failed',content:'hi'},
   {kind:'user.message',event_uid:'context',content:'internal',source:{kind:'runtime-context'}},
   {kind:'assistant.message',event_uid:'partial',content:'partial reply'},
   {kind:'turn.completed',event_uid:'end-1',replyError:'HTTP 429'},
   {kind:'user.message',event_uid:'next',content:'next'},
   {kind:'assistant.message',event_uid:'ok',content:'OK'},
   {kind:'turn.completed',event_uid:'end-2'}];
 const check=()=>{const rows=a.globalChatRows();assert.match(rows.find((e:any)=>e.event_uid==='failed').replyError,/429/);assert(!rows.some((e:any)=>e.event_uid==='context'));assert.equal(rows.find((e:any)=>e.event_uid==='next').replyError,undefined)};
 check();assert.equal(a.chatEvents[0].replyError,undefined);
 const history=a.chatEvents;a.chatEvents=[];a.chat={status:'failed',error:'HTTP 429'};
 a.api=async (_:string,url:string)=>url.includes('/events')?{events:history.slice(0,4),hasMore:false,nextOffset:4}:{...a.chat,id:'chat'};a.loadUploads=async()=>{};
 await a.loadChat();assert.equal(a.inputErrors[a.chatId]||a.chatError||'','');
 a.chatEvents=history;check();
 a.chatReplyErrors.chat={next:'连接中断'};assert.equal(a.globalChatRows().find((e:any)=>e.event_uid==='next').replyError,undefined,'a durable successful turn clears a transient stream failure');
 a.chatId='other';a.chatEvents=[];assert.equal(a.globalChatRows().length,0);
})

test('native reply failure hides its Error wrapper without hiding a different startup failure',async()=>{
 const a=ui().window.redtraceWorkbench;
 a.chatId='chat';a.chat={id:'chat',status:'failed',error:'Error: Provider unavailable'};a.loadUploads=async()=>{};
 a.api=async (_:string,url:string)=>url.includes('/events')?{events:[{kind:'user.message',event_uid:'sent',content:'hi'},{kind:'turn.completed',event_uid:'end',replyError:'Provider unavailable'}],hasMore:false,nextOffset:2}:a.chat;
 await a.loadChat();assert.equal(a.globalChatRows()[0].replyError,'Provider unavailable');assert.equal(a.chatError,'');
 a.chat.error='Error: Session activation failed';await a.loadChat();assert.equal(a.chatError,'Session activation failed');
})

test('global reply button stops its native turn, preserves partial output and next draft, then sends again',async()=>{
 const c=ui(),a=c.window.redtraceWorkbench,button=html.match(/<button class="wb-send"[^>]*>/)![0];
 const attr=(name:string)=>Function('with(this){return '+button.match(new RegExp(':'+name+'="([^"]+)"'))![1]+'}').call(a);
 a.chatId='chat';a.chat={id:'chat',status:'idle'};a.chatDrafts.chat='first';a.loadChat=async()=>{};
 let stream!:ReadableStreamDefaultController;const encode=new TextEncoder(),stop=Promise.withResolvers<any>();
 c.TextDecoder=TextDecoder;c.fetch=async()=>new Response(new ReadableStream({start(controller){stream=controller}}));
 const turn=a.sendChat();assert.equal(attr('disabled'),true);assert.equal(attr('aria-label'),'正在发送');
 stream.enqueue(encode.encode('{"kind":"user.message","event_uid":"first","content":"first"}\n{"kind":"assistant.delta","content":"partial"}\n'));await new Promise(r=>setImmediate(r));
 assert.equal(attr('type'),'button');assert.equal(attr('disabled'),false);assert.equal(attr('aria-label'),'停止回复');assert.equal(attr('aria-busy'),false);
 a.chatDrafts.chat='next';let calls=0;
 a.api=async(method:string,url:string)=>{calls++;assert.equal(method,'POST');assert.equal(url,'/v2/chats/chat/stop');return stop.promise};
 const stopping=a.stopChat();assert.equal(a.globalSendState(),'stopping');assert.equal(attr('disabled'),true);assert.equal(attr('aria-label'),'正在停止');await a.stopChat();assert.equal(calls,1);
 stream.enqueue(encode.encode('{"kind":"turn.completed"}\n{"kind":"chat.completed"}\n'));stream.close();await turn;
 assert.equal(a.globalSendState(),'stopping','wait for stop API cleanup even when stream ended');
 stop.resolve({id:'chat',status:'idle'});await stopping;
 assert.equal(a.globalSendState(),'');assert.equal(a.chatDrafts.chat,'next');assert.equal(a.globalChatRows().find((e:any)=>e.kind==='assistant.delta').content,'partial');assert.equal(a.chatError,'');assert.equal(a.inputErrors.chat,'');assert.equal(attr('type'),'submit');assert.equal(attr('disabled'),false);
 c.fetch=async()=>new Response('{"kind":"user.message","event_uid":"second","content":"next"}\n{"kind":"chat.completed"}\n');await a.sendChat();assert.equal(a.chatDrafts.chat,'');assert.equal(a.globalSendState(),'');
})

test('stop failure stays visible without stopping another chat or triggering stop through Enter',async()=>{
 const a=ui().window.redtraceWorkbench;a.chatId='a';a.chat={id:'a',status:'running'};a.chatDrafts.a='next';a.loadChat=async()=>{};
 let calls=0;a.api=async()=>{calls++;throw new Error('host unavailable')};await a.stopChat();
 assert.equal(a.globalSendState(),'replying');assert.match(a.inputErrors.a,/停止失败.*host unavailable/);assert.equal(a.chatDrafts.a,'next');
 a.chatSendingIds.a='sending';await a.stopChat();assert.equal(calls,1);
 let submit=0;a.submitComposer({target:{form:{querySelector:()=>null,requestSubmit(){submit++}}},preventDefault(){}});assert.equal(submit,0);
 a.chatSendingIds.a='replying';const stop=Promise.withResolvers<any>();a.api=()=>stop.promise;const pending=a.stopChat();a.chatId='b';a.chat={id:'b',status:'idle'};a.chatDrafts.b='other';stop.resolve({id:'a',status:'idle'});await pending;assert.equal(a.chat.id,'b');assert.equal(a.chatDrafts.b,'other');assert.equal(a.globalSendState(),'');
})
