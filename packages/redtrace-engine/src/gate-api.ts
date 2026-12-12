import { Type } from 'typebox'
import { body, send } from './http.ts'
import type { Router, RequestContext } from './http.ts'
import type { Operations } from './operations.ts'
import type { Store } from './store.ts'
import { GateRunner, defaultOracles } from './gate.ts'
import type { GateRecipe } from './gate.ts'

/**
 * 验收门的 HTTP 入口（增量 3）。与 operationRoutes / probeRoutes 同 base/scope 约定：对一条 worker 的
 * claim 配方触发验收——在 resource（干净沙箱落脚点）里经既有 operation_tasks 通道重放，由独立 oracle 判定，
 * 落成一条 verified Fact（coverage 投影据此置 阳性/否定/未决，且这是唯一能置阳性的入口）。
 *
 * 只收配方，绝不收判决：verdict 由 oracle 从干净重放算出，请求里没有也不接受它。expected 是 verifier/
 * benchmark 侧对照串（已知答案 / 选定秘密 / 目标身份标记），非 worker 声称值——由调度/评测侧填，不是 worker
 * 能左右的。判定逻辑在 gate.ts，纯函数可单测；本文件只做请求解析与装配，像 probe-api.ts 包 probe.ts。
 */
export function gateRoutes(router: Router, ops: Operations, store: Store) {
  const runner = new GateRunner(ops, store, defaultOracles())
  const replaySchema = Type.Object({
    action: Type.String({ minLength: 1 }),
    arguments: Type.Record(Type.String(), Type.Unknown()),
    risk: Type.Optional(Type.String()),
  }, { additionalProperties: false })
  router.add('POST', '/projects/:project/verify', async (c: RequestContext) => {
    ops.scope(c.params.project)
    const b = await body(c.req, Type.Object({
      resource: Type.String({ minLength: 1 }), // 干净沙箱落脚点，与 worker 会话无关
      handle: Type.String({ minLength: 1 }),
      action: Type.String({ minLength: 1 }),
      hypothesis: Type.String({ minLength: 1 }),
      identity: Type.Optional(Type.String()),
      path: Type.Optional(Type.String()),
      replay: Type.Optional(replaySchema), // 重放命令；命令/参数里可含 {{nonce}} 占位
      expected: Type.Optional(Type.String()), // verifier 侧对照串（非 worker 声称值）
      oracle: Type.Optional(Type.String()),
      step_id: Type.Optional(Type.String()),
      timeout_ms: Type.Optional(Type.Integer({ minimum: 1000, maximum: 600_000 })),
    }, { additionalProperties: false }))
    const recipe: GateRecipe = { handle: b.handle, action: b.action, hypothesis: b.hypothesis, identity: b.identity, path: b.path, replay: b.replay, expected: b.expected, oracle: b.oracle }
    const result = await runner.run(c.params.project, b.resource, recipe, {
      timeoutMs: b.timeout_ms, stepId: b.step_id,
      creator: c.req.headers['x-redtrace-worker'] ? String(c.req.headers['x-redtrace-worker']) : 'gate',
    }, c.signal)
    send(c.res, { verdict: result.verdict, oracle: result.oracle, factId: result.factId, taskId: result.taskId }, 202)
  })
}
