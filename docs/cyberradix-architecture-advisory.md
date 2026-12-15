# 按 CyberRadix（闭环控制）思路优化 RedTrace 架构

> 面向：RedTrace（`github.com/0X6C7879/RedTrace`，授权范围内的防御性安全研究框架）
> 日期：2026-12-10｜基于当时的 `main`（`0c79b37a`）通读代码
> 性质：架构级建议，不含代码改动、不开 PR；全部引用均标注 `文件:行号` 便于核对。

本文沿用旧版本的模式名。`general` 模式现称 `standard`，Benchmark 的 General 角色未改名。见[现行角色表](role-tool-system.md#身份与执行)。

---

## 0. 结论先行

文章对 Cairn 共享图（追加式 FGS DAG）提出的三个瓶颈，在 RedTrace 里**都真实存在**，且位置可指认：

| 瓶颈 | 在 RedTrace 的根因 | 关键代码 |
|---|---|---|
| ① 状态膨胀 | 节点追加式、Finding/Goal 永不折叠；每次新 Run/Session（Worker 拉起、85% 压缩后接力）都重建全量 overview；折叠集每次查询现算 | `operation-execution.ts:233`（`plannerContext.overview`）、`graph-content.ts:6,29`（`foldedFactIds`/`CONTEXT_FACT_SQL`） |
| ② 摘要失真 | 原始字节无损保留（好），但**喂给决策层的只有 title/description**；否定结果的「测了哪条身份/路径、还剩什么没测」是自由文本，机器不可读 | `graph-content.ts:4,11`（`factTitle`/`nodeContent`）、`operation-execution.ts:98`（`submit_fact`） |
| ③ 可达≠覆盖 | Goal 一组证据即 `achieved`，随即**取消整棵子树的 Step**、调度器停工；全部停止条件都是预算/终态，没有任何「全站覆盖」表示 | `store.ts:601-623`（`updateGoal` 级联取消）、`scheduler.ts:59`、`store.ts:629`（`planningCapacity` 只数 Step 预算） |

CyberRadix 的「控制论闭环」本质，是把现在这张**开环累积的图**改造成一个**闭环覆盖控制器**：有明确的设定值（覆盖目标）、可测的输出（每个攻击面被测/未测）、误差信号（盲区）、以及据误差行动并在误差≈0 时停机的控制器。下文三节分别给出改造方案，第 4 节说明它们如何合成同一个控制回路，并给出**分阶段、最小改动**的落地路线。

RedTrace 已经具备很多正确的原语（增量 delta 注入、折叠、Decide/Execute 分离、Finding/Goal 分离、无损证据），所以这不是推倒重来，而是**把「读时现算的投影」升级为「增量维护的受控状态」，再补上一个覆盖维度**。

---

## 1. 瓶颈①：状态膨胀 —— 从「每次重读全图」到「增量维护的有界受控状态」

### 1.1 代码现状

- **节点追加式，几乎不回收。** FGS 是「对已记录关系的无损投影」（`fgs.ts:9` 注释）。`foldedFactIds`（`graph-content.ts:6`）只折叠「已被某 Finding 覆盖**且**不被任何活动 Step 依赖」的 Fact —— Finding、Goal 本身永不折叠，Fact 也只在被 Finding 吸收后才隐藏。随任务推进，Finding/Goal 单调增长。
- **折叠是读时现算。** `CONTEXT_FACT_SQL`（`graph-content.ts:29`）每次读图都用 `json_each` 对 Finding.factIds、活动 Step.sourceIds 做关联子查询重算折叠集。热路径上每次 `read_graph` 都付这笔 O(图) 的代价 —— 正是文章说的「裁剪上下文本身也有成本」。
- **每次新会话都重建全量 overview。** 非增量规划拉起时，`plannerContext`（`operation-execution.ts:233,239`）把 goal/step/fact/finding/hint 各分页一次拼成 `overview`；`executionContext`（`operation-execution.ts:199`）展开 `step.sourceIds` 的全部依赖节点。
- **接力处会复发。** Run 过 DSH Token Meter 85% 后压缩并以新 Run/Session 接力（`types.ts:81` `contextPressure`、`legion-store.ts:20,406` `nativeCompactionSummary`）。稳态虽是增量（`NativeGraphNotice`/`graphUpdate`，`operation-execution.ts:205`），但**每次接力或新 Worker 拉起都要重走一遍 overview 重建**，图越大越贵。

一句话：稳态增量做得不错，**冷启动/接力/新 Worker 这三类「重新感知」才是膨胀的真正入口**，而且裁剪本身也在热路径现算。

### 1.2 控制论视角

控制器每个 tick 不应重新观测整个被控对象，而应读一份**有界的受控状态**。RedTrace 其实已经有这份状态的雏形 —— 增量模式里的 `frontier`（`operation-execution.ts:241`：open goals + changedNodes）—— 但它是**读时拼出来的临时投影**，不是被维护的状态。

### 1.3 方案

1. **把 frontier 提升为一等、持久化、有界的受控状态对象**（每 graph 一份），在每次图变更时**增量维护**，而不是拉起时扫全图现拼。
   - 数据结构：`GraphFrontier`（新 `types.ts` 类型 + `project_graphs` 新列或旁表），内含：open Goals、active/pending Steps、未解盲区（见第 3 节）、以及一个**有界环形**的最近变更 node id 列表。
   - Decide 非增量拉起时读 frontier + scope/goal，**不再分页全量 fact/finding 历史**；需要细节时按 id 用 `read_graph(id, detail)` 按需拉（已支持）。
2. **折叠从「读时现算」改为「写时物化」。** 在 `finding.added` / `step.added` / Step 状态变更时维护一个 `folded` 列（或 `graph_fold` 旁表），让 `CONTEXT_FACT_SQL` 退化成索引查找而非关联子查询。热路径的裁剪成本直接消掉。
3. **接力携带 frontier 而非重建 overview。** 85% 压缩接力时，把 frontier 快照连同 `nativeCompactionSummary`/`handoff` 一起交给后继会话（这套 handoff 通道已存在，`legion-store.ts:408,423`），后继不再付全量 overview 重建。

### 1.4 取舍

- **成本从读时搬到写时**：每次 Decide 的 O(图) 读 → 每次 mutation 的 O(1) 维护。净赚，因为 mutation 远少于「读×图大小」。
- **代价**：引入一个必须在 `store.ts` 的 `transaction()` 里与节点写入**同事务**维护的不变量 —— frontier/fold 陈旧会误导 Decide，一致性是硬约束。
- **符合 AGENTS.md**：复用已有 frontier/delta/fold 概念，不新造子系统；不加锁、不加队列。
- **涉及模块**：`store.ts`（事务内维护 frontier + 物化 fold）、`operation-execution.ts`（`plannerContext`/`executionContext` 读 frontier 代替分页 overview）、`types.ts`（`GraphFrontier` 类型与 `project_graphs` 字段）；原生增量 `graphUpdate` 保持不变。

---

## 2. 瓶颈②：摘要失真 —— 不删摘要，而是**补一层机器可读的结构化观察**

### 2.1 代码现状

- **原始证据其实无损。** 命令/输出/约束进 `doc`，大结果进 `ev-…`（`project-evidence.ts`，hash 校验、脱离 producer Run/Session 可按需读；`operation-execution.ts:62,64`）。所以「压缩丢信息」在**存储层并不成立** —— 这点 RedTrace 比朴素 Cairn 做得好。
- **但决策层只看到一句话。** 索引是 `factTitle`（首句/前 40 字，`graph-content.ts:4`）；`nodeContent('title')` 把 fact/finding 的 description/evidence/doc 全剥掉（`graph-content.ts:11-21`）。Decide 扫 overview/索引做「要不要为未测身份/路径再派 Step」的判断时，**只有标题（summary 模式多一个 description），且都是自由文本**。
- **折叠是结构的、不是语义的。** 所以「端点不可访问」这种错标题**本身**不会被错折叠（折叠只看「是否被 Finding 覆盖」）。真正的损失在于：**一个 403-身份X-被拒 的否定结果，它的「主体/向量/结果/还剩什么没测」没有任何机器可读字段** —— `submit_fact` 只在描述里用散文要求写「实测否定」（`operation-execution.ts:98`）。于是 Decide 无法据此判断「身份Y、其他路径仍未覆盖」，盲区只能靠模型在散文里自觉记、自觉读。

### 2.2 控制论视角

控制器需要的是**带已知语义的测量量**，不是人类句子。失真发生在「观察→测量」这一步丢掉了控制器需要的维度：**测了哪条轴、结果如何、还留下哪条轴没测**。

### 2.3 方案

1. **给 Fact 增加一个可选的结构化「观察」facet**（仅用于承载覆盖信息的观察，非每个 Fact 都填）：
   - `subject`：被测对象 id（host/endpoint/param/identity/role/auth-state —— 对接第 3 节的攻击面元素）；
   - `vector`/`method`：所用向量/方法；
   - `outcome`：`confirmed` / `denied-for-identity` / `blocked` / `not-applicable` / `inconclusive`（枚举，而非句子）；
   - **`leaves_untested`：显式列出仍未覆盖的轴** —— 这是关键，记录「还剩什么」而不只是「发生了什么」。
2. **`submit_fact`（`operation-execution.ts:98`）增加可选 `observation` 参数**；折叠逻辑（`foldedFactIds`）和任何剪枝**改为读 `outcome`，绝不读句子** —— 403-身份X 因为 `leaves_untested` 列着身份Y/其他路径，永远不会被当成「端点测完了」。该字段直接喂给第 3 节的盲区账本。
3. **保留无损原文**（已做），**只是叠加类型层**：控制器从 frontier 读 typed facet；需要细节时仍走 `read_graph(detail=doc)` / `evidence_read` 按需取原始证据。

### 2.4 取舍

- **代价**：要求模型多吐一点结构（`submit_fact` token 略增、有 schema 负担）。缓解：字段可选、只对「承载覆盖的观察」填；而这正是让覆盖可计算（第 3 节）的前提。
- **误分类风险**：模型把 `outcome` 标错。缓解：typed facet 只对折叠/覆盖**起建议作用**，真正的验收仍以真实 Fact/Finding 证据为准（`legion_accept` 已强制，`legion-tools.ts:193`）。
- **符合 AGENTS.md**：结构化否定让「静默剪枝」变得可见，正对「不吞噬错误、不静默降级」。
- **涉及模块**：`types.ts`（`Fact.observation`）、`operation-execution.ts`（`submit_fact` schema）、`graph-content.ts`（`foldedFactIds` 读 outcome），下游接第 3 节。

---

## 3. 瓶颈③：可达≠覆盖 —— 引入显式「攻击面/覆盖」模型与覆盖型停止条件

### 3.1 代码现状（三个瓶颈里证据最硬的一个）

- **一组证据即达成，随即砍掉整棵子树。** `updateGoal`（`store.ts:601`）在 Goal 转 `achieved` 时：取消该 Goal 子树下所有未结 Step（`store.ts:621`，事件 `goal_achieved`）；根 Goal 达成则收尾（`store.ts:623`）。`legion_update_goal`（`legion-tools.ts:132,138`）对根 Goal 达成自动走 accept。
- **调度器据此停工。** `scheduler.ts:59`：`goal.status!=='open'` 即中止该 Goal 的 Run。
- **所有停止条件都是预算/终态，没有一个是「完整性」。** `planningCapacity`（`store.ts:629`）返回的 `remainingSteps` 只是 `maxSteps - activeSteps` 的 Step 预算；此外是 `maxBenchmarkTasks`、各类 timeout、budget phase `ended`、熔断。
- **没有任何节点表示攻击面或未测区域。** `types.ts:63` 的节点只有 fact/goal/step/finding/input；`scope` 仅是 `fgs.ts:16` 里的渲染标签，不是持久节点。唯一的「完整性信号」是 benchmark 模式从平台取的 `correct_flag_count/flag_count`（`operation-execution.ts:238`）—— 这是**外部、CTF 专用**的，恰恰证明引擎内部没有通用覆盖模型。

结论：现在 Goal 达成 = 找到**一条**路径（存在性搜索），然后停。全站测试要证明的「**所有**攻击面都测过」（全称性）在数据模型里**无处表达**，「未测盲区」是以「节点缺席」的形式存在，自然算不出覆盖率，也无法按完整性停机。

### 3.2 控制论视角

系统现在优化的是**可达性目标**（到达 Goal），全站测试需要的是**覆盖性目标**（把实测覆盖率驱动到设定值）。需要：显式设定值（枚举出的攻击面）、可测输出（每个面元素测/未测）、误差（盲区）、以及「误差≈0 才停」而非「首次成功即停」的停止条件。

### 3.3 方案：把攻击面/覆盖做成一等 FGS 节点

1. **新增节点类 `SurfaceElement`（攻击面元素）** —— 持久化，而非 `fgs.ts` 里的渲染标签：一个可枚举的攻击面项（host / endpoint / parameter / identity·role / auth-state / vector-class）。由一个**枚举/发现 Step** 产出，构成覆盖率的分母。
2. **每个 SurfaceElement 带覆盖状态**：`untested` / `in-progress` / `tested-negative` / `finding` —— 由第 2 节的 typed observation 推导（`observation.subject` 指向面元素，`leaves_untested` 维持/派生未测元素）。**「未测盲区」由此成为显式节点，而非缺席。**
3. **拆分两种 Goal 语义**（`Goal` 增 `completion` 字段）：
   - `{kind:'reachability'}`：维持现状（一组证据即达成），用于「打进去」类目标 —— **benchmark/CTF 路径完全不动**（拿 Flag 本就是存在性搜索，正合文章的 Finding/Goal 分离）；
   - `{kind:'coverage', scopeId, threshold}`：完成谓词 = 「scope 下所有 SurfaceElement ∈ {tested-negative, finding}」或覆盖率 ≥ 阈值。
4. **改终态级联为按 Goal 语义条件化。** `store.ts:613-621` 的「达成即砍子树」只对 reachability Goal 成立；coverage Goal 下**一个 Finding 不得取消兄弟 Step**。`scheduler.ts:59` 对 coverage Goal 维持 `open` 直到盲区数满足谓词。
5. **覆盖型停止条件。** 给 planner context 增加覆盖视图（盲区数、覆盖率），让 Decide/Commander 按完整性停机。`maxSteps` 预算保留作**安全上限**，覆盖率成为全站模式的**主停止条件**。
6. **真实内部覆盖报表。** 有了显式面 + 逐元素状态，引擎能产出**内部**覆盖度量（不再只有外部平台 Flag 计数）—— 即 benchmark `correct/flag` 比值的 general 模式对应物。

### 3.4 取舍

- **这是三者里最大的改动**：新节点类、新 Goal 语义、枚举 Step、并触及终态级联 + 调度器停止 + planner context。
- **它增加状态**，与瓶颈①冲突，因此**必须骑在第 1 节的 frontier/fold 维护与第 2 节的 typed observation 之上** —— 三个方案合成一个控制器，不能单独上。
- **面枚举可能组合爆炸**（endpoint×identity×vector）。约束：枚举 Step 自己决定粒度；用覆盖率阈值而非强制 100%；盲区**按优先级调度**而非无脑爆破 —— 正对 AGENTS.md「不无依据爆破、不伪造得分、模型驱动枚举」。
- **benchmark/CTF 现有路径保持不变**（它的存在性搜索是对的）。

---

## 4. 合成：一个闭环覆盖控制器（CyberRadix 的落点）

三个方案拼起来，正是把现在这张**开环累积图**改成一个闭环控制回路，且几乎全部复用 RedTrace 现有的 DSH Loop / Scheduler / Worker 路由：

```
设定值 Setpoint   : coverage Goal 的完成谓词（覆盖率阈值 over 枚举攻击面）   —— 第 3 节
被控对象 Plant    : 目标系统；Execute 改变其状态（bash/read/edit/write + submit_fact）
传感/测量 Sensor  : typed observation，把 outcome 映射到 SurfaceElement       —— 第 2 节
受控状态(有界)    : 维护式 frontier + 盲区账本，不是全量追加日志              —— 第 1 节
控制器 Controller : Decide 计算误差 = 未解盲区，派 Step 去减小误差，
                    误差 ≤ 阈值才停机（而非首次成功即停）
```

这和文章说的「基于控制论把 Agent 运行时重写为闭环控制回路」是同一件事，但落在 RedTrace 已有的 FGS 上，符合 Cairn「Less Is More」与 AGENTS.md 的最小改动原则。

**务必保留**（文章与 AGENTS.md 都支持，别过度工程化）：无损原始证据、增量 delta 注入、Decide/Execute 分离、Finding/Goal 分离。

---

## 5. 分阶段落地路线（建议顺序，每阶段可独立验证）

| 阶段 | 内容 | 性质 | 风险 |
|---|---|---|---|
| **P1** | 维护式 frontier + 物化 fold（第 1 节） | 纯性能，**行为不变** | 低；关键是同事务一致性 |
| **P2** | Fact 结构化 observation facet（第 2 节） | 纯增量、字段可选 | 低；误分类只影响建议层 |
| **P3** | SurfaceElement + coverage Goal + 覆盖停止（第 3 节） | 行为变化，**仅 general/全站模式启用，benchmark 路径不动** | 中高；依赖 P1、P2 |

- P1 先行：它是 P3 增加状态后不膨胀的前提，且本身零行为风险，可先拿到收益。
- P2 其次：additive，为 P3 提供可计算的覆盖信号。
- P3 最后：opt-in，先在 general 模式小范围验证，benchmark/CTF 完全隔离。
- 可复用的现有种子：`plannerContext` 增量模式的 `frontier`（`operation-execution.ts:241`）、`scoutVerdict`（`types.ts:56`）、benchmark 平台覆盖视图（`operation-execution.ts:238`）—— 在其上长，不另起炉灶。

---

## 6. 待确认 / 开放问题

- **覆盖率阈值怎么定**：100% 全称不现实，阈值/优先级策略需要你拍板（按资产等级？按向量类别？）。
- **面枚举粒度**：endpoint 级、param 级还是 identity×endpoint 笛卡尔积？粒度决定盲区账本规模，直接影响 P1 的状态预算。
- **P3 是否值得**：如果你的主战场是 CTF/benchmark（存在性搜索本就正确），P3 收益有限，可能只做 P1+P2；如果目标是「全站测试覆盖率」，P3 才是关键。这一点需要你确认主场景。

---

## 7. 改动清单（按文件，交给 Claude Code 用）

| 阶段 | 文件（`packages/redtrace-engine/src/`） | 改什么 | 数据结构 |
|---|---|---|---|
| P1 | `types.ts` | 新增 `GraphFrontier` 类型；`ProjectGraph` 加 frontier 字段（或旁表） | `GraphFrontier { openGoals; activeSteps; blindspots?; recentChanged: ringbuffer<nodeId> }` |
| P1 | `store.ts` | 在 `transaction()` 内、随节点写入**同事务**维护 frontier；物化折叠（`finding.added`/`step` 增删与状态变更时更新 `folded`） | `folded` 列或 `graph_fold(project_id,graph_id,fact_id)` 旁表 |
| P1 | `graph-content.ts` | `CONTEXT_FACT_SQL` 从 `json_each` 关联子查询改为查物化 `folded`；`foldedFactIds` 读物化结果 | — |
| P1 | `operation-execution.ts` | `plannerContext`/`executionContext` 读 frontier 代替分页 `overview`；85% 接力把 frontier 快照并入 `handoff`/`nativeCompactionSummary` | — |
| P2 | `types.ts` | `Fact` 加可选 `observation` facet | `observation { subject; vector?; outcome: enum; leaves_untested: string[] }` |
| P2 | `operation-execution.ts` | `submit_fact` 增可选 `observation` 参数 | — |
| P2 | `graph-content.ts` | `foldedFactIds`/剪枝改读 `outcome` 枚举，不读标题句子 | — |
| P3 | `types.ts` | 新增节点类 `SurfaceElement` 及覆盖状态；`Goal` 加 `completion` | `SurfaceElement { kind; coverage: untested\|in-progress\|tested-negative\|finding }`；`Goal.completion: {kind:'reachability'} \| {kind:'coverage',scopeId,threshold}` |
| P3 | `store.ts` | `updateGoal` 的「达成即砍子树」（`:613-621`）改为仅 reachability Goal 生效；coverage Goal 不取消兄弟 Step；`planningCapacity` 增覆盖视图 | — |
| P3 | `scheduler.ts` | `:59` 的停止判断对 coverage Goal 维持 `open` 直到盲区满足谓词 | — |
| P3 | `operation-execution.ts` | planner context 暴露覆盖率/盲区数作为覆盖型停止条件；枚举/发现 Step 产出 SurfaceElement | — |

benchmark/CTF（reachability）路径全程不动；P3 只在 general/全站模式启用。

## 8. Claude Code 提示词（可直接粘贴）

> 用法：在 RedTrace 仓库里起一个 Claude Code session 直接粘贴。可选：先把本文件拷进仓库 `docs/` 让 CC 读完整背景。

```text
目标：按闭环控制思路优化 RedTrace 的 FGS 架构，解决共享图的三个瓶颈——①状态膨胀 ②否定结果不可机读 ③可达≠覆盖。先读 AGENTS.md 和 packages/redtrace-engine/src 下的 fgs.ts、graph-content.ts、operation-execution.ts、store.ts、scheduler.ts、types.ts，确认现状后分阶段改，每阶段独立验证（npm --prefix packages/redtrace-engine run check 和 test）。严格遵守 AGENTS.md：最小改动、复用现有路径、不加锁/队列/降级、不伪造得分、未经要求不提交推送。

P1（先做，纯性能、行为不变）：把规划拉起时现拼的 frontier（operation-execution.ts 的 plannerContext/executionContext）改成每 graph 一份、在图变更事务内（store.ts 的 transaction）增量维护的有界受控状态；把 graph-content.ts 里读时现算的折叠（foldedFactIds / CONTEXT_FACT_SQL）物化成列或旁表，在 finding.added、step 增删与状态变更时维护。Decide 冷启动、85% 压缩接力、新 Worker 拉起都读这份 frontier，不再重建全量 overview。

P2（additive）：给 Fact 加可选结构化字段 observation（subject / vector / outcome 枚举 / leaves_untested 列表），submit_fact 增对应可选参数；折叠与剪枝改读 outcome 枚举，不读标题句子。原始证据（doc/ev-…）保持无损，不动。

P3（仅 general/全站模式启用，benchmark/CTF 路径完全不动）：新增一等节点 SurfaceElement（攻击面元素）及其覆盖状态；Goal 加 completion 字段区分 reachability（维持现状）与 coverage（完成谓词=盲区清零或覆盖率达标）；coverage Goal 下达成一个 Finding 不得取消兄弟 Step（改 store.ts updateGoal 的级联和 scheduler.ts 的停止判断）；planningCapacity 与 planner context 增加覆盖视图作为覆盖型停止条件，maxSteps 仅作安全上限。

按 P1→P2→P3 顺序逐阶段做，每阶段分别说明改了哪些文件、关键行为变化、运行的验证命令与结果；未跑真实 benchmark 不得声称验收通过。
```
