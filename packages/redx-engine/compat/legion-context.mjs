import { load } from '../../redx-dsh/lib/loader.js'

const { resolveCompactSpec, resolveTargetPolicy, TargetPressureConfigError } = await load('vendor/deepseek-harness/packages/compaction/compaction-basic/lib/types/config.js')

/** Undefined when the route leaves DSH no compaction budget; DSH itself warns and never compacts there. */
function compactionThreshold(config, target, capacity, reserved) {
  try { return resolveCompactSpec(resolveTargetPolicy(config, target), capacity, reserved).thresholdTokens }
  catch (error) { if (!(error instanceof TargetPressureConfigError)) throw error }
}

/** Read the native CURRENT request envelope, never cumulative accounting usage. */
export function mountLegionContext(scoped, ctx, { store, legion, run, message, onCommanderCompact }) {
  let warned=false,summary
  let currentAgent,capacity,compactAt,reservedOutputTokens=0
  const modelInfoCache=new Map()
  scoped.on('agent/request',async({agent},next)=>{currentAgent=agent;return next()})
  scoped.on('session/event',async(session,event)=>{
    if(event.type!=='request/header'&&event.type!=='assistant/message')return
    const meter=ctx.get('tokenMeter')
    if(!meter)return
    let inputTokens,sample
    if(event.type==='request/header'){
      const header=event.data.header,modelKey=`${header.config.provider}\0${header.config.model}`
      let info=modelInfoCache.get(modelKey)
      if(!info){info=await ctx.get('llm').resolveModelInfo(header.config.provider,header.config.model);if(info)modelInfoCache.set(modelKey,info)}
      capacity=info.context?.contextWindow
      reservedOutputTokens=header.config.maxTokens??info.defaultMaxTokens??0
      if(!run)compactAt=compactionThreshold(ctx.get('compaction').config,header.config,capacity,reservedOutputTokens)
      inputTokens=meter.measure(session,header).totalTokens;sample='request-header'
    }else{
      const pressure=meter.contextPressure(session)
      inputTokens=pressure.pressureTokens;capacity=pressure.contextWindow??capacity;sample='provider-usage'
    }
    if(inputTokens===undefined)return
    if(!capacity)return
    const tokens=inputTokens+reservedOutputTokens,ratio=tokens/capacity
    if(run)return store.transaction(()=>{
      const current=store.run(run.id)
      if(current.status!=='running')return
      current.contextPressure={source:'dsh-token-meter',tokens,inputTokens,reservedOutputTokens,capacity,ratio,sample,sampledAt:new Date().toISOString()}
      store.saveRun(current)
    })
    // Remind at 80% of the native compaction threshold so STATE is saved before the summary lands.
    const remindAt=compactAt*0.8
    if(inputTokens<remindAt*0.9)warned=false
    if(inputTokens>=remindAt&&!warned&&currentAgent?.status==='running'){warned=true;legion.checkpointState(store.projectScope,'context-pressure');currentAgent.inject(message('当前上下文约 '+inputTokens+' token，到 '+compactAt+' 将自动压缩。立即用 legion_state 存完整确证 STATE，保留未知结果；DSH 管自动压缩，不手动压缩。'))}
  })
  scoped.on('session/event',(session,event)=>{
    if(event.type==='compaction/summary')summary=event.data?.summary?.filter(b=>b.type==='text').map(b=>b.text).join('\n')
    if(event.type!=='compaction/end'||event.data?.error||!summary)return
    warned=false
    // Planner STATE is written by legion_plan_done; a summary must not replace it.
    if(!run)onCommanderCompact?.(summary)
    else if(run.activity==='execute')legion.saveState(run.projectId,run.id,summary)
    summary=undefined
  })
}
