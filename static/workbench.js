/* Shared UI; native histories and FGS remain backend-owned. */
window.redtraceWorkbench = {
  conversationModels:null,conversationModelsMode:null,modelSelections:{},reasoningSelections:{},modelError:'',
  async loadConversationModels(target='global'){const mode=target==='workbench'?this.workbench?.project?.mode:null;try{this.conversationModels=await this.api('GET','/v2/chats/models'+(mode?'?mode='+mode:''));this.conversationModelsMode=mode;this.modelError='';for(const id of [this.composerChatId(target)].filter(Boolean)){const model=this.conversationModels.find(m=>m.name===this.modelSelections[id])||(!this.modelSelections[id]?this.conversationModels[0]:null);if(!model?.reasoningEfforts.includes(this.reasoningSelections[id])||this.reasoningSelections[id]==='off')this.reasoningSelections[id]=''}}catch(e){this.conversationModels=[];this.modelError=e.message}},
  syncComposerModel(target){const id=this.composerChatId(target);if(!id)return;const chat=target==='global'?this.chat:this.workbench?.input;if(!(id in this.modelSelections)){this.modelSelections[id]=(chat?.kind==='commander-input'?this.legion?.campaign?.nextWorker:chat?.selectedWorker)||'';const effort=(chat?.kind==='commander-input'?this.legion?.campaign?.reasoning:chat?.reasoning)||'';this.reasoningSelections[id]=effort==='off'||this.conversationModels!==null&&!this.reasoningOptions(target).includes(effort)?'':effort}},
  composerModel(target){return (this.conversationModels||[]).find(m=>m.name===this.modelSelections[this.composerChatId(target)])||(!this.modelSelections[this.composerChatId(target)]?this.conversationModels?.[0]:undefined)},
  reasoningOptions(target){return ['',...(this.composerModel(target)?.reasoningEfforts||[]).filter(e=>e!=='off')]},
  reasoningPosition(target){return Math.max(0,this.reasoningOptions(target).indexOf(this.reasoningSelections[this.composerChatId(target)]||''))},
  reasoningLabel(value){return ({'':'默认',off:'默认',minimal:'最低',low:'低',medium:'中',high:'高',xhigh:'极高',max:'最高'})[value]||value},
  chooseReasoning(target,effort){const id=this.composerChatId(target);if(effort&&!this.modelSelections[id])this.modelSelections[id]=this.composerModel(target)?.name||'';this.reasoningSelections[id]=effort},
  changeComposerModel(target){this.reasoningSelections[this.composerChatId(target)]=''},
  resizeComposer(el){el.style.height='auto';el.style.height=Math.min(el.scrollHeight,160)+'px'},
  submitComposer(event){if(event.shiftKey||event.isComposing||event.keyCode===229)return;event.preventDefault();const form=event.target.form,submit=form.querySelector('button[type=submit]');if(submit&&!submit.disabled)form.requestSubmit()},
  conversationRole(row){if(row.actor==='Main')return 'main';if(row.actor==='Planner')return 'planner';if(row.actor==='Commander')return 'commander';if(['参谋长','全局助手'].includes(row.actor))return 'chief';if(row.actor==='你')return 'user';const match=w=>w.id===row.run_id||w.label===row.actor;const worker=this.workbench?.workers.find(match)||(this.workerHistoryProject===this.legionProjectId?this.workerHistory.find(match):null);return worker?.role||(['commander','general','soldier','main','planner','worker','reporter'].includes(row.task_type)?row.task_type:'system')},


  graphLogEvents:[],graphLogHasMore:false,graphLogError:'',
  async loadGraphLog(older=false){const project=this.selectedProjectId,graph=this.selectedGraphId;try{const before=older?Math.min(...this.graphLogEvents.map(e=>e.id)):Number.MAX_SAFE_INTEGER;const page=await this.api('GET','/audit/tasks/'+encodeURIComponent(project)+'/events?graphId='+encodeURIComponent(graph)+'&limit=100&before_id='+before);if(project!==this.selectedProjectId||graph!==this.selectedGraphId)return;this.graphLogEvents=older?[...page,...this.graphLogEvents]:page;this.graphLogHasMore=page.length===100;this.graphLogError=''}catch(e){this.graphLogError=e.message}},
  graphLogRows(){return this.graphLogEvents.map(e=>({...e,actor:this.graphWorkerRuns.find(w=>w.id===e.run_id)?.label||e.worker||e.task_type}))},
  chiefEvents:[],chiefOffset:0,chiefHasMore:false,
  uploadsByChat:{},pendingUploads:{},uploadingIds:{},inputErrors:{},
  composerChatId(target){return target==='global'?this.chatId:this.workbench?.input?.id||''},
  pendingFiles(target){return this.pendingUploads[this.composerChatId(target)]||[]},
  async loadUploads(id){if(id&&!this.uploadsByChat[id])this.uploadsByChat[id]=await this.api('GET','/v2/chats/'+encodeURIComponent(id)+'/attachments')},
  async pasteImages(event,target){const files=[...event.clipboardData.files].filter(file=>file.type.startsWith('image/'));if(!files.length)return;event.preventDefault();await this.uploadFiles({target:{files,value:''}},target)},
  async uploadFiles(event,target){const id=this.composerChatId(target),files=[...event.target.files];if(!id||!files.length)return;this.inputErrors[id]='';this.uploadingIds[id]=true;try{await this.loadUploads(id);for(const file of files){const response=await fetch('/v2/chats/'+encodeURIComponent(id)+'/attachments',{method:'POST',headers:{'Content-Type':file.type||'application/octet-stream','X-Filename':encodeURIComponent(file.name)},body:file});const value=await response.json();if(!response.ok)throw new Error(value.detail||value.error||value.message||'上传失败');this.uploadsByChat[id].push(value);(this.pendingUploads[id]??=[]).push(value)}}catch(e){this.inputErrors[id]=e.message}finally{delete this.uploadingIds[id];event.target.value=''}},
  removeUpload(target,id){const chat=this.composerChatId(target);this.pendingUploads[chat]=(this.pendingUploads[chat]||[]).filter(u=>u.id!==id)},
  uploadUrl(block,target='workbench'){const u=(this.uploadsByChat[this.composerChatId(target)]||[]).find(u=>u.attachment.attachmentId===block.attachment?.attachmentId&&u.attachment.name===block.attachment.name);return u?'/v2/chats/'+encodeURIComponent(u.chatId)+'/attachments/'+encodeURIComponent(u.id):''},
  sendingWorkbench(){return !!this.chatSendingIds[this.composerChatId('workbench')]},
  canComposeWorkbench(){return this.conversationId==='chief'||this.conversationId==='commander'&&this.workbench?.project?.mode==='benchmark'},
  conversationUsage:null,conversationPlanner:null,
  conversationTokenRows(){const pinned=this.conversationId==='commander'||this.conversationId==='chief';const usage=pinned?this.workbench?.usage:this.conversationUsage;const selected=this.conversationId==='chief'?['main']:this.conversationId==='commander'?[this.workbench?.project?.mode==='standard'?'planner':'commander']:['general','soldier','reporter','worker'];return selected.filter(role=>usage?.breakdown?.[role]?.total).map(role=>({role,...usage.breakdown[role]}))},
  usageRows(usage){return ['commander','main','general','planner','soldier','worker','reporter'].map(role=>({role,total:usage?.[role]}))},
  tokenGroups(rows){return [['commander',['commander','main','reporter']],['general',['general','planner']],['soldier',['soldier','worker']]].map(([key,roles])=>{const hit=rows.filter(r=>roles.includes(r.role)&&r.total);return{key,total:hit.reduce((sum,r)=>sum+r.total,0),title:hit.map(r=>this.legionRole(r.role)+' '+this.formatTokens(r.total)).join(' · ')+'；Token 非费用'}}).filter(g=>g.total)},
  taskGraphStatus(p,g,taskKey=g?.taskKey){
    const completed=p.platform?.[taskKey]?.is_completed;
    if(completed===true)return 'completed';
    if(!g)return 'pending';
    if(completed==null&&(g.status==='completed'||p.goals.some(goal=>goal.id===g.goalId&&goal.status==='achieved')))return 'completed';
    if(p.goals.some(goal=>goal.id===g.goalId&&goal.status==='cancelled'))return 'cancelled';
    const steps=p.steps.filter(s=>s.graphId===g.id);
    if(steps.some(s=>s.status==='running')||(p.runs||[]).some(r=>r.graphId===g.id&&r.status==='running'))return 'running';
    if(steps.some(s=>s.status==='parked')||g.planner?.status==='parked')return 'parked';
    return 'pending';
  },
  benchmarkTasks(p){
    const graphs=new Map(p.graphs.filter(g=>g.type==='benchmark_task').map(g=>[g.taskKey,g]));
    const keys=new Set([...graphs.keys(),...Object.keys(p.platform||{}).filter(key=>p.platform[key].title!=null)]);
    return [...keys].map(taskKey=>{const graph=graphs.get(taskKey),platform=p.platform?.[taskKey];return {taskKey,graph,platform,title:graph?.title??platform.title,status:this.taskGraphStatus(p,graph,taskKey)};});
  },
  benchmarkTaskSummary(p){
    const tasks=this.benchmarkTasks(p);
    return tasks.length+' 道题 · '+[['completed','已完成'],['running','执行中'],['pending','未完成'],['parked','已搁置'],['cancelled','已取消']].map(([status,label])=>tasks.filter(task=>task.status===status).length+' 道'+label).join(' · ');
  },
  filteredBenchmarkTasks(p){
    const order={running:0,completed:1};
    return this.benchmarkTasks(p).filter(task=>(!this.graphQuery||(task.title+' '+task.taskKey).toLowerCase().includes(this.graphQuery.toLowerCase()))&&(!this.graphStatusFilter||task.status===this.graphStatusFilter)).sort((a,b)=>(order[a.status]??2)-(order[b.status]??2)||(this.graphSort==='updatedAt'?(b.graph?.updatedAt??'').localeCompare(a.graph?.updatedAt??''):a.title.localeCompare(b.title)));
  },
  benchmarkMetadataText(meta){return 'Flag（正确 / 总数） '+(meta?.correct_flag_count??'未知')+' / '+(meta?.flag_count??'未知')+' · 难度 '+(meta?.difficulty??'未知')+' · 总分 '+(meta?.total_score??'未知')+(meta?.completionUnknown?' · 完成状态未知':'')+(meta?.closeError?' · 实例关闭失败':'')},
  benchmarkPlatformStatus(meta){return meta?.completionUnknown?'完成状态未知':meta?.is_completed===true?'平台已完成':meta?.is_completed===false?'平台未完成':'平台状态未知'},
  conversationBenchmarkMetadata(){const task=this.workbench?.graphs?.find(g=>g.id===this.conversationGraphId());if(!task?.taskKey)return null;return this.legion?.projects?.find(p=>p.id===this.legionProjectId)?.platform?.[task.taskKey]??{}},
  conversationTaskState(){
    const graph=this.conversationGraphId();if(!graph)return null;
    const standard=this.workbench?.project.mode==='standard';
    if(this.conversationBenchmarkMetadata()?.is_completed===true)return null;
    const steps=(this.workbench?.steps||[]).filter(s=>s.graphId===graph),parked=steps.find(s=>s.status==='parked'&&s.parkReason);
    if(parked)return{label:standard?'任务已暂停':'Commander 已暂停该题',reason:parked.parkReason,resume:parked.resumeCondition};
    if(this.workbench?.project.status==='stopped')return{label:'项目已停止 · 进度保留'};
    const goal=this.workbench?.goals?.find(g=>g.graphId===graph&&!g.parentId);
    if(goal?.status==='achieved')return{label:'目标已验收'};
    if(goal?.status==='cancelled')return{label:'已结束 · 未宣称目标达成'};
    if(this.conversationWorkers().some(w=>w.status==='running'))return{label:'执行中'};
    return{label:standard?'等待 Planner 继续':'等待题目规划者继续',reason:steps.find(s=>s.failure)?.failure||'任务 Goal 尚未达成，Step 结束后仍需验收。'};
  },
  pendingForConversation(id){return(this.workbench?.pendingAgents||[]).filter(a=>a.graphId===id)},
  todoPlaceholder(){const list=this.conversationTodos()||[];const goal=this.workbench?.goals?.find(g=>g.graphId===this.conversationGraphId()&&!g.parentId);return list.length===1&&list[0].content===goal?.description&&!list[0].acceptance},
  todoHeading(mode,role){
    if(mode==='standard')return 'Planner · 项目计划';
    if(role==='general')return 'General · 题目计划';
    if(role==='soldier')return 'Soldier · 题目计划';
    return '题目计划';
  },
  conversationPlanningTodos:[],
  conversationTodos(){
    if(this.workbench?.project?.mode==='standard')return this.conversationId==='commander'?this.workbench.todos:null;
    return this.workbench?.conversations.some(c=>c.id===this.conversationId&&c.graphId)?this.conversationPlanningTodos:null;
  },
  workbench:null,conversationId:'commander',conversationEvents:[],conversationMessages:[],conversationGraphEvents:[],conversationCursor:0,conversationBefore:null,conversationHasMore:false,conversationEventCursor:0,
  commanderLogSession:'',
  commanderError(){return this.workbench?.project?.status!=='stopped'&&this.legion?.campaign?.status==='stopped'?this.legion.campaign.error||'':''},
  commanderSessions(){return this.workbench?.project?.mode==='standard'?[]:[...new Set([...(this.legion?.campaign?.sessionHistory||[]),this.legion?.campaign?.previousSessionId,this.legion?.campaign?.sessionId].filter(Boolean))]},
  async selectCommanderHistory(){this.commanderHistory=[];this.commanderOffset=0;this.commanderSession='';await this.loadConversation();},
  commanderOffset:0,commanderHistory:[],commanderSession:'',commanderHasMore:false,conversationLoading:false,conversationError:'',conversationQuery:'',workbenchCommand:'',workbenchSending:false,
  chats:[],chatId:'',chat:null,chatQuery:'',chatDrafts:{},chatEvents:[],chatOffset:0,chatHasMore:false,chatLoadSequence:0,chatLoading:false,chatSendingIds:{},chatStoppingIds:{},chatError:'',newChatTitle:'',
  transferTaskKeys(project){return project?.mode==='benchmark'?[...new Set([...project.graphs.map(g=>g.taskKey).filter(Boolean),...project.steps.map(s=>s.taskKey??s.goalId)])]:[]},
  workerHistory:[],workerHistoryProject:'',workerHistoryBefore:undefined,workerHistoryLoading:false,
  displayedWorkers(){return [...new Map([...(this.workerHistoryProject===this.legionProjectId?this.workerHistory:[]),...(this.workbench?.workers||[])].map(w=>[w.id,w])).values()]},
  workerHistoryCursor(){return this.workerHistoryProject===this.legionProjectId&&this.workerHistoryBefore!==undefined?this.workerHistoryBefore:this.workbench?.workerNextBefore},
  async loadWorkerHistory(){
    const project=this.legionProjectId,before=this.workerHistoryCursor(),anchor=this.workbench?.workerNextBefore;
    if(before==null||this.workerHistoryLoading)return;
    this.workerHistoryLoading=true;
    try{
      const page=await this.api('GET','/v2/projects/'+encodeURIComponent(project)+'/workbench/workers?before='+before);
      if(project!==this.legionProjectId||anchor!==this.workbench?.workerNextBefore)return;
      this.workerHistory=page.workers.concat(this.workerHistoryProject===project?this.workerHistory:[]);
      this.workerHistoryProject=project;this.workerHistoryBefore=page.nextBefore;
    }catch(e){if(project===this.legionProjectId)this.conversationError=e.message;}finally{this.workerHistoryLoading=false;}
  },
  conversationChoices(){
    if(this.workbench?.project.mode!=='standard')return this.workbench?.conversations||[];
    return this.displayedWorkers().filter(w=>w.activity!=='plan').map(w=>({id:w.id,title:w.label,runId:w.id,graphId:w.graphId,running:w.status==='running',updatedAt:w.endedAt??w.startedAt}));
  },
  workbenchConversations(){return this.conversationChoices().filter(c=>!this.conversationQuery||c.title.toLowerCase().includes(this.conversationQuery.toLowerCase())).sort((a,b)=>Number(b.running)-Number(a.running)||b.updatedAt.localeCompare(a.updatedAt)||a.id.localeCompare(b.id));},
  async selectConversation(id){this.conversationId=id;this.conversationUsage=null;this.conversationPlanner=null;this.conversationPlanningTodos=[];this.conversationEvents=[];this.conversationMessages=[];this.conversationGraphEvents=[];this.conversationCursor=0;this.conversationBefore=null;this.conversationEventCursor=0;this.conversationHasMore=false;this.conversationError='';localStorage.setItem('redtrace-conversation-'+this.legionProjectId,id);await this.loadConversation();},
  conversationTitle(){return this.conversationId==='chief'?'会话':this.conversationId==='commander'?(this.workbench?.project?.mode==='standard'?'Planner':'Commander'):this.activeConversation()?.title||'Worker';},
  isPlannerConversation(){return this.conversationId==='commander'&&this.workbench?.project?.mode==='standard'},
  activeConversation(){return this.conversationChoices().find(c=>c.id===this.conversationId)},
  conversationUrl(){const base='/v2/projects/'+encodeURIComponent(this.legionProjectId)+'/conversation?';if(this.isPlannerConversation())return base+'activity=plan';const c=this.activeConversation();if(!c)return '';return base+(c.runId?'runId='+encodeURIComponent(c.runId):'graphId='+encodeURIComponent(c.graphId));},
  async loadConversation(older=false){
    this.syncComposerModel('workbench');if(this.conversationModels===null||this.conversationModelsMode!==(this.workbench?.project?.mode??null))void this.loadConversationModels('workbench');
    const projectId=this.legionProjectId,id=this.conversationId,session=this.commanderLogSession,isStandard=this.workbench?.project?.mode==='standard',native=id==='commander'&&!this.isPlannerConversation();
    const requestKey=JSON.stringify([projectId,id,native?session:'']);
    if(this.conversationRequest?.key===requestKey)return;
    const nonce=(this.conversationRequestNonce||0)+1;
    this.conversationRequestNonce=nonce;
    this.conversationRequest={key:requestKey,nonce};
    const current=()=>this.conversationRequest?.nonce===nonce&&projectId===this.legionProjectId&&id===this.conversationId&&(!native||session===this.commanderLogSession);
    this.conversationLoading=true;
    try{
      if(this.workbench?.input?.id)await this.loadUploads(this.workbench.input.id);
      if(!current())return;
      if(id==='chief'){
        const chat=this.workbench?.chief;if(!chat)return;
        do{
          const page=await this.api('GET','/v2/chats/'+chat.id+'/events?offset='+this.chiefOffset+'&limit=100');
          if(!current())return;
          this.chiefEvents.push(...page.events);if(!this.chatSendingIds[chat.id]&&!page.hasMore)delete this.liveChatEvents[chat.id];this.chiefOffset=page.nextOffset;this.chiefHasMore=page.hasMore;
        }while(isStandard&&this.chiefHasMore);
      }else if(native){
        const url='/v2/legion/session/events?projectId='+encodeURIComponent(projectId)+'&limit=100'+(session?'&sessionId='+encodeURIComponent(session):'');
        const offset=this.commanderOffset;
        let page=await this.api('GET',url+'&offset='+offset);
        if(!current())return;
        if(this.commanderSession&&this.commanderSession!==page.sessionId){
          this.commanderHistory=[];this.commanderOffset=0;this.commanderSession='';this.commanderHasMore=false;
          if(offset){page=await this.api('GET',url+'&offset=0');if(!current())return;}
        }
        this.commanderHistory.push(...page.events);this.commanderSession=page.sessionId;this.commanderOffset=page.nextOffset;this.commanderHasMore=page.hasMore;
      }else{
        const url=this.conversationUrl();if(!url)return;const initial=!this.conversationCursor;
        const history=initial||older,events=[],graphEvents=[];
        let cursor=older?this.conversationBefore:initial?Number.MAX_SAFE_INTEGER:this.conversationCursor,first=true,page;
        let latest=this.conversationCursor,before=this.conversationBefore,hasMore=this.conversationHasMore,eventCursor=this.conversationEventCursor;
        do{
          page=await this.api('GET',url+(history?'&before=':'&after=')+cursor+'&eventAfter='+eventCursor);
          if(!current())return;
          events.push(...page.events);graphEvents.push(...page.graphEvents);
          if(!older&&(!history||first))latest=Math.max(latest,page.cursor);
          if(history){before=page.before;hasMore=page.hasMore;}
          eventCursor=page.eventCursor;
          cursor=history?page.before:page.cursor;first=false;
        }while(isStandard&&page.hasMore);
        this.conversationEvents=[...new Map([...this.conversationEvents,...events].map(e=>[e.event_uid||e.id,e])).values()];
        this.conversationGraphEvents=[...new Map([...this.conversationGraphEvents,...graphEvents].map(e=>[e.id,e])).values()];
        this.conversationCursor=latest;this.conversationBefore=before;this.conversationHasMore=hasMore;this.conversationEventCursor=eventCursor;
        this.conversationPlanningTodos=page.todos||[];this.conversationUsage=page.usage||null;this.conversationPlanner=page.taskPlanner||null;this.conversationMessages=page.messages;
      }this.conversationError='';
    }catch(e){if(current())this.conversationError=e.message;}
    finally{if(this.conversationRequest?.nonce===nonce){this.conversationRequest=null;this.conversationLoading=false;}}
  },
  workerLabel(runId){return this.workbench?.workers.find(w=>w.id===runId)?.label||(this.workerHistoryProject===this.legionProjectId?this.workerHistory.find(w=>w.id===runId)?.label:null)||runId||'Worker';},
  messageText(content){try{const m=JSON.parse(content);return m.content??content}catch{return content}},
  conversationGraphId(){return this.isPlannerConversation()?this.workbench?.graphs?.[0]?.id||'':this.activeConversation()?.graphId||''},
  conversationWorkers(){if(this.isPlannerConversation())return this.displayedWorkers().filter(w=>w.activity==='plan');const c=this.activeConversation();return c ? this.displayedWorkers().filter(w=>c.runId?w.id===c.runId:w.graphId===c.graphId) : []},
  visibleChatEvents(events){return events.filter(e=>!['system.prompt','session.context'].includes(e.kind)&&!(e.kind==='user.message'&&e.source?.kind&&e.source.kind!=='user'))},
  liveChatEvents:{},chatReplyErrors:{},
  chatRows(events,id,includeContext=false){const live=this.liveChatEvents[id]||[],seen=new Set(events.map(e=>e.event_uid)),rows=[...events,...live.filter(e=>!seen.has(e.event_uid))];return includeContext?rows:this.visibleChatEvents(rows)},
  async streamChat(id,payload,onAccepted){
    this.liveChatEvents[id]=[];
    const response=await fetch('/v2/chats/'+encodeURIComponent(id)+'/messages',{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/x-ndjson'},body:JSON.stringify(payload)});
    if(!response.ok){const error=await response.json();throw new Error(error.detail||'发送失败')}
    const reader=response.body.getReader(),decoder=new TextDecoder();let buffer='',completed=false;
    const consume=line=>{if(!line.trim())return;const event=JSON.parse(line);if(event.kind==='chat.error')throw new Error(event.error);if(event.kind==='chat.completed'){completed=true;return}if(event.kind==='user.message'&&(!event.source?.kind||event.source.kind==='user'))onAccepted?.(event);const rows=this.liveChatEvents[id];if(event.kind==='assistant.message'||event.kind==='thinking.message'){const kind=event.kind==='assistant.message'?'assistant.delta':'thinking.delta';this.liveChatEvents[id]=rows.filter(e=>e.kind!==kind);this.liveChatEvents[id].push(event)}else if(event.kind==='assistant.delta'||event.kind==='thinking.delta'){const last=rows.at(-1);if(last?.kind===event.kind&&!last.closed)last.content+=event.content;else rows.push(event)}else{for(const row of rows)if(row.kind.endsWith('.delta'))row.closed=true;rows.push(event)}};
    try{for(;;){const {done,value}=await reader.read();buffer+=decoder.decode(value,{stream:!done});let end;while((end=buffer.indexOf('\n'))>=0){consume(buffer.slice(0,end));buffer=buffer.slice(end+1)}if(done)break}consume(buffer);if(!completed)throw new Error('回复连接中断，请刷新查看已保存记录')}finally{reader.releaseLock()}
  },
  chatDeleteTarget:null,chatDeleting:false,
  requestChatDeletion(item){this.chatDeleteTarget=item;this.chatError='';this.$refs.chatDeleteDialog.showModal()},
  async deleteChat(){const item=this.chatDeleteTarget;if(!item||this.chatDeleting)return;this.chatDeleting=true;try{await this.api('DELETE','/v2/chats/'+encodeURIComponent(item.id));this.chats=this.chats.filter(c=>c.id!==item.id);for(const values of [this.uploadsByChat,this.pendingUploads,this.inputErrors,this.liveChatEvents,this.chatReplyErrors,this.chatDrafts,this.modelSelections,this.reasoningSelections])delete values[item.id];if(this.chatId===item.id){this.chatId='';this.chat=null;this.chatEvents=[];this.chatOffset=0;this.chatHasMore=false;localStorage.removeItem('redtrace-global-chat');if(this.chats.length)await this.selectChat(this.chats[0].id)}this.$refs.chatDeleteDialog.close();this.chatDeleteTarget=null}catch(e){this.chatError=e.message}finally{this.chatDeleting=false}},
  globalChatRows(){
    const rows=this.chatRows(this.chatEvents,this.chatId).map(e=>({...e,key:e.event_uid,actor:e.kind==='user.message'?'你':'全局助手',task_type:'commander',attachmentTarget:'global'}));
    let message;
    for(const row of rows){
      if(row.kind==='user.message'){
        message=row;message.replyError=this.chatReplyErrors[this.chatId]?.[row.event_uid];
      }else if(row.kind==='turn.completed'&&message){
        message.replyError=row.replyError?this.chatErrorText(row.replyError):undefined;message=null;
      }
    }
    return rows;
  },
  conversationRows(){
    if(this.conversationId==='chief'){const isStandard=this.workbench?.project?.mode==='standard';return this.chatRows(this.chiefEvents,this.workbench?.chief?.id,isStandard).map(e=>({...e,key:e.event_uid,kind:isStandard&&e.kind==='user.message'&&e.source?.kind&&e.source.kind!=='user'?'session.context':e.kind,actor:e.kind==='user.message'&&(!e.source?.kind||e.source.kind==='user')?'你':isStandard?'参谋长':'助手',task_type:isStandard?'main':'commander'}));}
    if(this.conversationId==='commander'&&!this.isPlannerConversation())return [...this.commanderHistory.map(e=>({...e,key:e.event_uid,kind:e.kind==='user.message'?'session.context':e.kind,actor:'Commander',task_type:'commander'})),...(this.legion?.messages||[]).filter(m=>m.receiver==='commander'&&!this.workbench?.workers.some(w=>w.id===m.sender)).map(m=>({key:m.id,kind:'user.message',content:this.messageText(m.content),attachments:m.attachments,timestamp:m.createdAt,actor:m.sender==='global-assistant'?'全局助手':m.sender==='chief'?'助手':'你',task_type:'commander',status:m.status}))].sort((a,b)=>String(a.timestamp).localeCompare(String(b.timestamp)));
    return [...this.conversationEvents.map(e=>({...e,kind:e.kind==='user.message'?'session.context':e.kind,key:'audit-'+(e.event_uid||e.id),actor:this.isPlannerConversation()?'Planner':this.workerLabel(e.run_id),task_type:this.conversationRole(e)})),
      ...this.conversationMessages.map(m=>({key:m.id,kind:m.type==='MESSAGE'?'user.message':'assistant.message',content:this.messageText(m.content),timestamp:m.createdAt,actor:m.senderLabel||(m.sender==='commander'?(this.workbench?.project?.mode==='standard'?'Main':'Commander'):this.workerLabel(m.sender)),task_type:m.senderRole||(m.sender==='commander'?(this.workbench?.project?.mode==='standard'?'main':'commander'):this.conversationRole({run_id:m.sender})),status:m.status}))].sort((a,b)=>String(a.timestamp).localeCompare(String(b.timestamp))||String(a.key).localeCompare(String(b.key)));
  },
  async sendWorkbenchCommand(){const id=this.workbench?.input?.id,files=this.pendingFiles('workbench');if(!this.canComposeWorkbench()||!this.workbenchCommand.trim()&&!files.length||this.chatSendingIds[id]||this.uploadingIds[id])return;this.inputErrors[id]='';this.chatSendingIds[id]=true;const project=this.legionProjectId;try{const payload={content:this.workbenchCommand,worker:this.modelSelections[id]||null,reasoning:this.reasoningSelections[id]||null,attachmentIds:files.map(u=>u.id)};if(this.conversationId==='chief')await this.streamChat(id,payload);else await this.api('POST','/v2/legion/message',{...payload,projectId:project,receiver:'commander',type:'MESSAGE'});this.pendingUploads[id]=[];if(project===this.legionProjectId){this.workbenchCommand='';await this.loadLegion()}}catch(e){this.inputErrors[id]=e.message}finally{delete this.chatSendingIds[id];if(project===this.legionProjectId&&this.conversationId==='chief')await this.loadConversation()}},
  currentStage(){return this.workbench?.todos.find(t=>t.status==='in_progress')?.content||this.workbench?.todos.find(t=>t.status==='pending')?.content||'等待规划';},
  runningSteps(){return (this.workbench?.steps||[]).filter(s=>s.status==='running');},
  async loadChats(){if(this.conversationModels===null||this.conversationModelsMode!==null)void this.loadConversationModels();try{this.chats=await this.api('GET','/v2/chats?query='+encodeURIComponent(this.chatQuery));if(!this.chatId){const saved=localStorage.getItem('redtrace-global-chat');if(this.chats.some(c=>c.id===saved))await this.selectChat(saved);}if(this.chatId)await this.loadChat();}catch(e){this.chatError=e.message}},
  async createChat(){try{const chat=await this.api('POST','/v2/chats',{title:this.newChatTitle.trim()||'新对话'});this.newChatTitle='';this.chats.unshift(chat);await this.selectChat(chat.id);}catch(e){this.chatError=e.message}},
  async selectChat(id){this.chatLoading=false;this.chatId=id;this.chat=this.chats.find(c=>c.id===id)||null;this.chatEvents=[];this.chatOffset=0;this.chatHasMore=false;localStorage.setItem('redtrace-global-chat',id);await this.loadChat();},
  async loadChat(){if(!this.chatId||this.chatLoading)return;const id=this.chatId,seq=++this.chatLoadSequence;this.chatLoading=true;try{const [chat,page]=await Promise.all([this.api('GET','/v2/chats/'+id),this.api('GET','/v2/chats/'+id+'/events?offset='+this.chatOffset+'&limit=100')]);if(seq!==this.chatLoadSequence||id!==this.chatId)return;this.chat=chat;this.syncComposerModel('global');await this.loadUploads(id);if(seq!==this.chatLoadSequence||id!==this.chatId)return;this.chatEvents.push(...page.events);if(!this.chatSendingIds[id]&&!page.hasMore)delete this.liveChatEvents[id];this.chatOffset=page.nextOffset;this.chatHasMore=page.hasMore;const replyError=this.globalChatRows().findLast(row=>row.kind==='user.message')?.replyError,error=this.chatErrorText(chat.error||'');this.chatError=error===replyError?'':error;}catch(e){if(seq===this.chatLoadSequence&&id===this.chatId)this.chatError=e.message}finally{if(seq===this.chatLoadSequence)this.chatLoading=false}},
  globalSendState(){return this.chatStoppingIds[this.chatId]?'stopping':this.chatSendingIds[this.chatId]||(this.chat?.status==='running'?'replying':'')},
  async stopChat(){
    const id=this.chatId;if(this.globalSendState()!=='replying')return;
    this.chatStoppingIds[id]=true;this.inputErrors[id]='';
    try{const chat=await this.api('POST','/v2/chats/'+encodeURIComponent(id)+'/stop');if(id===this.chatId)this.chat=chat}
    catch(e){this.inputErrors[id]='停止失败：'+this.chatErrorText(e.message)}
    finally{delete this.chatStoppingIds[id];if(id===this.chatId)await this.loadChat()}
  },
  chatErrorText(error){return /\b429\b/.test(error)?'模型服务返回 429：请求受限或配额不足。可切换模型或稍后再试。':error.replace(/^Error: /,'')},
  async sendChat(){
    const id=this.chatId,text=this.chatDrafts[id]||'',files=this.pendingFiles('global');
    if(!id||!text.trim()&&!files.length||this.globalSendState()||this.uploadingIds[id])return;
    const attachmentIds=files.map(u=>u.id);
    this.inputErrors[id]='';this.chatError='';this.chatSendingIds[id]='sending';this.chatDrafts[id]='';
    let acceptedMessage;
    const accepted=event=>{
      if(this.chatSendingIds[id]!=='sending')return;
      acceptedMessage=event?.event_uid;
      this.chatSendingIds[id]='replying';
      this.pendingUploads[id]=(this.pendingUploads[id]||[]).filter(u=>!attachmentIds.includes(u.id));
    };
    try{
      await this.streamChat(id,{content:text,worker:this.modelSelections[id]||null,reasoning:this.reasoningSelections[id]||null,attachmentIds},accepted);
      accepted();
    }catch(e){
      const received=this.chatSendingIds[id]==='replying';
      if(received)(this.chatReplyErrors[id]??={})[acceptedMessage]=this.chatErrorText(e.message);
      else{this.chatDrafts[id]=text;this.inputErrors[id]='发送未确认，草稿已保留：'+this.chatErrorText(e.message)}
    }finally{
      delete this.chatSendingIds[id];if(id===this.chatId)await this.loadChat();
    }
  },
};
