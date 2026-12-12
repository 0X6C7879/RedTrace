import { randomBytes } from 'node:crypto'
import type { Observation, ObservationCondition, ObservationOutcome } from './types.ts'
import type { OperationTaskSpec, TaskChannel, FactSink } from './probe.ts'
import { taskOutput } from './probe.ts'

/**
 * 验收门（增量 3，借 cairn v2）。阳性永不由 worker 说了算：worker 只能吐"测试中 + claim"的原子，
 * 由这里的**代码** verifier（不是 LLM）在一个干净沙箱里重放，跑一个 worker 控制不了的独立 oracle，
 * 判 reproduced / not_reproduced / inconclusive，再落成一条 verified 观察（coverage 投影据此把原子
 * 置 阳性 / 否定 / 未决，且这是唯一能置阳性的入口）。失败/误报绝不标覆盖；没有干净 oracle 的（纯信息
 * 泄露、未知 hypothesis）一律降级 inconclusive，不强行给绿。
 *
 * 落点：走既有 operation_tasks 执行通道（operation-execution.ts）跑重放命令——代码侧、与 worker 独立，
 * 和 probe 同一条通道。纯判定逻辑（oracle.judge）在本文件，可单测；沙箱 I/O 经 TaskChannel 注入。
 *
 * 独立性从哪来：
 *   - oob 类（RCE/SSRF/盲注）：verifier 自己生成 nonce（worker 碰不到），注入重放命令，再在重放输出里
 *     找这个 nonce——出现才算复现。
 *   - 对照类（flag/LFI/auth/pwn）：拿 verifier 侧的 expected（benchmark 已知答案 / verifier 选的秘密
 *     路径内容 / 目标身份标记，均非 worker 声称值）去比重放输出。
 *   expected 或可注入点缺失 ⇒ 无法独立判定 ⇒ inconclusive，绝不给绿。
 */

export type GateVerdict = 'reproduced' | 'not_reproduced' | 'inconclusive'

/**
 * 验收配方：从 worker 的 claim 随附的 evidence bundle 提炼（PoC + 声称命中什么 + 怎么验）。replay 是
 * 干净沙箱里要跑的重放命令（命令/参数里可含 `{{nonce}}` 占位，由 verifier 填入自己选的 nonce）；
 * expected 是 verifier 侧的对照串（绝非 worker 声称值）。
 */
export interface GateRecipe {
  handle: string
  action: string
  hypothesis: string
  identity?: string
  path?: string
  replay?: OperationTaskSpec // 干净沙箱重放命令；无则无法重放 ⇒ inconclusive
  expected?: string // verifier 侧对照串（对照类 oracle 用）
  oracle?: string // 显式指定 oracle id（覆盖按 hypothesis 的自动选择）
}

/** 独立 oracle：按 hypothesis 类型可插拔，像 probe 一样可扩。judge 为纯函数。 */
export interface Oracle {
  id: string
  appliesTo(hypothesis: string): boolean
  /** 是否由 verifier 往重放里注入 nonce（oob 类）；对照类为 false。 */
  injectsNonce: boolean
  /** 纯函数：从干净重放输出判定。nonce = verifier 选的挑战值（oob 类用）。 */
  judge(output: string, recipe: GateRecipe, nonce: string): GateVerdict
}

const has = (output: string, needle: string | undefined) => !!needle && output.includes(needle)

/** oob：RCE / SSRF / 盲注。verifier 的 nonce 在干净重放里回显出来才算复现（worker 控制不了 nonce）。 */
export const oobOracle: Oracle = {
  id: 'oob-nonce',
  appliesTo: h => /rce|ssrf|blind|盲注|inject|sqli|cmd.?inj|command.?inj|\bexec\b|xxe|deserial/i.test(h),
  injectsNonce: true,
  judge: (output, _recipe, nonce) => has(output, nonce) ? 'reproduced' : 'not_reproduced',
}

/** flag：重放产出与 verifier 侧已知答案精确比（benchmark）。无 expected ⇒ 无独立真值 ⇒ inconclusive。 */
export const flagOracle: Oracle = {
  id: 'flag-match',
  appliesTo: h => /flag/i.test(h),
  injectsNonce: false,
  judge: (output, recipe) => recipe.expected ? (has(output, recipe.expected) ? 'reproduced' : 'not_reproduced') : 'inconclusive',
}

/** LFI / 任意文件读：重放读 verifier 选定路径，输出含该秘密内容才算复现。 */
export const lfiOracle: Oracle = {
  id: 'lfi-secret',
  appliesTo: h => /lfi|file.?read|path.?travers|arbitrary.?read|任意文件/i.test(h),
  injectsNonce: false,
  judge: (output, recipe) => recipe.expected ? (has(output, recipe.expected) ? 'reproduced' : 'not_reproduced') : 'inconclusive',
}

/** auth / 内网身份：凭据在全新 session 能登成目标身份——重放输出含目标身份标记才算复现。 */
export const authOracle: Oracle = {
  id: 'auth-identity',
  appliesTo: h => /auth|identity|身份|login|cred|凭据|session|会话|key.?reuse|priv.?esc|privesc|提权/i.test(h),
  injectsNonce: false,
  judge: (output, recipe) => recipe.expected ? (has(output, recipe.expected) ? 'reproduced' : 'not_reproduced') : 'inconclusive',
}

/** pwn：沙箱重放到受控态由 harness 观测——输出含受控态标记才算复现。 */
export const pwnOracle: Oracle = {
  id: 'pwn-state',
  appliesTo: h => /pwn|overflow|ret2|\brop\b|\bbof\b|shellcode|栈溢出|堆溢出/i.test(h),
  injectsNonce: false,
  judge: (output, recipe) => recipe.expected ? (has(output, recipe.expected) ? 'reproduced' : 'not_reproduced') : 'inconclusive',
}

export class OracleRegistry {
  private oracles: Oracle[] = []
  register(...oracles: Oracle[]): this { this.oracles.push(...oracles); return this }
  /** 选 oracle：显式 id 优先，否则按 hypothesis 取第一个适用者；无 ⇒ undefined（纯信息泄露/未知 ⇒ 未决）。 */
  select(hypothesis: string, oracleId?: string): Oracle | undefined {
    if (oracleId) return this.oracles.find(o => o.id === oracleId)
    return this.oracles.find(o => o.appliesTo(hypothesis))
  }
}

export function defaultOracles(): OracleRegistry {
  return new OracleRegistry().register(oobOracle, flagOracle, lfiOracle, authOracle, pwnOracle)
}

const VERDICT_OUTCOME: Record<GateVerdict, ObservationOutcome> = {
  reproduced: 'confirmed', not_reproduced: 'denied-for-identity', inconclusive: 'inconclusive',
}

/**
 * 判决 → verified 观察。与 claim 同 (handle, action, hypothesis)，故在 coverage 投影里落到同一原子并
 * 权威覆盖它；verified:true 是只有本门能置的标记（worker 的 submit_fact schema 已关死，无法伪造）。
 */
export function verdictToObservation(recipe: GateRecipe, verdict: GateVerdict): Observation {
  const condition: ObservationCondition = {
    identity: recipe.identity?.trim() || 'attacker', method: recipe.action, payloadClass: recipe.hypothesis,
    ...(recipe.path ? { path: recipe.path } : {}),
  }
  return { subject: recipe.handle, condition, outcome: VERDICT_OUTCOME[verdict], verified: true }
}

/** 把 verifier 选的 nonce 填进重放命令/参数的 `{{nonce}}` 占位。纯函数。 */
export function fillNonce(spec: OperationTaskSpec, nonce: string): OperationTaskSpec {
  const sub = (v: unknown): unknown => typeof v === 'string' ? v.replaceAll('{{nonce}}', nonce) : v
  const args: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(spec.arguments ?? {})) args[k] = sub(v)
  return { ...spec, arguments: args }
}

/** 重放命令是否真的带了可注入点——oob oracle 没有注入点就无法独立验证。 */
function hasNoncePlaceholder(spec: OperationTaskSpec): boolean {
  return Object.values(spec.arguments ?? {}).some(v => typeof v === 'string' && v.includes('{{nonce}}'))
}

export interface GateRunResult { verdict: GateVerdict; oracle: string | null; factId: string | null; taskId?: string }
export interface GateRunnerOptions { timeoutMs?: number; stepId?: string; creator?: string; nonce?: string }

/**
 * 对一条 claim 配方跑验收：选 oracle → verifier 生成 nonce → 干净沙箱重放（经 operation_tasks）→ 独立
 * oracle 判定 → 落 verified 观察。resourceId 必须是干净落脚点（与 worker 的会话无关），由调用方（调度/
 * benchmark harness，代码侧）给定——这正是"干净沙箱重放"。judge 不过，或无 oracle / 无重放 / 重放未成功，
 * 都只会得到 not_reproduced 或 inconclusive，绝不 positive。
 */
export class GateRunner {
  private ops: TaskChannel
  private store: FactSink
  private registry: OracleRegistry
  constructor(ops: TaskChannel, store: FactSink, registry: OracleRegistry = defaultOracles()) {
    this.ops = ops; this.store = store; this.registry = registry
  }

  async run(project: string, resourceId: string, recipe: GateRecipe, opts: GateRunnerOptions = {}, signal: AbortSignal = new AbortController().signal): Promise<GateRunResult> {
    const oracle = this.registry.select(recipe.hypothesis, recipe.oracle)
    // 无 oracle（纯信息泄露 / 未知 hypothesis）或无重放命令 ⇒ 无法独立判定 ⇒ 未决，不给绿。
    if (!oracle || !recipe.replay) return this.record(project, recipe, 'inconclusive', oracle?.id ?? null, opts)
    // oob 需要注入点；没有就无法独立验证 ⇒ 未决。
    if (oracle.injectsNonce && !hasNoncePlaceholder(recipe.replay)) return this.record(project, recipe, 'inconclusive', oracle.id, opts)

    const nonce = opts.nonce ?? randomBytes(16).toString('hex')
    const spec = oracle.injectsNonce ? fillNonce(recipe.replay, nonce) : recipe.replay
    const task = this.ops.createTask(project, resourceId, spec)
    const done = await this.ops.waitTask(task.id, opts.timeoutMs ?? 120_000, signal)
    // 重放没跑成（超时/传输/取消）⇒ 观察不到 ⇒ 未决，不判否定也不判阳性。
    const verdict: GateVerdict = done.status === 'succeeded' ? oracle.judge(taskOutput(done), recipe, nonce) : 'inconclusive'
    return this.record(project, recipe, verdict, oracle.id, opts, task.id)
  }

  private record(project: string, recipe: GateRecipe, verdict: GateVerdict, oracleId: string | null, opts: GateRunnerOptions, taskId?: string): GateRunResult {
    const label = verdict === 'reproduced' ? '阳性（已复现）' : verdict === 'not_reproduced' ? '否定（未复现）' : '未决'
    const evidence = `验收门 ${oracleId ?? '无 oracle'}：${recipe.hypothesis} @ ${recipe.handle} → ${label}`
    const fact = this.store.addFact(project, evidence, {
      title: `验收门判决 ${label}`,
      stepId: opts.stepId,
      creator: opts.creator ?? 'gate',
      evidence: [{ description: evidence }],
      observation: verdictToObservation(recipe, verdict),
    })
    return { verdict, oracle: oracleId, factId: fact.id, taskId }
  }
}
