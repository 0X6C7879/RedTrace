import type { Store } from './store.ts'
import { HttpError, isScopeId } from './types.ts'
import type { Fact, Step, TaskAssignment } from './types.ts'

/** Per-Graph planning memory; never part of FGS. */
export interface Todo {
  content: string
  status: 'pending' | 'in_progress' | 'completed'
  acceptance?: string
  factIds?: string[]
}

export class CommanderTodos {
  private readonly store: Store
  private readonly projectId: string
  constructor(store: Store, projectId: string) { this.store=store; this.projectId=projectId }

  list(graphId: string): Todo[] {
    const row = this.store.db.prepare('SELECT data FROM commander_todos WHERE project_id=? AND graph_id=?').get(this.projectId, graphId)
    return row ? JSON.parse(String(row.data)) as Todo[] : []
  }

  initialize(graphId: string, content: string) {
    const todos: Todo[] = [{ content, status: 'pending' }]
    this.store.db.prepare('INSERT OR IGNORE INTO commander_todos VALUES (?,?,?)').run(this.projectId, graphId, JSON.stringify(todos))
  }

  replace(graphId: string, items: Todo[], verify?: (fact: Fact) => void) {
    const todos = items.map(({ content, status, acceptance, factIds }) => ({ content, status, acceptance, factIds }))
    for (const item of todos) {
      if (item.status === 'completed' && (!item.acceptance?.trim() || !item.factIds?.length)) throw new HttpError(422, 'Todo "' + item.content.slice(0, 60) + '" is completed without acceptance and evidence-backed factIds; add both or keep it in_progress')
      const scoped = this.store.forGraph(this.projectId, graphId)
      for (const id of item.factIds ?? []) {
        const fact = scoped.node<Fact>(this.projectId, id, 'fact')
        if (isScopeId(id) || !fact.evidence.length) throw new HttpError(422, 'Todo requires actual target evidence, not Scope or a Worker claim')
        if (item.status === 'completed') {
          if (!fact.evidence.some(e => e.artifactId || e.runId && e.toolCallId)) throw new HttpError(422, 'Todo Fact '+id+' must reference retained evidence or a real tool result. Description-only evidence cannot complete a Todo. Keep it pending or publish a linked correction Fact with an existing evidence.path; do not repeat the unchanged completion.')
          verify?.(fact)
        }
      }
    }
    this.store.db.prepare('INSERT INTO commander_todos VALUES (?,?,?) ON CONFLICT(project_id,graph_id) DO UPDATE SET data=excluded.data').run(this.projectId, graphId, JSON.stringify(todos))
  }
}

export const TASK_PLANNING_TOOLS = new Set(['TodoWrite', 'legion_todos', 'legion_goal', 'legion_update_goal', 'legion_spawn', 'legion_step', 'legion_update_step', 'legion_supersede_fact', 'legion_task_stop'])

export function taskTodoPlanner(step: TaskAssignment, store: Store): TaskAssignment | undefined {
  if (!step.graphId) return undefined
  const planner = store.projectGraph(step.projectId,step.graphId).planner
  if (planner) return planner
  const row=store.db.prepare("SELECT data FROM nodes WHERE project_id=? AND graph_id=? AND kind='step' AND role='soldier' AND COALESCE(json_extract(data,'$.deleted'),0)=0 AND status!='cancelled' ORDER BY CASE WHEN status IN ('pending','running','paused') OR EXISTS(SELECT 1 FROM runs WHERE runs.project_id=nodes.project_id AND runs.step_id=nodes.id AND runs.status='unknown') THEN 0 WHEN status='done' THEN 1 ELSE 2 END,rowid LIMIT 1").get(step.projectId,step.graphId)
  return row?JSON.parse(String(row.data)) as Step:undefined
}

export function taskTodoOwner(step: TaskAssignment, store: Store): boolean {
  return taskTodoPlanner(step, store)?.id === step.id
}
