# 模式角色、工具绑定与调用统计

> 当前契约：Scout 已退出固定角色与工具绑定。Benchmark 缺少已有的证据分类时保持未分配，不自动转给其他角色；派题与收尾由引擎代码完成；Commander 仅处理开局录题、用户消息和异常通知，不启停实例、不提交 flag、不读取原始攻击证据。LeanREA 使用按需 Skill 与原生 Shell（0 新增 Schema）。工具目录每工具一行，保留角色 Schema 变体。集成细节见[部署说明](leanrea-integration.md)。


## 身份与执行

`Project.mode` 选择固定身份。共同定义位于 `packages/redtrace-dsh/src/roles.ts`，Engine 配置、Worker 调度、Mission、模板、实际工具注册和调用入口使用这份定义，不用 `角色:模式` 字符串。

| 模式 | `Project.mode` | 固定角色 |
| --- | --- | --- |
| Benchmark | `benchmark` | Commander / General / Soldier |
| Standard（通用模式） | `standard` | Main / Planner / Worker |

角色名以 [MODE_ROLES](../packages/redtrace-dsh/src/roles.ts) 为准。`general` 是 Benchmark 的角色键。`mode` 只接受 `benchmark` / `standard`，`role=general` 表示 Benchmark 角色。独立全局助手不属于任何一个项目。它的[提示词、工具 Schema 与实测结果](global-chat-audit.md)单独记录。

Standard 的 Planner 是唯一规划者，独占主 FGS、Goal 验收、Step 创建和任务级 TodoList。Worker 仅领取执行 Step、调用执行工具并写回 Fact / Finding；没有 TodoList、建 Step、Goal 管理或验收工具。不创建动态 Agent、专业小队或 Sapper 式升级角色。Benchmark 专业 Agent 仍继承 Soldier；原有报告、单题规划、首派和交接保持（Benchmark 派题现由引擎执行，Commander 按消息唤醒）。

Benchmark 和 Standard 的新 Finding 均不自动创建报告 Step 或 Agent Session。报告不是固定角色。Standard 的 Planner 用 `legion_plan({action:"report",projectId,findingId})` 按需请求报告：执行中的原 Worker 在当前 Session 保存报告后继续任务；已完成且保留 checkpoint 的原 Worker 复用同一 Run/Session。仅上下文不可用，或 Planner 明确指定 `independent:true` 进行独立整理时，才创建普通 Worker 报告 Step。报告仍保存为 Finding 关联的 Markdown Artifact，保留原始证据和历史报告。

### TodoList、FGS 和 Frontier

已实际对照本地 ARTEX 的 agent/planner.go（todoFor、renderPlannerTodos、串行链提示词、Plan 的 Todos 注入）、server/engine.go 的 800 ms Debounce 与 Worker 领取流程。沿用其规划契约，而不复制双图、Intent 或 Go 运行时。

TodoWrite 仍以 `{content,status}` 全量替换任务清单，状态为 pending / in_progress / completed。复用 commander_todos SQLite 持久化；跨 Planner 唤醒、Session 交接和进程重启保持连续。阶段顺序、前置阶段和可选 Goal / Step ID 写在 content 中，不新增第二套依赖库；不复制 Fact/Finding 或 Step 详情。TodoWrite 不写 FGS，不创建执行队列。Planner 的每次唤醒带当前清单，Worker 的启动上下文不带清单；Worker 也不能通过原始执行查询读取 Planner 的 TodoWrite 审计。

FGS 的 Step.dependsOn 保存实际前置 Step ID，sourceIds 保存已存在的必要证据。Planner 只生成前置已满足的下一阶段；调度器在扫描 Frontier 和事务领取时均检查前置 Step 已完成。失败、取消、未完成前置不能解锁下游；独立 Step 保持并发，不新增锁或队列。前置关系只在建 Step 时指定，修改路线复用已有取消/替换路径，避免引入依赖编辑状态机。

Standard 的图状态变化、Worker 完成/失败和 Finding 写入通过现有事件流，按项目 Debounce 800 ms 后唤醒 Planner。Planner 每轮可创建零个或多个 Step，结束时释放容量；无工作变更时不空转。暂停、取消、超时、异常恢复、DSH 压缩与新 Session 交接复用原实现。Worker 默认只注入当前 Step、授权 Scope、必要证据摘要和相关 Hint，完整 FGS 按需查询。

内部 `commander` 收件地址、campaign 字段和 API 路径保持稳定。Standard 的项目协调者为 `main`（Main），用户会话为 `chief`（参谋长）。两者在消息来源和角色标签中分开显示。参谋长会话顶部的 Main 用量取项目协调者累计值，不能解释为该次会话的独立账单。

## Benchmark 平台脚本契约

每个平台是一个脚本，由 `legion_set_platform` 登记（TSecBench 自动适配，无需登记）；路径须在 Project 工作目录或仓库 `skills/` 内，`.py` 用 `python3`，其他须可直接执行。参数经 `execFile` 传递，输出 JSON；失败用非零退出码或 `{ok:false,message}`。

- `list`（必需）→ `{challenges:[{unique_code,title,description,flag_count,correct_flag_count,is_completed,difficulty,total_score,container_status,container_addr}]}`
- `submit CODE --flag=值`（必需）→ `{correct,correct_flag_count?,total_flag_count?,duplicate?}`
- `start CODE` / `close CODE`（`instances=true` 时）；`close` 返回 `{closed:true}`

无脚本的题目用 `legion_set_tasks` 录入，清单完整时传 `final=true`。

## 配置迁移

打开旧库时将项目和工具调用索引中的模式名从 `general` 改为 `standard`。工具索引与 Token 统计对 Standard 的 `general/decide`、`soldier/execute` 分别归入 `main`、`worker`，不凭名字猜测其他阶段。保留原始审计内容、会话 ID 和 Benchmark 身份。见[迁移回归](../packages/redtrace-engine/test/project-mode.test.ts)和[测量口径](prompt-schema-audit.md)。

同一条 Worker 模型路由可以同时具有 Benchmark 和 Standard 资格，共用 Provider、Model、max_running 和 priority。[配置迁移代码](../packages/redtrace-engine/src/config.ts) 使用 `role_version: 5` 标识当前版本。从 v4 升级时，原 `general` 资格补充 `main` 和 `planner`，原 `soldier` 资格补充 `worker`。新版本中显式设置的角色资格按原值保留。

旧 Worker 实例工具绑定迁为固定角色集合。旧通用模式的 Step 按历史角色映射迁移；历史 Scout Step 保持原角色，解除 specialist 和 parentStepId，保留报告 Finding 引用、Run/Session、交接和证据。原始审计不重写，查询按模式映射当前角色。

## 工具注册和权限

- 工具目录按来源与名称分行。`schemas[]` 按名称、说明和参数的序列化内容分版本。规划者与执行者即便参数相同，只要说明不同就分别保留。完全相同的定义共用一份文本，`roles` 列出所有声明角色。每个版本的 `assistants` 单列项目参谋长 `chief` 和全局助手 `global`，二者均不加入任务角色绑定。
- 目录顶层显示参数文本最长的代表版本。逐角色审计时请查 `schemas[]` 及其来源。目录不记录每个角色使用工具的具体目的，判断语义重复还要核对该角色的职责、可读范围和是否有写入权。示例与计量见[角色与会话审计](prompt-schema-audit.md)。
- 角色绑定是原有工厂权限的交集，不能授予该角色未注册的能力。Commander 仅在题目清单尚未读取/定稿或平台 list 异常时挂载与默认 Worker 相同的 Shell、文件和 Skill 工具，不挂载逆向分析、C2 或 WebShell。Planner 对齐 ARTEX 的基础文件、Bash、Skill、可用 Web 工具；任务派发与验收仍走 Planner 的既有 FGS 工具。
- RedTrace 和 MCP 的启用/角色条件同时进入 DSH `when` 与原生 dispatch guard，覆盖普通调用和程序子调用；下一模型步骤及新调用生效，不中断已经进行的调用。
- 外部 MCP 使用原生定义与执行函数，仅在执行 scope 增加同一角色条件，不增加代理或发现路由。LeanREA 仅由执行 Worker 按需读取 Skill，不建立分析服务连接。
- DSH 原生 Schema、执行函数、原生激活条件和生命周期未改；角色绑定和全局启停现在同样适用于 DSH 工具。RedTrace 在原生 resolve 结果上做单层过滤并保留原始 dispose，调用入口使用同一份最新配置；不代理执行工具。CLI、Skill 文件、历史调用不计入 Schema。原生 `skill` 工具本身仍是 DSH Schema。
- 全局目录数量与活动 Run 经原生条件解析后的当前可见 Schema 数量分开返回。后者受插件、角色、启用状态、Skill 是否加载和当前模型条件影响，不把目录总数当 Run 输入。本轮原生本地 Provider 夹具测得 Planner 34、Worker 69 个可见 Schema（未加载 LeanREA Skill），同时核对实际请求和活动 Run 的可见数量；不同任务/报告工作流和 Skill 加载状态会影响数量，不将全局目录数量注入单次 Run。

## LeanREA：只有按需 Skill，无新增 Schema

沿用 `redtrace-reverse` 的 Worker 会话级生命周期与管理端启停，仅挂载官方 `leanrea` Skill 的原生文件 Provider。Skill 正文不进入常驻系统提示词；通过 DSH 原生 `skill` 按需读取、原生 Shell 执行已部署的 CLI。无逆向专用服务、MCP、环境变量或额外 Tool Schema。Commander / Planner 职责不变。来源、Kali 适配和部署说明见 [leanrea-integration.md](leanrea-integration.md)。

## 调用统计

`GET /console/tools` 只返回目录、固定角色组、绑定、来源计数和活动 Run 的当前可见数量，不查询调用汇总。工具页的累计调用、使用工具数、成功、失败、未完成、最近调用在用户打开「调用统计」后加载；主表同步展示该筛选范围的数据。

`GET /console/tool-stats` 按 `tool_calls` 派生索引统计，历史页再关联 `audit_events`、`projects` 和 `project_graphs`。该索引可从原始 `audit_events` 和 `audit_runs` 重建。协调者原生 Session 的事件也投影进同一审计表。

- 以 run_id + call_id 配对，重复开始、完成及原生程序子调用不重复计数。
- 完成事件按 `error` 区分成功和失败，缺少完成事件单列 `unfinished`。命令非零退出或收到终止信号单列 `commandFailed`，不与工具失败次数相加。
- 历史角色按所属 Project.mode 映射为固定角色查询，不改原始审计；Benchmark 内部报告按 Soldier 模板归类。
- 支持 projectId、mode、role、from、to；统计先覆盖完整筛选集，history 的 offset/limit 只影响历史分页。
- 各工具按调用量排序、计算占比，点击查看时间、Project / Graph、Run / Call、角色、开始/完成耗时、参数与结果/错误摘要。只有一端事件的耗时为未知。
- 统计限制为当前真实注册目录的名称；已停用 Schema 仍可查询，历史退役工具不会冒充当前工具。

## 性能与边界

没有新增执行池、队列、锁、重试、模型 fallback、依赖或角色兼容适配层，没有把并行执行改成串行。权限条件复用原生 Schema 激活和 dispatch 边界；审计复用同一 SQLite 记录。全量审计聚合仅在用户打开统计和改变筛选时执行；目录加载不扫描历史。本次新增的控制仅为明确要求的通用模式 Step 前置完成检查和 Planner 事件 Debounce；未新增其他额外控制机制。

## 验证

历史回归覆盖当时的六角色路由、同 Worker 跨模式并发、旧配置/Step 迁移、Planner 规划权限、Benchmark 小队边界和动态模板、通用模式禁止动态编队、前置依赖、Debounce 事件触发、工具启停/固定角色绑定与 stale/PTC 调用、真实目录、502 次跨 Run 审计配对/分页与 API。Benchmark 的 General / Soldier / Scout / 内部报告 Mission 保持原文；Commander 按用户后续要求补充本地证据读写和交接约束，不改变首派、巡检、换人、止损或常驻 Session 调度。Commander 增加 evidence_read / read_run 检查工具，平台工具数由 20 变为 22；其他 Benchmark 执行权限不变。


### 本次验收结果

- TypeScript 检查、完整 DSH 上游 / RedTrace 构建通过。新增热加载回归验证现有 Web 会话密钥更新/移除、旧搜索继续完成，以及 MCP 保存新增/修改/停用无需目录轮询。
- Benchmark 原生常驻巡检、单题隔离、交接和压缩恢复回归通过；Commander 提示词只按本次批注增加文件/证据检查职责，其他 Mission 保持原文。
- ego lite 桌面验收：固定角色组、绑定保存 / 恢复、Schema 启停和过滤、统计按需加载、成功 / 失败 / 未完成区分、Project / 模式 / 角色 / 时间筛选、调用历史；1600×1000 无页面横向溢出。工具路径未出现应用 JavaScript 错误。
- 回归夹具同步替换旧通用模式编队/自动报告/Bootstrap 契约。一次全量运行的原生协议夹具出现 ECONNRESET；随后单独验证和完整重跑通过，没有增加生产重试或修改调度来掩盖它。
- 所有临时日志、截图和验证副本位于项目外。没有提交、暂存、推送或主动重启用户已有服务；实际配置 / 数据在新代码下次加载时按上述规则迁移。

## 浏览器批注修正：协调者文件能力、原生工具配置与系统日志

参考本地 Sapper v2 的 docker/commander/SKILL.md §1、§3、§5：Commander 可以读取证据、peek Worker 输出、编辑 commander-state.md，但不直接运行侦察、利用或 Flag 提交。保留原有调度工具和运行节奏，新增原生 read/write/edit、已启用的 glob/grep；legion_evidence_read 读取校验后的持久证据，legion_read_run 按页查询原始 Worker 审计，均绑定本 Project。Benchmark 的新增检查工具不要求冗余 projectId；没有赋予 FGS 写入或验收权限。

参考 ARTEX agent/planner.go 的 actool.DefaultTools 和 Web 配置：Planner 获得原生文件、Bash、Skill、可用的文件检索/后台任务/Web 工具。没有开放 逆向分析、C2、WebShell、远程终端或动态编队。TodoList 继续只由 Planner 使用 TodoWrite 管理，不转存为文件调度队列。原生工具服务保留现有文件系统和隔离语义，提示词要求协调者文件用于项目证据、规划与交接，不编辑运行配置或其他 Project。

工具详情不再因来源是 DSH 而整体锁死；能力已注册的固定角色可勾选或取消。未注册的能力标记“不适用”，不能通过绑定越权。原生 Schema 只读，角色/启停可编辑。保存与直接修改配置均热加载：下一次模型 Schema 选择及新调用读取最新配置；原生 when、Schema、执行函数与 disposal 不变。已经执行的调用正常结算，旧选择或嵌套调用不能绕过新的禁用策略。模型/Worker 路线继续在新 Run/下一协调轮次采用新配置，不强切正在执行的模型请求。common_env 修改会刷新现有会话的 Web Provider 配置，新搜索使用新密钥，进行中的搜索保留原配置；MCP 配置目录由现有 refresh 链路监听，保存新增、修改或停用后无需打开目录页面或新建 Run 才生效。Skill 内容/启停复用 DSH 原生文件监听。

工具表格调整列宽、行基线、状态标签不换行和固定角色标签；保留原黑色主题。开关采用短、可中断的位移反馈，支持 reduced-motion。配置对话框说明热加载时机，不把只读 Schema 误写为只读配置。

系统日志仍使用 Cordis 已有的最近 1000 条内存缓冲。将既有 SQLite FGS 事件中的 Project、Step、Run、Fact、Finding 生命周期转入该日志，游标避免重复；协调者轮次、配置刷新、插件同步也记录真实事件。不额外创建工具调用表，不记录模型正文、完整证据或工具参数。Worker 失败/未知结果记为警告；无活动时不添加假心跳。

原代码首次加载需重新启动对应代码进程；这与保存配置后无需重启不同。本轮不擅自恢复真实 Project 或启动商业模型任务。

## 续跑、路由与止损计时

完整恢复项目使用原生 `/v2/legion/resume`，同时恢复 Commander 与 Worker；仅修改 Project.status 不等于恢复已停止的 Commander。图级 General 在原路由仍可用、同优先级时优先复用原 Run/Session；容量不足或明确换人仍遵守既有路由与并发规则。停滞时间按已记录的执行区间计算：排除暂停/离线，但恢复本身不是新证据，不清零此前的活跃停滞。平台明确返回 `closed=true` 后立即同步 Board 的实例状态，不等下一次巡检。
