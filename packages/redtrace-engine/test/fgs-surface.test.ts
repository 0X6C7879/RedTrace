import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

const load = (file: string, context: vm.Context) => vm.runInContext(readFileSync(new URL(`../../../static/${file}`, import.meta.url), 'utf8'), context)
const atom = (key: string, handle: string, state: string, extra: object = {}) => ({ key, handle, action: 'GET', hypothesis: 'sqli', state, goalId: 'g1', factIds: [`f-${key}`], stepIds: [], ...extra })
const surface = (goals: object[], counts: Record<string, number>) => ({ mode: 'benchmark', goals, counts, total: 3, terminal: 1, convergence: 1 / 3 })

type Element = { data: Record<string, any>; position?: { x: number; y: number } }
function app(attackSurface: object) {
  const context = vm.createContext({ window: {}, matchMedia: () => ({ matches: false }) })
  load('fgs-overview.js', context)
  load('fgs-surface.js', context)
  return { ...context.window.redtraceOverview, ...context.window.redtraceSurface, fgs: { attackSurface } } as {
    surfaceHidden: Record<string, boolean>
    surfaceModel(): { elements: Element[]; structure: string; signature: string }
  }
}

const goal = { goalId: 'g1', description: 'Own the OA host', parentId: null, atoms: [atom('a', '/login', 'positive', { claim: 'positive' }), atom('b', '/login', 'negative'), atom('c', '/admin', 'discovered')], counts: { positive: 1, negative: 1, discovered: 1 }, convergence: 1 / 3, terminal: 1, total: 3, activeSteps: 0, claims: 1 }

test('attack surface graph is a root → goal → handle → atom tree with finite deterministic positions', () => {
  const view = app(surface([goal], goal.counts)), model = view.surfaceModel()
  const nodes = model.elements.filter(element => !element.data.source), edges = model.elements.filter(element => element.data.source)
  const count = (kind: string) => nodes.filter(node => node.data.kind === kind).length
  assert.deepEqual([count('root'), count('goal'), count('handle'), count('atom')], [1, 1, 2, 3])
  assert.deepEqual(Array.from(edges, edge => edge.data.kind).sort(), ['branch', 'branch', 'leaf', 'leaf', 'leaf', 'trunk'])
  assert.ok(nodes.every(node => Number.isFinite(node.position!.x) && Number.isFinite(node.position!.y)))
  assert.equal(nodes.find(node => node.data.id === 'root')!.data.label, '33%')
  assert.equal(nodes.find(node => node.data.key === 'a')!.data.claim, 'positive')
  assert.equal(view.surfaceModel().signature, model.signature)
})

test('hiding a verdict removes its atoms and any handle left empty', () => {
  const view = app(surface([goal], goal.counts))
  view.surfaceHidden = { discovered: true }
  const model = view.surfaceModel()
  assert.deepEqual(Array.from(model.elements.filter(element => element.data.kind === 'atom'), node => node.data.state).sort(), ['negative', 'positive'])
  assert.equal(model.elements.filter(element => element.data.kind === 'handle').length, 1)
  view.surfaceHidden = { discovered: true, positive: true, negative: true }
  assert.deepEqual(Array.from(view.surfaceModel().elements, element => element.data.id), ['root'])
})
