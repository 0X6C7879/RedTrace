import { load } from './loader.js'

const { NativeToolRegistry } = await load('vendor/deepseek-harness/packages/core/tool-registry-native/lib/index.js')

export const name = 'redtrace-tool-registry'
export const inject = ['tools']

type Visibility = (scope?: object) => (name: string) => boolean
interface Registry {
  visible: Visibility
  catalog(scope?: object): any[]
}

export function configureToolVisibility(registry: Registry, visible: Visibility): () => void {
  const previous = registry.visible
  registry.visible = visible
  return () => { registry.visible = previous }
}

export function apply(ctx: any): void {
  const registry = new class extends NativeToolRegistry {
    visible: Visibility = () => () => true
    catalog(scope?: object): any[] { return super.getAll(scope) }
    get(name: string, scope?: object): any {
      return this.visible(scope)(name) ? super.get(name, scope) : undefined
    }
    getAll(scope?: object): any[] {
      const visible = this.visible(scope)
      return this.catalog(scope).filter(tool => visible(tool.name))
    }
  }()
  ctx.provide('redtraceToolRegistry', registry)
  ctx.tools.setRoot(registry)
}
