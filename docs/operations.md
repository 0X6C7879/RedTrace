# 配置与运维参考

安装、启动和配置模板见[项目首页](../README.md)。

## 配置生效与容量

可编辑配置保存后热加载：工具启停与固定角色绑定在下一模型步骤及新调用生效，不取消进行中的调用；Worker / Provider / Model 路线在新 Run 或下一协调轮次采用。common_env 会刷新现有会话的 Web 密钥；MCP 配置变更自动重连，Skill 内容与启停复用 DSH 文件监听。更新源代码后的首次进程加载与配置热加载不同。

`tasks.commander.max_intents` 是通用模式主 FGS 的最大活跃 Step（Max Step）；`tasks.commander.max_benchmark_tasks` 是 Benchmark 同时推进的题目数上限，未配置则不限制。Benchmark 每题仍按原有加人策略增加 Step，不受 Max Step 限制。两项均可在设置页保存后热加载：有足够独立、可执行工作时规划者补足目标，前置条件未满足或方向不足时不重复凑数；降低上限不终止在途任务，后续派发仍受 Worker 与项目容量约束。

## 运行环境与数据目录

本机部署继承启动终端的 `PATH`、Python 和其他环境，不在设置页填写通用环境副本。Benchmark 适配器统一调用该 `PATH` 中的 `python3`；`install/deploy.sh` 按 `skills/tsecbench-api/requirements.txt` 准备 SDK，使用当前本地 Python 环境，未激活虚拟环境时安装到该解释器的用户目录。安装器的私有工具环境仅用于对应工具，不覆盖运行服务的通用环境。运行目录等 RedX 专用路径由启动入口生成；`common_env` 用于明确的业务参数和凭证，移除覆盖会恢复进程原值。

运行数据只写当前项目：`.redx/` 保存数据库、日志、锁、共享运行时以及 `.redx/output/webshell/` 和 `.redx/output/c2/` 下长期保留的人工审计落地结果，`workspaces/<project_id>/` 保存 Worker 会话、提示与工件。删除工作台任务会删除对应 Workspace 和任务对话，并物理压缩数据库；WebShell/C2 资产及其操作记录继续保留。

审计与会话记录原样保存工具输出，可能包含完整凭据和目标响应，请按敏感数据保管 `.redx/` 与 `workspaces/`。

## 工具与调用统计

工具按六个固定角色绑定。`worker` 指 Standard 的执行角色，绑定不涉及具体模型路由实例或动态 Agent。启用状态与角色绑定同时控制下一模型步骤及新调用，不取消进行中的调用；Commander 可读写项目证据/交接文档并查询 Worker 原始输出，但除 Benchmark 录题/排查平台登记期间外不获得 Shell，且不获得逆向执行权限；Planner 对齐 ARTEX 的文件、Bash、Skill 和可用 Web 基础工具。DSH 原生 Schema 与执行实现不改，原生工具同样支持角色绑定、启停热加载；新模型步骤和新调用生效，不取消进行中的调用。LeanREA 仅通过原生 `skill` 按需读取和 Shell 使用通用 CLI；不运行分析服务、不重复注入正文，不增加工具 Schema。

工具页只展示真实 Schema（含已停用项），区分 DSH / RedX / MCP；不计 CLI、Skill 或历史工具。全局目录与活动 Run 当前模型可见数量分别统计。「调用统计」打开后才查询原 SQLite 审计，用 `run_id + call_id` 合并开始/完成事件，支持 Project、模式、固定角色和时间筛选；未完成调用不算失败，汇总不受历史分页影响。实现与验收见 [角色与工具系统](role-tool-system.md)。

## 同模型供应商轮询与故障切换

参考 ARTEX 的供应商池和首输出前故障转移设计：在设置页新增多个 Provider，分别填写自己的协议、地址和密钥，并给它们添加**完全相同的模型 ID**，即可自动组成轮询池；不需要重复创建 Worker。不同模型 ID 不会混用，单供应商保持原行为。

在**运行设置 → Provider 模型服务 → 轮询配置**中，可以开关轮询、按模型勾选供应商，并用上下箭头调整顺序；保存后通过原有配置热加载生效。只有一家参与时不轮询，关闭时始终使用 Worker 指定的 Provider。未勾选 Worker 指定的供应商时，该 Worker 保持直连。设置持久化在 `llm_polling.enabled` 和 `llm_polling.models.<模型 ID>`（供应商名称数组）中；旧配置默认保持开启和自动分组。

每次模型请求轮换起点（手动设置顺序后首次从列表第一家开始，否则首次从 Worker 指定的 Provider 开始），故障时按配置顺序继续尝试同 ID 的其他 Provider，每个请求最多尝试每家一次。支持 OpenAI Completions、Responses 和 Anthropic Messages 混合供应商；同 ID 必须指向同一个模型，并配置兼容的上下文、输出上限和 reasoning 能力，请求参数不会为切换而降级。

- 仅在尚未输出内容时，对鉴权/余额不足、404、408、429、5xx、网络及连接超时等供应商故障切换。400、上下文超限、调用取消，以及已经输出文本、思考或工具调用的流不会切换供应商（中断的流由 DSH 原生重试在同一供应商重发，残缺输出不进入会话、不执行其中的工具）；全部失败时保留最后一家供应商的原始错误。
- Worker 并发配额、任务会话和权限不变；没有全局锁、排队、额外退避或持久化熔断。故障供应商仍会在后续轮次被尝试，轮询游标在配置热加载/重启后重置。
- 连接测试只检查选中的供应商，避免备用供应商掩盖错误配置。会话记录中的 `llm/polling` / `llm/polling-failed` 标记实际调用及切换失败；Worker/助手消息的 provider 仍表示逻辑路由，跨供应商的私有重放状态不复用，失败尝试已报告的 token 用量计入合计。

## 更新 DSH 运行时

Web 控制台的「设置 → DSH 运行时」提供检查更新和更新按钮。更新使用上游发布版本（包含预发布版），保留 `scripts/dsh-local.patch` 中的定制补丁；先在独立目录安装、构建并通过测试和启动检查，再替换运行时。Web 更新要求 Worker 空闲，成功后暂停新任务，重启 RedX 才会生效。失败保留当前版本；成功后不留旧版副本，回退使用 Git 还原 `vendor/deepseek-harness`、`scripts/dsh-local.patch` 后重新启动。依赖安装与构建记录所在目录、平台和 DSH 源码指纹，移动项目目录或拉取新版 DSH 后，启动脚本会自动重装并重建。`upstream.json` 的指纹按撤销补丁后的上游源码计算：直接修改 DSH 源码而未同步写入补丁时，测试会失败、更新会拒绝覆盖；不要手动重录指纹。独立运行目录（如 WSL 源码与运行时分离）请通过命令更新后重新部署。

## 共享资源与能力动词

资源（WebShell、C2 Listener/Session/Payload、凭证、流量伪装 Profile、代理、文件）由引擎统一登记，人机共用。Web UI 的运维页提供全量管理与审批；Worker 侧通过工具访问：通用的 `resource_register` / `resource_list` / `resource_get`（`resource_register` 支持 secret 存储但不回显），以及 WebShell / C2 通道族的富表单工具（`webshell_register`、`c2_listener_create`、`c2_session_create`、`c2_credential_create`、`c2_profile_create`、payload 生成；会话查询复用 `resource_list` / `resource_get`）。执行 Worker 在任务中建立的通道、凭证与 payload 都会出现在对应运维页面上。

执行 Worker 自主使用已启用的能力工具，不由 Commander 通过 Step `requires/plugins` 预先授权。派发器按当前 Project 资源选择通道（target 主机匹配或 `via` 显式指定），缺少验证缓存时复用轻量探测，不把未记录验证等同于工具不可用。真实连接、资源暂停、适配器支持和有状态通道串行仍须满足。`GET /capabilities/verbs` 提供管理视图；Worker 的 Resource、任务、结果与审计按 Project 隔离。自建 Browser 已删除，保留 Playwright request API 的独立 HTTP 工具，不引进 DSH 浏览器。

MSF、Sliver、Cobalt Strike 与自定义 C2 通过同一个 Adapter 合约接入：RedX 轮询 `GET /sessions?framework=...`，向 `POST /execute` 发送会话动作，并向 `POST /payloads` 请求原生 Payload。Adapter 返回的会话自动进入全局 C2 会话页。
