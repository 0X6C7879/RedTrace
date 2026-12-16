/**
 * RedTrace Plugin Manager plugin: the "everything is a plugin" control plane.
 * Owns the plugin catalog (kernel infra entries from the Cordis profile, the
 * RedTrace feature plugins, the task presets, and user-added plugins), the
 * persistent manifest, the runtime lifecycle — fibers are mounted and disposed
 * live, no process restart — and the /__redtrace/plugins HTTP API behind the
 * Web UI plugins page.
 *
 * Kernel entries are mounted by the Cordis profile and shown read-only; the
 * manager itself mounts every RedTrace plugin, so start/stop survives restart
 * through the manifest.
 * @module redtrace-plugins
 */

import { FIXED_ROLES } from './roles.js'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { CordisFiber, RuntimeConfig, RuntimeContext, TaskType } from './types.js'
import { load, repoRoot } from './loader.js'
import { userPluginFiles } from './plugin-files.js'
import { state } from './state.js'
import { TASK_PLUGINS } from './task-plugins.js'
import * as core from './core.js'
import * as domain from './domain.js'
import * as scheduler from './scheduler.js'
import * as credentials from './credentials.js'
import * as attachment from './attachment.js'
import * as fileReferences from './file-references.js'

export const name = 'redtrace-plugins'
export const inject = ['webServer']

export type PluginCategory = 'kernel' | 'core' | 'feature' | 'preset' | 'user'
export type PluginStatus = 'running' | 'pending' | 'stopped' | 'error'
export type PluginSource = 'kernel' | 'builtin' | 'user'

/** A plugin the manager knows about but never mounts itself (profile-owned). */
interface KernelEntry {
  id: string
  label: string
  description: string
  intro: string
}

/** A RedTrace plugin the manager mounts as a child fiber, or a session-scoped
 * DSH native capability the execution toolchain mounts into each Execute
 * agent while its catalog entry runs (no host-plane module of its own). */
interface ManagedEntry {
  id: string
  label: string
  description: string
  intro: string
  category: 'core' | 'feature'
  /** Host-plane Cordis plugin module; omitted for session-scoped capabilities. */
  module?: unknown
  /** Module path shown in the UI. */
  modulePath: string
  /** Receive the full RuntimeConfig (domain and scheduler need it). */
  needsRuntimeConfig?: boolean
  /** Stopping this plugin removes the management plane itself. */
  protectStop?: boolean
  /** Boots stopped unless the manifest's enabled list names it. */
  defaultOff?: boolean
}

/** A task preset: enabled/disabled gates dispatch, the scheduler mounts it per agent. */
interface PresetEntry {
  id: string
  label: string
  description: string
  intro: string
  category: 'preset'
  preset: TaskType
}

/** A plugin added at runtime through the API; module path is repo-relative. */
export interface UserEntry {
  id: string
  label?: string
  description?: string
  module: string
  config?: Record<string, unknown>
  enabled?: boolean
}

export interface PluginManifest {
  version: 1
  /** Ids of catalog plugins that must stay unmounted at boot. */
  disabled?: string[]
  /** Ids of default-off catalog plugins the user opted into. */
  enabled?: string[]
  /** Optional bundled plugins removed from the installed catalog. */
  removed?: string[]
  user?: UserEntry[]
}

export interface PluginView {
  id: string
  label: string
  description: string
  /** The longer introduction shown in the detail popover. */
  intro: string | null
  category: PluginCategory
  source: PluginSource
  installed: boolean
  status: PluginStatus
  module: string | null
  config: Record<string, unknown> | null
  canStop: boolean
  canUninstall: boolean
  error: string | null
  taskSelectable?: boolean
  taskAllowed?: boolean
}

const KERNEL: readonly KernelEntry[] = [
  {
    id: 'webserver', label: 'Web Server', description: 'HTTP 服务与 API 反代入口',
    intro: '内置 HTTP 服务,托管 Web UI 的静态资源,并把未匹配的请求反代给后端 API。插件管理接口也注册在这台服务上。',
  },
  {
    id: 'llm-pi-ai', label: 'LLM pi-ai', description: '多 Provider 模型适配层',
    intro: '多 Provider 模型适配层。Worker 的 provider/model 路由在这里解析,Provider 配置变更实时生效。',
  },
  {
    id: 'token-meter', label: 'Token Meter', description: 'Token 计量',
    intro: 'Token 计量服务,统计各会话与任务的模型调用消耗。',
  },
  {
    id: 'compaction-basic', label: 'Compaction Basic', description: '基础上下文压缩',
    intro: '基础上下文压缩。长会话超出预算时归纳早期消息,让上下文保持在可用范围内。',
  },
  {
    id: 'compaction-tool-result-pruner', label: 'Compaction Tool Result Pruner', description: '工具结果裁剪压缩',
    intro: '工具结果压缩。裁剪过大的工具输出,避免单次调用占满上下文窗口。',
  },
  {
    id: 'subprocess', label: 'Subprocess', description: '本地子进程执行',
    intro: '本地子进程执行服务,为 agent 提供受控的命令执行能力。',
  },
  {
    id: 'sessions', label: 'Sessions', description: 'JSONL 会话持久化',
    intro: 'JSONL 会话持久化。把每个会话的消息与事件落盘,支持回放与审计。',
  },
  {
    id: 'session-checkpoints', label: 'Session Checkpoints', description: '会话检查点策略',
    intro: '会话检查点策略,在关键节点保存会话快照,用于恢复与对比。',
  },
]

const MANAGED: readonly ManagedEntry[] = [
  ...TASK_PLUGINS.map(entry => ({ ...entry, category: 'feature' as const })),
  { id: 'redtrace-critical-events', label: '关键事件调度', category: 'feature', modulePath: 'packages/redtrace-engine/src/scheduler.ts', description: '运行时验证的关键事件提前规划', intro: '只消费平台确认或运行时验证的能力、路由及失效信号；停用后保留原 Fact＋Step 结束契约，不删除证据。' },
  { id: 'redtrace-knowledge', label: '离线知识检索', category: 'feature', modulePath: 'packages/redtrace-engine/src/knowledge.ts', description: '主动查询离线 CVE、组件版本与本地模板/PoC', intro: '模型按需调用 knowledge_search：query 为 CVE 或组件名，可传 version/vendor/cpe；knowledge_read 读详情。工具描述显示库的绝对路径；无版本可查相关漏洞，不被动检索、不下载、不扫描、不自动执行 PoC。' },

  {
    id: 'redtrace-core', label: 'RedTrace Core', category: 'core', module: core, protectStop: true,
    modulePath: 'packages/redtrace-dsh/lib/core.js',
    description: '最小运行内核',
    intro: '整个运行时的最小内核:装配 agent 循环、会话、模型调用、工具注册与系统提示词。其余全部能力都以插件形式叠加在这层之上。',
  },
  {
    id: 'redtrace-webshell', label: 'WebShell', category: 'feature', defaultOff: true,
    modulePath: 'packages/redtrace-dsh/lib/webshell.js',
    description: 'WebShell 通道族',
    intro: 'WebShell 能力插件:提供通道连通性探测工具;默认关闭以精简初始工具面,按需开启后 remote.command / remote.file.* 动词复用 WebShell 通道。',
  },
  {
    id: 'redtrace-c2', label: 'C2', category: 'feature', defaultOff: true,
    modulePath: 'packages/redtrace-dsh/lib/c2.js',
    description: 'C2 通道族',
    intro: 'C2 能力插件:提供 listener 创建、payload 生成与会话查询工具;默认关闭以精简初始工具面,按需开启后 remote.command / remote.file.* 动词复用 C2 会话通道。',
  },
  {
    id: 'redtrace-web', label: 'Web', category: 'feature',
    modulePath: 'vendor/deepseek-harness/packages/web/tool-web/lib/index.js',
    description: '网页搜索与抓取',
    intro: 'DSH 原生 Web 能力:web_search 走 dsh-web-search-free 免费多引擎检索(TinyFish/AnySearch/Exa/Tavily 等,按顺序自动 fallback,引擎 Key 经 common_env 环境变量提供,如 TINYFISH_API_KEY),web_fetch 抓取公开 HTTP(S) 页面。插件开关对运行中的 Execute 会话生效。',
  },
  {
    id: 'redtrace-jobs', label: '后台任务', category: 'feature',
    modulePath: 'vendor/deepseek-harness/packages/jobs/tool-jobs/lib/index.js',
    description: '后台任务管理与完成通知',
    intro: 'DSH 原生后台任务:bash 的 run_in_background 把长耗时命令(nmap、nuclei、ffuf 等)登记为任务,模型用 job_output / job_list / job_kill 跟进,完成后自动收到通知,不必 sleep 轮询。任务随所属会话结束自动清理。',
  },
  {
    id: 'redtrace-terminal', label: 'DSH Terminal', category: 'feature', defaultOff: true,
    modulePath: 'vendor/deepseek-harness/packages/experimental/tool-terminal/lib/index.js',
    description: '交互式 PTY 终端',
    intro: 'DSH 原生交互终端:terminal_open(type=shell) 返回 sessionId,同一 Worker Run 内用 terminal_send / read / signal / close / list 多次交互,保留 shell 的 cwd/env。默认关闭,需交互式 PTY 时按需开启;一次性命令使用原生 shell 工具,长命令使用后台任务。',
  },
  {
    id: 'redtrace-session-probe', label: '会话能力探测', category: 'feature',
    modulePath: 'packages/redtrace-engine/src/operation-execution.ts',
    description: '按需验证会话真实能力与基础主机信息',
    intro: '仅在 Step 声明 remote.session.probe 时执行最小信息探测；自报能力与 Runtime 验证能力分开保存，重连后需重新验证。',
  },
  {
    id: 'redtrace-pivot', label: '受管网络路径', category: 'feature',
    modulePath: 'packages/redtrace-engine/src/pivot-runtime.ts',
    description: 'SSH Forward、Chisel 与 Ligolo 生命周期管理',
    intro: '建立方向明确的 TCP/UDP Route Resource,管理隧道进程、依赖、实际端点验证与清理。Worker 在所属项目范围内自主建路，保留资源归属、lease/fencing 和实际端点验证；停止插件后工具与派发入口同步消失。',
  },
  {
    id: 'redtrace-fs-search', label: '工作区搜索', category: 'feature', defaultOff: true,
    modulePath: 'vendor/deepseek-harness/packages/fs/tool-fs-search/lib/index.js',
    description: 'glob 与 grep 工具',
    intro: 'DSH 原生文件搜索:glob / grep 直接搜索当前工作区,内置结果上限、超时与大结果 spill。默认关闭以收敛执行器工具面(Shell 可直接用 rg/find),代码审计任务按需开启。',
  },
  {
    id: 'redtrace-spill', label: '大结果落盘', category: 'feature',
    modulePath: 'vendor/deepseek-harness/packages/spill/spill-policy/lib/index.js',
    description: '超大工具结果落盘预览',
    intro: 'General / Soldier 使用 DSH 原生 Spill：先保存原文，仅折叠连续完全相同的行并标注次数；不改 Payload、错误或独有线索。保留 12500 token 预算与原文回读指引，读取原文不再次去重。Commander 不挂载执行工具。',
  },
  {
    id: 'redtrace-tool-timeout', label: '工具超时', category: 'feature',
    modulePath: 'vendor/deepseek-harness/packages/guard/timeout-policy/lib/index.js',
    description: '工具调用统一超时控制',
    intro: 'DSH 原生工具超时策略:为声明了超时预算的工具(web、文件搜索等)统一武装截止时间,超时以结构化错误返回而不是悬挂到任务级超时。',
  },
  {
    id: 'redtrace-credentials', label: 'Credentials', category: 'feature', module: credentials,
    modulePath: 'packages/redtrace-dsh/lib/credentials.js', defaultOff: true,
    description: '凭据文档服务',
    intro: 'DSH 原生凭据服务:从 $DSH_HOME/.credentials.yaml 与项目 / 用户 .env 解析凭据引用(如 Web 搜索的 DEEPSEEK_API_KEY),不回写进程环境。RedTrace 自身的 Provider 密钥仍由配置文件管理,二者互不影响。',
  },
  {
    id: 'redtrace-attachment', label: 'Attachment', category: 'feature', module: attachment,
    modulePath: 'packages/redtrace-dsh/lib/attachment.js', protectStop: true,
    description: '二进制附件持久化服务',
    intro: 'DSH 原生附件服务:工具截图先验证并存入内容寻址存储,消息中只保留附件引用。原生模型图像输入依赖此服务,不可停止。',
  },
  {
    id: 'redtrace-file-references', label: 'File References', category: 'feature', module: fileReferences,
    modulePath: 'packages/redtrace-dsh/lib/file-references.js', defaultOff: true,
    description: '@ 文件引用发现服务',
    intro: 'DSH 原生文件引用服务:为交互界面提供 @ 路径补全候选,让消息按路径引用工作区文件而不是内联内容。无头 Worker 不输入 @,仅在接入交互前端或自定义插件时有用。',
  },
  {
    id: 'redtrace-lsp', label: 'LSP', category: 'feature',
    modulePath: 'vendor/deepseek-harness/packages/lsp/tool-lsp/lib/index.js', defaultOff: true,
    description: '语言服务器代码导航',
    intro: 'DSH 原生 LSP:lsp 工具提供 goToDefinition / findReferences / goToImplementation / hover 精确导航,预置 typescript-language-server、pyright-langserver、clangd 三个服务端,只挂载本机已安装的部分,一个都没有时该工具不出现。适合代码审计任务,按需开启。',
  },
  {
    id: 'redtrace-domain', label: 'Domain', category: 'feature', module: domain, protectStop: true,
    needsRuntimeConfig: true, modulePath: 'packages/redtrace-dsh/lib/domain.js',
    description: '共享运行状态与 MCP 生命周期',
    intro: '初始化插件共享运行状态,挂载并热重载 MCP 客户端。Worker、任务限额和 Provider 配置由 Engine 宿主管理。',
  },
  {
    id: 'redtrace-scheduler', label: 'Scheduler', category: 'feature', module: scheduler,
    needsRuntimeConfig: true, modulePath: 'packages/redtrace-dsh/lib/scheduler.js',
    description: 'FGS 引擎调度器',
    intro: '托管 FGS 引擎的调度循环:按 Worker 的资格、优先级与并发上限认领 Decide/Execute 活动,派发给对应的 Agent 会话并跟踪其生命周期。停止后运行中的活动进入暂停,且不再认领新任务。',
  },
]

const PRESETS: readonly PresetEntry[] = FIXED_ROLES.map(role => ({ id: 'redtrace-' + role, label: role + ' 预设', category: 'preset', preset: role, description: 'Legion ' + role + ' Mission', intro: role === 'commander' ? 'Benchmark 全局题目状态与资源调度；不参与实例、解题或 flag 提交生命周期。' : '共享 FGS 的独立 DSH 角色会话，保留原生工具与执行隔离。' }))

const ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,47}$/
const SETTLE_TIMEOUT_SECONDS = 10
const BODY_LIMIT = 1024 * 1024

export class PluginError extends Error {}

function delay(seconds: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, seconds * 1000))
}

/** A mounted plugin: its fiber plus the promise tracking activation. */
interface Mounted {
  fiber: CordisFiber
  settled: Promise<void>
}

export class PluginManager {
  private manifest: PluginManifest = { version: 1 }
  private readonly mounted = new Map<string, Mounted>()
  private readonly statuses = new Map<string, PluginStatus>()
  private readonly errors = new Map<string, string>()

  private readonly root: string
  private readonly loadModule: (relative: string) => Promise<unknown>

  constructor(
    private readonly ctx: RuntimeContext,
    private readonly config: RuntimeConfig,
    /** Repo root for module resolution and the user plugins/ directory; tests inject a tmp root. */
    root: string = repoRoot,
    loadModule: (relative: string) => Promise<unknown> = load,
    /** Native engine modules use the same real Cordis fibers and management contracts. */
    private readonly replacements: Readonly<Record<string, unknown>> = {},
    private readonly onChange: () => void | Promise<void> = () => {},
  ) {
    // The loader's repoRoot URL carries a trailing slash; normalize so prefix
    // checks (inside-repo, inside plugins/) compare cleanly.
    this.root = path.resolve(root)
    this.loadModule = loadModule
  }

  get manifestPath(): string {
    const configured = this.config.pluginsManifest
      ?? (process.env.REDTRACE_DSH_SETTINGS !== undefined
        ? path.join(path.dirname(process.env.REDTRACE_DSH_SETTINGS), 'plugins.json')
        : undefined)
    return configured ?? path.join(this.config.sessionRoot ?? this.root, 'plugins.json')
  }

  get userPluginsDir(): string {
    return path.join(this.root, 'plugins')
  }

  /** Mount the enabled catalog plugins in dependency order; a plugin that
   * never activates (missing service) settles as 'pending' instead of
   * blocking boot. */
  async boot(): Promise<void> {
    await this.readManifest()
    const retired = new Set(['redtrace-http', 'redtrace-browser-http', 'redtrace-scout'])
    if ([...(this.manifest.disabled ?? []), ...(this.manifest.enabled ?? [])].some(id => retired.has(id))) {
      this.manifest.disabled = (this.manifest.disabled ?? []).filter(id => !retired.has(id))
      this.manifest.enabled = (this.manifest.enabled ?? []).filter(id => !retired.has(id))
      await this.writeManifest()
    }
    const disabled = new Set(this.manifest.disabled ?? [])
    const enabled = new Set(this.manifest.enabled ?? [])
    const removed = new Set(this.manifest.removed ?? [])
    // Preset gates are computed before any plugin mounts: the scheduler
    // replacement dispatches during boot and must not bypass a disabled
    // preset in the window before the post-loop sync.
    for (const entry of PRESETS) {
      this.statuses.set(entry.id, disabled.has(entry.id) ? 'stopped' : 'running')
    }
    for (const entry of MANAGED) {
      if (removed.has(entry.id) || (entry.protectStop !== true && (disabled.has(entry.id) || (entry.defaultOff === true && !enabled.has(entry.id))))) {
        this.statuses.set(entry.id, 'stopped')
        continue
      }
      await this.mountManaged(entry, true)
      // redtrace-domain initializes the shared state the presets live in;
      // gate them before the scheduler replacement mounts and dispatches.
      if (entry.id === 'redtrace-domain') await this.syncPresets()
    }
    await this.syncPresets()
    for (const user of this.manifest.user ?? []) {
      this.statuses.set(user.id, user.enabled === false ? 'stopped' : 'pending')
      if (user.enabled !== false) await this.mountUser(user, false)
    }
  }

  private async syncPresets(): Promise<void> {
    const shared = state()
    if (shared) for (const entry of PRESETS) {
      if (this.statuses.get(entry.id) === 'stopped') shared.presets.delete(entry.preset)
      else shared.presets.add(entry.preset)
    }
    await this.onChange()
  }

  private async readManifest(): Promise<void> {
    try {
      const raw = await readFile(this.manifestPath, 'utf8')
      const parsed = JSON.parse(raw) as PluginManifest
      const hasList = parsed !== null && typeof parsed === 'object'
        && (Array.isArray(parsed.disabled) || Array.isArray(parsed.enabled) || Array.isArray(parsed.user) || Array.isArray(parsed.removed))
      if (hasList) {
        this.manifest = {
          version: 1,
          disabled: Array.isArray(parsed.disabled) ? [...new Set(parsed.disabled.filter(v => typeof v === 'string'))] : [],
          enabled: Array.isArray(parsed.enabled) ? [...new Set(parsed.enabled.filter(v => typeof v === 'string'))] : [],
          user: Array.isArray(parsed.user) ? parsed.user : [],
          ...(Array.isArray(parsed.removed) ? { removed: [...new Set(parsed.removed.filter(id =>
            MANAGED.some(entry => entry.id === id && entry.protectStop !== true)))] } : {}),
        }
        const aliases: Record<string,string> = {'redtrace-planner':'redtrace-general','redtrace-worker':'redtrace-soldier','redtrace-leader':'redtrace-soldier','redtrace-operator':'redtrace-soldier'}
        for(const key of ['disabled','enabled'] as const)this.manifest[key]=[...new Set(this.manifest[key]!.map(id=>aliases[id]??id))]
        return
      }
    } catch {
      // missing or corrupt manifest: fall through to defaults
    }
    this.manifest = { version: 1 }
  }

  private async writeManifest(next: PluginManifest = this.manifest): Promise<void> {
    const target = this.manifestPath
    const tmp = `${target}.tmp`
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
    await rename(tmp, target)
    this.manifest = next
  }

  private async mountManaged(entry: ManagedEntry, awaitSettle: boolean): Promise<void> {
    if (this.mounted.has(entry.id)) return
    // Session-scoped capabilities have no host-plane fiber: the execution
    // toolchain mounts their stack per Execute agent while this entry runs.
    if (entry.module === undefined) {
      this.statuses.set(entry.id, 'running')
      return
    }
    const config = entry.needsRuntimeConfig === true ? this.config : undefined
    try {
      const mounted = this.mount(entry.id, this.replacements[entry.id] ?? entry.module, config)
      if (awaitSettle) {
        await Promise.race([mounted.settled, delay(SETTLE_TIMEOUT_SECONDS)])
      }
    } catch (error) {
      this.statuses.set(entry.id, 'error')
      this.errors.set(entry.id, message(error))
    }
  }

  private mount(id: string, module: unknown, config: unknown): Mounted {
    this.statuses.set(id, 'pending')
    this.errors.delete(id)
    const fiber = this.ctx.plugin(module, config)
    const settled = Promise.resolve(fiber.await()).then(
      () => {
        if (this.mounted.get(id)?.fiber === fiber && this.statuses.get(id) === 'pending') this.statuses.set(id, 'running')
      },
      error => {
        if (this.mounted.get(id)?.fiber !== fiber) return
        this.statuses.set(id, 'error')
        this.errors.set(id, message(error))
      },
    )
    const mounted: Mounted = { fiber, settled }
    this.mounted.set(id, mounted)
    return mounted
  }

  private async mountUser(user: UserEntry, awaitSettle: boolean): Promise<void> {
    if (this.mounted.has(user.id)) return
    try {
      const module = await this.loadModule(user.module)
      const mounted = this.mount(user.id, resolvePluginModule(module), user.config ?? undefined)
      if (awaitSettle) {
        await Promise.race([mounted.settled, delay(SETTLE_TIMEOUT_SECONDS)])
      }
    } catch (error) {
      this.statuses.set(user.id, 'error')
      this.errors.set(user.id, message(error))
    }
  }

  list(): PluginView[] {
    const views: PluginView[] = KERNEL.map(entry => ({
      id: entry.id,
      label: entry.label,
      description: entry.description,
      intro: entry.intro,
      category: 'kernel',
      source: 'kernel',
      installed: true,
      status: 'running',
      module: null,
      config: null,
      canStop: false,
      canUninstall: false,
      error: null,
    }))
    for (const entry of MANAGED) {
      const installed = !(this.manifest.removed ?? []).includes(entry.id)
      views.push({
        id: entry.id,
        label: entry.label,
        description: entry.description,
        intro: entry.intro,
        category: entry.category,
        source: 'builtin',
        installed,
        status: installed ? (this.statuses.get(entry.id) ?? 'stopped') : 'stopped',
        module: entry.modulePath,
        config: null,
        canStop: installed && entry.protectStop !== true,
        canUninstall: installed && entry.protectStop !== true,
        error: this.errors.get(entry.id) ?? null,

      })
    }
    for (const entry of PRESETS) {
      views.push({
        id: entry.id,
        label: entry.label,
        description: entry.description,
        intro: entry.intro,
        category: 'preset',
        source: 'builtin',
        installed: true,
        status: this.statuses.get(entry.id) ?? 'running',
        module: `packages/redtrace-dsh/lib/${entry.preset}.js`,
        config: null,
        canStop: true,
        canUninstall: false,
        error: this.errors.get(entry.id) ?? null,
      })
    }
    for (const user of this.manifest.user ?? []) {
      views.push({
        id: user.id,
        label: user.label ?? user.id,
        description: user.description ?? '',
        intro: user.description ?? null,
        category: 'user',
        source: 'user',
        installed: true,
        status: this.statuses.get(user.id) ?? 'stopped',
        module: user.module,
        config: user.config ?? null,
        canStop: true,
        canUninstall: true,
        error: this.errors.get(user.id) ?? null,
      })
    }
    return views
  }

  view(id: string): PluginView {
    const view = this.list().find(item => item.id === id)
    if (view === undefined) throw new PluginError(`unknown plugin: ${id}`)
    return view
  }

  /** Live running check for capability gating; pending boots count as down. */
  running(id: string): boolean {
    return this.statuses.get(id) === 'running'
  }

  /** Management stop remains a persistent veto; Reason declarations do not grant tools. */
  taskPluginAllowed(id: string): boolean {
    return TASK_PLUGINS.some(p => p.id === id) && !(this.manifest.removed ?? []).includes(id)
      && !(this.manifest.disabled ?? []).includes(id) && this.statuses.get(id) !== 'error'
  }

  availableForTask(id: string): boolean {
    return TASK_PLUGINS.some(p => p.id === id)
      ? this.running(id) && this.taskPluginAllowed(id) : this.running(id)
  }

  async start(id: string): Promise<PluginView> {
    const managed = MANAGED.find(entry => entry.id === id)
    if (managed !== undefined) {
      const next = {
        ...this.manifest,
        disabled: (this.manifest.disabled ?? []).filter(item => item !== id),
        ...(managed.defaultOff === true ? { enabled: [...new Set([...(this.manifest.enabled ?? []), id])] } : {}),
        ...(this.manifest.removed ? { removed: this.manifest.removed.filter(item => item !== id) } : {}),
      }
      await this.mountManaged(managed, true)
      await this.writeManifest(next)
      await this.syncPresets()
      return this.view(id)
    }
    const preset = PRESETS.find(entry => entry.id === id)
    if (preset !== undefined) {
      this.statuses.set(id, 'running')
      this.manifest.disabled = (this.manifest.disabled ?? []).filter(item => item !== id)
      await this.writeManifest()
      await this.syncPresets()
      return this.view(id)
    }
    const user = this.manifest.user?.find(entry => entry.id === id)
    if (user === undefined) throw new PluginError(`unknown plugin: ${id}`)
    if (!this.mounted.has(id)) {
      user.enabled = true
      await this.mountUser(user, false)
      await this.writeManifest()
    }
    return this.view(id)
  }

  async stop(id: string): Promise<PluginView> {
    if ((this.manifest.removed ?? []).includes(id)) throw new PluginError('插件未安装，请先安装')
    const managed = MANAGED.find(entry => entry.id === id)
    if (managed?.protectStop === true) throw new PluginError('受保护插件:关闭会失去 Web 管理入口')
    if (managed !== undefined) {
      await this.dispose(id)
      this.manifest.disabled = [...new Set([...(this.manifest.disabled ?? []), id])]
      this.manifest.enabled = (this.manifest.enabled ?? []).filter(item => item !== id)
      await this.writeManifest()
      await this.syncPresets()
      return this.view(id)
    }
    const preset = PRESETS.find(entry => entry.id === id)
    if (preset !== undefined) {
      this.statuses.set(id, 'stopped')
      this.manifest.disabled = [...new Set([...(this.manifest.disabled ?? []), id])]
      await this.writeManifest()
      await this.syncPresets()
      return this.view(id)
    }
    const user = this.manifest.user?.find(entry => entry.id === id)
    if (user === undefined) throw new PluginError(`unknown plugin: ${id}`)
    await this.dispose(id)
    user.enabled = false
    await this.writeManifest()
    return this.view(id)
  }

  private async dispose(id: string): Promise<void> {
    const mounted = this.mounted.get(id)
    if (mounted === undefined) {
      this.statuses.set(id, 'stopped')
      return
    }
    try {
      await mounted.fiber.dispose()
      this.mounted.delete(id)
      this.statuses.set(id, 'stopped')
      this.errors.delete(id)
    } catch (error) {
      this.statuses.set(id, 'error')
      this.errors.set(id, message(error))
      throw error
    }
  }

  /** Register a user plugin: validate, mount when enabled, persist. */
  async add(input: {
    id?: unknown
    label?: unknown
    description?: unknown
    module?: unknown
    config?: unknown
    enabled?: unknown
  }): Promise<PluginView> {
    const id = typeof input.id === 'string' ? input.id.trim() : ''
    if (!ID_PATTERN.test(id)) throw new PluginError('插件 ID 需为小写字母、数字与连字符(2-48 位)')
    const known = new Set([
      ...KERNEL.map(entry => entry.id),
      ...MANAGED.map(entry => entry.id),
      ...PRESETS.map(entry => entry.id),
      ...(this.manifest.user ?? []).map(entry => entry.id),
    ])
    if (known.has(id)) throw new PluginError(`插件 ID 已存在:${id}`)
    const modulePath = typeof input.module === 'string' ? input.module.trim() : ''
    if (modulePath === '') throw new PluginError('模块路径不能为空')
    const relative = this.resolveModule(modulePath)
    let module: unknown
    try {
      module = await this.loadModule(relative)
    } catch (error) {
      throw new PluginError(`模块加载失败:${message(error)}`)
    }
    resolvePluginModule(module)
    let config: Record<string, unknown> | undefined
    if (input.config !== undefined && input.config !== null) {
      if (typeof input.config !== 'object' || Array.isArray(input.config)) throw new PluginError('config 需为 JSON 对象')
      config = input.config as Record<string, unknown>
    }
    const description = typeof input.description === 'string' ? input.description.trim() : ''
    if (description.length > 500) throw new PluginError('简介不能超过 500 字')
    const enabled = input.enabled === false ? false : true
    const entry: UserEntry = {
      id,
      label: typeof input.label === 'string' && input.label.trim() !== '' ? input.label.trim() : undefined,
      ...(description === '' ? {} : { description }),
      module: relative,
      ...(config === undefined ? {} : { config }),
      ...(enabled ? {} : { enabled: false }),
    }
    this.manifest.user = [...(this.manifest.user ?? []), entry]
    if (enabled) {
      this.statuses.set(id, 'pending')
      try {
        await this.mountUser(entry, false)
      } catch (error) {
        this.manifest.user = this.manifest.user.filter(item => item.id !== id)
        throw new PluginError(`插件挂载失败:${message(error)}`)
      }
    } else {
      this.statuses.set(id, 'stopped')
    }
    await this.writeManifest()
    return this.view(id)
  }

  /** Bundled source stays shared; custom packages own only their plugins/ subtree. */
  async uninstall(id: string): Promise<void> {
    const managed = MANAGED.find(entry => entry.id === id)
    if (managed !== undefined && managed.protectStop !== true) {
      await this.dispose(id)
      await this.writeManifest({
        ...this.manifest,
        removed: [...new Set([...(this.manifest.removed ?? []), id])],
        disabled: (this.manifest.disabled ?? []).filter(item => item !== id),
        enabled: (this.manifest.enabled ?? []).filter(item => item !== id),
      })
      this.statuses.delete(id)
      this.errors.delete(id)
      await this.syncPresets()
      return
    }
    const user = this.manifest.user?.find(entry => entry.id === id)
    if (user === undefined) throw new PluginError('受保护的内置插件与角色预设不可卸载')
    const files = await userPluginFiles(this.root, user.module,
      (this.manifest.user ?? []).filter(entry => entry.id !== id).map(entry => entry.module), this.manifestPath)
      .catch(error => { throw new PluginError(message(error)) })
    await this.dispose(id)
    // A failed cleanup remains stopped and registered so it can be retried.
    await this.writeManifest({ ...this.manifest, user: (this.manifest.user ?? []).map(entry =>
      entry.id === id ? { ...entry, enabled: false } : entry) })
    if (files !== null) await rm(files, { recursive: true, force: true })
    await this.writeManifest({ ...this.manifest, user: (this.manifest.user ?? []).filter(entry => entry.id !== id) })
    this.statuses.delete(id)
    this.errors.delete(id)
  }

  /** Resolve a module path to a repo-relative one; absolute paths and `..`
   * traversal that escape the repository root are rejected. */
  resolveModule(modulePath: string): string {
    const absolute = path.isAbsolute(modulePath)
      ? path.resolve(modulePath)
      : path.resolve(this.root, modulePath)
    if (absolute !== this.root && !absolute.startsWith(`${this.root}${path.sep}`)) {
      throw new PluginError('模块路径必须位于仓库内')
    }
    // Normalize to forward slashes so manifest entries stay portable
    // across platforms (path.relative uses '\' on Windows).
    return path.relative(this.root, absolute).split(path.sep).join('/')
  }
}

function resolvePluginModule(module: unknown): unknown {
  if (typeof module === 'function') return module
  const candidate = module as { default?: unknown; apply?: unknown } | null
  if (candidate !== null && typeof candidate === 'object') {
    if (typeof candidate.apply === 'function') return candidate
    if (typeof candidate.default === 'function') return candidate.default
    const def = candidate.default as { apply?: unknown } | null
    if (def !== null && typeof def === 'object' && typeof def.apply === 'function') return def
  }
  throw new PluginError('模块未导出 Cordis 插件(apply 函数或插件对象)')
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

// ─── HTTP API ────────────────────────────────────────────────────────────────
// GET    /__redtrace/plugins            list
// POST   /__redtrace/plugins            add      {id, label?, module, config?, enabled?}
// POST   /__redtrace/plugins/:id/start  start (hot)
// POST   /__redtrace/plugins/:id/stop   stop  (hot)
// DELETE /__redtrace/plugins/:id        uninstall

function send(res: any, status: number, payload?: unknown): void {
  const body = payload === undefined ? '' : JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json',
    ...(body === '' ? {} : { 'content-length': Buffer.byteLength(body) }),
  })
  res.end(body)
}

async function readBody(req: any): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > BODY_LIMIT) throw new PluginError('请求体过大')
    chunks.push(chunk as Buffer)
  }
  const raw = Buffer.concat(chunks).toString('utf8')
  if (raw.trim() === '') return {}
  try {
    return JSON.parse(raw)
  } catch {
    throw new PluginError('请求体不是合法 JSON')
  }
}

async function handle(manager: PluginManager, req: any, res: any): Promise<void> {
  const url = new URL(String(req.url ?? '/'), 'http://redtrace.local')
  const segments = url.pathname.replace(/^\/+|\/+$/g, '').split('/')
  if (segments[0] !== '__redtrace' || segments[1] !== 'plugins') {
    send(res, 404, { detail: 'not found' })
    return
  }
  const rest = segments.slice(2)
  const method = String(req.method ?? 'GET').toUpperCase()
  try {
    if (method === 'GET' && rest.length === 0) {
      send(res, 200, { plugins: manager.list() })
      return
    }
    if (method === 'POST' && rest.length === 0) {
      send(res, 201, { plugin: await manager.add(await readBody(req) as Record<string, unknown>) })
      return
    }
    if (method === 'POST' && rest.length === 2 && (rest[1] === 'start' || rest[1] === 'stop')) {
      const id = decodeURIComponent(rest[0])
      const view = rest[1] === 'start' ? await manager.start(id) : await manager.stop(id)
      send(res, 200, { plugin: view })
      return
    }
    if (method === 'DELETE' && rest.length === 1) {
      await manager.uninstall(decodeURIComponent(rest[0]))
      send(res, 204)
      return
    }
    send(res, 404, { detail: 'not found' })
  } catch (error) {
    if (error instanceof PluginError) {
      send(res, 400, { detail: error.message })
      return
    }
    send(res, 500, { detail: message(error) })
  }
}

export function registerPluginRoutes(ctx: RuntimeContext, manager: PluginManager): void {
  const webServer = ctx.webServer ?? ctx.get('webServer') as RuntimeContext['webServer'] | undefined
  if (webServer === undefined) return
  webServer.register({
    kind: 'prefix',
    path: '/__redtrace/plugins',
    auth: 'anonymous',
    handler: (req, res) => {
      void handle(manager, req, res).catch(error => {
        try {
          send(res, 500, { detail: message(error) })
        } catch {
          // response already started: nothing more we can do
        }
      })
    },
  })
}

export async function apply(ctx: RuntimeContext, config: RuntimeConfig = {}): Promise<void> {
  if (config.runtime !== true) return
  if (typeof config.sessionRoot !== 'string' || config.sessionRoot.trim() === '') {
    throw new Error('redtrace plugins: sessionRoot is required')
  }
  const manager = new PluginManager(ctx, config)
  await manager.boot()
  registerPluginRoutes(ctx, manager)
}
