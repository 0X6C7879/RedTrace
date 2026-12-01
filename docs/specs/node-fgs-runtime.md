# RedTrace Node FGS Runtime

RedTrace 的默认运行时是 TypeScript、Node 24.15+ 与内置 `node:sqlite`。一个 Node 进程同时承载 FGS 存储、事件调度、旧版 HTTP 兼容层、Cordis Web 宿主和按需外围能力；启动不需要 Python。

> **退役记录（2026-09-16）**：独立的 DSH 运行时组合（`profiles/redtrace/runtime.cordis.yml`、direct/isolated/reason worker profiles、`packages/redtrace-dsh` 内的轮询 Scheduler、persona/context/contracts 预设与 Web 反代插件）已删除。`packages/redtrace-dsh` 现在只保留引擎宿主（`compat/cordis.mjs`）挂载的适配插件与共享模块；唯一入口是 `profiles/redtrace/node.cordis.yml`，由 `start-redtrace.sh` / `start-redtrace.cmd` 启动。旧 Python dispatcher 设计见 git 历史中的 `docs/specs/dispatcher-design.md`。

## 状态模型

- `Fact`：有来源、可引用的当前事实，新增后唤醒所属 Commander。
- `Goal`：根目标或子目标，保存完成状态和证据引用。
- `Step`：唯一可领取的行动单元，关联来源 Scope / Fact / Finding、目标、优先级、Worker、执行适配器与检查点。保留当前有效产出引用，展示在执行面板。
- `Finding`：面向交付的成果，引用支撑它的 Fact；可作为后续 Step 的来源或 Goal 的验收证据，新增后独立唤醒所属 Commander，不等待 Step 结束。
- `Hint` 与 `Observation`：人工输入和中间记录，不自动提升为 Fact。

SQLite 短事务原子更新图、运行归属、审计和事件序号。每个 Project 独立 Commander Session / STATE / Board / 消息 / 游标；Graph 是任务边界，General 一张主图，Benchmark 每题一张图。Commander 与 Worker 共享既有全局、项目和路由容量并发执行，没有独立 Reason/Decide 执行器。

Commander 按本项目事件和持久化消息唤醒，读 Board 摘要后按需读取 Graph 增量；legion_finish 仅确认已交付且处理过的 Project 游标。Worker 只读写所属 Graph；图页提示先进入 Commander。完整结构、API 与迁移说明见 [Project Commander 升级说明](../project-commander-20261113/GUIDE.md)。

## 实时维护接口

FGS 是实时更新的当前工作状态，不是历史档案库。Commander 独占 `manage_evidence`，操作为 `merge | delete`，对 Fact/Finding 拥有完整维护权。合并保留目标 ID，原子重定向 Step.sourceIds/factIds、Goal.evidenceIds、Finding.factIds，去重汇总必要证据与生产 Step 关联，再物理删除来源节点。Commander 可提交最终 description，Finding 另支持 title/details；省略时保留目标值，不自动保存来源正文或 details 副本。删除被未完成 Step 的输入、有效 Finding 或已达成 Goal 引用的节点返回 409 与阻塞引用清单，Commander 先修复引用；成功后清除其他引用并物理删除证据，不连带删除生产 Step 或 Run。两种操作均不可恢复。节点变更使用 expectedVersion，合并要求每个来源的 sourceVersions；冲突返回当前节点，整个事务不产生部分修改。Scope 与 Root Goal 原始描述不可改写。不自动执行语义去重；Commander 必须确认目标、题目、环境和结论一致后才能合并，并保留后续决策必需的状态与证据。

`read_graph` 只读当前状态，已合并来源或删除节点按 ID 读取返回 404。`read_graph_delta({after,limit})` 最多返回 100 个轻量事件及当前仍存在的相关节点，不返回历史正文；已删除 ID 由事件表达。按 cursor 连续翻页，读取不代表已处理，跳过的增量不能用高水位确认。HTTP 同步提供 `POST /v2/projects/:id/evidence/manage`、`GET /v2/projects/:id/graph/delta` 和各节点列表的 limit/offset 参数。HTTP revision/includeInactive 参数及 archive/restore 请求返回 422，工具 schema 不再暴露历史选项。

FGS 当前态整理在现有 schema 2 数据库内执行一次事务迁移，使用 metadata 标记完成：解析旧合并链并重定向引用，清理归档、合并、已删除 Fact/Finding 与历史字段，将 FGS 事件 payload 收敛为通知元数据。事件 ID、revision、证据/Hint 序号和确认边界保持不变，运行与审计记录继续保留。无效合并链或有效依赖丢失会回滚并报告具体节点，不猜测修复。Worker 空闲时停机升级，重启后生效；不清库，不自动生成历史图副本，也不引入日志保留或证据文件回收策略。

`update_step` 支持描述、来源、目标及执行设置。未领取 Step 可直接改；运行中同目标同权限边界用 amend，变更目标、权限或环境必须 replace。Subgoal 描述变更传播到未结束的后代 Step。替代 Step 保存 replaces/replacedBy，等待旧 Run 确认停止后才变为 pending；旧结果保留、迟到写入被拒绝。unknown 结果保持阻塞；核实后可通过 `POST /v2/projects/:id/runs/:run/resolve` 提交具体 resolution。该接口是确认记录，不替操作者核实远端副作用。

Worker 用 `sync_step({planVersion})` 接收当前 Step、祖先 Goal 和有效依赖。DSH 执行前 guard 同时检查 Run 与模型回合版本；rootCallId 调用树及嵌套工具调用继承原版本，旧批次即使执行了 sync_step 也不能继续外部动作，须下一回合生成新动作。已发出的命令不承诺追溯取消。纯证据提交和状态读取可保留已验证结果。

## FGS 图投影

画布永久节点只有 `scope / fact / finding / subgoal / goal`；General 保留原 `origin` 标识；Benchmark 使用注册表的 originId，均显示为 Scope。Goal 在创建时即以 open 状态出现，完成由引用证据的状态更新表达。Step 是持久化的执行记录，不占据永久画布节点；但未完成（pending / running / paused / blocked）的 Step 会作为仅供人工审核的虚拟临时节点叠加在画布端点上：黄色圆形、来源连虚线 `executes` 边、指向目标的 `pursues` 边，完成产出 Fact 后虚拟节点消失、由产出边接管，与旧版开放 Intent 的画布行为一致。该虚拟层由 `liveSteps` 在读取时计算，仅存在于 `/v2/projects/:id/graph` 响应中，不进入导出/快照文件，也不被 `read_graph` 等读图工具读到。

`src/fgs.ts` 在读取时投影原始记录，不建立第二份图数据库：Scope 关联目标范围；Step 的每个来源连接其全部 Fact 产出；Fact 支撑 Finding；产出关联推进的 Goal；验收证据连接 Goal；Subgoal 指向父 Goal。目标归属与验收证据分开标记，Step 结束不会自动证明 Goal 达成。取消或失败的 Step 仍保留已提交产出的来源关系。边保留 Step ID，可进入执行面板查看来源、全部产出和各次运行日志。

`GET /v2/projects/:id/graph` 只返回当前状态，不提供历史图重建或回放。FGS 事件仅保存类型、ID、revision、序号和少量操作元数据，不复制节点或项目正文。YAML Snapshot 包含当前有效的 `fgs` 节点、关系及原有执行记录，不包含已删除证据或历史图副本。画布支持按目标聚焦，轮询状态变化保留视口，节点消失时清除失效选择，窄窗口使用详情抽屉。

## 执行与恢复

所有真实 Worker 使用 DSH 原生 Agent Loop（当前 vendored 版本 `0.2.1-alpha.2`）；`dsh-llm-pi-ai` 仅负责 OpenAI Completions/Responses 与 Anthropic 协议适配。引擎不再依赖或运行 Pi Agent，旧 `backend: pi` 配置统一解析为 `dsh`。只有测试用 `provider: mock` 保留 mock 执行。Step 会话彼此隔离，Stop 保存当前活动的检查点，Resume 恢复同一 Step。进程重启会保留已提交的 Fact/Finding；没有确认结果的外部操作标记为 `unknown`，不会自动重放。

## DSH 原生能力插件

凡是 DSH 原生提供的通用 Agent 能力,不再自研 Skill/MCP;RedTrace 只保留安全任务编排(FGS、Benchmark 的 Commander / General / Soldier、General 模式的 Planner / Worker、Intent 调度、Worker/Provider 路由、Fact/Finding/Step、共享 Resource、审计)。通用能力分两类进入插件管理页(`/__redtrace/plugins`,manifest 位于 `.redtrace/plugins.json`):

**会话级能力栈**——`packages/redtrace-dsh/src/execution-tools.ts` 在每个 Execute 会话的 scoped 上下文里挂载,插件运行才挂载，启停对运行中的 Execute 会话生效。每个会话先 `isolate` 再挂载服务,并发 Execute 互不冲突,会话结束自动清理(后台任务、PTY、spill 文件句柄随会话销毁):

| 插件 | 挂载的 DSH 包 | 模型得到的工具 |
|---|---|---|
| `redtrace-web` | `web` + `web-search-deepseek` + `web-fetch-http` + `tool-web` | `web_search`(密钥 `DEEPSEEK_API_KEY`)/ `web_fetch` |
| `redtrace-jobs` | `jobs-local` + `tool-jobs` | `job_output` / `job_list` / `job_kill`,bash `run_in_background` |
| `redtrace-terminal` (DSH Terminal) | `terminal` + `terminal-bash` + `experimental/tool-terminal` | `terminal_open/send/read/signal/close/list`，复用 `sessionId` |
| `redtrace-fs-search` | `tool-fs-search` | `glob` / `grep` |
| `redtrace-spill` | `spill-local` + `spill-policy`(12500 tokens，Explore / Bootstrap only) | 大结果落盘 + 预览与取回指引 |
| `redtrace-tool-timeout` | `tool-call-timeout-policy` | 声明超时预算的工具统一截止 |
| `redtrace-lsp` | `lsp` + `lsp-stdio` + `tool-lsp` | `lsp`(goToDefinition 等;只挂载本机已安装的语言服务器,一个都没有则整栈跳过) |

交互终端仅保留 DSH 原生实现：Linux/macOS 使用 bash，Windows 使用 pwsh；同一 Agent 内保留 cwd/env 与交互进程，所属 Agent 销毁或插件停止后由 DSH 清理，不跨 Step、Run 或重启恢复。旧版未完成 Step 的 `remote.terminal.*` 声明在启动时自动移除，其它依赖和历史记录保留；旧 terminal Resource 仅保留离线历史，不再新建。

前六项默认开启;LSP 默认关闭,在插件页开启；PTC 已移除，所有工具均使用原生调用。direct 档案下 terminal 挂非受限 sandbox-policy(danger-full-access),isolated 档案继承 workspace-write。Commander 会话不挂执行工具链,能力栈同样仅限 Execute。

**宿主层服务插件**——由插件管理器作为子 Fiber 挂载、对全局生效,按服务生命周期管理:

| 插件 | 提供的服务 | 说明 |
|---|---|---|
| `redtrace-credentials` | `ctx.credentials` | DSH 凭据文档(`$DSH_HOME/.credentials.yaml` + `.env` 回退),供 web 搜索等解析 `DEEPSEEK_API_KEY`;与 RedTrace 自管 Provider 密钥互不影响 |
| `redtrace-attachment` | `ctx.attachments` | 原生图像附件存储；工具截图先入库再以 attachment 引用送入模型，必需且不可停止 |
| `redtrace-file-references` | `ctx.fileReferences` | `@` 路径补全服务,为交互前端预留 |

manifest 语义:默认开启的插件用 `disabled` 记录停用;默认关闭的用 `enabled` 记录开启,重启后按 manifest 恢复。PTC 不再注册、挂载或恢复；上游 vendor 中的代码保留，不属于 RedTrace 可启用插件。

插件页的垃圾桶入口需确认后卸载；「安装插件」提供内置插件恢复与本地 Cordis 模块注册，后者不会下载或复制模块文件。可选内置插件卸载后用 `removed` 记录未安装状态，并清除其 `enabled` / `disabled` 标记；从已安装列表隐藏，重启后也不会挂载或向任务授予能力。安装面板仍可发现并重新安装它们（复用 `POST /__redtrace/plugins/:id/start`）。内核、Core、Domain、Attachment 与角色预设不可卸载。共享内置代码、凭据、附件和历史记录不会被删除。

自定义插件先成功释放 Fiber，再持久化停用状态，清理文件，最后移除注册及配置。`plugins/foo/dist/index.js` 等模块独占顶层 `plugins/foo/` 时会删除整个目录（含包内依赖与资源）；`plugins/foo.js` 只删除该文件。其他注册仍引用的共用目录与仓库其他位置的模块源代码保留。目录联接、符号链接根目录或包含管理配置的目录不会被递归删除。释放或清理失败会明确报错并保留注册供重试，不报告虚假的卸载成功；不保证清理插件自行写到其他位置的文件或外部副作用。

## 兼容层

`/v2/projects/:id/graph`、Goal、Step 与 Finding API 直接操作 FGS。旧 Project/Fact/Intent/Reason/Explore/Hint、审计、Worker 配置、Skill/MCP、Resource、WebShell/C2、Workspace 与导出 API 投影到同一份状态。旧 conclude 在一个事务中完成 Step 与 Fact 提交。Cordis 插件继续使用真实 `apply(ctx)`、服务注入、Fiber 生命周期和管理 API。

## 数据与启动

数据库、会话和 Workspace 位于 `.redtrace` 与 `workspaces`(规范路径,无版本子目录)。首次启动从 `redtrace.yaml` 复制配置;后续写入只修改该副本。

```powershell
.\start-redtrace.cmd
```

```bash
./start-redtrace.sh
```

所有入口（启动脚本、`node scripts/run-redtrace-node.mjs`、引擎 CLI）均启动同一 DSH 原生 Cordis 组合；旧 `--compat` 为无操作兼容参数，不再存在精简 Pi 入口。Provider 测试也走独立 DSH LLM 服务，不修改配置修订或共享适配器。密钥只在适配器私有凭据作用域中解析，不写入进程环境、运行时快照或明文存储。

## 验证

`packages/redtrace-engine/test` 覆盖事务并发、Decide 不重入、并行事实唤醒、Step 唯一领取、规划不可用时继续执行、暂停恢复、崩溃副作用保护、旧 API、真实 DSH Bootstrap/Reason/direct/isolated Loop、暂停恢复、凭据轮换、原生 MCP、外围操作、配置和删除。`scripts/verify-node-ui.mjs` 驱动真实 Chromium 验证项目创建、FGS 操作、外围页面与持久化。

## Runtime correction contracts (2026-10-13)

Reason owns objectives, FGS and coordination, not Explore tool selection. Legacy Step `requires/plugins` values are ignored by admission and tool registration; goal/isolation changes still require a versioned replacement. LeanREA is default-on and lazy; explicit administrator stop remains authoritative.

`planningCapacity` exposes `maxSteps/activeSteps/remainingSteps` using the admission configuration and pending/running/paused counts. The legacy `tasks.reason.max_intents` key remains compatible; the settings UI calls it 最大 Step. `acknowledgementBoundary` is a delivered boundary, not an automatic acknowledgement.

Reason uses a scoped UTF-8 `read` returning the entire file by default, with optional offset/limit and no application-level path, line, character or byte caps. Reason has no Spill service or retention policy and cannot execute shell/write; OS permissions still apply, so readable private/foreign paths are accessible. Execute retains its existing evidence-recovery containment guard. `evidence_read` accepts a same-Project producer `run_id`. Explore must explicitly submit an evidence-backed Fact before `finish_step`; conclude-only mode permits existing evidence reads and native handoff tools, never new external actions.

Project owns Resource identity; built-in Resource APIs, task polling/results/audit and channel routing enforce that boundary. The global view remains operator-only; it is not an OS sandbox. Complete accepted Operation output is persisted separately from bounded previews. Transport failure preserves received data and unknown completion; no automatic replay.

Custom Browser is removed without changing Playwright dependencies or mounting a DSH Browser. Standalone HTTP request sessions are private, restartable Project Resources. Native DSH search/fetch, Session Query, JSON validation, cancellation, file-edit guards remain unchanged; Spill is mounted only in Explore / Bootstrap scopes.
