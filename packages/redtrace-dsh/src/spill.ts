import path from 'node:path'
import { createRequire } from 'node:module'
import type { RuntimeContext, RuntimeConfig } from './types.js'
import { load, mount } from './loader.js'

export const name = 'redtrace-spill'
export const inject = ['tools']

const require = createRequire(import.meta.url)
let loadedNative: { compactToolTexts(texts: string[]): (string | null)[] } | undefined
const native = () => loadedNative ??= require('../../redtrace-engine/src/native/redtrace_native.node') as { compactToolTexts(texts: string[]): (string | null)[] }
function compactToolTexts(texts: string[]): string[] {
  return native().compactToolTexts(texts).map((value, index) => value ?? texts[index])
}

/** Fold only adjacent byte-identical lines; keep the line and its exact count. */
export function compactToolText(text: string): string {
  return compactToolTexts([text])[0]
}

export async function apply(ctx: RuntimeContext, config: RuntimeConfig): Promise<void> {
  if (!config.sessionRoot) throw new Error('redtrace-spill requires sessionRoot')
  await mount(ctx, 'vendor/deepseek-harness/packages/spill/spill-local/lib/index.js', {
    root: path.join(config.sessionRoot, 'spill'),
  })
  const { formatSpillNotice } = await load('vendor/deepseek-harness/packages/spill/spill-policy/lib/types/notice.js')
  // Run inside native retention: archive before folding; PTC values stay untouched.
  const compact = async (exec: any, content: any[], toolName: string, callId: string, label: string) => {
    if (!exec.agent || ['read', 'evidence_query', 'project_evidence_read', 'evidence_read', 'legion_evidence_read', 'read_execution'].includes(toolName) || content.some(b => b.type !== 'text')) return content
    const texts = compactToolTexts(content.map(b => b.text))
    if (texts.every((text, i) => text === content[i].text)) return content
    const source = content.map(b => b.text).join('')
    const foldedText = texts.join('')
    if (source.length - foldedText.length <= 256) return content
    const spillStore = ctx.get('spillStore') as any
    let ref
    try { ref = await spillStore.saveText({ owner: { sessionId: exec.agent.session.header.id }, source: { kind: 'tool', toolName, callId, label }, suggestedName: toolName + '.txt', content: source }) }
    catch (error) { ctx.logger?.warn('Tool deduplication: '+String(error)+'; keeping full output'); return content }
    const notice = formatSpillNotice({ kind: 'unknown' }, ref, 0)
    const compacted = [{ type: 'text', text: foldedText + '\n\n相邻相同行已按次数折叠，完整原文：\n' + notice }]
    return compacted[0].text.length < source.length ? compacted : content
  }
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    if (decision.kind !== 'accept' || Object.hasOwn(decision, 'value') || exec.parent !== undefined) return decision
    return { ...decision, content: await compact(exec, decision.content ?? result.content, exec.name, exec.callId, 'result') }
  })
  ctx.on('tools/ptc-dispatch-log', async (dispatch, next) => compact(dispatch.exec, await next(), dispatch.name, dispatch.subCallId, 'dispatch'))
  await mount(ctx, 'vendor/deepseek-harness/packages/spill/spill-policy/lib/index.js', {
    maxInlineTokens: 12500,
  })
}
