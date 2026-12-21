import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { Store } from '../src/store.ts'

type StepInput = Parameters<Store['addStep']>[1]

/** Seeds a Project and its first Step into <work>/.redtrace/engine.db before a child engine starts; no HTTP route creates Steps. */
export function seedStep(work: string, project: Parameters<Store['createProject']>[0], step: StepInput) {
  mkdirSync(path.join(work, '.redtrace'), { recursive: true })
  const store = new Store(path.join(work, '.redtrace/engine.db'))
  try {
    const projectId = store.createProject(project).project.id
    return { projectId, step: store.forGraph(projectId, store.projectGraphs(projectId)[0].id).addStep(projectId, step) }
  } finally { store.close() }
}
