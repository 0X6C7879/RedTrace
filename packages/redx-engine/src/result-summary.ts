export function extractOutput(text: string, contentType = '') {
  const trimmed = text.trim(), json = /json/i.test(contentType) || /^[\[{]/.test(trimmed)
  if (json) {
    try {
      if (Buffer.byteLength(text)>1024*1024) throw new Error('JSON exceeds 1 MiB analysis budget; read raw evidence in chunks')
      const value = JSON.parse(text)
      return {format:'json',type:Array.isArray(value)?'array':typeof value,count:Array.isArray(value)?value.length:null,keys:value && typeof value==='object' ? Object.keys(value).slice(0,20):[],parseError:null}
    } catch (error) { return {format:'json',parseError:String(error),read:'Read raw evidence; no result inferred'} }
  }
  return {format:'text',urls:[...new Set(text.match(/https?:\/\/[^\s<>"']+/g)??[])].slice(0,20),ports:[...text.matchAll(/^\s*(\d+)\/(tcp|udp)\s+(open|closed|filtered)\s*([^\r\n]*)/gm)].slice(0,30).map(m=>({port:Number(m[1]),protocol:m[2],state:m[3],service:m[4]})),errorLines:text.split('\n').filter(line=>/\b(error|failed|timeout|denied)\b/i.test(line)).slice(0,5).map(line=>line.slice(0,200))}
}

export const DEFAULT_TOOL_TEXT_LIMIT = 12_000

const BOUNDED_NON_EXEC_TOOLS = new Set([
  'knowledge_search',
  'knowledge_read',
  'legion_inspect',
  'legion_board',
  'legion_roster',
  'legion_read_run',
  'legion_read_changes',
  'legion_read_node',
  'legion_triggers',
])

export function shouldBoundNonExecTool(name: string, args?: unknown): boolean {
  if (name === 'read_graph') {
    return !(args && typeof args === 'object' && 'id' in args && Boolean((args as { id?: unknown }).id))
  }
  return BOUNDED_NON_EXEC_TOOLS.has(name)
}

function continuationHint(name: string): string {
  if (name === 'read_graph') return 'Use read_graph with id, kinds, goalId, or smaller offset/limit, or inspect details via evidence_read.'
  if (name === 'knowledge_search' || name === 'knowledge_read') return 'Continue with offset/limit pagination or knowledge_read(id).'
  return 'Narrow with taskKey/after/limit/eventId or continue via evidence_read / project_evidence_read.'
}

/** Thin bounded wrapper around extractOutput for oversized non-exec tool text; leaves small outputs untouched. */
export function boundedToolText(
  value: unknown,
  options: { maxChars?: number; hint?: string } = {},
): { text: string; truncated: boolean } {
  const serialized = typeof value === 'string' ? value : JSON.stringify(value)
  const maxChars = Math.max(256, options.maxChars ?? DEFAULT_TOOL_TEXT_LIMIT)
  if (serialized.length <= maxChars) return { text: serialized, truncated: false }
  const summary = extractOutput(serialized, typeof value === 'string' ? '' : 'application/json')
  const hint = options.hint ?? 'Result truncated; narrow pagination or read raw details via evidence_read.'
  const footer = `\n…[truncated; totalChars=${serialized.length}; summary=${JSON.stringify(summary)}; ${hint}]`
  const headBudget = Math.max(128, maxChars - footer.length)
  return { text: serialized.slice(0, headBudget) + footer, truncated: true }
}

type ContentBlock = { type: 'text'; text: string } | { type: string; [key: string]: unknown }

/** Bounds oversized serialized content text on non-exec tools while preserving full `details` for paging/evidence_read. */
export function boundNonExecResult<R extends { content: ContentBlock[]; details?: unknown; isError?: boolean }>(
  name: string,
  args: unknown,
  output: R,
  maxChars = DEFAULT_TOOL_TEXT_LIMIT,
): R {
  if (output.isError || !shouldBoundNonExecTool(name, args)) return output
  const first = output.content[0]
  if (output.content.length !== 1 || !first || first.type !== 'text' || typeof first.text !== 'string') return output
  const bounded = boundedToolText(first.text, { maxChars, hint: continuationHint(name) })
  if (!bounded.truncated) return output
  return { ...output, content: [{ ...first, text: bounded.text }] as R['content'] }
}
