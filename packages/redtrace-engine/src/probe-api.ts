import { Type } from 'typebox'
import { body, send } from './http.ts'
import type { Router, RequestContext } from './http.ts'
import type { Operations } from './operations.ts'
import type { Store } from './store.ts'
import { ProbeRunner, defaultRegistry, parseHandle } from './probe.ts'

/**
 * 枚举层的 HTTP 入口（增量 2）。与 operationRoutes 同 base/scope 约定：对一个 handle 触发批量枚举，
 * 走既有 operation_tasks 通道跑命令，解析输出，落为 candidate Fact（coverage 投影里是 已发现未测）。
 * 核心枚举逻辑在 probe.ts，纯函数、可单测；本文件只做请求解析与依赖装配，像 graph-api.ts 包 coverage.ts。
 */
export function probeRoutes(router: Router, ops: Operations, store: Store) {
  const registry = defaultRegistry(), runner = new ProbeRunner(ops, store, registry)
  router.add('POST', '/projects/:project/probe', async (c: RequestContext) => {
    ops.scope(c.params.project)
    const b = await body(c.req, Type.Object({
      resource: Type.String({ minLength: 1 }),
      handle: Type.String({ minLength: 1 }),
      step_id: Type.Optional(Type.String()),
      timeout_ms: Type.Optional(Type.Integer({ minimum: 1000, maximum: 600_000 })),
    }))
    const handle = parseHandle(b.handle)
    const facts = await runner.run(c.params.project, b.resource, b.handle, {
      timeoutMs: b.timeout_ms, stepId: b.step_id,
      creator: c.req.headers['x-redtrace-worker'] ? String(c.req.headers['x-redtrace-worker']) : 'probe',
    }, c.signal)
    send(c.res, { handle: handle.raw, kind: handle.kind, probes: registry.applicableTo(handle).map(p => p.id), factIds: facts.map(f => f.id), count: facts.length }, 202)
  })
}
