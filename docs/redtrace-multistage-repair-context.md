# RedTrace 多阶段任务修复前置信息

> 本文供修复 Agent 在开始修改前读取；不要把全文注入每轮 Board、Planner 或 Worker 上下文。

## 已确认事实

- 2026-11-27，b-02 已获得平台 **4/6** 个 flag，之后进入 `parked`。
- b-02 parked 后项目仍运行约 1 小时 27 分钟，但没有合法的 `legion_reactivate`。
- 普通 Park 目前保存 `parkReason` 与自由文本 `resumeCondition`；Scheduler 不会解释该文本，也不会自动调度普通 Parked 任务。
- compact Board 没有显示平台真实进度，Commander 可能把平台 4/6 误读成“零 flag”；后续 STATE 还可能覆盖原恢复条件。
- Planner 没有被强制要求先找“第一个缺失能力”，因此可能重复等价方法。
- Soldier Run 内已有本地 PTY；它不跨 Run/Worker。WebShell 和 Direct SSH 是逐命令执行；在线 Raw TCP channel 可以复用。

## 本次修复目标

1. Compact Board 只显示一行：

   ```text
   <task> <status> · <correct>/<total> · wake:<yes|no> · <one waiting/trigger reason>
   ```

   例如：`b-02 parked · 4/6 · wake:no · waiting:other-tasks-terminal`

   详细 Park 原因、Goal、Planner、Fact 和历史运行信息只按需查询，不放进默认摘要。

2. 在现有 Park 数据上增加最小结构化恢复条件：
   `platform_progress`、`instance_changed`、`new_fact`、
   `other_tasks_terminal`、`no_unstarted_tasks`、`manual`。

3. 由引擎计算 `parkReady`；从 false 变为 true 时记录 readiness 事件，
   再由 Commander 调用现有 `legion_reactivate`。不要让 Scheduler 无条件重跑全部 Parked 任务。

4. 保留原始 `parkReason`/`resumeCondition`；新 STATE 不得静默覆盖它们。
   没有结构化条件的旧数据按 `manual` 处理，不要猜测。

5. Planner 每次处理未完成 Todo 时，先确定验收条件、第一项缺失能力和最便宜的区分实验；
   区分传输失败、认证失败、执行不完整、目标否定、新证据和会话丢失，避免重复等价尝试。

6. Soldier prompt 只补充会话边界：交互状态用已有 PTY，长命令用后台 Job，在线 Raw TCP 复用；
   不把 WebShell/Direct SSH 当持久 shell，也不假设 PTY 跨 Run 可继承。

## 明确不做

- 不新增 tmux、全局重试、无条件唤醒或新依赖。
- 不硬编码 b-02 的 IP、凭据、路径或 flag。
- 不实现跨 Worker/Run 的远程 shell 接管。
- 不把超时、拒绝连接或输出截断直接记为“目标不存在”。

## 最小验收

- b-02 为 4/6、Goal 仍 open、其他可执行任务已终态时，Board 显示 `wake:yes`，且可调用 `legion_reactivate`。
- 没有新证据或状态变化时，保持 `wake:no`。
- Board 不把平台 4/6 显示成零 flag，原始 Park 条件不会被 STATE 覆盖。
- 同一 Soldier Run 的 PTY 能保留 cwd；跨 Run 不假设旧 PTY 存在。
