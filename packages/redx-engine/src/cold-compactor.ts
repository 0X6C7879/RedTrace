import type { EngineConfig, Fact, Step } from './types.ts'
import type { Store } from './store.ts'

export type ColdSummarizer = (prompt: string) => Promise<string | null>

export interface ColdCompactorOptions {
  hotCount?: number
  minBatch?: number
  maxBatch?: number
  cooldownMs?: number
}

const SYSTEM_PROMPT = [
  '你是渗透测试规划器的后台冷节点折叠器。',
  '将一组已完结的历史 Step 及其 Fact 标题压缩为一段高密度中文语义摘要（不超过 500 字）：',
  '1. 保留关键发现、有效凭据/路径/版本、以及已证伪的死路与前提条件；',
  '2. 合并重复或同源的探测方向，不逐条复述；',
  '3. 关键结论后括号标注来源 Step ID（如 i004），便于规划器按需回看原文；',
  '4. 只输出纯文本摘要，不要加标题或代码块。',
].join('\n')

function clip(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) + '…' : text
}

export function buildColdDigestPrompt(store: Store, projectId: string, graphId: string, steps: Step[]): string {
  const scoped = store.forGraph(projectId, graphId)
  const lines = steps.map(step => {
    const facts = step.factIds.slice(0, 6).map(fid => {
      try {
        const f = scoped.node<Fact>(projectId, fid, 'fact')
        return `${f.id}: ${clip(f.title, 140)}${f.superseded ? `（已作废：${clip(f.superseded.reason, 140)}）` : ''}`
      } catch {
        return fid
      }
    })
    return `- ${step.id} [${step.status}] ${clip(step.description, 160)}${facts.length ? ` => Facts: ${facts.join(' | ')}` : ''}`
  })
  return `以下 ${steps.length} 个历史探索步骤已冷却，请生成高密度语义摘要：\n${lines.join('\n')}`
}

export function createOpenAISummarizer(getConfig: () => EngineConfig): ColdSummarizer {
  return async (prompt: string) => {
    const cfg = getConfig()
    const plannerWorker = cfg.workers.find(w => w.enabled && (w.roles?.includes('planner') || w.roles?.includes('general'))) ?? cfg.workers.find(w => w.enabled)
    const provider = plannerWorker ? cfg.providers?.[plannerWorker.provider] : undefined
    const model = plannerWorker ? provider?.models.find(m => m.id === plannerWorker.model) : undefined
    const apiKey = provider?.apiKey ?? (provider?.apiKeyEnv ? process.env[provider.apiKeyEnv] : undefined)
    const rawBaseUrl = model?.baseUrl ?? provider?.baseUrl
    if (!rawBaseUrl || !apiKey || !plannerWorker?.model) return null
    const base = rawBaseUrl.replace(/\/+$/, '')
    const api = model?.api ?? provider?.api ?? 'openai-completions'
    if (api === 'anthropic-messages') {
      const url = base.endsWith('/v1/messages') ? base : base.endsWith('/v1') ? `${base}/messages` : `${base}/v1/messages`
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: plannerWorker.model,
          temperature: 0.2,
          max_tokens: 700,
          system: SYSTEM_PROMPT,
          messages: [{ role: 'user', content: prompt }],
        }),
        signal: AbortSignal.timeout(45_000),
      })
      if (!response.ok) return null
      const data = await response.json() as { content?: Array<{ type?: string; text?: string }> }
      const content = data.content?.filter(b => b.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n').trim()
      return content || null
    }
    const url = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: plannerWorker.model,
        temperature: 0.2,
        max_tokens: 700,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: prompt },
        ],
      }),
      signal: AbortSignal.timeout(45_000),
    })
    if (!response.ok) return null
    const data = await response.json() as { choices?: Array<{ message?: { content?: string } }> }
    const content = data.choices?.[0]?.message?.content?.trim()
    return content || null
  }
}

export class ColdCompactor {
  private readonly summarize: ColdSummarizer
  private readonly hotCount: number
  private readonly minBatch: number
  private readonly maxBatch: number
  private readonly cooldownMs: number
  private readonly running = new Set<string>()
  private readonly lastRun = new Map<string, number>()

  constructor(summarize: ColdSummarizer, options: ColdCompactorOptions = {}) {
    this.summarize = summarize
    this.hotCount = options.hotCount ?? 8
    this.minBatch = options.minBatch ?? 8
    this.maxBatch = options.maxBatch ?? 20
    this.cooldownMs = options.cooldownMs ?? 60_000
  }

  /**
   * Non-blocking trigger called off the planner hot path.
   * Returns a Promise that resolves once background compaction finishes (or null if skipped).
   */
  maybeCompact(store: Store, projectId: string, graphId: string): Promise<boolean> | null {
    const key = `${projectId}:${graphId}`
    if (this.running.has(key)) return null
    const last = this.lastRun.get(key) ?? 0
    if (this.cooldownMs > 0 && Date.now() - last < this.cooldownMs) return null
    let uncovered: Step[]
    try {
      uncovered = store.uncoveredColdSteps(projectId, graphId, this.hotCount)
    } catch {
      return null
    }
    if (uncovered.length < this.minBatch) return null
    const batch = uncovered.slice(0, this.maxBatch)
    const memberIds = batch.map(s => s.id)
    const signature = [...memberIds].sort().join(',')
    const prompt = buildColdDigestPrompt(store, projectId, graphId, batch)
    this.running.add(key)
    return (async () => {
      try {
        const summary = await this.summarize(prompt)
        if (!summary) return false
        // A Fact superseded while summarizing would be restated as valid.
        if (prompt !== buildColdDigestPrompt(store, projectId, graphId, batch)) return false
        // Re-check liveness before commit so deleted projects don't throw
        store.saveColdDigest(projectId, graphId, { memberIds, signature, summary })
        return true
      } catch {
        return false
      } finally {
        this.lastRun.set(key, Date.now())
        this.running.delete(key)
      }
    })()
  }
}
