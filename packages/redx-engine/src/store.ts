import { RECOVERABLE_MODEL_FAILURES, isPermanentCredentialFailure, recoverableModelFailure, modelRecoveryDelay } from './model-recovery.ts'
import { executorRole, plannerRole, isReportStep, isGraphPlannerRole, LEGACY_ROLE_ALIASES } from '../../redx-dsh/src/roles.ts'
import { TOOL_DOMAINS } from '../../redx-dsh/src/tool-domains.ts'
import { parseExitStatus } from '../../../vendor/deepseek-harness/packages/shell/shell/src/render.ts'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { CommanderTodos } from './legion-todos.ts'
import { mkdirSync } from 'node:fs'
import { lstat, readdir, readFile, readlink } from 'node:fs/promises'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { promisify } from 'node:util'
import { CONTEXT_FACT_SQL, INERT_SCAN_CREATOR, PLANNER_IGNORED_EVENT_SQL, factTitle, nodeContent } from './graph-content.ts'
import { assertSurfaceStatus, normalizeSurfaceHandle, surfacePrefix } from './surface.ts'
import { cacheHitRate } from './token-usage.ts'
import { activeEvidence, DEFAULT_TACTICS, HttpError, integer, now, requiredText, isScopeId } from './types.ts'
import type { Activity, Evidence, Fact, Finding, Goal, Graph, GraphEvent, GraphNode, Input, Json, LegionAssignment, Project, ProjectGraph, Run, Step, Worker, GraphPlanner, TaskAssignment, EngineConfig, Tactics, SurfaceEdge, SurfaceGraph, SurfaceMarkInput, SurfaceNode, SurfaceReadFilter, SurfaceStatus, SurfaceUpsertResult } from './types.ts'
import { auditRole, conversationAuditEvents, HISTORICAL_STANDARD_ROLES } from './audit-projection.ts'

export const ACTIVE_NODE_SQL = "COALESCE(json_extract(data,'$.deleted'),0)=0"
// Anchored at the earliest unacknowledged wake event; later events never push it back.
const PLANNER_WAKE_DEBOUNCE_MS = 500
// Finished Steps without a new Flag or accepted stage Goal before a planning round audits its own premises.
const CHALLENGE_STEPS = 6
export const STATE_EVENT_SQL = "type NOT IN ('run.fingerprint','run.completed','step.completed','task.started','task.completed','surface.updated')"
const execFileAsync = promisify(execFile)
type SourceFingerprint = { commit: Json; dirty: Json; treeHash: Json; skillsHash: Json; profileHash: Json; error?: Json }
type CachedSourceFingerprint = { value: SourceFingerprint; expiresAt: number; watched: Array<[string, string]> }
const SOURCE_FINGERPRINT_TTL_MS = 5_000
async function statStamp(file: string): Promise<string> {
  try { const s = await lstat(file, { bigint: true }); return `${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}` }
  catch { return 'missing' }
}
const toolAliases=new Map<string,[string,string]>([...Object.entries(TOOL_DOMAINS).flatMap(([name,actions])=>Object.entries(actions).map(([action,original])=>[original,[name,action]] as [string,[string,string]])),['http_batch',['http_session','batch']],['http_replay',['http_session','replay']]])
// Native calls retain arguments as JSON text; older callers supply an object.
const auditArguments = (alias: string) => `(CASE WHEN json_valid(json_extract(${alias}.data,'$.arguments')) THEN json_extract(${alias}.data,'$.arguments') END)`
function commandOutcome(content: unknown, background: unknown) {
  if(typeof content!=='string'||background||/\[still running after \d+ms; moved to background job [^\]\n]+\]$/.test(content))return undefined
  return parseExitStatus(content)
}
export interface StepUpdate { description?: string; sourceIds?: string[]; goalId?: string; priority?: number; status?: 'cancelled' | 'pending'; expectedVersion?: number; mode?: 'amend' | 'replace' }

// Graph events carry delivery metadata, never a second copy of graph state.
function graphEventPayload(payload: unknown, observation = false): Record<string, Json> {
  if (!payload || typeof payload !== 'object') return {}
  const values = payload as Record<string, unknown>, result: Record<string, Json> = {}
  for (const key of ['runId', 'targetId', 'reason', 'mode', 'graphId', 'goalId', 'factSeq', 'endedSeq', 'evidenceSeq', 'hintSeq', 'criticalSeq', 'baseRevision', 'retryAfter', 'version', 'planVersion', 'taskKey', 'difficulty', 'messageId', 'type', 'sender', 'receiver', 'cancelReason', 'accepted', ...(observation ? ['projectId', 'stepId', 'commit', 'dirty', 'treeHash', 'skillsHash', 'configHash', 'profileHash', 'reasoningEffort', 'thinkingBudget', 'recordedAt', 'error', 'status', 'failureCode', 'timedOut', 'endedAt', 'observedAt'] : [])]) {
    const value = values[key]
    if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) result[key] = value as Json
  }
  return result
}

export class Store {
  readonly db: DatabaseSync
  readonly changes = new EventEmitter()
  stepLimit: () => number | null = () => null
  tactics: () => Tactics = () => DEFAULT_TACTICS
  runFingerprint?: EngineConfig['runFingerprint']
  readonly projectScope?: string
  readonly graphScope?: string
  forProject(projectId: string): Store {
    this.project(projectId)
    const view = Object.create(this) as Store
    Object.defineProperty(view, 'projectScope', { value: projectId })
    view.transaction = fn => this.transaction(fn)
    return view
  }
  forGraph(projectId: string, graphId: string): Store {
    this.projectGraph(projectId, graphId)
    const view = this.forProject(projectId)
    Object.defineProperty(view, 'graphScope', { value: graphId })
    return view
  }
  private graphFilter() { return this.graphScope ? " AND graph_id='" + this.graphScope.replaceAll("'", "''") + "'" : '' }
  projectGraphs(projectId: string): ProjectGraph[] {
    this.project(projectId)
    return this.stmt('SELECT data FROM project_graphs WHERE project_id=? ORDER BY rowid').all(projectId).map(r => JSON.parse(String(r.data)))
  }
  projectGraph(projectId: string, graphId: string): ProjectGraph {
    this.project(projectId)
    const row = this.stmt('SELECT data FROM project_graphs WHERE project_id=? AND id=?').get(projectId, graphId)
    if (!row) throw new HttpError(404, 'Graph not found in this Project')
    return JSON.parse(String(row.data))
  }
  scopeFact(projectId:string): Fact {
    this.project(projectId)
    return JSON.parse(String(this.stmt("SELECT data FROM nodes WHERE project_id=? AND id='origin'").get(projectId)!.data))
  }
  private rootGoalId(projectId: string) { return this.graphScope ? this.projectGraph(projectId, this.graphScope).goalId : 'goal' }
  private originId(projectId: string) { return this.graphScope ? this.projectGraph(projectId, this.graphScope).originId : 'origin' }
  createGraph(projectId: string, input: {taskKey: string; title: string; origin: string; goal: string}): ProjectGraph {
    return this.transaction(() => {
      if (this.writable(projectId).mode !== 'benchmark') throw new HttpError(409, 'Standard has exactly one main Graph')
      requiredText(input.taskKey, 'taskKey')
      if (this.projectGraphs(projectId).some(g => g.taskKey === input.taskKey)) throw new HttpError(409, 'taskKey already has a Graph')
      const id = 'graph-' + randomUUID(), createdAt = now()
      const graph: ProjectGraph = {id, projectId, type:'benchmark_task', taskKey:input.taskKey, title:requiredText(input.title,'title'), status:'active', originId:'origin-'+id, goalId:'goal-'+id, createdAt, updatedAt:createdAt, revision:0, factSeq:0, evidenceSeq:0, hintSeq:0, endedSeq:0}
      this.db.prepare('INSERT INTO project_graphs VALUES (?,?,?)').run(id, projectId, JSON.stringify(graph))
      this.saveNode({id:graph.originId, graphId:id, projectId, kind:'fact', title:factTitle(input.origin), description:requiredText(input.origin,'origin'), creator:'commander', createdAt, stepId:null, evidence:[]})
      this.saveNode({id:graph.goalId, graphId:id, projectId, kind:'goal', description:requiredText(input.goal,'goal'), creator:'commander', createdAt, parentId:null, status:'open', evidenceIds:[]})
      this.event(projectId,'graph.created',this.node(projectId,graph.originId),{})
      return this.projectGraph(projectId,id)
    })
  }
  private depth = 0
  private pending = new Set<string>()
  private fingerprinting = new Set<string>()
  private fingerprintedRuns = new Set<string>()
  private statements = new Map<string, StatementSync>()
  private sourceFingerprintCache = new Map<string, CachedSourceFingerprint>()
  private sourceFingerprintInflight = new Map<string, Promise<SourceFingerprint>>()
  private pendingSteps = new Set<string>()
  private notifications = new Set<string>()
  private stepNotifications = new Set<string>()
  private notificationScheduled = false
  private pendingAudit: { projectId: string; data: Json }[] = []
  private pendingFacts: Fact[] = []
  private pendingSurface: { projectId: string; graphId: string; handles: string[]; source?: string }[] = []
  stmt(sql: string): StatementSync {
    let statement = this.statements.get(sql)
    if (!statement) {
      statement = this.db.prepare(sql)
      this.statements.set(sql, statement)
    }
    return statement
  }
  private async collectSourceFingerprint(sourceRoot: string): Promise<SourceFingerprint> {
    const existing = this.sourceFingerprintInflight.get(sourceRoot)
    if (existing) return existing
    const cached = this.sourceFingerprintCache.get(sourceRoot)
    if (cached && Date.now() < cached.expiresAt) {
      const stamps = await Promise.all(cached.watched.map(([file]) => statStamp(file)))
      if (stamps.every((stamp, index) => stamp === cached.watched[index][1])) return cached.value
    }
    const promise = (async (): Promise<SourceFingerprint> => {
      const fingerprint: SourceFingerprint = { commit: null, dirty: null, treeHash: null, skillsHash: null, profileHash: null }
      const watchedPaths = new Set<string>()
      try {
        const tree = createHash('sha256'), skills = createHash('sha256')
        const content = async (file: string) => (await lstat(file)).isSymbolicLink() ? Buffer.from(await readlink(file)) : readFile(file)
        let skillFiles: string[]
        if ((await readdir(sourceRoot)).includes('.git')) {
          const gitDir = path.join(sourceRoot, '.git')
          watchedPaths.add(path.join(gitDir, 'HEAD'))
          watchedPaths.add(path.join(gitDir, 'index'))
          watchedPaths.add(path.join(gitDir, 'packed-refs'))
          try {
            const head = (await readFile(path.join(gitDir, 'HEAD'), 'utf8')).trim()
            if (head.startsWith('ref: ')) watchedPaths.add(path.join(gitDir, head.slice(5).trim()))
          } catch {}
          const options = { cwd: sourceRoot, maxBuffer: Infinity, encoding: 'buffer' as const }
          const [commit, diff, untracked, listed] = await Promise.all([
            execFileAsync('git', ['rev-parse', 'HEAD'], options),
            execFileAsync('git', ['diff', 'HEAD', '--binary', '--no-ext-diff', '--no-textconv'], options),
            execFileAsync('git', ['ls-files', '--others', '--exclude-standard', '-z', '--', 'skills/', 'profiles/'], options),
            execFileAsync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', 'skills/'], options),
          ])
          fingerprint.commit = commit.stdout.toString('utf8').trim()
          const files = untracked.stdout.toString('utf8').split('\0').filter(Boolean).sort()
          fingerprint.dirty = diff.stdout.length > 0 || files.length > 0
          tree.update(diff.stdout)
          for (const file of files) { const full = path.join(sourceRoot, file); watchedPaths.add(full); tree.update(await content(full)) }
          const included = new Set(listed.stdout.toString('utf8').split('\0').filter(Boolean))
          const includedDirectories = new Set<string>(), directories = [sourceRoot]
          for (const file of included) for (let directory = path.posix.dirname(file); directory !== '.'; directory = path.posix.dirname(directory)) includedDirectories.add(directory)
          skillFiles = []
          for (const directory of directories) {
            if (directory !== sourceRoot) watchedPaths.add(directory)
            for (const entry of await readdir(directory, { withFileTypes: true })) {
              const file = path.join(directory, entry.name), relative = path.relative(sourceRoot, file).replaceAll('\\', '/')
              if (entry.isDirectory() && includedDirectories.has(relative)) directories.push(file)
              else if ((entry.isFile() || entry.isSymbolicLink()) && included.has(relative)) { skillFiles.push(file); watchedPaths.add(file) }
            }
          }
          watchedPaths.add(path.join(sourceRoot, 'skills'))
          watchedPaths.add(path.join(sourceRoot, 'profiles'))
          watchedPaths.add(path.join(sourceRoot, 'profiles/redx'))
        } else {
          // Hash source files, excluding installed dependencies and generated runtime state.
          const excluded = new Set(['.git', 'node_modules', '.redx', '.redx-secrets', '.codegraph', 'workspaces', 'datas', 'logs', 'output', '__pycache__', '.venv', 'venv'])
          const files: string[] = [], directories = [sourceRoot]
          for (const directory of directories) {
            watchedPaths.add(directory)
            for (const entry of await readdir(directory, { withFileTypes: true })) {
              const file = path.join(directory, entry.name), relative = path.relative(sourceRoot, file).replaceAll('\\', '/')
              if (excluded.has(entry.name) || entry.name.startsWith('.venv-') || entry.name === '.env' || entry.name.startsWith('.env.') || entry.name.endsWith('.tsbuildinfo') || ['redx.yaml', 'redx.local.yaml', 'packages/redx-dsh/lib', 'packages/redx-engine/src/native/target', 'packages/redx-engine/src/native/redx_native.node', 'packages/redx-engine/src/native/build.sha256'].includes(relative) || /^vendor\/deepseek-harness\/.*\/lib$/.test(relative)) continue
              if (entry.isDirectory()) directories.push(file)
              else if (entry.isFile() || entry.isSymbolicLink()) { files.push(file); watchedPaths.add(file) }
            }
          }
          for (const file of files.sort()) tree.update(await content(file))
          skillFiles = files.filter(file => path.relative(sourceRoot, file).replaceAll('\\', '/').startsWith('skills/'))
        }
        fingerprint.treeHash = tree.digest('hex')
        for (const file of skillFiles.sort()) skills.update(await content(file))
        fingerprint.skillsHash = skills.digest('hex')
        const profileFiles = ['node.cordis.yml', 'dsh-packages.json'].map(file => path.join(sourceRoot, 'profiles/redx', file))
        for (const file of profileFiles) watchedPaths.add(file)
        fingerprint.profileHash = createHash('sha256').update(Buffer.concat(await Promise.all(profileFiles.map(file => readFile(file))))).digest('hex')
        const watched = await Promise.all([...watchedPaths].map(async file => [file, await statStamp(file)] as [string, string]))
        this.sourceFingerprintCache.set(sourceRoot, { value: fingerprint, expiresAt: Date.now() + SOURCE_FINGERPRINT_TTL_MS, watched })
        if (this.sourceFingerprintCache.size > 16) this.sourceFingerprintCache.delete(this.sourceFingerprintCache.keys().next().value!)
      } catch (error) {
        fingerprint.error = error instanceof Error ? error.message : String(error)
      }
      return fingerprint
    })().finally(() => { this.sourceFingerprintInflight.delete(sourceRoot) })
    this.sourceFingerprintInflight.set(sourceRoot, promise)
    return promise
  }
  constructor(filename: string) {
    if (filename !== ':memory:') mkdirSync(path.dirname(path.resolve(filename)), { recursive: true })
    this.db = new DatabaseSync(filename, { timeout: 5000 })
    const tables = Number((this.db.prepare("SELECT COUNT(*) AS value FROM sqlite_master WHERE type='table'").get() as { value: number }).value)
    if (tables) {
      const metadata = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='metadata'").get()
      const version = metadata ? this.db.prepare('SELECT value FROM metadata WHERE key=?').get('schema') as { value: string } | undefined : undefined
      if (version?.value !== '2') { this.db.close(); throw new Error(`Unsupported engine schema ${version?.value ?? 'unknown'}; remove the old engine database before starting RedX`) }
    }
    const importCriticalKeys=!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='critical_keys'").get()
    this.db.exec(`PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
      CREATE TABLE IF NOT EXISTS global_chats(id TEXT PRIMARY KEY,data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS metadata(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS nodes(project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        id TEXT NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(project_id,id));
      CREATE INDEX IF NOT EXISTS nodes_project_kind ON nodes(project_id,kind);
      CREATE INDEX IF NOT EXISTS nodes_active ON nodes(project_id,kind) WHERE COALESCE(json_extract(data,'$.deleted'),0)=0;
      CREATE TABLE IF NOT EXISTS commander_todos(project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        graph_id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(project_id,graph_id));
      CREATE TABLE IF NOT EXISTS legion_messages(id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        sender TEXT NOT NULL, receiver TEXT NOT NULL, data TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS legion_tasks(project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,task_key TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(project_id,task_key));
      CREATE TABLE IF NOT EXISTS legion_platform_events(id INTEGER PRIMARY KEY,project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,task_key TEXT NOT NULL,action TEXT NOT NULL,data TEXT NOT NULL,created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS counters(scope TEXT NOT NULL, kind TEXT NOT NULL, value INTEGER NOT NULL, PRIMARY KEY(scope,kind));
      CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, revision INTEGER NOT NULL,
        type TEXT NOT NULL, node_id TEXT, data TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS events_project ON events(project_id,id);
      CREATE INDEX IF NOT EXISTS events_step ON events(project_id,node_id,id);
      CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        step_id TEXT, activity TEXT NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL);
      CREATE UNIQUE INDEX IF NOT EXISTS one_active_step ON runs(project_id,step_id) WHERE status IN ('running','paused');
      CREATE UNIQUE INDEX IF NOT EXISTS one_decider ON runs(project_id) WHERE activity='decide' AND status='running';
      CREATE INDEX IF NOT EXISTS runs_status_project ON runs(status,project_id,step_id);
      CREATE INDEX IF NOT EXISTS runs_project_step ON runs(project_id,step_id);
      CREATE TABLE IF NOT EXISTS run_events(id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE, type TEXT NOT NULL, data TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS audit_runs(id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS audit_runs_project ON audit_runs(project_id);
      CREATE TABLE IF NOT EXISTS audit_events(id INTEGER PRIMARY KEY AUTOINCREMENT, event_uid TEXT UNIQUE,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, run_id TEXT NOT NULL REFERENCES audit_runs(id) ON DELETE CASCADE, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS audit_events_project ON audit_events(project_id,id);
      CREATE TABLE IF NOT EXISTS critical_keys(project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,key TEXT NOT NULL,PRIMARY KEY(project_id,key));
      CREATE TABLE IF NOT EXISTS run_metrics(run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,call_id TEXT NOT NULL,kind TEXT NOT NULL,started INTEGER NOT NULL,ended INTEGER,PRIMARY KEY(run_id,call_id));
      CREATE TABLE IF NOT EXISTS surface_nodes (
        project_id  TEXT    NOT NULL,
        graph_id    TEXT    NOT NULL,
        handle      TEXT    NOT NULL,
        status      TEXT    NOT NULL DEFAULT 'discovered'
                    CHECK (status IN ('discovered', 'in_progress', 'done', 'hit', 'invalid')),
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL,
        PRIMARY KEY (project_id, graph_id, handle),
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS surface_edges (
        project_id  TEXT    NOT NULL,
        graph_id    TEXT    NOT NULL,
        src         TEXT    NOT NULL,
        dst         TEXT    NOT NULL,
        rel         TEXT    NOT NULL,
        created_at  INTEGER NOT NULL,
        PRIMARY KEY (project_id, graph_id, src, dst, rel),
        FOREIGN KEY (project_id, graph_id, src)
          REFERENCES surface_nodes(project_id, graph_id, handle) ON DELETE CASCADE,
        FOREIGN KEY (project_id, graph_id, dst)
          REFERENCES surface_nodes(project_id, graph_id, handle) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_surface_nodes_status
        ON surface_nodes(project_id, graph_id, status);
      CREATE INDEX IF NOT EXISTS idx_surface_edges_dst
        ON surface_edges(project_id, graph_id, dst);
      CREATE TABLE IF NOT EXISTS cold_digests (
        id              TEXT    NOT NULL,
        project_id      TEXT    NOT NULL,
        graph_id        TEXT    NOT NULL,
        member_ids      TEXT    NOT NULL,
        signature       TEXT    NOT NULL,
        summary         TEXT    NOT NULL,
        created_at      INTEGER NOT NULL,
        PRIMARY KEY (project_id, graph_id, id),
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_cold_digests_graph
        ON cold_digests(project_id, graph_id, created_at);
    `)
    if(importCriticalKeys) for(const row of this.db.prepare('SELECT id,data FROM projects').all()){const project=JSON.parse(String(row.data));for(const key of project.criticalSignals ?? [])this.db.prepare('INSERT OR IGNORE INTO critical_keys VALUES (?,?)').run(String(row.id),String(key))}
    this.db.prepare('INSERT OR IGNORE INTO metadata VALUES (?,?)').run('schema', '2')
    // Only disposable duplicate indexes are retired; raw audit and Run events stay intact.
    this.db.exec('DROP TABLE IF EXISTS trace_fts; DROP TABLE IF EXISTS trace_audit_fts; DROP TABLE IF EXISTS trace_cursors; DROP TABLE IF EXISTS jev_evaluations; DROP TABLE IF EXISTS attempt_ledger; DROP TABLE IF EXISTS channel_versions')
    // Counters of deleted projects would otherwise linger forever and are never read again.
    this.db.prepare('DELETE FROM counters WHERE scope NOT IN (SELECT id FROM projects)').run()
    this.migrateProjectGraphs()
    if(!this.db.prepare('PRAGMA table_xinfo(audit_events)').all().some(c=>c.name==='kind'))this.db.exec("ALTER TABLE audit_events ADD COLUMN kind TEXT GENERATED ALWAYS AS (json_extract(data,'$.kind')) VIRTUAL")
    if (this.db.prepare('PRAGMA index_info(audit_events_run)').all().map(column => column.name).join(',') !== 'run_id,id,kind') this.db.exec('DROP INDEX IF EXISTS audit_events_run')
    this.db.exec("CREATE INDEX IF NOT EXISTS audit_events_run ON audit_events(run_id,id,kind); DROP INDEX IF EXISTS audit_events_tool_calls; CREATE INDEX IF NOT EXISTS audit_events_activity ON audit_events(run_id,id) WHERE kind IN ('tool.started','tool.completed','command.completed')")
    if(!this.db.prepare('PRAGMA table_info(global_chats)').all().some(c=>c.name==='project_id'))this.db.exec('ALTER TABLE global_chats ADD COLUMN project_id TEXT REFERENCES projects(id) ON DELETE CASCADE')
    const nodeColumns=this.db.prepare('PRAGMA table_xinfo(nodes)').all()
    for(const [column,field] of [['status','status'],['role','role'],['task_key','taskKey'],['goal_id','goalId']])if(!nodeColumns.some(c=>c.name===column))this.db.exec("ALTER TABLE nodes ADD COLUMN "+column+" TEXT GENERATED ALWAYS AS (json_extract(data,'$."+field+"')) VIRTUAL")
    this.db.exec(`CREATE INDEX IF NOT EXISTS nodes_active_status ON nodes(project_id,kind,status) WHERE ${ACTIVE_NODE_SQL};
      CREATE INDEX IF NOT EXISTS nodes_graph_role_status ON nodes(project_id,graph_id,role,status) WHERE ${ACTIVE_NODE_SQL};
      CREATE INDEX IF NOT EXISTS nodes_active_task ON nodes(project_id,kind,task_key) WHERE ${ACTIVE_NODE_SQL};
      DROP INDEX IF EXISTS events_evidence;
      CREATE INDEX IF NOT EXISTS global_chats_status ON global_chats(json_extract(data,'$.status'));
      CREATE INDEX IF NOT EXISTS events_execution_run ON events(project_id,json_extract(data,'$.runId'),id)
        WHERE type IN ('execute.started','execute.paused','execute.succeeded','execute.failed','execute.unknown','execute.cancelled','planner.started','planner.paused','planner.succeeded','planner.failed','planner.unknown','planner.cancelled');
      CREATE INDEX IF NOT EXISTS events_run_fingerprint ON events(project_id,json_extract(data,'$.runId')) WHERE type='run.fingerprint';`)
    this.migrateFactTitles()
    this.migrateLegacyStepRoles()
    this.migrateTodoAcceptance()
    this.restartSegments()
    this.migrateGraphPlanners()
    this.migrateToolCalls()
    this.migrateCommandOutcomes()
    this.migrateSurfaceTables()
    this.changes.setMaxListeners(0)
  }
  private migrateSurfaceTables() {
    this.db.exec('DROP TABLE IF EXISTS surface_anchors; DROP INDEX IF EXISTS idx_surface_anchors_fact;')
    const row = this.db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='surface_nodes'").get() as { sql?: string } | undefined
    if (!row?.sql || row.sql.includes("'invalid'")) return
    this.db.exec('PRAGMA foreign_keys = OFF')
    try {
      this.transaction(() => {
        this.db.exec(`
          CREATE TABLE surface_nodes_next (
            project_id  TEXT    NOT NULL,
            graph_id    TEXT    NOT NULL,
            handle      TEXT    NOT NULL,
            status      TEXT    NOT NULL DEFAULT 'discovered'
                        CHECK (status IN ('discovered', 'in_progress', 'done', 'hit', 'invalid')),
            created_at  INTEGER NOT NULL,
            updated_at  INTEGER NOT NULL,
            PRIMARY KEY (project_id, graph_id, handle),
            FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
          );
          INSERT INTO surface_nodes_next(project_id,graph_id,handle,status,created_at,updated_at)
          SELECT project_id,graph_id,handle,status,created_at,updated_at FROM surface_nodes;
          DROP TABLE surface_nodes;
          ALTER TABLE surface_nodes_next RENAME TO surface_nodes;
          CREATE INDEX IF NOT EXISTS idx_surface_nodes_status
            ON surface_nodes(project_id, graph_id, status);
        `)
      })
    } finally {
      this.db.exec('PRAGMA foreign_keys = ON')
    }
  }
  private migrateCommandOutcomes() {
    if(this.db.prepare("SELECT 1 FROM metadata WHERE key='tool-command-outcomes' AND value='2'").get())return
    this.transaction(()=>{
      if(!this.db.prepare("SELECT 1 FROM metadata WHERE key='tool-command-outcomes'").get())this.db.exec('ALTER TABLE tool_calls ADD COLUMN command_exit_code INTEGER; ALTER TABLE tool_calls ADD COLUMN command_signal TEXT;')
      this.db.exec(`UPDATE tool_calls AS c SET action=COALESCE((SELECT json_extract(${auditArguments('s')},'$.action') FROM audit_events s WHERE s.id=c.start_id),action)`)
      const update=this.db.prepare('UPDATE tool_calls SET command_exit_code=?,command_signal=? WHERE run_id=? AND call_id=?')
      for(const row of this.db.prepare(`SELECT c.run_id,c.call_id,json_extract(e.data,'$.content') AS content,COALESCE(json_extract(${auditArguments('s')},'$.run_in_background'),json_extract(${auditArguments('e')},'$.run_in_background')) AS background FROM tool_calls c JOIN audit_events e ON e.id=c.end_id LEFT JOIN audit_events s ON s.id=c.start_id WHERE c.name IN ('bash','pwsh') AND c.status='succeeded'`).iterate()) {
        const outcome=commandOutcome(row.content,row.background)
        update.run(outcome&&'exitCode' in outcome?outcome.exitCode:null,outcome&&'signal' in outcome?outcome.signal:null,row.run_id,row.call_id)
      }
      this.db.prepare("INSERT INTO metadata VALUES ('tool-command-outcomes','2') ON CONFLICT(key) DO UPDATE SET value=excluded.value").run()
    })
  }
  private migrateToolCalls() {
    this.db.exec(`CREATE TABLE IF NOT EXISTS tool_calls(run_id TEXT NOT NULL REFERENCES audit_runs(id) ON DELETE CASCADE,call_id TEXT NOT NULL,project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,graph_id TEXT,name TEXT,original_name TEXT,action TEXT,role TEXT,mode TEXT,start_id INTEGER,end_id INTEGER,status TEXT,timestamp TEXT,PRIMARY KEY(run_id,call_id));
      CREATE INDEX IF NOT EXISTS tool_calls_project_name_timestamp ON tool_calls(project_id,name,timestamp);
      CREATE INDEX IF NOT EXISTS tool_calls_name_timestamp ON tool_calls(name,timestamp);`)
    const version = this.db.prepare("SELECT value FROM metadata WHERE key='tool_calls_backfilled'").get()?.value
    if (version === '2') return
    this.transaction(()=>{
      if (!version) this.db.prepare(`WITH aliases AS (
        SELECT key AS original,json_extract(value,'$[0]') AS name,json_extract(value,'$[1]') AS action FROM json_each(?)
      ), roles AS (
        SELECT 1 AS is_standard,key AS task_type,value AS role FROM json_each(?) UNION ALL SELECT 0,'reporter','soldier'
      ), calls AS (
        SELECT run_id,json_extract(data,'$.call_id') AS call_id,MIN(CASE WHEN kind='tool.started' THEN id END) AS start_id,MAX(CASE WHEN kind='tool.completed' THEN id END) AS end_id
        FROM audit_events WHERE kind IN ('tool.started','tool.completed') AND COALESCE(json_extract(data,'$.call_id'),'')<>'' GROUP BY run_id,call_id
      ) INSERT INTO tool_calls(run_id,call_id,project_id,graph_id,name,original_name,action,role,mode,start_id,end_id,status,timestamp)
      SELECT c.run_id,c.call_id,r.project_id,COALESCE(json_extract(r.data,'$.graph_id'),json_extract(s.data,'$.graph_id'),json_extract(e.data,'$.graph_id')),
        COALESCE(a.name,json_extract(s.data,'$.title'),json_extract(e.data,'$.title')),COALESCE(json_extract(s.data,'$.title'),json_extract(e.data,'$.title')),
        COALESCE(json_extract(${auditArguments('s')},'$.action'),a.action),COALESCE(l.role,json_extract(r.data,'$.task_type')),json_extract(p.data,'$.mode'),c.start_id,c.end_id,
        CASE WHEN c.end_id IS NULL THEN 'unfinished' WHEN json_extract(e.data,'$.error') THEN 'failed' ELSE 'succeeded' END,COALESCE(json_extract(s.data,'$.timestamp'),json_extract(e.data,'$.timestamp'))
      FROM calls c LEFT JOIN audit_events s ON s.id=c.start_id LEFT JOIN audit_events e ON e.id=c.end_id JOIN audit_runs r ON r.id=c.run_id JOIN projects p ON p.id=r.project_id
        LEFT JOIN aliases a ON a.original=COALESCE(json_extract(s.data,'$.title'),json_extract(e.data,'$.title'))
        LEFT JOIN roles l ON l.is_standard=(json_extract(p.data,'$.mode') IS 'standard') AND l.task_type=json_extract(r.data,'$.task_type')`).run(JSON.stringify(Object.fromEntries(toolAliases)),JSON.stringify(LEGACY_ROLE_ALIASES))
      // Repair the derived index on upgrade and on a fresh backfill, never the source audit.
      const rename = this.db.prepare(`UPDATE tool_calls AS c SET role=? FROM audit_runs AS r
        WHERE c.mode='standard' AND c.role=? AND c.run_id=r.id
          AND json_extract(r.data,'$.task_type')=c.role AND json_extract(r.data,'$.phase')=?`)
      for (const { previous, phase, current } of HISTORICAL_STANDARD_ROLES) rename.run(current, previous, phase)
      this.db.exec("INSERT INTO metadata VALUES ('tool_calls_backfilled','2') ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    })
  }
  private migrateTodoAcceptance() {
    if(this.db.prepare('SELECT 1 FROM metadata WHERE key=?').get('todo-fact-acceptance'))return
    this.transaction(()=>{
      for(const row of this.db.prepare('SELECT project_id,graph_id,data FROM commander_todos').all()) {
        const todos=JSON.parse(String(row.data)) as import('./legion-todos.ts').Todo[]
        const unproven=todos.filter(t=>t.status==='completed'&&(!t.acceptance?.trim()||!t.factIds?.length))
        if(!unproven.length)continue
        for(const todo of unproven)todo.status='in_progress'
        this.db.prepare('UPDATE commander_todos SET data=? WHERE project_id=? AND graph_id=?').run(JSON.stringify(todos),String(row.project_id),String(row.graph_id))
        this.event(String(row.project_id),'todo.revalidation_required',null,{reason:'Legacy completion lacks acceptance or Fact IDs; preserve stages and revalidate from retained evidence'})
      }
      this.db.prepare('INSERT INTO metadata VALUES (?,?)').run('todo-fact-acceptance','1')
    })
  }
  /** A restart closes every open active segment at the Project's last event and starts a new one. */
  private restartSegments() {
    for (const p of this.projects()) if (p.status === 'active') {
      if (p.segmentStartedAt) p.activeMs = (p.activeMs ?? 0) + Math.max(0, Date.parse(String(this.db.prepare('SELECT MAX(created_at) AS at FROM events WHERE project_id=?').get(p.id)?.at ?? p.segmentStartedAt)) - Date.parse(p.segmentStartedAt))
      p.segmentStartedAt = now(); this.saveProject(p)
    }
  }
  /** Moves a Project between statuses, folding or opening its active segment; callers save it. */
  transition(p: Project, status: Project['status']) {
    if (p.status === 'active' && status !== 'active') { p.activeMs = (p.activeMs ?? 0) + Math.max(0, Date.now() - Date.parse(p.segmentStartedAt!)); delete p.segmentStartedAt }
    else if (p.status !== 'active' && status === 'active') p.segmentStartedAt = now()
    p.status = status
  }
  private migrateLegacyStepRoles() {
    this.transaction(()=>{
      for(const row of this.db.prepare("SELECT n.data FROM nodes n JOIN projects p ON p.id=n.project_id WHERE n.kind='step' AND (n.role='reporter' OR json_extract(p.data,'$.mode')='standard' AND (n.role IN ('general','soldier','leader','operator') OR n.role IS NULL))").all()) {
        const step=JSON.parse(String(row.data)) as Step
        if(step.role==='reporter') { step.reportFindingId=step.sourceIds[0]; if(this.project(step.projectId).mode==='benchmark'&&step.status==='pending'&&!step.attempts&&step.creator==='report_finding')step.status='cancelled' }
        step.role=executorRole(this.project(step.projectId).mode)
        this.saveNode(step)
        this.event(step.projectId,'legion.role_migrated',step,{reason:'Legacy step role migrated to project executor, native history preserved'})
      }
    })
  }
  private migrateFactTitles() {
    if (this.db.prepare('SELECT 1 FROM metadata WHERE key=?').get('fact-titles')) return
    this.transaction(() => {
      for (const row of this.db.prepare("SELECT project_id,id,data FROM nodes WHERE kind='fact' AND json_extract(data,'$.title') IS NULL").all()) {
        const fact = JSON.parse(String(row.data))
        this.db.prepare("UPDATE nodes SET data=json_set(data,'$.title',?) WHERE project_id=? AND id=?").run(factTitle(fact.description), String(row.project_id), String(row.id))
      }
      this.db.prepare('INSERT INTO metadata VALUES (?,?)').run('fact-titles', '1')
    })
  }
  private migrateProjectGraphs() {
    this.transaction(() => {
      this.db.exec("CREATE TABLE IF NOT EXISTS project_graphs(id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, data TEXT NOT NULL); CREATE UNIQUE INDEX IF NOT EXISTS graphs_task ON project_graphs(project_id,json_extract(data,'$.taskKey'))")
      for (const table of ['nodes','events','runs']) {
        if (!this.db.prepare('PRAGMA table_info('+table+')').all().some(c => c.name === 'graph_id')) this.db.exec('ALTER TABLE '+table+' ADD COLUMN graph_id TEXT REFERENCES project_graphs(id)')
        this.db.exec('CREATE INDEX IF NOT EXISTS '+table+'_graph ON '+table+'(project_id,graph_id)')
      }
      this.db.exec('CREATE TABLE IF NOT EXISTS legion_messages(id TEXT PRIMARY KEY,project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,sender TEXT NOT NULL,receiver TEXT NOT NULL,data TEXT NOT NULL,created_at TEXT NOT NULL)')
      this.db.exec('CREATE TABLE IF NOT EXISTS project_campaigns(project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE, data TEXT NOT NULL)')
      if (this.db.prepare('SELECT 1 FROM metadata WHERE key=?').get('project-graphs')) return
      const legacyCampaign = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='campaign'").get() ? this.db.prepare('SELECT data FROM campaign WHERE id=1').get() : undefined
      if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='campaign'").get()) this.db.exec('ALTER TABLE campaign RENAME TO campaign_archive')
      const projects=this.projects()
      for(const project of projects){
        const saved=projects.length===1&&legacyCampaign ? JSON.parse(String(legacyCampaign.data)) : {sessionId:'command-'+randomUUID(),status:'idle',hasSession:false,state:'',cursors:{}}
        saved.projectId=project.id; saved.cursors=Object.fromEntries(Object.entries(saved.cursors??{}).filter(([id])=>id===project.id))
        this.db.prepare('INSERT INTO project_campaigns VALUES (?,?)').run(project.id,JSON.stringify(saved))
      }
      for (const project of this.projects()) {
        const id = 'main-' + project.id, createdAt = project.createdAt
        const graph: ProjectGraph = {id, projectId:project.id, type:'main', taskKey:null, title:project.title, status:project.status==='completed'?'completed':'active', originId:'origin', goalId:'goal', createdAt, updatedAt:now(), revision:project.revision, factSeq:project.factSeq, evidenceSeq:project.evidenceSeq??project.factSeq, hintSeq:project.hintSeq??0, endedSeq:project.endedSeq}
        this.db.prepare('INSERT INTO project_graphs VALUES (?,?,?)').run(id,project.id,JSON.stringify(graph))
        project.mode='standard'; this.saveProject(project)
        for (const table of ['nodes','runs']) this.db.prepare('UPDATE '+table+" SET graph_id=?,data=json_set(data,'$.graphId',?) WHERE project_id=?").run(id,id,project.id)
        this.db.prepare('UPDATE events SET graph_id=? WHERE project_id=?').run(id,project.id)
      }
      if(this.db.prepare('PRAGMA foreign_key_check').all().length)throw new Error('Graph migration foreign key validation failed')
      this.db.prepare('INSERT INTO metadata VALUES (?,?)').run('project-graphs','1')
      this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS graphs_main ON project_graphs(project_id) WHERE json_extract(data,'$.type')='main'")
    })
  }
  close() { this.notifications.clear(); this.stepNotifications.clear(); this.statements.clear(); this.fingerprintedRuns.clear(); this.sourceFingerprintCache.clear(); this.sourceFingerprintInflight.clear(); this.changes.removeAllListeners(); this.db.close() }
  transaction<T>(fn: () => T): T {
    if (this.depth) return fn()
    this.db.exec('BEGIN IMMEDIATE')
    this.depth++
    let result: T
    try {
      result = fn()
      if (result instanceof Promise) throw new Error('SQLite transactions must be synchronous')
      this.db.exec('COMMIT')
    } catch (error) { this.db.exec('ROLLBACK'); this.pending.clear(); this.pendingSteps.clear(); this.pendingAudit = []; this.pendingFacts.length = 0; this.pendingSurface.length = 0; this.fingerprintedRuns.clear(); throw error }
    finally { this.depth-- }
    for (const id of this.pending) this.notifications.add(id)
    for (const key of this.pendingSteps) this.stepNotifications.add(key)
    this.pending.clear(); this.pendingSteps.clear()
    // Coalesce committed changes in the same turn; rollbacks never publish Step notices.
    if (!this.notificationScheduled && (this.notifications.size || this.stepNotifications.size)) {
      this.notificationScheduled = true
      queueMicrotask(() => {
        const projects = [...this.notifications], steps = [...this.stepNotifications]
        this.notifications.clear(); this.stepNotifications.clear(); this.notificationScheduled = false
        for (const id of projects) this.changes.emit('change', id)
        for (const key of steps) this.changes.emit(key)
      })
    }
    const audit = this.pendingAudit; this.pendingAudit = []
    for (const entry of audit) queueMicrotask(() => this.changes.emit('audit', entry.projectId, entry.data))
    const facts = this.pendingFacts.splice(0)
    for (const fact of facts) queueMicrotask(() => this.changes.emit('fact.added', fact))
    const surfaces = this.pendingSurface.splice(0)
    for (const entry of surfaces) queueMicrotask(() => this.changes.emit('surface.updated', entry))
    return result!
  }
  private next(scope: string, kind: string, prefix: string) {
    const row = this.stmt(`INSERT INTO counters VALUES (?,?,1) ON CONFLICT(scope,kind)
      DO UPDATE SET value=value+1 RETURNING value`).get(scope, kind) as { value: number }
    return prefix + String(row.value).padStart(3, '0')
  }
  // Project ids stay dense: the smallest unused number is picked, so deleting a project
  // releases its number for reuse instead of advancing a global counter.
  private nextProjectId(): string {
    const used = new Set((this.db.prepare('SELECT id FROM projects').all() as { id: string }[])
      .map(row => row.id.startsWith('proj_') ? Number.parseInt(row.id.slice(5), 10) : Number.NaN)
      .filter(Number.isSafeInteger))
    let n = 1
    while (used.has(n)) n++
    return `proj_${String(n).padStart(3, '0')}`
  }
  project(id: string): Project {
    if (this.projectScope && id !== this.projectScope) throw new HttpError(403, 'Cannot access another Project')
    const row = this.stmt('SELECT data FROM projects WHERE id=?').get(id) as { data: string } | undefined
    if (!row) throw new HttpError(404, 'Project not found')
    const project = JSON.parse(row.data) as Project
    project.evidenceSeq ??= project.factSeq
    project.acknowledgedEvidenceSeq ??= project.acknowledgedFactSeq
    project.hintSeq ??= Number(this.stmt("SELECT COUNT(*) AS value FROM events WHERE project_id=? AND type IN ('hint.added','hint.deleted')").get(id)?.value ?? 0)
    project.acknowledgedHintSeq ??= 0
    return project
  }
  projects(projectId?: string): Project[] {
    if (this.projectScope && projectId && this.projectScope !== projectId) return []
    const id = this.projectScope || projectId
    return (this.db.prepare('SELECT data FROM projects' + (id ? ' WHERE id=?' : '') + ' ORDER BY id')
      .all(...(id ? [id] : [])) as { data: string }[]).map(r => JSON.parse(r.data))
  }
  setBenchmarkHosts(id: string, challenge: string, hosts?: string[]) {
    return this.transaction(() => {
      const project = this.writable(id)
      project.benchmarkHosts = { ...project.benchmarkHosts }
      if (hosts) project.benchmarkHosts[challenge] = hosts
      else delete project.benchmarkHosts[challenge]
      this.saveProject(project)
    })
  }
  private saveProject(p: Project) { this.stmt('UPDATE projects SET data=? WHERE id=?').run(JSON.stringify(p), p.id) }
  node<T extends GraphNode = GraphNode>(projectId: string, id: string, kind?: T['kind']): T {
    this.project(projectId)
    if (id === 'origin') id = this.originId(projectId)
    if (id === 'goal') id = this.rootGoalId(projectId)
    const row = this.stmt('SELECT data FROM nodes WHERE project_id=? AND id=?').get(projectId, id) as { data: string } | undefined
    if (!row) throw new HttpError(404, 'Node not found')
    const value = { version: 1, ...JSON.parse(row.data) } as T
    if (this.graphScope && value.graphId !== this.graphScope) throw new HttpError(404, 'Node belongs to another Graph')
    if (kind && value.kind !== kind) throw new HttpError(404, `${kind} not found`)
    return value
  }
  /** Goal ids on the lineage path of goalId (ancestors up to root + goalId and every descendant), excluding sibling branches, for path-scoped reads. */
  goalPath(projectId: string, goalId: string): string[] {
    const goals = this.nodes<Goal>(projectId, ['goal'])
    const byId = new Map(goals.map(g => [g.id, g]))
    const path = new Set([goalId])
    let parentId = byId.get(goalId)?.parentId ?? null
    while (parentId && !path.has(parentId)) {
      path.add(parentId)
      parentId = byId.get(parentId)?.parentId ?? null
    }
    const subtree = new Set([goalId])
    for (const parent of subtree) for (const child of goals) if (child.parentId === parent) subtree.add(child.id)
    for (const id of subtree) path.add(id)
    return [...path]
  }
  /** SQL + params restricting goal/step/fact/finding rows to the Goal ids of a `goalPath`: steps by goalId, facts/findings by their producing step's goal (producer-less project-level nodes stay visible). Other kinds are untouched. */
  private goalScopeClause(projectId: string, scope?: string[]): { sql: string; params: string[] } {
    if (!scope) return { sql: '', params: [] }
    const inList = scope.map(() => '?').join(',')
    return { sql: ` AND (kind NOT IN ('goal','step','fact','finding') OR (kind='goal' AND id IN (${inList})) OR (kind='step' AND goal_id IN (${inList})) OR (kind IN ('fact','finding') AND (json_extract(data,'$.stepId') IS NULL OR json_extract(data,'$.stepId') IN (SELECT id FROM nodes WHERE project_id=? AND kind='step' AND goal_id IN (${inList})))))`, params: [...scope, ...scope, projectId, ...scope] }
  }
  nodes<T extends GraphNode = GraphNode>(projectId: string, kinds: T['kind'][], page?: { offset?: number; limit?: number; context?: boolean; order?: 'oldest'|'newest'; statuses?: string[]; goalScope?: string[]; excludeInert?: boolean }): T[] {
    this.project(projectId)
    if (!kinds.length) return []
    const placeholders = kinds.map(() => '?').join(',')
    const offset = integer(page?.offset ?? 0, 'node offset'), limit = page?.limit === undefined ? undefined : integer(page.limit, 'node limit', 1)
    const scope = this.goalScopeClause(projectId, page?.goalScope)
    const sql = `SELECT data FROM nodes WHERE project_id=? AND kind IN (${placeholders}) AND ${ACTIVE_NODE_SQL}${this.graphFilter()}${page?.context ? ' AND '+CONTEXT_FACT_SQL : ''}${page?.statuses?.length ? " AND status IN ("+page.statuses.map(()=>'?').join(',')+")" : ''}${page?.excludeInert ? ` AND COALESCE(json_extract(data,'$.creator'),'')!='${INERT_SCAN_CREATOR}'` : ''}${scope.sql} ORDER BY rowid ${page?.order==='newest'?'DESC':'ASC'}${limit === undefined ? '' : ' LIMIT ? OFFSET ?'}`
    const params = [projectId, ...kinds, ...(page?.context ? [projectId, projectId] : []),...(page?.statuses??[]), ...scope.params]
    return (this.db.prepare(sql).all(...(limit === undefined ? params : [...params, limit, offset])) as { data: string }[])
      .map(row => ({ version: 1, ...JSON.parse(row.data) }))
  }
  nodeCount(projectId: string, kind: GraphNode['kind'], context = false, statuses: string[] = [], goalScope?: string[]): number {
    this.project(projectId)
    const scope = this.goalScopeClause(projectId, goalScope)
    return Number((this.db.prepare(`SELECT COUNT(*) AS value FROM nodes WHERE project_id=? AND kind=? AND ${ACTIVE_NODE_SQL}${this.graphFilter()}${context ? ' AND '+CONTEXT_FACT_SQL : ''}${statuses.length ? " AND status IN ("+statuses.map(()=>'?').join(',')+")" : ''}${scope.sql}`).get(projectId, kind, ...(context ? [projectId, projectId] : []),...statuses, ...scope.params) as { value: number }).value)
  }
  private nodeWithArchivedProducer(projectId: string, id: string): GraphNode {
    try { return this.node(projectId, id) }
    catch (error) {
      if (!(error instanceof HttpError) || error.status !== 404) throw error
      const graphs = this.graphScope ? [this.projectGraph(projectId, this.graphScope)] : this.projectGraphs(projectId)
      for (const graph of graphs) {
        const archived = graph.planner?.legacyAssignments?.find(step => step.id === id)
        if (archived) return archived
      }
      throw error
    }
  }
  readNode(projectId: string, id: string, detail: 'summary' | 'doc' = 'summary'): ReturnType<typeof nodeContent> & {facts?:ReturnType<typeof nodeContent>[]} {
    const node = this.nodeWithArchivedProducer(projectId, id)
    return { ...nodeContent(node, detail), ...(node.kind === 'finding' ? { facts: node.factIds.map(id => nodeContent(this.node<Fact>(projectId, id, 'fact'), detail)) } : {}) }
  }
  saveNode(node: GraphNode, cancelReason: string | null = null) {
    if (node.kind === 'fact') node.title ??= factTitle(node.description)
    if(this.graphScope){
      const resolve=(id:string)=>id==='origin'?this.originId(node.projectId):id==='goal'?this.rootGoalId(node.projectId):id
      if(node.kind==='step'){node.goalId=resolve(node.goalId);node.sourceIds=node.sourceIds.map(resolve)}
      if(node.kind==='goal'&&node.parentId)node.parentId=resolve(node.parentId)
    }
    const prior = this.stmt('SELECT data FROM nodes WHERE project_id=? AND id=?').get(node.projectId, node.id)
    const previous = prior ? JSON.parse(String(prior.data)) as GraphNode : undefined
    const refs = node.kind === 'step' ? [node.goalId, ...node.sourceIds, ...node.factIds] : node.kind === 'goal' ? [...(node.parentId ? [node.parentId] : []), ...node.evidenceIds] : node.kind === 'finding' ? node.factIds : node.kind !== 'fact' && node.stepId ? [node.stepId] : []
    const producerIds = node.kind === 'fact' || node.kind === 'finding' ? new Set([...(node.producerStepIds ?? []), ...(node.stepId ? [node.stepId] : [])]) : []
    const referenced = [...refs.map(id => this.node(node.projectId, id)), ...[...producerIds].map(id => this.nodeWithArchivedProducer(node.projectId, id))]
    const main = this.projectGraphs(node.projectId).find(g => g.type === 'main')
    node.graphId ??= this.graphScope ?? referenced.find(n => n.graphId)?.graphId ?? main?.id ?? null
    if (previous && previous.graphId !== node.graphId || this.graphScope && node.graphId !== this.graphScope) throw new HttpError(422,'Cannot move a node between Graphs')
    for (const ref of referenced) if (ref.graphId !== node.graphId && ref.id !== 'origin') throw new HttpError(422,'Cross-Graph dependency')
    if (!node.graphId && node.id !== 'origin') throw new HttpError(422,'graphId is required')
    if (node.graphId) this.projectGraph(node.projectId,node.graphId)
    if(node.kind==='fact'||node.kind==='finding')for(const evidence of [...(node.kind==='fact'?node.evidence:[]),...(node.kind==='fact'&&node.doc?[node.doc]:[]),...(node.kind==='finding'&&node.report?[node.report]:[])]){
      if(evidence.runId){const producer=this.stmt('SELECT project_id,graph_id FROM runs WHERE id=?').get(evidence.runId);if(producer&&(producer.project_id!==node.projectId||producer.graph_id!==node.graphId))throw new HttpError(422,'Cross-Graph evidence producer')}
      if(evidence.artifactId&&this.stmt("SELECT 1 FROM sqlite_master WHERE name='project_artifact_graphs'").get()){
        const known=this.stmt('SELECT 1 FROM project_artifact_graphs WHERE project_id=? AND artifact_id=?').get(node.projectId,evidence.artifactId)
        if(known&&!this.stmt('SELECT 1 FROM project_artifact_graphs WHERE project_id=? AND graph_id=? AND artifact_id=?').get(node.projectId,node.graphId??null,evidence.artifactId))throw new HttpError(422,'Cross-Graph artifact reference')
      }
    }
    node.version = prior ? (previous!.version ?? 1) + 1 : 1
    this.stmt('INSERT INTO nodes(project_id,id,kind,data,graph_id) VALUES (?,?,?,?,?) ON CONFLICT(project_id,id) DO UPDATE SET data=excluded.data')
      .run(node.projectId, node.id, node.kind, JSON.stringify(node), node.graphId ?? null)
    if (node.kind === 'step' && previous?.kind === 'step' && previous.status !== node.status && (['done','cancelled'].includes(node.status) || node.status === 'blocked' && node.endedAt !== null)) {
      const run = this.latestRun(node.projectId,node.id)
      this.event(node.projectId,'step.completed',node,{stepId:node.id,runId:run?.id??null,status:node.status,failureCode:run?.failureCode??null,cancelReason:cancelReason??run?.cancelReason??null,timedOut:run?.timedOut??run?.failureCode==='TIMEOUT',endedAt:node.endedAt??now()})
    }
  }
  graph(id: string): Graph {
    const project = this.project(id)
    const all: GraphNode[] = (this.db.prepare(`SELECT data FROM nodes WHERE project_id=? AND ${ACTIVE_NODE_SQL}${this.graphFilter()} ORDER BY rowid`).all(id) as { data: string }[]).map(r => JSON.parse(r.data))
    return { project, ...(this.graphScope ? {graph:this.projectGraph(id,this.graphScope)} : {}), facts: all.filter((n): n is Fact => n.kind === 'fact'), goals: all.filter((n): n is Goal => n.kind === 'goal'),
      steps: all.filter((n): n is Step => n.kind === 'step'), findings: all.filter((n): n is Finding => n.kind === 'finding'),
      hints: all.filter((n): n is Input => n.kind === 'hint' && !n.deleted), observations: all.filter((n): n is Input => n.kind === 'observation' && !n.deleted) }
  }
  event(id: string, type: string, node: GraphNode | null, payload: unknown) {
    // Non-planning observations and surface board updates do not advance planningRevision or wake Scheduler/Planner.
    if (['run.fingerprint','run.completed','step.completed','task.started','task.completed','surface.updated'].includes(type)) {
      const data=graphEventPayload(payload,true),graphId=node?.graphId??data.graphId??this.graphScope??null
      const revision=typeof graphId==='string'?this.projectGraph(id,graphId).revision:this.project(id).revision
      this.stmt('INSERT INTO events(project_id,revision,type,node_id,data,created_at,graph_id) VALUES (?,?,?,?,?,?,?)').run(id,revision,type,node?.id??null,JSON.stringify(data),now(),graphId as string|null)
      return
    }
    const planning = ['project.created', 'fact.added', 'execute.succeeded', 'execute.failed', 'project.active', 'project.reopened'].includes(type)
    const p = this.project(id); p.revision++; if (planning) p.planningRevision++
    if (type === 'fact.added') p.factSeq++
    if (type === 'fact.added' || type === 'finding.added') p.evidenceSeq = (p.evidenceSeq ?? 0) + 1
    if (type === 'hint.added' || type === 'hint.deleted') p.hintSeq = (p.hintSeq ?? 0) + 1
    if ((type === 'execute.succeeded' || type === 'execute.failed') && node?.kind === 'step' && node.status !== 'cancelled') p.endedSeq++
    this.saveProject(p)
    const graphId = node?.graphId ?? this.graphScope ?? null
    let eventRevision=p.revision, eventEvidenceSeq=p.evidenceSeq, eventHintSeq=p.hintSeq??0
    if (graphId) {
      const graph = this.projectGraph(id,graphId); graph.revision++; graph.updatedAt=now()
      if(type==='fact.added') graph.factSeq++
      if(type==='fact.added'||type==='finding.added') graph.evidenceSeq++
      if(type==='hint.added'||type==='hint.deleted') graph.hintSeq++
      if(type==='execute.succeeded'||type==='execute.failed') graph.endedSeq++
      eventRevision=graph.revision;eventEvidenceSeq=graph.evidenceSeq;eventHintSeq=graph.hintSeq
      this.stmt('UPDATE project_graphs SET data=? WHERE id=?').run(JSON.stringify(graph),graphId)
    }
    this.stmt('INSERT INTO events(project_id,revision,type,node_id,data,created_at,graph_id) VALUES (?,?,?,?,?,?,?)')
      .run(id, eventRevision, type, node?.id ?? null, JSON.stringify(graphEventPayload(node ? { ...graphEventPayload(payload), evidenceSeq: eventEvidenceSeq, hintSeq: eventHintSeq, version: node.version, ...('planVersion' in node ? { planVersion: node.planVersion } : {}) } : payload)), now(), graphId)
    this.pending.add(id)
    if (node?.kind === 'step') this.pendingSteps.add(`step:${id}:${node.id}`)
  }
  events(projectId: string, after = 0, limit = 500, stepId?: string, excludeObservations = false): GraphEvent[] {
    this.project(projectId)
    const stateFilter=excludeObservations?' AND '+STATE_EVENT_SQL:''
    const rows = stepId === undefined
      ? this.db.prepare('SELECT * FROM events WHERE project_id=? AND id>?'+this.graphFilter()+stateFilter+' ORDER BY id LIMIT ?').all(projectId, after, limit)
      : this.db.prepare('SELECT * FROM events WHERE project_id=? AND node_id=? AND id>?'+this.graphFilter()+stateFilter+' ORDER BY id LIMIT ?').all(projectId, stepId, after, limit)
    return rows.map((row) => ({
      id: Number(row.id), projectId, graphId: row.graph_id as string | null, revision: Number(row.revision), type: String(row.type), nodeId: row.node_id as string | null,
      payload: JSON.parse(String(row.data)), createdAt: String(row.created_at),
    }))
  }
  private writable(id: string) {
    const p = this.project(id)
    if (!['active', 'stopped'].includes(p.status)) throw new HttpError(409, 'Project is not writable')
    return p
  }
  private hintWritable(id: string) { const p = this.project(id); if (p.status === 'deleting') throw new HttpError(403, 'Project is deleting'); return p }
  private active(id: string) { const p = this.writable(id); if (p.status !== 'active') throw new HttpError(409, 'Project is stopped'); return p }
  private factIds(id: string, values: unknown, allowEmpty = true): string[] {
    if (!Array.isArray(values) || (!allowEmpty && !values.length)) throw new HttpError(422, 'Fact references must be an array')
    const ids = values.map(v => requiredText(v, 'fact id'))
    if (new Set(ids).size !== ids.length) throw new HttpError(422, 'Duplicate fact references')
    if (ids.some(isScopeId)) throw new HttpError(422, 'Scope is not a supporting Fact')
    for (const fid of ids) if (!activeEvidence(this.node<Fact>(id, fid, 'fact'))) throw new HttpError(404, 'Fact not found')
    return ids
  }
  private evidenceIds(id: string, values: unknown, allowScope = false): string[] {
    if (!Array.isArray(values) || !values.length) throw new HttpError(422, 'Evidence references must be a non-empty array')
    const ids = values.map(v => requiredText(v, 'evidence id'))
    if (new Set(ids).size !== ids.length) throw new HttpError(422, 'Duplicate evidence references')
    for (const ref of ids) {
      const node = this.node(id, ref)
      if ((node.kind !== 'fact' && node.kind !== 'finding') || !activeEvidence(node) || (!allowScope && isScopeId(ref))) throw new HttpError(422, 'Expected a confirmed Fact or Finding in this project')
    }
    return ids
  }
  createProject(input: { title: string; origin: string; goal: string; mode?: Project['mode']; bootstrap?: boolean; hints?: {content: string; creator: string}[] }): Graph {
    return this.transaction(() => {
      const title = requiredText(input.title, 'title'), origin = requiredText(input.origin, 'origin'), goal = requiredText(input.goal, 'goal')
      const id = this.nextProjectId(), createdAt = now()
      if (input.mode !== undefined && !['standard','benchmark'].includes(input.mode)) throw new HttpError(422,'Invalid Project mode')
      const p: Project = { id, title, objective:goal, mode:input.mode ?? 'standard', status: 'active', bootstrap: input.bootstrap ?? false, createdAt, activeMs: 0, segmentStartedAt: createdAt, revision: 0, planningRevision: 0, decidedRevision: 0, retryAfter: 0,
        factSeq: 0, endedSeq: 0, acknowledgedFactSeq: 0, acknowledgedEndedSeq: 0, evidenceSeq: 0, acknowledgedEvidenceSeq: 0, hintSeq: 0, acknowledgedHintSeq: 0, initialPlanningPending: true, planningRetryPending: false }
      this.db.prepare('INSERT INTO projects VALUES (?,?)').run(id, JSON.stringify(p))
      this.db.prepare('INSERT INTO project_campaigns VALUES (?,?)').run(id,JSON.stringify({projectId:id,sessionId:'command-'+randomUUID(),status:'idle',hasSession:false,state:'',cursors:{}}))
      if (p.mode==='standard') {
        const graph: ProjectGraph = {id:'main-'+id, projectId:id, type:'main', taskKey:null, title, status:'active', originId:'origin', goalId:'goal', createdAt, updatedAt:createdAt, revision:0, factSeq:0, evidenceSeq:0, hintSeq:0, endedSeq:0}
        this.db.prepare('INSERT INTO project_graphs VALUES (?,?,?)').run(graph.id,id,JSON.stringify(graph))
      }
      this.saveNode({ id: 'origin', projectId: id, kind: 'fact', title: factTitle(origin), description: origin, creator: 'human', createdAt, stepId: null, evidence: [] })
      if(p.mode==='standard') { this.saveNode({ id: 'goal', projectId: id, kind: 'goal', description: goal, creator: 'human', createdAt, parentId: null, status: 'open', evidenceIds: [] })
        this.addPlanner(id, 'main-'+id, { description: goal, sourceIds: ['origin'] }) }
      this.event(id, 'project.created', null, {})
      for (const hint of input.hints ?? []) this.commanderInput(id,hint.content,hint.creator,p.mode==='standard'?'main-'+id:undefined)
      return this.graph(id)
    })
  }
  rename(id: string, title: string) { return this.transaction(() => { const p = this.writable(id); p.title = requiredText(title, 'title'); this.saveProject(p); this.event(id, 'project.renamed', null, p); return this.project(id) }) }
  setStatus(id: string, status: 'active' | 'stopped') {
    return this.transaction(() => {
      if (!['active', 'stopped'].includes(status)) throw new HttpError(422, 'Invalid project status')
      const p = this.writable(id); if (p.status === status) return p
      this.transition(p, status); this.saveProject(p); this.event(id, `project.${status}`, null, p); return this.project(id)
    })
  }
  markDeleting(id: string) { return this.transaction(() => { const p = this.project(id); p.status = 'deleting'; this.saveProject(p); this.event(id, 'project.deleting', null, p); return p }) }
  commanderInput(projectId:string,content:string,creator:string,graphId?:string,attachments:Json[]=[]) {
    return this.transaction(()=>{
      this.hintWritable(projectId)
      graphId ??= this.project(projectId).mode==='standard'?this.projectGraphs(projectId)[0].id:undefined
      const hint=graphId?this.forGraph(projectId,graphId).addInput(projectId,'hint',content,creator):null
      const message={id:'msg-'+randomUUID(),projectId,graphId:graphId??null,sender:creator,receiver:'commander',type:'MESSAGE',attachments,content:JSON.stringify({source:'user',creator,graphId:graphId??null,hintId:hint?.id??null,content:requiredText(content,'content')}),status:'pending',createdAt:now()}
      this.event(projectId,'legion.instruction',null,{messageId:message.id})
      const eventId=Number(this.db.prepare('SELECT MAX(id) AS id FROM events WHERE project_id=?').get(projectId)!.id)
      this.db.prepare('INSERT INTO legion_messages VALUES (?,?,?,?,?,?)').run(message.id,projectId,message.sender,message.receiver,JSON.stringify({...message,eventId}),message.createdAt)
      queueMicrotask(()=>this.changes.emit('legion-message',projectId,'commander'))
      return { ...hint, message }
    })
  }
  addInput(id: string, kind: 'hint' | 'observation', content: string, creator = 'human', stepId: string | null = null): Input {
    return this.transaction(() => {
      this.hintWritable(id); if (stepId) this.node<Step>(id, stepId, 'step')
      const node: Input = { id: this.next(id, kind, kind === 'hint' ? 'h' : 'o'), projectId: id, kind, content: requiredText(content, 'content'), creator: requiredText(creator, 'creator'), stepId, deleted: false, createdAt: now() }
      this.saveNode(node); this.event(id, `${kind}.added`, node, node); return node
    })
  }
  addGoal(id: string, description: string, parentId = 'goal', creator = 'decide'): Goal {
    return this.transaction(() => {
      this.writable(id); const parent = this.node<Goal>(id, parentId, 'goal'); if (parent.status !== 'open') throw new HttpError(409, 'Parent goal is closed')
      const node: Goal = { id: this.next(id, 'goal', 'g'), projectId: id, kind: 'goal', description: requiredText(description, 'description'), parentId:parent.id, creator, status: 'open', evidenceIds: [], createdAt: now() }
      this.saveNode(node); this.event(id, 'goal.added', node, node); return node
    })
  }
  updateGoal(id: string, goalId: string, input: { description?: string; status?: Goal['status']; evidenceIds?: string[]; expectedVersion?: number; mode?: 'amend' | 'replace' }): Goal {
    return this.transaction(() => {
      this.writable(id); const goal = this.node<Goal>(id, goalId, 'goal'), previousStatus=goal.status
      if (input.mode !== undefined && !['amend', 'replace'].includes(input.mode)) throw new HttpError(422, 'Invalid revision mode')
      this.checkVersion(goal, input.expectedVersion)
      const descriptionChanged = input.description !== undefined && input.description.trim() !== goal.description
      if (descriptionChanged && !goal.parentId) throw new HttpError(409, 'Root goal description is immutable')
      if (descriptionChanged) {
        const goals = this.nodes<Goal>(id, ['goal']), descendants = new Set([goal.id])
        for (const parent of descendants) for (const child of goals) if (child.parentId === parent) descendants.add(child.id)
        for (const step of this.nodes<Step>(id, ['step']).filter(s => descendants.has(s.goalId) && !['done', 'cancelled'].includes(s.status))) {
          if (step.attempts && (!input.mode || input.expectedVersion === undefined)) throw new HttpError(409, 'Claimed Subgoal edits require mode and expectedVersion')
          if (input.mode === 'replace' && step.attempts) this.updateStep(id, step.id, { description: step.description, expectedVersion: step.version, mode: 'replace' })
          else { step.planVersion = (step.planVersion ?? 1) + 1; this.saveNode(step); this.event(id, 'step.revised', step, { goalId, mode: input.mode ?? 'amend' }) }
        }
      }
      if (input.description !== undefined) goal.description = requiredText(input.description, 'description')
      if (input.status !== undefined) {
        if (!['open', 'achieved', 'cancelled'].includes(input.status)) throw new HttpError(422, 'Invalid goal status')
        if (goal.id === 'goal' && input.status === 'cancelled') throw new HttpError(409, 'Root goal cannot be deleted')
        if (input.status === 'open') {
          // addGoal only checks the direct parent; reopening must keep the whole ancestor chain open,
          // otherwise an open subgoal under a closed parent becomes an unfinishable orphan branch.
          let ancestorId = goal.parentId
          while (ancestorId) {
            const ancestor = this.node<Goal>(id, ancestorId, 'goal')
            if (ancestor.status !== 'open') throw new HttpError(409, 'Parent goal is closed')
            ancestorId = ancestor.parentId
          }
        }
        goal.status = input.status
      }
      if (input.evidenceIds !== undefined) {
        if (!Array.isArray(input.evidenceIds)) throw new HttpError(422, 'Evidence references must be an array')
        goal.evidenceIds = input.evidenceIds.length ? this.evidenceIds(id, input.evidenceIds) : []
      }
      if (goal.status === 'achieved') {
        if (!goal.evidenceIds.length) throw new HttpError(422, 'Goal completion requires evidence')
        goal.evidenceIds = this.evidenceIds(id, goal.evidenceIds)
      }
      this.saveNode(goal); this.event(id, 'goal.updated', goal, goal)
      if(this.project(id).mode==='benchmark'){const task=this.projectGraphs(id).find(g=>g.goalId===goal.id);if(task){
        const completed=previousStatus!==goal.status&&goal.status!=='open'
        if(goal.status==='cancelled'&&task.planner&&!['done','cancelled'].includes(task.planner.status))task.planner.status='cancelled'
        task.status=goal.status==='achieved'?'completed':'active';this.db.prepare('UPDATE project_graphs SET data=? WHERE project_id=? AND id=?').run(JSON.stringify(task),id,task.id)
        if(goal.status==='cancelled'&&task.taskKey){
          const row=this.db.prepare('SELECT data FROM legion_tasks WHERE project_id=? AND task_key=?').get(id,task.taskKey)
          const data=row?JSON.parse(String(row.data)):{}
          const hasInstance=this.holdsInstance(id,task)
          delete data.park;delete data.startPending;delete data.startFailures;delete data.startError;delete data.startRetryAt
          if(hasInstance)data.releasePending=true
          if(row||hasInstance)this.db.prepare('INSERT INTO legion_tasks VALUES (?,?,?) ON CONFLICT(project_id,task_key) DO UPDATE SET data=excluded.data').run(id,task.taskKey,JSON.stringify(data))
        }
        if(completed)this.event(id,'task.completed',null,{projectId:id,graphId:task.id,taskKey:task.taskKey,accepted:null,observedAt:now()})
      }}
      if (goal.status !== 'open') {
        // Closing a goal closes its open descendants: a cancelled parent is abandoned, and an
        // achieved parent makes its remaining subgoals moot. This keeps the invariant that an
        // open goal always has an open ancestor chain, so claim and dispatch only need to
        // check the directly attached goal.
        const descendants = new Set([goal.id]), graph = this.graph(id)
        for (const parentId of descendants) for (const child of graph.goals.filter(g => g.parentId === parentId)) {
          descendants.add(child.id)
          if (child.status === 'open') { child.status = 'cancelled'; this.saveNode(child); this.event(id, 'goal.updated', child, child) }
        }
        for (const step of graph.steps.filter(s => !isReportStep(s) && descendants.has(s.goalId) && !['done', 'cancelled'].includes(s.status))) this.updateStep(id, step.id, { status: 'cancelled' }, goal.status==='achieved'?'goal_achieved':'goal_cancelled')
      }
      if (goal.id === 'goal' && goal.status === 'achieved') {
        const p = this.project(id); this.transition(p, 'completed'); this.saveProject(p); this.event(id, 'project.completed', goal, goal)
      }
      return goal
    })
  }
  planningCapacity(id: string, maxSteps: number | null = this.stepLimit(), graphId = this.graphScope) {
    const project=this.project(id)
    graphId??=project.mode==='standard'?this.projectGraphs(id)[0]?.id:undefined
    const activeSteps = Number(this.db.prepare("SELECT COUNT(DISTINCT step_id) AS n FROM runs WHERE project_id=? AND (? IS NULL OR graph_id=?) AND activity='execute' AND status IN ('running','paused','unknown')").get(id, graphId ?? null, graphId ?? null)!.n)
    return { maxSteps, activeSteps, graphId:graphId??null, remainingSteps: maxSteps === null || !graphId ? null : Math.max(0, maxSteps - activeSteps) }
  }
  acknowledgementBoundary(runId: string) {
    const run = this.run(runId)
    return { throughEvidenceSeq: run.deliveredEvidenceSeq ?? run.planningEvidenceSeq ?? 0, throughHintSeq: run.deliveredHintSeq ?? run.planningHintSeq ?? 0 }
  }
  addStep(id: string, input: { description: string; sourceIds: string[]; goalId?: string; creator?: string; priority?: number; bootstrap?: boolean; dependsOn?: string[] } & Pick<LegionAssignment, 'role' | 'taskKey' | 'coverage' | 'surfaceHandles' | 'reportFindingId' | 'plannerId'>): Step {
    return this.transaction(() => {
      if (isReportStep(input)) this.project(id); else this.writable(id)
      const goal = this.node<Goal>(id, input.goalId ?? this.rootGoalId(id), 'goal')
      const graphId = goal.graphId ?? undefined, goalId = goal.id
      if (!isReportStep(input) && goal.status !== 'open') throw new HttpError(409, 'Goal is closed')
      const mode = this.project(id).mode
      if (input.role === 'scout') throw new HttpError(422, `Invalid ${mode} role`)
      if (input.role !== undefined && input.role !== executorRole(mode)) throw new HttpError(422, `Invalid ${mode} role`)
      if (input.role !== undefined || input.taskKey !== undefined) requiredText(input.taskKey, 'taskKey')
      const dependencies = [...new Set(input.dependsOn ?? [])].map(ref => {
        const dependency = this.node<Step>(id, ref, 'step')
        if(dependency.graphId !== graphId) throw new HttpError(422, 'Cross-Graph Step prerequisite')
        if(dependency.deleted) throw new HttpError(422, 'Step prerequisite is deleted')
        return dependency.id
      })
      const surfaceHandles = input.surfaceHandles?.length ? [...new Set(input.surfaceHandles.map(normalizeSurfaceHandle))] : undefined
      const step: Step = { ...(dependencies.length ? {dependsOn:dependencies} : {}), id: this.next(id, 'step', 'i'), projectId: id, kind: 'step', description: requiredText(input.description, 'description'),
        sourceIds: this.evidenceIds(id, input.sourceIds.map(ref => ref==='origin'?this.originId(id):ref), true), goalId, creator: input.creator ?? (mode==='standard'?'planner':'commander'), priority: integer(input.priority ?? 0, 'priority', -2147483648),
        status: 'pending', factIds: [], worker: null, attempts: 0,
        endedAt: null, failure: null, createdAt: now(), bootstrap: input.bootstrap ?? false, planVersion: 1,
        ...(input.coverage ? { coverage: input.coverage } : {}), ...(surfaceHandles ? { surfaceHandles } : {}), ...(input.reportFindingId ? { reportFindingId: input.reportFindingId } : {}), ...(input.plannerId?{plannerId:input.plannerId}:{}), role: input.role ?? executorRole(mode), taskKey: input.taskKey ?? goalId }
      this.saveNode(step)
      this.event(id, 'step.added', step, step); return step
    })
  }
  private checkVersion(node: GraphNode, expected?: number) {
    if (expected !== undefined && integer(expected, 'expectedVersion', 1) !== (node.version ?? 1)) throw new HttpError(409, 'Node version conflict', { current: node })
  }
  updateStep(id: string, stepId: string, input: StepUpdate, cancelReason = 'step_cancelled'): Step {
    return this.transaction(() => {
      this.writable(id); const step = this.node<Step>(id, stepId, 'step')
      this.checkVersion(step, input.expectedVersion)
      if (step.status === 'done' || step.deleted) throw new HttpError(409, 'Step is already completed or deleted')
      const definition = input.description !== undefined || input.sourceIds !== undefined || input.goalId !== undefined
      if (input.mode !== undefined && !['amend', 'replace'].includes(input.mode)) throw new HttpError(422, 'Invalid revision mode')
      if (definition && step.attempts && (!input.mode || input.expectedVersion === undefined)) throw new HttpError(409, 'Claimed Step edits require mode and expectedVersion')
      if (definition && step.status === 'cancelled') throw new HttpError(409, 'Cancelled Step definition is immutable')
      const next = { ...step }
      if (input.description !== undefined) next.description = requiredText(input.description, 'description')
      if (input.sourceIds !== undefined) next.sourceIds = this.evidenceIds(id, input.sourceIds, true)
      if (input.goalId !== undefined) {
        if (this.node<Goal>(id, input.goalId, 'goal').status !== 'open') throw new HttpError(409, 'Goal is closed')
        next.goalId = input.goalId
      }
      if (step.attempts && input.mode === 'amend' && next.goalId !== step.goalId) throw new HttpError(409, 'Goal changes require replace')
      if (input.priority !== undefined) next.priority = integer(input.priority, 'priority', -2147483648)
      if (definition && step.attempts && input.mode === 'replace') {
        if (step.bootstrap) throw new HttpError(409, 'Bootstrap cannot be replaced by a planning edit')
        if (input.status !== undefined) throw new HttpError(422, 'Replacement cannot include status')
        const replacement = this.addStep(id, { description: next.description, sourceIds: next.sourceIds, goalId: next.goalId, priority: next.priority, creator: step.creator, dependsOn:step.dependsOn, plannerId:step.plannerId, role:step.role, taskKey:step.taskKey, coverage:step.coverage, surfaceHandles:step.surfaceHandles })
        replacement.replaces = step.id; replacement.replacementPending = true; replacement.status = 'blocked'
        step.status = 'cancelled'; step.replacedBy = replacement.id; step.endedAt = now()
        this.saveNode(step,'step_replaced'); this.event(id, 'step.updated', step, step)
        this.saveNode(replacement); this.event(id, 'step.replacement', replacement, replacement)
        const prior = this.latestRun(id, step.id)
        if (prior?.status === 'paused') {
          prior.status = prior.pendingTools.length ? 'unknown' : 'cancelled'
          prior.cancelReason='step_replaced'; prior.endedAt = now(); this.saveRun(prior)
          this.event(id, `execute.${prior.status}`, step, { runId: prior.id, reason: 'Paused Step replaced', cancelReason: 'step_replaced' })
        }
        if (!prior || !['running', 'paused', 'unknown'].includes(prior.status)) this.releaseReplacement(step)
        return this.node<Step>(id, replacement.id, 'step')
      }
      if (input.status !== undefined) {
        if (!['cancelled', 'pending'].includes(input.status)) throw new HttpError(422, 'Invalid Step transition')
        if (input.status === 'pending' && (!['blocked', 'cancelled'].includes(step.status) || step.replacementPending)) throw new HttpError(409, 'Step cannot be retried before stop confirmation')
        if (input.status === 'pending') {
          this.evidenceIds(id, next.sourceIds, true)
          if (this.unprovenDependencies(step).length) throw new HttpError(409, 'Step prerequisite has no remaining valid Fact; queue a new Step')
        }
        if (input.status === 'pending' && this.latestRun(id, step.id)?.status === 'unknown') throw new HttpError(409, 'Unconfirmed results must be resolved before retry')
        next.status = input.status; next.endedAt = input.status === 'cancelled' ? now() : null
      }
      if (JSON.stringify(next) === JSON.stringify(step)) return step
      if (definition) next.planVersion = (step.planVersion ?? 1) + 1
      if(input.status==='cancelled'){const prior=this.latestRun(id,step.id);if(prior?.status==='paused'){prior.status=prior.pendingTools.length?'unknown':'cancelled';prior.cancelReason=cancelReason;prior.endedAt=now();this.saveRun(prior);this.event(id,`execute.${prior.status}`,next,{runId:prior.id,cancelReason})}}
      this.saveNode(next,input.status==='cancelled'?cancelReason:null); this.event(id, definition ? 'step.revised' : 'step.updated', next, next)
      if (input.status === 'cancelled') this.settleStepSurfaces(next, 'discovered')
      return next
    })
  }
  private releaseReplacement(step: Step) {
    if (!step.replacedBy) return
    const replacement = this.node<Step>(step.projectId, step.replacedBy, 'step')
    if (!replacement.replacementPending || replacement.status === 'cancelled') return
    replacement.replacementPending = false; replacement.status = 'pending'
    this.saveNode(replacement); this.event(step.projectId, 'step.updated', replacement, replacement)
  }
  resolveUnknown(runId: string, resolution: string) {
    return this.transaction(() => {
      const run = this.run(runId); this.writable(run.projectId)
      if (run.status !== 'unknown') throw new HttpError(409, 'Run is not unknown')
      requiredText(resolution, 'resolution')
      run.status = 'cancelled'; run.cancelReason='unknown_resolved'; run.pendingTools = []; run.error = resolution; this.saveRun(run)
      this.event(run.projectId, 'execute.resolved', null, { runId, resolution })
      if(run.activity==='plan'){
        const planner=this.assignment(run) as GraphPlanner
        if(planner.status==='blocked'&&this.node<Goal>(run.projectId,planner.goalId,'goal').status==='open'){
          planner.status='pending';this.savePlanner(planner);this.forGraph(run.projectId,run.graphId!).event(run.projectId,'hint.added',null,{reason:resolution})
        }
      }
      if (run.stepId) {
        const step=this.node<Step>(run.projectId,run.stepId,'step')
        if(step.status==='blocked'&&this.latestRun(run.projectId,step.id)?.id===run.id){step.status='cancelled';this.saveNode(step,'unknown_resolved');this.event(run.projectId,'step.cancelled',step,{runId,resolution})}
        this.releaseReplacement(step)
      }
      return run
    })
  }
  syncStep(runId: string, planVersion: number) {
    return this.transaction(() => {
      const run = this.run(runId)
      if (run.status !== 'running' || !run.stepId || run.activity !== 'execute') throw new HttpError(409, 'Execute is not running')
      const step = this.node<Step>(run.projectId, run.stepId, 'step')
      if (step.status !== 'running') throw new HttpError(409, 'Step has stopped')
      if (integer(planVersion, 'planVersion', 1) !== (step.planVersion ?? 1)) throw new HttpError(409, 'Plan version conflict', { current: step })
      const goals: Goal[] = []; let goalId: string | null = step.goalId
      while (goalId) { const goal: Goal = this.node(run.projectId, goalId, 'goal'); if (goal.status !== 'open') throw new HttpError(409, 'Step goal is closed'); goals.push(goal); goalId = goal.parentId }
      run.boundStepVersion = step.planVersion ?? 1; this.saveRun(run)
      return { step, goals, dependencies: step.sourceIds.map(id => this.node(run.projectId, id)) }
    })
  }
  acknowledgeEvidence(runId: string, through: number) {
    this.transaction(() => {
      const run = this.run(runId)
      if (run.status !== 'running' || run.activity !== 'decide') throw new HttpError(409, 'Decide is not running')
      const value = integer(through, 'throughEvidenceSeq')
      if (value < (run.planningEvidenceSeq ?? 0) || value > (run.deliveredEvidenceSeq ?? run.planningEvidenceSeq ?? 0)) throw new HttpError(422, 'Acknowledgement must be within the delivered evidence boundary', { acknowledgementBoundary: this.acknowledgementBoundary(runId), minimum: run.planningEvidenceSeq ?? 0 })
      run.processedEvidenceSeq = value; this.saveRun(run)
    })
  }
  acknowledgeHint(runId: string, through: number) {
    this.transaction(() => {
      const run = this.run(runId)
      if (run.status !== 'running' || run.activity !== 'decide') throw new HttpError(409, 'Decide is not running')
      const value = integer(through, 'throughHintSeq')
      if (value < Math.max(run.planningHintSeq ?? 0, run.processedHintSeq ?? 0) || value > (run.deliveredHintSeq ?? run.planningHintSeq ?? 0)) throw new HttpError(422, 'Acknowledgement must be within the delivered Hint boundary', { acknowledgementBoundary: this.acknowledgementBoundary(runId), minimum: Math.max(run.planningHintSeq ?? 0, run.processedHintSeq ?? 0) })
      run.processedHintSeq = value; this.saveRun(run)
    })
  }
  graphDelta(projectId: string, after = 0, limit = 100, runId?: string, goalScope?: string[]) {
    const delivered = this.events(projectId, integer(after, 'after'), Math.min(100, integer(limit, 'limit', 1)),undefined,true).map(event => ({ ...event, payload: graphEventPayload(event.payload) }))
    // Events outside the Goal path are dropped but still advance the cursor.
    const cursor = delivered.at(-1)?.id ?? after, touched = [...new Set(delivered.map(e => e.nodeId).filter((id): id is string => id !== null))], scope = this.goalScopeClause(projectId, goalScope)
    const hidden = new Set(scope.sql && touched.length ? this.db.prepare(`SELECT id FROM nodes WHERE project_id=? AND id IN (${touched.map(() => '?').join(',')}) AND id NOT IN (SELECT id FROM nodes WHERE project_id=?${scope.sql})`).all(projectId, ...touched, projectId, ...scope.params).map(row => String(row.id)) : [])
    const events = delivered.filter(e => e.nodeId === null || !hidden.has(e.nodeId)), changed = touched.filter(id => !hidden.has(id))
    const evidenceSeq = delivered.reduce((seq, e) => Math.max(seq, Number((e.payload as Record<string, Json>)?.evidenceSeq) || 0), 0)
    const hintSeq = delivered.reduce((seq, e) => Math.max(seq, Number((e.payload as Record<string, Json>)?.hintSeq) || 0), 0)
    if (runId) this.transaction(() => {
      const run = this.run(runId)
      if (run.projectId !== projectId || run.status !== 'running') throw new HttpError(409, 'Delta reader has stopped')
      if (after <= (run.deliveredGraphCursor ?? 0)) { run.deliveredEvidenceSeq = Math.max(run.deliveredEvidenceSeq ?? 0, evidenceSeq); run.deliveredHintSeq = Math.max(run.deliveredHintSeq ?? 0, hintSeq); run.deliveredGraphCursor = Math.max(run.deliveredGraphCursor ?? 0, cursor); this.saveRun(run) }
    })
    const current = changed.length ? this.db.prepare(`SELECT id,data FROM nodes WHERE project_id=? AND id IN (${changed.map(() => '?').join(',')}) AND ${ACTIVE_NODE_SQL} AND ${CONTEXT_FACT_SQL}`).all(projectId, ...changed, projectId, projectId) : []
    const byId = new Map(current.map(row => [String(row.id), nodeContent({ version: 1, ...JSON.parse(String(row.data)) } as GraphNode)]))
    const nodes = changed.flatMap(id => byId.has(id) ? [byId.get(id)!] : [])
    const hasMore = !!this.db.prepare('SELECT 1 FROM events WHERE project_id=? AND id>?'+this.graphFilter()+' AND '+STATE_EVENT_SQL+' LIMIT 1').get(projectId, cursor)
    return { events, nodes, cursor, hasMore, evidenceSeq, hintSeq }
  }
  private resolveSurfaceGraphId(projectId: string, graphId?: string): string {
    const resolved = graphId ?? this.graphScope ?? (this.project(projectId).mode === 'standard' ? this.projectGraphs(projectId)[0]?.id : undefined)
    if (!resolved) throw new HttpError(422, 'graphId is required for surface operations in benchmark mode')
    if (this.graphScope && resolved !== this.graphScope) throw new HttpError(422, 'Cross-Graph surface access')
    this.projectGraph(projectId, resolved)
    return resolved
  }
  upsertSurface(projectId: string, input: SurfaceMarkInput, options?: { graphId?: string; source?: string }): SurfaceUpsertResult {
    return this.transaction(() => {
      this.writable(projectId)
      const graphId = this.resolveSurfaceGraphId(projectId, options?.graphId)
      const ts = Date.now()
      const items = input.items ?? []
      const edges = input.edges ?? []
      const touched = new Set<string>()
      const created: string[] = []
      let edgesCreated = 0

      const checkExists = this.stmt('SELECT 1 FROM surface_nodes WHERE project_id=? AND graph_id=? AND handle=?')
      const insertDefault = this.stmt("INSERT OR IGNORE INTO surface_nodes(project_id,graph_id,handle,status,created_at,updated_at) VALUES (?,?,?,'discovered',?,?)")
      const upsertWithStatus = this.stmt('INSERT INTO surface_nodes(project_id,graph_id,handle,status,created_at,updated_at) VALUES (?,?,?,?,?,?) ON CONFLICT(project_id,graph_id,handle) DO UPDATE SET status=excluded.status, updated_at=excluded.updated_at')
      const upsertKeepStatus = this.stmt("INSERT INTO surface_nodes(project_id,graph_id,handle,status,created_at,updated_at) VALUES (?,?,?,'discovered',?,?) ON CONFLICT(project_id,graph_id,handle) DO UPDATE SET updated_at=excluded.updated_at")
      const insertEdge = this.stmt('INSERT OR IGNORE INTO surface_edges(project_id,graph_id,src,dst,rel,created_at) VALUES (?,?,?,?,?,?)')

      for (const item of items) {
        const handle = normalizeSurfaceHandle(item.handle)
        const existed = !!checkExists.get(projectId, graphId, handle)
        if (item.status !== undefined) {
          const status = assertSurfaceStatus(item.status)
          upsertWithStatus.run(projectId, graphId, handle, status, ts, ts)
        } else {
          upsertKeepStatus.run(projectId, graphId, handle, ts, ts)
        }
        if (!existed) created.push(handle)
        touched.add(handle)
      }

      for (const edge of edges) {
        const src = normalizeSurfaceHandle(edge.src)
        const dst = normalizeSurfaceHandle(edge.dst)
        const rel = requiredText(edge.rel, 'rel')
        if (insertDefault.run(projectId, graphId, src, ts, ts).changes) created.push(src)
        if (insertDefault.run(projectId, graphId, dst, ts, ts).changes) created.push(dst)
        touched.add(src)
        touched.add(dst)
        if (insertEdge.run(projectId, graphId, src, dst, rel, ts).changes) edgesCreated++
      }

      if (touched.size || edgesCreated) {
        this.event(projectId, 'surface.updated', null, { graphId })
        this.pendingSurface.push({ projectId, graphId, handles: [...touched], source: options?.source })
      }
      return { graphId, handles: [...touched], createdHandles: created, edgesCreated }
    })
  }
  readSurface(projectId: string, filter?: SurfaceReadFilter, graphId?: string): SurfaceGraph {
    this.project(projectId)
    const resolvedGraphId = this.resolveSurfaceGraphId(projectId, graphId)
    const statuses = filter?.status?.length ? filter.status.map(s => assertSurfaceStatus(s)) : null
    const rawPrefix = filter?.prefix?.trim().toLowerCase() || ''

    const where: string[] = ['project_id=?', 'graph_id=?']
    const params: (string | number)[] = [projectId, resolvedGraphId]
    if (statuses) {
      where.push(`status IN (${statuses.map(() => '?').join(',')})`)
      params.push(...statuses)
    }
    const rows = this.db.prepare(`SELECT handle,status,created_at,updated_at FROM surface_nodes WHERE ${where.join(' AND ')} ORDER BY created_at ASC, handle ASC`).all(...params) as Array<{ handle: string; status: SurfaceStatus; created_at: number; updated_at: number }>

    const filteredRows = rawPrefix
      ? rows.filter(r => rawPrefix.includes(':') ? r.handle.toLowerCase().startsWith(rawPrefix) : surfacePrefix(r.handle) === rawPrefix)
      : rows

    const nodes: SurfaceNode[] = filteredRows.map(row => ({
      handle: row.handle,
      status: row.status,
      prefix: surfacePrefix(row.handle),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    }))
    const handleSet = new Set(nodes.map(n => n.handle))
    const edgeRows = this.stmt('SELECT src,dst,rel,created_at FROM surface_edges WHERE project_id=? AND graph_id=? ORDER BY created_at ASC, src ASC, dst ASC, rel ASC').all(projectId, resolvedGraphId) as Array<{ src: string; dst: string; rel: string; created_at: number }>
    const edges: SurfaceEdge[] = []
    for (const row of edgeRows) {
      if ((statuses || rawPrefix) && (!handleSet.has(row.src) || !handleSet.has(row.dst))) continue
      edges.push({ src: row.src, dst: row.dst, rel: row.rel, createdAt: Number(row.created_at) })
    }
    return { nodes, edges }
  }
  private markStepSurfacesInProgress(step: Step) {
    if (!step.surfaceHandles?.length || !step.graphId) return
    const graphId = step.graphId
    const readStatus = this.stmt('SELECT status FROM surface_nodes WHERE project_id=? AND graph_id=? AND handle=?')
    const toMark: Array<{ handle: string; status: SurfaceStatus }> = []
    for (const raw of step.surfaceHandles) {
      const handle = normalizeSurfaceHandle(raw)
      const row = readStatus.get(step.projectId, graphId, handle) as { status: SurfaceStatus } | undefined
      if (!row || row.status === 'discovered') toMark.push({ handle, status: 'in_progress' })
    }
    if (toMark.length) this.forGraph(step.projectId, graphId).upsertSurface(step.projectId, { items: toMark }, { graphId, source: `step:${step.id}` })
  }
  private settleStepSurfaces(step: Step, settledStatus: 'done' | 'discovered') {
    if (!step.surfaceHandles?.length || !step.graphId) return
    // A Run still has to settle after its Project was completed or marked deleting; the surface is read-only by then.
    if (!['active', 'stopped'].includes(this.project(step.projectId).status)) return
    const graphId = step.graphId
    const scoped = this.forGraph(step.projectId, graphId)
    const activePeers = scoped.nodes<Step>(step.projectId, ['step'], { statuses: ['pending', 'running', 'paused'] })
      .filter(peer => peer.id !== step.id && peer.surfaceHandles?.length)
    const claimedByPeer = new Set(activePeers.flatMap(peer => (peer.surfaceHandles ?? []).map(normalizeSurfaceHandle)))
    const readStatus = this.stmt('SELECT status FROM surface_nodes WHERE project_id=? AND graph_id=? AND handle=?')
    const toSettle: Array<{ handle: string; status: SurfaceStatus }> = []
    for (const raw of step.surfaceHandles) {
      const handle = normalizeSurfaceHandle(raw)
      if (settledStatus === 'discovered' && claimedByPeer.has(handle)) continue
      const row = readStatus.get(step.projectId, graphId, handle) as { status: SurfaceStatus } | undefined
      if (row?.status === 'in_progress') toSettle.push({ handle, status: settledStatus })
    }
    if (toSettle.length) scoped.upsertSurface(step.projectId, { items: toSettle }, { graphId, source: `step:${step.id}` })
  }
  addFact(id: string, description: string, options: { title?: string; doc?: Evidence; runId?: string; stepId?: string; creator?: string; evidence?: Evidence[] } = {}): Fact {
    return this.transaction(() => {
      this.active(id)
      description = requiredText(description, 'description')
      let step: Step | undefined
      if (options.runId) {
        const run = this.run(options.runId)
        if (run.projectId !== id || run.activity !== 'execute' || run.status !== 'running') throw new HttpError(409, 'Run cannot submit facts')
        if (options.stepId && options.stepId !== run.stepId) throw new HttpError(409, 'Step does not belong to run')
        step = this.node<Step>(id, run.stepId!, 'step')
        if (step.status !== 'running') throw new HttpError(409, 'Step is no longer running')
      } else if (options.stepId) step = this.node<Step>(id, options.stepId, 'step')
      const evidence = options.evidence ?? []
      if (!Array.isArray(evidence) || evidence.some(e => !e || typeof e.description !== 'string' || !e.description.trim())) throw new HttpError(422, 'Invalid evidence')
      const fact: Fact = { id: this.next(id, 'fact', 'f'), projectId: id, kind: 'fact', title: options.title === undefined ? factTitle(description) : requiredText(options.title, 'title'), description, ...(options.doc ? { doc: options.doc } : {}),
        stepId: step?.id ?? null, ...(options.runId?{producerRunId:options.runId}:{}),creator: options.creator ?? 'execute', evidence, createdAt: now() }
      this.saveNode(fact)
      if (step) { step.factIds.push(fact.id); this.saveNode(step) }
      this.event(id, 'fact.added', fact, fact)
      this.pendingFacts.push(fact)
      return fact
    })
  }
  addFinding(id: string, input: { title: string; description: string; type?: string; factIds: string[]; details?: Json; severity?: Finding['severity']; assetIds?: string[]; creator?: string; runId?: string }): Finding {
    return this.transaction(() => {
      this.active(id)
      let stepId: string | null = null
      if (input.runId) {
        const run = this.run(input.runId)
        if (run.projectId !== id || run.activity !== 'execute' || run.status !== 'running' || !run.stepId || this.node<Step>(id, run.stepId, 'step').status !== 'running') throw new HttpError(409, 'Run cannot submit findings')
        stepId = run.stepId
      }
      if (input.severity !== undefined && !['critical', 'high', 'medium', 'low'].includes(input.severity)) throw new HttpError(422, 'Invalid severity')
      if (input.severity) requiredText(input.type, 'type / vulnclass')
      const node: Finding = { id: this.next(id, 'finding', 'finding_'), projectId: id, kind: 'finding', title: requiredText(input.title, 'title'),
        description: requiredText(input.description, 'description'), type: input.type ?? 'finding', factIds: this.factIds(id, input.factIds, false), details: input.details ?? null, ...(input.runId?{producerRunId:input.runId}:{}),creator: input.creator ?? 'execute', stepId, createdAt: now() }
      if (input.severity) node.severity = input.severity
      if (input.assetIds !== undefined) node.assetIds = input.assetIds
      this.saveNode(node); this.event(id, 'finding.added', node, node)
      return node
    })
  }
  requestFindingReport(projectId: string, findingId: string, independent = false): Step {
    return this.transaction(() => {
      const finding = this.node<Finding>(projectId, findingId, 'finding')
      if (!activeEvidence(finding)) throw new HttpError(409, 'Finding is superseded')
      if (!finding.severity) throw new HttpError(422, 'Legacy Finding has no structured vulnerability metadata; no report is generated automatically')
      if (!['active', 'completed'].includes(this.project(projectId).status)) throw new HttpError(409, 'Project is stopped')
      const scoped = this.forGraph(projectId, finding.graphId!)
      const producer = finding.stepId ? scoped.node<Step>(projectId, finding.stepId, 'step') : undefined
      const prior = finding.producerRunId ? this.run(finding.producerRunId) : undefined
      if(!independent&&this.project(projectId).mode==='standard'&&producer&&prior&&prior.stepId===producer.id){
        if(['running','paused'].includes(prior.status)&&['running','paused'].includes(producer.status)){
          scoped.addInput(projectId,'hint','报告请求 Finding '+finding.id+'：在本 Session 用 update_finding_report 保存已验证 ARTEX Markdown，再继续原任务。','planner',producer.id)
          return producer
        }
        if(prior.status==='succeeded'&&producer.status==='done'&&(prior.checkpoint as {sessionId?:string}|null)?.sessionId&&!prior.pendingTools.length){
          producer.reportFindingId=finding.id;producer.reportFindingVersion=finding.version??1;producer.status='paused';producer.endedAt=null
          prior.status='paused';prior.endedAt=null;this.saveRun(prior);scoped.saveNode(producer)
          scoped.event(projectId,'step.reactivated',producer,{runId:prior.id,reason:'Report delivery in original Worker Session'})
          return producer
        }
      }
      const existing = scoped.nodes<Step>(projectId, ['step']).find(s => isReportStep(s) && s.sourceIds.includes(findingId) && ['pending','running','paused'].includes(s.status))
      if (existing) return existing
      return scoped.addStep(projectId, { role: executorRole(this.project(projectId).mode), reportFindingId: findingId, taskKey: producer?.taskKey ?? finding.id, goalId: producer?.goalId,
        description: '为已确认漏洞撰写报告：'+finding.title, sourceIds: [finding.id], creator: 'report_finding' })
    })
  }
  updateFindingReport(projectId: string, findingId: string, report: Evidence, expectedVersion: number, runId: string) {
    return this.transaction(() => {
      const finding = this.node<Finding>(projectId, findingId, 'finding'), run = this.run(runId)
      const step = run.stepId ? this.node<Step>(projectId, run.stepId, 'step') : undefined
      if (run.projectId !== projectId || run.graphId !== finding.graphId || run.status !== 'running' || !step || step.status !== 'running' || !(step.reportFindingId===findingId || step.sourceIds.includes(findingId) || this.project(projectId).mode==='standard'&&finding.stepId===step.id)) throw new HttpError(409, 'Worker is not assigned to this Finding')
      this.checkVersion(finding, expectedVersion)
      finding.report = report; this.saveNode(finding); this.event(projectId, 'finding.report_updated', finding, { runId })
      return finding
    })
  }
  run(id: string): Run {
    const row = this.stmt('SELECT data FROM runs WHERE id=?').get(id) as { data: string } | undefined
    if (!row) throw new HttpError(404, 'Run not found')
    const run = JSON.parse(row.data) as Run
    this.project(run.projectId)
    if(this.graphScope && run.graphId!==this.graphScope) throw new HttpError(404,'Run belongs to another Graph')
    return run
  }
  reopen(id: string, description: string, creator: string) {
    return this.transaction(() => {
      const p = this.project(id); if (p.status !== 'completed') throw new HttpError(403, `Project is ${p.status}`)
      this.transition(p, 'active'); this.saveProject(p); this.updateGoal(id, 'goal', { status: 'open', evidenceIds: [] })
      const hint = this.addInput(id, 'hint', description, creator)
      this.event(id, 'project.reopened', null, { description, creator }); return hint
    })
  }
  runs(projectId?: string, page?: { activity?: Run['activity']; stepId?: string; limit?: number; statuses?: Run['status'][] }): Run[] {
    projectId ??= this.projectScope
    if(projectId) this.project(projectId)
    const where: string[] = [], params: (string|number)[] = []
    if(projectId) { where.push('project_id=?'+this.graphFilter()); params.push(projectId) }
    if(page?.activity) { where.push('activity=?'); params.push(page.activity) }
    if(page?.stepId) { where.push('step_id=?'); params.push(page.stepId) }
    if(page?.statuses?.length) { where.push('status IN ('+page.statuses.map(()=>'?').join(',')+')'); params.push(...page.statuses) }
    if(page?.limit!==undefined) params.push(integer(page.limit,'run limit',1))
    const rows=this.db.prepare('SELECT data FROM runs'+(where.length?' WHERE '+where.join(' AND '):'')+' ORDER BY rowid '+(page?.limit!==undefined?'DESC LIMIT ?':'ASC')).all(...params)
    return rows.map(r => JSON.parse(String(r.data)))
  }
  runCount(projectId: string, activity: Run['activity']): number {
    this.project(projectId)
    return Number(this.db.prepare('SELECT COUNT(*) AS n FROM runs WHERE project_id=? AND activity=?'+this.graphFilter()).get(projectId,activity)!.n)
  }
  runsByStatus(status: Run['status'], projectId?: string): Run[] {
    projectId ??= this.projectScope
    if(projectId) this.project(projectId)
    const rows = projectId === undefined
      ? this.db.prepare('SELECT data FROM runs WHERE status=? ORDER BY rowid').all(status)
      : this.db.prepare('SELECT data FROM runs WHERE project_id=? AND status=?'+this.graphFilter()+' ORDER BY rowid').all(projectId, status)
    return rows.map(r => JSON.parse(String(r.data)))
  }
  latestRun(projectId: string, stepId: string): Run | undefined {
    const row = this.stmt('SELECT data FROM runs WHERE project_id=? AND step_id=? ORDER BY rowid DESC LIMIT 1').get(projectId, stepId) as { data: string } | undefined
    return row ? JSON.parse(row.data) : undefined
  }
  recordCriticalSignal(projectId: string, key: string, data: Json) {
    return this.transaction(() => {
      const p = this.writable(projectId), signals = new Set(Array.isArray((p as Project & { criticalSignals?: string[] }).criticalSignals) ? (p as Project & { criticalSignals: string[] }).criticalSignals : [])
      if(signals.has(key))return false
      if(!this.db.prepare('INSERT OR IGNORE INTO critical_keys VALUES (?,?)').run(projectId,key).changes)return false
      signals.add(key)
      ;(p as Project & { criticalSignals: string[] }).criticalSignals = [...signals].slice(-256)
      p.criticalSeq = (p.criticalSeq ?? 0) + 1; p.revision++; p.planningRevision++
      this.saveProject(p)
      this.db.prepare('INSERT INTO events(project_id,revision,type,node_id,data,created_at) VALUES (?,?,?,?,?,?)')
        .run(projectId, p.revision, 'planning.critical', null, JSON.stringify(data), now())
      this.pending.add(projectId)
      return true
    })
  }
  saveRun(run: Run, auditEvents: { [key: string]: Json }[] = []) {
    const project = this.project(run.projectId)
    run.graphId ??= run.stepId ? this.node(run.projectId,run.stepId,'step').graphId : null
    if(this.graphScope && run.graphId!==this.graphScope) throw new HttpError(422,'Cross-Graph Run')
    this.stmt('INSERT INTO runs(id,project_id,step_id,activity,status,data,graph_id) VALUES (?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,data=excluded.data').run(run.id, run.projectId, run.stepId, run.activity, run.status, JSON.stringify(run),run.graphId??null)
    const step = run.stepId ? this.node<Step>(run.projectId, run.stepId, 'step') : undefined
    this.audit({ id: run.id, project_id: run.projectId, intent_id: run.stepId, task_type: run.activity === 'plan' ? plannerRole(project.mode) : step?.role ?? executorRole(project.mode), phase: run.activity,
      graph_id:run.graphId??null, worker: run.worker, provider: run.provider ?? run.backend, engine: run.backend, model: run.model ?? null, session_id: run.id,
      workspace_kind: 'local', workspace_ref: '', workspace_root: run.workspaceRoot ?? '', status: run.status === 'succeeded' ? 'completed' : run.status,
      ...(run.reasoningEffort === undefined ? {} : { reasoningEffort: run.reasoningEffort }), ...(run.thinkingBudget === undefined ? {} : { thinkingBudget: run.thinkingBudget }),
      started_at: run.startedAt, ended_at: run.endedAt, error: run.error, exit_code: run.status === 'succeeded' ? 0 : null, run_status:run.status, failure_code:run.failureCode??null, cancel_reason:run.cancelReason??null, timed_out:run.timedOut??run.failureCode==='TIMEOUT', cancelled: run.status === 'cancelled',
      input_tokens: run.inputTokens, output_tokens: run.outputTokens, cache_read_tokens: run.cacheReadTokens, cache_write_tokens: run.cacheWriteTokens }, auditEvents)
  }
  audit(metadata: { [key: string]: Json }, events: { [key: string]: Json }[]) {
    return this.transaction(() => {
      const id = requiredText(metadata.id, 'run id'), projectId = requiredText(metadata.project_id, 'project id'), project=this.project(projectId)
      const row = this.stmt('SELECT project_id,data FROM audit_runs WHERE id=?').get(id)
      if (row && row.project_id !== projectId) throw new HttpError(409, 'Audit run belongs to another project')
      const saved = row ? JSON.parse(String(row.data)) : null
      const result:Record<string,Json> = { ...metadata, graph_id:metadata.graph_id??(this.stmt('SELECT graph_id FROM runs WHERE id=?').get(id)?.graph_id as string|null|undefined)??null }
      if (saved) {
        if (saved.status !== 'running' && metadata.status === 'running' && !this.stmt("SELECT 1 FROM runs WHERE id=? AND status='running' AND (activity='plan' OR ?='paused')").get(id,saved.status)) for (const key of ['status', 'ended_at', 'exit_code', 'timed_out', 'cancelled']) result[key] = saved[key] ?? null
        for (const key of ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens']) result[key] = Math.max(Number(saved[key]) || 0, Number(metadata[key]) || 0)
        result.session_id ??= saved.session_id
      }
      const encoded = JSON.stringify(result)
      if (row?.data !== encoded) this.stmt('INSERT INTO audit_runs VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').run(id, projectId, encoded)
      let hasFingerprint = this.fingerprintedRuns.has(id)
      if (!hasFingerprint && this.stmt("SELECT 1 FROM events WHERE project_id=? AND type='run.fingerprint' AND json_extract(data,'$.runId')=? LIMIT 1").get(projectId, id)) {
        this.fingerprintedRuns.add(id)
        hasFingerprint = true
      }
      const fingerprintReady = result.engine !== 'dsh' || Object.hasOwn(result, 'reasoningEffort') || result.status !== 'running'
      const fingerprintDue = !hasFingerprint && fingerprintReady && !this.fingerprinting.has(id)
      if (!saved || fingerprintDue) {
        if (fingerprintDue) {
        const fingerprint:Record<string,Json>={commit:null,dirty:null,treeHash:null,skillsHash:null,configHash:this.runFingerprint?.configHash??null,profileHash:null}
        fingerprint.reasoningEffort = result.reasoningEffort ?? null
        fingerprint.thinkingBudget = result.thinkingBudget ?? null
        if(this.runFingerprint){
          this.fingerprinting.add(id)
          const {sourceRoot}=this.runFingerprint,graphId=result.graph_id
          void (async()=>{
            // Defer process startup and IO until the creating transaction has returned.
            await Promise.resolve()
            const collected = await this.collectSourceFingerprint(sourceRoot)
            Object.assign(fingerprint, collected)
            // A closed Store or deleted/rolled-back Run no longer has an event owner.
            if(!this.db.isOpen||!this.stmt('SELECT 1 FROM audit_runs WHERE id=? AND project_id=?').get(id,projectId)){this.fingerprinting.delete(id);return}
            this.event(projectId,'run.fingerprint',null,{runId:id,graphId,...fingerprint,recordedAt:now()})
            this.fingerprintedRuns.add(id)
            this.fingerprinting.delete(id)
          })()
        }else { this.event(projectId,'run.fingerprint',null,{runId:id,graphId:result.graph_id,...fingerprint,recordedAt:now()}); this.fingerprintedRuns.add(id) }
        }
        if(project.mode==='benchmark'&&typeof result.graph_id==='string'){
          const graph=this.projectGraph(projectId,result.graph_id)
          if(graph.type==='benchmark_task'&&!this.stmt("SELECT 1 FROM events WHERE project_id=? AND type='task.started' AND (graph_id=? OR json_extract(data,'$.taskKey')=?) LIMIT 1").get(projectId,graph.id,graph.taskKey))this.event(projectId,'task.started',null,{projectId,graphId:graph.id,taskKey:graph.taskKey,accepted:null,observedAt:now()})
        }
      }
      if(saved?.status!==result.status&&['completed','failed','unknown','cancelled'].includes(String(result.status)))this.event(projectId,'run.completed',null,{runId:id,graphId:result.graph_id,status:result.run_status??result.status,failureCode:result.failure_code??null,cancelReason:result.cancel_reason??null,timedOut:result.timed_out===true,endedAt:result.ended_at??now()})
      const task = typeof result.task_type === 'string' ? auditRole(project.mode, result.task_type, result.phase) : null
      const role = task && project.mode === 'standard' ? LEGACY_ROLE_ALIASES[task] ?? task : task === 'reporter' ? 'soldier' : task
      if(saved&&(saved.task_type!==result.task_type||saved.phase!==result.phase||saved.graph_id!==result.graph_id))this.stmt("UPDATE tool_calls SET role=?,graph_id=COALESCE(?,(SELECT json_extract(data,'$.graph_id') FROM audit_events WHERE id=tool_calls.start_id),(SELECT json_extract(data,'$.graph_id') FROM audit_events WHERE id=tool_calls.end_id)) WHERE run_id=?").run(role,result.graph_id as string|null,id)
      // Run rows are the durable state; publish transitions through the existing audit stream.
      if (saved?.status !== result.status && ['running','paused','completed','failed','unknown','cancelled'].includes(String(result.status))) {
        this.pendingAudit.push({ projectId, data: { event_uid: 'run-state-' + randomUUID(), timestamp: now(), kind: result.status === 'running' ? 'run.started' : 'run.completed', run_id: id, project_id: projectId, graph_id:result.graph_id, task_type: result.task_type, worker: result.worker, status: result.status, error: result.error ?? null, exit_code: result.exit_code ?? null, failureCode:result.failure_code??null, cancelReason:result.cancel_reason??null, timedOut:result.timed_out===true, endedAt:result.ended_at??null } })
      }
      for (const data of events) {
        const event: { [key: string]: Json } = { ...data, graph_id:result.graph_id, project_id: projectId, run_id: id, task_type: data.task_type ?? metadata.task_type, worker: data.worker ?? metadata.worker, provider: data.provider ?? metadata.provider }
        let serialized: string | undefined
        if (!['assistant.delta', 'thinking.delta', 'thinking.completed'].includes(String(data.kind))) {
          serialized = JSON.stringify(event)
          const inserted = this.stmt('INSERT OR IGNORE INTO audit_events(event_uid,project_id,run_id,data) VALUES (?,?,?,?)').run(typeof event.event_uid === 'string' ? event.event_uid : null, projectId, id, serialized)
          if (inserted.changes) {
            event.id = Number(inserted.lastInsertRowid)
            if((event.kind==='tool.started'||event.kind==='tool.completed')&&event.call_id!=null&&event.call_id!=='') {
              const pair=this.stmt(`SELECT c.start_id,c.end_id,COALESCE(json_extract(s.data,'$.title'),json_extract(e.data,'$.title')) AS original_name,json_extract(${auditArguments('s')},'$.action') AS action,COALESCE(json_extract(${auditArguments('s')},'$.run_in_background'),json_extract(${auditArguments('e')},'$.run_in_background')) AS background,
                COALESCE(?,json_extract(s.data,'$.graph_id'),json_extract(e.data,'$.graph_id')) AS graph_id,COALESCE(json_extract(s.data,'$.timestamp'),json_extract(e.data,'$.timestamp')) AS timestamp,
                CASE WHEN c.end_id IS NULL THEN 'unfinished' WHEN json_extract(e.data,'$.error') THEN 'failed' ELSE 'succeeded' END AS status
                FROM (SELECT COALESCE(c.start_id,CASE WHEN ?='tool.started' THEN ? END) AS start_id,CASE WHEN ?='tool.completed' THEN ? ELSE c.end_id END AS end_id FROM (SELECT 1) LEFT JOIN tool_calls c ON c.run_id=? AND c.call_id=?) c
                LEFT JOIN audit_events s ON s.id=c.start_id LEFT JOIN audit_events e ON e.id=c.end_id`).get(result.graph_id as string|null,event.kind,event.id,event.kind,event.id,id,String(event.call_id))!
              const alias=toolAliases.get(String(pair.original_name))
              this.stmt(`INSERT INTO tool_calls(run_id,call_id,project_id,graph_id,name,original_name,action,role,mode,start_id,end_id,status,timestamp) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
                ON CONFLICT(run_id,call_id) DO UPDATE SET graph_id=excluded.graph_id,name=excluded.name,original_name=excluded.original_name,action=excluded.action,role=excluded.role,mode=excluded.mode,start_id=excluded.start_id,end_id=excluded.end_id,status=excluded.status,timestamp=excluded.timestamp`).run(id,String(event.call_id),projectId,pair.graph_id,alias?.[0]??pair.original_name,pair.original_name,pair.action??alias?.[1]??null,role,project.mode,pair.start_id,pair.end_id,pair.status,pair.timestamp)
              if(event.kind==='tool.completed'&&['bash','pwsh'].includes(String(pair.original_name))) {
                const outcome=!event.error?commandOutcome(event.content,pair.background):undefined
                this.stmt('UPDATE tool_calls SET command_exit_code=?,command_signal=? WHERE run_id=? AND call_id=?').run(outcome&&'exitCode' in outcome?outcome.exitCode:null,outcome&&'signal' in outcome?outcome.signal:null,id,String(event.call_id))
              }
            }
          }
        }
        if (!data.persist_only) {
          // Detach notifications from callers using the JSON already written to SQLite.
          const snapshot = JSON.parse(serialized ?? JSON.stringify(event))
          if (event.id !== undefined) snapshot.id = event.id
          this.pendingAudit.push({ projectId, data: snapshot })
        }
      }
      return { accepted: events.length }
    })
  }
  savePlanner(planner: GraphPlanner) {
    const graph = this.projectGraph(planner.projectId, planner.graphId)
    graph.planner = planner
    this.stmt('UPDATE project_graphs SET data=? WHERE project_id=? AND id=?').run(JSON.stringify(graph), graph.projectId, graph.id)
  }
  assignment(run: Run): TaskAssignment | undefined {
    return run.activity === 'plan' ? this.projectGraph(run.projectId, run.graphId!).planner : run.stepId ? this.node<Step>(run.projectId, run.stepId, 'step') : undefined
  }
  addPlanner(projectId: string, graphId: string, input: {description:string; priority?:number; sourceIds:string[]}): GraphPlanner {
    return this.transaction(() => {
      const graph = this.projectGraph(projectId, graphId)
      this.writable(projectId)
      if (graph.planner) {
        if(graph.planner.status!=='cancelled'||this.runs(projectId).some(r=>r.activity==='plan'&&r.graphId===graphId&&['running','paused','unknown'].includes(r.status)))throw new HttpError(409,'A planner already owns this task')
        graph.planner.status='pending';graph.planner.description=requiredText(input.description,'description');this.savePlanner(graph.planner);this.forGraph(projectId,graphId).event(projectId,'hint.added',null,{reason:'Planner reactivated'});return graph.planner
      }
      const planner: GraphPlanner = {id:'planner-'+graphId, projectId, graphId, role:plannerRole(this.project(projectId).mode), taskKey:graph.taskKey??graph.id, description:requiredText(input.description,'description'), goalId:graph.goalId,
        sourceIds:this.forGraph(projectId,graphId).evidenceIds(projectId,input.sourceIds,true), priority:input.priority??0, status:'pending', cursor:{delivered:0,acknowledged:0},createdAt:now()}
      this.savePlanner(planner)
      new CommanderTodos(this,projectId).initialize(graphId,this.node<Goal>(projectId,graph.goalId,'goal').description)
      this.forGraph(projectId,graphId).event(projectId,'planner.created',null,{})
      return planner
    })
  }
  private migrateGraphPlanners() {
    this.transaction(() => {
      for (const row of this.db.prepare("SELECT data FROM nodes WHERE kind='step' AND role='general'").all()) {
        const step = JSON.parse(String(row.data)) as Step
        if (!step.graphId || this.project(step.projectId).mode !== 'benchmark') continue
        const graph = this.projectGraph(step.projectId,step.graphId)
        if (!graph.planner) this.savePlanner({id:'planner-'+graph.id,projectId:step.projectId,graphId:graph.id,role:'general',taskKey:graph.taskKey!,description:step.description,goalId:step.goalId,sourceIds:step.sourceIds,priority:step.priority,status:step.status==='running'?'paused':step.status,handoff:step.handoff,nextWorker:step.nextWorker,cursor:{delivered:0,acknowledged:0},createdAt:step.createdAt})
        const planner=this.projectGraph(step.projectId,graph.id).planner!
        planner.legacyAssignments=[...(planner.legacyAssignments??[]),step];this.savePlanner(planner)
        for (const run of this.runs(step.projectId).filter(r=>r.stepId===step.id)) {
          run.stepId=null;run.activity='plan'
          this.db.prepare('UPDATE runs SET step_id=NULL,activity=?,data=? WHERE id=?').run('plan',JSON.stringify(run),run.id)
        }
        for (const child of this.nodes<Step & { parentStepId?: string }>(step.projectId,['step']).filter(s=>s.parentStepId===step.id)) { delete child.parentStepId;child.plannerId=graph.planner?.id??'planner-'+graph.id;this.saveNode(child) }
        this.db.prepare('DELETE FROM nodes WHERE project_id=? AND id=?').run(step.projectId,step.id)
      }
      this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS one_graph_planner ON runs(project_id,graph_id) WHERE activity='plan' AND status IN ('running','paused','unknown')")
    })
  }
  coldDigests(projectId: string, graphId?: string): Array<{ id: string; memberIds: string[]; signature: string; summary: string; createdAt: number }> {
    const resolved = graphId ?? this.graphScope ?? this.projectGraphs(projectId)[0]?.id ?? 'main'
    return this.db.prepare('SELECT id, member_ids, signature, summary, created_at FROM cold_digests WHERE project_id=? AND graph_id=? ORDER BY created_at ASC, id ASC')
      .all(projectId, resolved)
      .map(r => ({ id: String(r.id), memberIds: JSON.parse(String(r.member_ids)) as string[], signature: String(r.signature), summary: String(r.summary), createdAt: Number(r.created_at) }))
  }
  saveColdDigest(projectId: string, graphId: string, input: { id?: string; memberIds: string[]; signature: string; summary: string }) {
    const id = input.id ?? `cd-${randomUUID().slice(0, 8)}`
    const createdAt = Date.now()
    this.db.prepare('INSERT OR REPLACE INTO cold_digests (id, project_id, graph_id, member_ids, signature, summary, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, projectId, graphId, JSON.stringify(input.memberIds), input.signature, input.summary.trim(), createdAt)
    return { id, memberIds: input.memberIds, signature: input.signature, summary: input.summary.trim(), createdAt }
  }
  uncoveredColdSteps(projectId: string, graphId: string, hotCount = 8): Step[] {
    const scoped = this.forGraph(projectId, graphId)
    const settled = scoped.nodes<Step>(projectId, ['step'], { context: true, order: 'newest' }).filter(s => ['done', 'cancelled'].includes(s.status))
    const cold = settled.slice(hotCount)
    if (!cold.length) return []
    const covered = new Set(this.coldDigests(projectId, graphId).flatMap(d => d.memberIds))
    return cold.filter(s => !covered.has(s.id)).reverse()
  }
  plannerEvents(planner: GraphPlanner, after = planner.cursor.acknowledged, limit = 100) {
    const rows=this.db.prepare('SELECT * FROM events WHERE project_id=? AND (graph_id=? OR graph_id IS NULL) AND id>? AND '+STATE_EVENT_SQL+' ORDER BY id LIMIT ?').all(planner.projectId,planner.graphId,after,limit)
    const events=rows.map(row=>({id:Number(row.id),graphId:row.graph_id,projectId:planner.projectId,type:String(row.type),nodeId:row.node_id,createdAt:String(row.created_at),payload:JSON.parse(String(row.data))}))
    const cursor=events.at(-1)?.id??after
    planner.cursor.delivered=Math.max(planner.cursor.delivered,cursor);this.savePlanner(planner)
    return {events:events.map(event=>({...event,...(event.type==='legion.message'?{message:this.db.prepare('SELECT data FROM legion_messages WHERE project_id=? AND id=?').get(planner.projectId,event.payload.messageId)?.data}:{} )})),cursor,hasMore:!!this.db.prepare('SELECT 1 FROM events WHERE project_id=? AND (graph_id=? OR graph_id IS NULL) AND id>? AND '+STATE_EVENT_SQL+' LIMIT 1').get(planner.projectId,planner.graphId,cursor),acknowledged:planner.cursor.acknowledged}
  }

  private plannerWakeEvent(planner: GraphPlanner, after: number, maxId?: number) {
    // Messages not addressed to it, its own cancels/replacements and report hints, Worker handoffs, inert Facts,
    // and Benchmark recoverable execute.failed awaiting Watchdog recovery never wake it.
    const skipRecoverableFailed = this.project(planner.projectId).mode === 'benchmark'
      ? `AND NOT (e.type='execute.failed' AND EXISTS (
          SELECT 1 FROM runs r JOIN nodes s ON s.project_id=r.project_id AND s.id=r.step_id
          WHERE r.id=json_extract(e.data,'$.runId') AND r.status='failed' AND s.status='blocked'
            AND json_array_length(r.data,'$.pendingTools')=0
            AND json_extract(r.data,'$.failureCode') IN (SELECT value FROM json_each('${JSON.stringify(RECOVERABLE_MODEL_FAILURES)}'))
        ))`
      : ''
    return this.db.prepare(`SELECT e.id,e.created_at FROM events e LEFT JOIN nodes n ON n.project_id=e.project_id AND n.id=e.node_id
      WHERE e.project_id=? AND (e.graph_id=? OR e.graph_id IS NULL) AND e.id>?${maxId===undefined?'':' AND e.id<=?'} ${skipRecoverableFailed} AND (
        e.type='legion.submission' AND json_extract(e.data,'$.accepted')=1
        OR e.type IN ('finding.added','fact.added','hint.added','step.cancelled','execute.succeeded','execute.failed','planning.capacity_changed','planner.stalled') AND NOT ${PLANNER_IGNORED_EVENT_SQL}
        OR e.type='legion.message' AND json_extract(e.data,'$.receiver') IN (SELECT id FROM runs WHERE project_id=e.project_id AND activity='plan' AND json_extract(data,'$.graphId')=?)
        OR e.type IN ('execute.cancelled','execute.unknown') AND COALESCE(json_extract(e.data,'$.cancelReason'),'') NOT IN ('planner_cancelled','step_replaced','goal_achieved','goal_cancelled','handoff','confirmed_stopped_session')
      ) ORDER BY e.id LIMIT 1`).get(planner.projectId,planner.graphId,after,...(maxId===undefined?[]:[maxId]),planner.graphId) as { id: number; created_at: string } | undefined
  }
  completePlanning(runId: string, through: number, state: string) {
    const run = this.run(runId), planner = this.assignment(run) as GraphPlanner
    if (run.activity !== 'plan' || run.status !== 'running') throw new HttpError(409,'Planner is not running')
    if (!Number.isSafeInteger(through) || through < planner.cursor.acknowledged || through > planner.cursor.delivered) throw new HttpError(422,'Acknowledgement exceeds delivered Graph events')
    if (through < planner.cursor.delivered && this.plannerWakeEvent(planner, through, planner.cursor.delivered)) throw new HttpError(422,`Through ${through} leaves already-delivered wake events unprocessed (delivered=${planner.cursor.delivered}); acknowledge through=${planner.cursor.delivered} after processing them`)
    run.processedGraphCursor=through;this.saveRun(run)
    if(run.challenge)planner.challengedAt=run.startedAt
    planner.handoff=requiredText(state,'state');this.savePlanner(planner)
    return {saved:true,through}
  }
  plannerWakeAt(planner: GraphPlanner): number {
    const runs=this.forGraph(planner.projectId,planner.graphId).runs(planner.projectId,{activity:'plan',limit:1})
    if(runs.some(r=>['running','unknown'].includes(r.status)))return Infinity
    if(!runs.length||runs.some(r=>r.status==='paused'))return planner.retryAfter??0
    const event=this.plannerWakeEvent(planner,planner.cursor.acknowledged)
    if(runs.at(-1)?.status==='cancelled'&&planner.nextWorker)return planner.retryAfter??0
    if(runs.at(-1)?.status==='failed')return planner.retryAfter??0
    return event?Math.max(planner.retryAfter??0,Date.parse(String(event.created_at))+PLANNER_WAKE_DEBOUNCE_MS):Infinity
  }
  private claimPlanner(id: string, worker: Pick<Worker,'name'|'backend'>): Run {
    if(!this.graphScope)throw new HttpError(422,'Planner requires its Graph')
    const graph=this.projectGraph(id,this.graphScope),planner=graph.planner
    if(!planner||!['pending','paused'].includes(planner.status)||this.plannerWakeAt(planner)>Date.now()||this.node<Goal>(id,graph.goalId,'goal').status!=='open')throw new HttpError(409,'Planner is not ready')
    this.active(id)
    const paused=this.runsByStatus('paused',id).find(r=>r.activity==='plan'&&r.graphId===graph.id)
    if(paused&&(paused.worker!==worker.name||paused.backend!==worker.backend||paused.pendingTools.length))throw new HttpError(409,'Planner resume must keep its route and settled tools')
    const previous=this.forGraph(id,graph.id).runs(id,{activity:'plan',limit:1})[0]
    const challenge=paused?undefined:this.challengeDue(planner)
    const run:Run=paused??{...(challenge?{challenge}:{}),id:'run-'+randomUUID(),projectId:id,graphId:graph.id,stepId:null,activity:'plan',worker:worker.name,backend:worker.backend,status:'running',startedAt:now(),endedAt:null,baseRevision:graph.revision,checkpoint:null,pendingTools:[],error:null,inputTokens:0,outputTokens:0,cacheReadTokens:0,cacheWriteTokens:0,...(previous?{predecessorRunId:previous.id}:{}),handoff:planner.handoff}
    delete run.processedGraphCursor;delete run.failureCode;delete run.cancelReason;delete run.timedOut;run.error=null;run.status='running';run.endedAt=null;planner.status='running';this.savePlanner(planner);this.saveRun(run)
    this.event(id,'planner.started',null,{runId:run.id})
    return run
  }
  stepReady(step: Step): boolean {
    return step.role !== 'scout' && (step.dependsOn ?? []).every(id => {
      const dependency = this.node<Step>(step.projectId, id, 'step')
      return !dependency.deleted && dependency.status === 'done' && this.hasActiveFact(dependency)
    })
  }
  hasActiveFact(step: Step) { return step.factIds.some(id => activeEvidence(this.node<Fact>(step.projectId, id, 'fact'))) }
  private unprovenDependencies(step: Step) {
    return (step.dependsOn ?? []).map(id => this.node<Step>(step.projectId, id, 'step')).filter(s => s.status === 'done' && !this.hasActiveFact(s))
  }
  /** Retire a refuted Fact and Findings left without support: nodes stay for audit, queued Steps built on them stop and stage Goals they proved reopen. Running Steps are the Planner's call. */
  supersedeFact(id: string, factId: string, input: { reason: string; by?: string }) {
    return this.transaction(() => {
      this.active(id)
      const fact = this.node<Fact>(id, factId, 'fact'), reason = requiredText(input.reason, 'reason')
      if (isScopeId(fact.id)) throw new HttpError(422, 'Scope cannot be superseded')
      if (!activeEvidence(fact)) throw new HttpError(409, 'Fact is already superseded')
      if (input.by === fact.id) throw new HttpError(422, 'A Fact cannot replace itself')
      if (input.by !== undefined) this.factIds(id, [input.by])
      fact.superseded = { reason, ...(input.by !== undefined ? { by: input.by } : {}), at: now() }
      this.saveNode(fact); this.event(id, 'fact.superseded', fact, { reason, targetId: input.by })
      const supersededFindingIds: string[] = [], weakenedFindingIds: string[] = []
      for (const finding of this.nodes<Finding>(id, ['finding']).filter(f => activeEvidence(f) && f.factIds.includes(fact.id))) {
        if (finding.factIds.some(ref => activeEvidence(this.node<Fact>(id, ref, 'fact')))) { weakenedFindingIds.push(finding.id); continue }
        finding.superseded = fact.superseded
        this.saveNode(finding); this.event(id, 'finding.superseded', finding, { reason }); supersededFindingIds.push(finding.id)
      }
      const retired = new Set([fact.id, ...supersededFindingIds]), unproven = new Set([...retired, ...weakenedFindingIds])
      // Cold summaries of the producing Steps restate the refuted conclusion; drop them so they are rebuilt.
      this.db.prepare(`DELETE FROM cold_digests WHERE project_id=? AND EXISTS (SELECT 1 FROM json_each(member_ids) member JOIN nodes step ON step.project_id=cold_digests.project_id AND step.id=member.value, json_each(step.data,'$.factIds') ref WHERE ref.value=?)`).run(id, fact.id)
      const cancelledStepIds: string[] = [], runningStepIds: string[] = [], reopenedGoalIds: string[] = []
      for (const step of this.nodes<Step>(id, ['step'], { statuses: ['pending', 'running', 'paused', 'parked', 'blocked'] })) {
        if (!step.sourceIds.some(ref => retired.has(ref)) && !this.unprovenDependencies(step).some(s => s.factIds.includes(fact.id))) continue
        if (['running', 'paused'].includes(step.status) || step.handoffPending) { runningStepIds.push(step.id); continue }
        this.updateStep(id, step.id, { status: 'cancelled' }, 'fact_superseded'); cancelledStepIds.push(step.id)
      }
      // Parents precede children, so a reopened parent admits its reopened child.
      for (const goal of this.nodes<Goal>(id, ['goal'], { statuses: ['achieved'] })) {
        if (!goal.parentId || !goal.evidenceIds.some(ref => unproven.has(ref)) || this.node<Goal>(id, goal.parentId, 'goal').status !== 'open') continue
        this.updateGoal(id, goal.id, { status: 'open', evidenceIds: goal.evidenceIds.filter(ref => !unproven.has(ref)) }); reopenedGoalIds.push(goal.id)
      }
      return { factId: fact.id, supersededFindingIds, weakenedFindingIds, cancelledStepIds, reopenedGoalIds, runningStepIds }
    })
  }
  /** Whether a task's platform container is live, or an execution newer than the last listing may have CLI-started one. */
  holdsInstance(id: string, graph: ProjectGraph): boolean {
    if (this.project(id).benchmarkHosts?.[graph.taskKey!]?.length) return true
    const row = this.db.prepare('SELECT data FROM legion_tasks WHERE project_id=? AND task_key=?').get(id, graph.taskKey!)
    const { platformInstance, platformObservedAt } = row ? JSON.parse(String(row.data)) : {} as Record<string, any>
    if (platformInstance === undefined) return false
    return !['stopped', 'unknown'].includes(platformInstance.status)
      || this.forGraph(id, graph.id).runs(id, { activity: 'execute' }).some(r => !platformObservedAt || r.endedAt === null || r.endedAt > platformObservedAt)
  }
  /** Latest scored Flag or accepted stage Goal per Graph; more Facts alone are not progress. */
  graphProgress(projectId: string): Map<string, string> {
    return new Map(this.stmt(`SELECT graph_id,MAX(at) AS at FROM (
      SELECT g.id AS graph_id,json_extract(l.data,'$.flagProgressAt') AS at FROM project_graphs g JOIN legion_tasks l ON l.project_id=g.project_id AND l.task_key=json_extract(g.data,'$.taskKey') WHERE g.project_id=?
      UNION ALL SELECT n.graph_id,e.created_at FROM nodes n JOIN events e ON e.project_id=n.project_id AND e.node_id=n.id AND e.type='goal.updated' WHERE n.project_id=? AND n.kind='goal' AND n.status='achieved'
    ) WHERE at IS NOT NULL GROUP BY graph_id`).all(projectId, projectId).map(row => [String(row.graph_id), String(row.at)]))
  }
  private challengeDue(planner: GraphPlanner): number | undefined {
    if (this.project(planner.projectId).mode !== 'benchmark') return undefined
    const since = [this.graphProgress(planner.projectId).get(planner.graphId) ?? '', planner.challengedAt ?? ''].sort().at(-1)!
    const steps = Number(this.stmt("SELECT COUNT(*) AS n FROM nodes WHERE project_id=? AND graph_id=? AND kind='step' AND status='done' AND json_extract(data,'$.endedAt')>?").get(planner.projectId, planner.graphId, since)!.n)
    return steps >= CHALLENGE_STEPS ? steps : undefined
  }
  claim(id: string, activity: Activity, worker: Pick<Worker, 'name' | 'backend'>, stepId: string | null = null): Run {
    return this.transaction(() => {
      if (activity === 'plan') return this.claimPlanner(id, worker)
      if (activity !== 'execute') throw new HttpError(410, 'Independent Reason execution was replaced by Commander')
      const reporting = stepId !== null && isReportStep(this.node<Step>(id, stepId, 'step'))
      const p = reporting ? this.project(id) : this.active(id)
      if (reporting && !['active', 'completed'].includes(p.status)) throw new HttpError(409, 'Project is stopped')
      let step: Step | undefined
      if (activity === 'execute') {
        if (!stepId) throw new HttpError(422, 'Step required')
        step = this.node<Step>(id, stepId, 'step')
        if (!['pending', 'paused'].includes(step.status) || step.replacementPending || !this.stepReady(step)) throw new HttpError(409, 'Step is not claimable')
        if (!reporting && this.node<Goal>(id, step.goalId, 'goal').status !== 'open') throw new HttpError(409, 'Step goal is closed')
      }
      const paused = step?.status === 'paused' ? this.runsByStatus('paused', id).find(r => r.stepId === stepId) : undefined
      if (paused && (paused.worker !== worker.name || paused.backend !== worker.backend)) throw new HttpError(409, 'Resume must keep the original worker and backend')
      if (paused?.pendingTools.length) throw new HttpError(409, 'Unconfirmed tool results prevent automatic resume')
      if (this.runs(id, {stepId:stepId!,statuses:['running','unknown'],limit:1}).length) throw new HttpError(409, 'Step already has an unsettled execution')
      const capacity = this.planningCapacity(id, this.stepLimit(), step!.graphId ?? undefined)
      if (!paused && capacity.remainingSteps === 0) throw new HttpError(409, 'Graph execution Step limit reached', { code: 'STEP_LIMIT_REACHED', planningCapacity: capacity })
      const run: Run = paused ?? { id: `run-${randomUUID()}`, projectId: id, stepId, activity, worker: worker.name, backend: worker.backend, status: 'running', startedAt: now(), endedAt: null,
        ...(step?.predecessorRunId ? { predecessorRunId: step.predecessorRunId, handoff: step.handoff } : {}),
        baseRevision: p.planningRevision, deliveredGraphCursor: Number(this.db.prepare('SELECT COALESCE(MAX(id),0) AS value FROM events WHERE project_id=?').get(id)?.value ?? 0), checkpoint: null, pendingTools: [], error: null, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
        boundStepVersion: step?.planVersion ?? 1 }
      run.status = 'running'; run.endedAt = null; delete run.cancelReason; delete run.timedOut
      run.deliveredGraphCursor ??= Number(this.db.prepare('SELECT COALESCE(MAX(id),0) AS value FROM events WHERE project_id=?').get(id)?.value ?? 0)
      this.saveRun(run)
      if (step) { step.status = 'running'; step.worker = worker.name; if (!paused) step.attempts++; this.saveNode(step); this.markStepSurfacesInProgress(step) }
      this.event(id, `${activity}.started`, step ?? null, { runId: run.id, factSeq: run.planningFactSeq, endedSeq: run.planningEndedSeq, criticalSeq: run.planningCriticalSeq }); return run
    })
  }
  finishRun(runId: string, status: Run['status'], error: string | null = null, cancelReason: string | null = null) {
    return this.transaction(() => {
      const run = this.run(runId)
      if (run.status !== 'running') return run
      run.timedOut=run.timedOut===true||run.failureCode==='TIMEOUT'
      if(status==='cancelled'||cancelReason!==null){
        const assignment=this.assignment(run),goal=assignment?this.node<Goal>(run.projectId,assignment.goalId,'goal'):undefined
        const stoppedStep=run.stepId&&assignment?.status==='cancelled'?this.db.prepare("SELECT json_extract(data,'$.cancelReason') AS reason FROM events WHERE project_id=? AND node_id=? AND type='step.completed' ORDER BY id DESC LIMIT 1").get(run.projectId,run.stepId)?.reason:null
        run.cancelReason=typeof stoppedStep==='string'?stoppedStep:assignment?.handoffPending?'handoff':goal&&goal.status!=='open'?'goal_'+goal.status:cancelReason
      }
      if (run.activity === 'plan') {
        const planner = this.assignment(run) as GraphPlanner
        if(status==='succeeded'&&run.processedGraphCursor!==undefined)planner.cursor.acknowledged=Math.max(planner.cursor.acknowledged,run.processedGraphCursor)
        delete run.processedGraphCursor
        planner.failureCount=status==='failed'?(planner.failureCount??0)+1:status==='succeeded'?0:planner.failureCount
        const relaying=status==='cancelled'&&planner.status==='parked'&&!!planner.handoffPending
        if(relaying)delete planner.handoffPending
        planner.status = planner.status==='done'?'done':planner.status==='cancelled'?'cancelled':status==='failed'&&!recoverableModelFailure(run.failureCode)&&(planner.failureCount??0)>=3?'blocked':relaying?'pending':planner.status==='parked'?'parked':status === 'succeeded' ? 'pending' : status === 'paused' ? 'paused' : status === 'unknown' ? 'blocked' : 'pending'
        planner.retryAfter = status === 'failed' ? Date.now() + (recoverableModelFailure(run.failureCode) ? modelRecoveryDelay(planner.failureCount??1, isPermanentCredentialFailure(run.failureCode) ? 6 : undefined) : 5000) : status === 'paused' ? planner.retryAfter : 0
        this.savePlanner(planner)
        run.status = status; run.error = error; run.endedAt = status === 'paused' ? null : now(); this.saveRun(run)
        this.forGraph(run.projectId,run.graphId!).event(run.projectId, `planner.${status}`, null, { runId })
        return run
      }
      if (run.stepId && status === 'succeeded') {
        const step = this.node<Step>(run.projectId, run.stepId, 'step')
        const finding=isReportStep(step)?this.node<Finding>(run.projectId,step.reportFindingId??step.sourceIds[0],'finding'):undefined
        if (finding ? finding.report?.runId!==run.id||(finding.version??1)<=(step.reportFindingVersion??0) : !step.factIds.length) {
          status = 'failed'
          error = isReportStep(step) ? 'Worker must save the requested report Artifact before completing the Step' : step.bootstrap ? 'Initial Mission must return at least one Fact' : 'Legion Worker must return at least one Fact before completing the Step'
        }
      }
      run.status = status; run.error = error; run.endedAt = status === 'paused' ? null : now(); this.saveRun(run)
      if (run.stepId) {
        const step = this.node<Step>(run.projectId, run.stepId, 'step')
        if (!['cancelled', 'parked'].includes(step.status)) step.status = status === 'succeeded' ? 'done' : status === 'paused' ? 'paused' : status === 'cancelled' ? 'cancelled' : 'blocked'
        step.failure = error; step.endedAt = run.endedAt; this.saveNode(step)
        if (['done', 'cancelled', 'blocked'].includes(step.status)) this.settleStepSurfaces(step, step.status === 'done' ? 'done' : 'discovered')
        this.event(run.projectId, `execute.${status}`, step, { runId, error, cancelReason: run.cancelReason ?? null })
        if (!['running', 'paused', 'unknown'].includes(status)) this.releaseReplacement(step)
      } else {
        const p = this.project(run.projectId)
        if (status === 'succeeded') {
          p.decidedRevision = Math.max(p.decidedRevision, run.baseRevision); p.retryAfter = 0
          p.acknowledgedFactSeq = run.planningFactSeq ?? p.factSeq; p.acknowledgedEndedSeq = run.planningEndedSeq ?? p.endedSeq
          p.acknowledgedCriticalSeq = run.planningCriticalSeq ?? p.criticalSeq ?? 0
          p.acknowledgedEvidenceSeq = Math.max(p.acknowledgedEvidenceSeq ?? 0, run.processedEvidenceSeq ?? run.planningEvidenceSeq ?? run.planningFactSeq ?? 0)
          p.acknowledgedHintSeq = Math.max(p.acknowledgedHintSeq ?? 0, run.processedHintSeq ?? run.planningHintSeq ?? 0)
          p.initialPlanningPending = false; p.planningRetryPending = false
        } else { p.retryAfter = Date.now() + 5000; p.planningRetryPending = true }
        this.saveProject(p); this.event(p.id, `decide.${status}`, null, { runId, error, baseRevision: run.baseRevision,
          factSeq: run.planningFactSeq, endedSeq: run.planningEndedSeq, evidenceSeq: p.acknowledgedEvidenceSeq, hintSeq: p.acknowledgedHintSeq ?? 0, retryAfter: p.retryAfter })
      }
      return run
    })
  }
  checkpoint(runId: string, checkpoint: Json) { this.transaction(() => { const run = this.run(runId); run.checkpoint = checkpoint; this.saveRun(run) }) }
  runEvent(runId: string, type: string, data: Json, recordAudit = true) {
    this.transaction(() => {
      this.run(runId)
      const timestamp = now()
      const safeData = data
      const inserted = this.stmt('INSERT INTO run_events(run_id,type,data,created_at) VALUES (?,?,?,?)').run(runId, type, JSON.stringify(safeData), timestamp)
      const value = safeData && typeof safeData === 'object' && !Array.isArray(safeData) ? safeData as Record<string, Json> : {}
      const event: { [key: string]: Json } = { event_uid: `native-${inserted.lastInsertRowid}`, run_sequence: Number(inserted.lastInsertRowid), timestamp, kind: type, data: safeData }
      if (type === 'tool.started') { event.kind = 'tool.started'; event.title = value.name ?? null; event.call_id = value.id ?? null; event.arguments = value.arguments ?? null }
      if (type === 'tool_execution_end') { event.kind = 'tool.completed'; event.title = value.toolName ?? null; event.call_id = value.toolCallId ?? null; event.error = value.isError ?? false; event.content = JSON.stringify(value.result ?? null) }
      const projected = recordAudit ? conversationAuditEvents(event) : []
      if (projected.length) {
        const metadata = JSON.parse(String(this.stmt('SELECT data FROM audit_runs WHERE id=?').get(runId)!.data))
        this.audit(metadata, projected)
      }
    })
  }
  metricStart(runId: string, callId: string, kind: string) {
    this.stmt('INSERT OR IGNORE INTO run_metrics VALUES (?,?,?,?,NULL)').run(runId, callId, kind, Date.now())
  }
  metricEnd(runId: string, callId: string) {
    this.stmt('UPDATE run_metrics SET ended=? WHERE run_id=? AND call_id=? AND ended IS NULL').run(Date.now(), runId, callId)
  }
  runCosts(runId: string) {
    const run = this.run(runId), end = run.endedAt ? Date.parse(run.endedAt) : Date.now(), start = Date.parse(run.startedAt)
    const metrics = this.db.prepare('SELECT kind,started,ended FROM run_metrics WHERE run_id=? ORDER BY started').all(runId) as {kind:string;started:number;ended:number|null}[]
    const sum = (kind: string) => metrics.filter(row=>row.kind===kind).reduce((total,row)=>total+Math.max(0,(row.ended ?? end)-row.started),0)
    let covered=0,cursor=start
    for (const row of metrics) { const left=Math.max(start,row.started),right=Math.min(end,row.ended ?? end); covered+=Math.max(0,right-Math.max(cursor,left)); cursor=Math.max(cursor,right) }
    const tokens={input:run.inputTokens,output:run.outputTokens,cacheRead:run.cacheReadTokens,cacheWrite:run.cacheWriteTokens}
    return {runId,projectId:run.projectId,status:run.status,tokens,totalTokens:Object.values(tokens).reduce((a,b)=>a+b,0),cacheHitRate:cacheHitRate(tokens.input,tokens.cacheRead,tokens.cacheWrite),wallMs:Math.max(0,end-start),modelMs:sum('model'),toolMs:sum('tool'),platformMs:sum('platform'),waitOrUninstrumentedMs:Math.max(0,end-start-covered),instrumented:metrics.length>0,incompleteCalls:metrics.filter(row=>row.ended===null).length,imageTokenBreakdown:null}
  }
  toolStarted(runId: string, callId: string, data: Json, recordAudit = true) {
    return this.transaction(() => {
      const run = this.run(runId)
      if (run.status !== 'running') throw new HttpError(409, 'Run is not running')
      if (run.pendingTools.includes(callId)) throw new HttpError(409, 'Tool already started')
      run.pendingTools.push(callId); this.saveRun(run); this.runEvent(runId, 'tool.started', data, recordAudit)
      const name = String((data as Record<string, Json>).name ?? '')
      this.metricStart(runId, callId, name.startsWith('tsecbench_') ? 'platform' : 'tool')
    })
  }
  toolEnded(runId: string, callId: string, data: Json) {
    this.transaction(() => { const run = this.run(runId); run.pendingTools = run.pendingTools.filter(id => id !== callId); this.saveRun(run); this.metricEnd(runId, callId); this.runEvent(runId, 'tool.ended', data) })
  }
  recover() {
    for (const run of this.runsByStatus('running')) this.finishRun(run.id, 'unknown', run.pendingTools.length ? 'Process stopped with an unconfirmed tool result; do not replay automatically' : 'Process stopped before run completion')
  }
}
