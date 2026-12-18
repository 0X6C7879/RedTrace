import { Type } from 'typebox'
import { body, send } from './http.ts'
import type { Router, RequestContext } from './http.ts'
import type { Operations } from './operations.ts'
import type { Store } from './store.ts'
import { ProbeRunner, defaultRegistry, parseHandle } from './probe.ts'

/**
 * 枚举层的 HTTP 入口：对一个 handle 触发批量枚举，走既有 operation_tasks 通道跑命令，
 * 解析输出并直接写入攻击面结构图（surface_nodes/surface_edges）+ 单条汇总 Fact 锚定。
 */
export function probeRoutes(router: Router, ops: Operations, store: Store) {
  const registry = defaultRegistry(), runner = new ProbeRunner(ops, store, registry)
  router.add('POST', '/projects/:project/probe', async (c: RequestContext) => {
    ops.scope(c.params.project)
    const b = await body(c.req, Type.Object({
      resource: Type.String({ minLength: 1 }),
      handle: Type.String({ minLength: 1 }),
      graph_id: Type.Optional(Type.String()),
      step_id: Type.Optional(Type.String()),
      timeout_ms: Type.Optional(Type.Integer({ minimum: 1000, maximum: 600_000 })),
    }))
    const handle = parseHandle(b.handle)
    const result = await runner.run(c.params.project, b.resource, b.handle, {
      timeoutMs: b.timeout_ms,
      stepId: b.step_id,
      graphId: b.graph_id,
      creator: c.req.headers['x-redtrace-worker'] ? String(c.req.headers['x-redtrace-worker']) : 'probe',
    }, c.signal)
    send(c.res, {
      handle: handle.raw,
      kind: handle.kind,
      probes: registry.applicableTo(handle).map(p => p.id),
      factId: result.factId,
      handles: result.handles,
      edgesCreated: result.edgesCreated,
      count: result.count,
    }, 202)
  })
}
