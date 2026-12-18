# RedTrace 双图架构设计方案：FGS 过程图 + 攻击面结构图

> **状态**：设计方案（待实施）
> **目标**：将 RedTrace 当前混在 FGS `Fact` 里的攻击面与内网拓扑投影拆分为独立的一等图——**攻击面图（Attack Surface Graph）**；参考 ARTEX 的双图数据层设计，回归“人工渗透一边探索一边记白板”的第一性原理，并同步完成 Harness 去干预与前端 2-Tab（2D FGS + 3D 攻击面）收口。

---

## 1. 第一性原则与设计边界

人工渗透时大脑同时维护两张完全不同的心智模型：

1. **过程记录（工作日志）**：我做了什么假设、执行了哪条命令、拿到了什么回显、由此推导出什么事实——**只追加、不覆盖、承载完整证据与推理链**。
2. **攻击面草稿板（资产清单）**：目前发现了哪些可测对象/入口/边界、它们之间有什么结构关系、哪些已经测完、哪些还在测、哪些打穿了——**轻量、去重、可变状态、无叙事冗余**。当探索卡死时，人会扫一眼完整的草稿板（既看未测，也看已测和已打穿的节点），自己决定换哪个方向或回头深挖。

RedTrace 的双图架构直接映射这两张图：

| 维度 | 图 1：FGS 图（过程图） | 图 2：攻击面图（结构图） |
|---|---|---|
| **本质** | 探索、推理、证据与执行链 | 去重后的可测资产 / 攻击面状态图 |
| **节点类型** | `Fact` / `Goal` / `Step` / `Finding` / `Hint` | 统一 `SurfaceNode`（无领域枚举锁死） |
| **生命周期** | 不可变、只追加（append-only） | 可变状态、幂等更新（mutable upsert） |
| **承载内容** | 完整证据、排查过程、排除理由、漏洞细节 | 极简结构：`handle` + `status` + 有向边 + `fact_id` 锚点 |
| **是否有 `note` 字段** | 节点本身承载 `title` / `detail` / `evidence` | **无 `note` 字段**。所有原因/结论都在 FGS `Fact` 里，读图时通过锚点联表取 `fact.title` |
| **写入权限** | Planner / Worker 按角色分工 | **Planner 与 Worker 均可读写**，不触发 `planningRevision` 唤醒风暴 |
| **对模型的作用** | 追溯上下文与证据链 | 中性全景备忘录；**不折叠已完成项、不计算优先级、不推送“下一步方向”** |

### 核心约束（不可妥协）

1. **无 `note`、无重复文本**：攻击面图只管“有什么、什么状态、连着谁、由哪条 Fact 证明”。任何判断依据、踩坑记录或排除理由只写进 FGS `Fact`，严禁在第二张图再造一份压缩版 `Fact`。
2. **全景中性呈现**：`read_surface` 必须完整展示 `discovered`、`in_progress`、`done`、`hit` 四态节点，禁止把 `done` 折叠成数字，禁止按算法排序或塞入“未探索方向”提示——发散与决策权完全交还给模型。
3. **Harness 保持中性**：彻底移除 `convergence` 与 `convergenceGatedScheduling`，调度回归模型显式 `priority + FIFO`；终止与防失控只靠正交硬约束（`maxSteps`、budget、timeout、watchdog）。

---

## 2. 参考 ARTEX 双图架构的取舍

参考 `/Users/L/Downloads/ARTEX`（`README.md` 与 `db/schema.sql`）的双图实现，ARTEX 在**同一个 PostgreSQL 数据库**中通过逻辑分表 + 桥表实现双图解耦：

- **资产图（结构图）**：`companies` + `assets`（按 `type IN ('root_domain','ip','subdomain','app','service','endpoint')` 建立部分唯一索引如 `uq_av2_endpoint ON assets(url, method)` 实现确定性去重与跨任务复用 `task_asset_links`）。
- **探索图（过程图）**：`explorations` + `exploration_nodes`（`begin/goal/intent/fact/finding/hint/digest`）+ `exploration_edges`（`spawns/derived_from/yields/proves/covers`）。
- **跨图锚点桥表**：
  ```sql
  exploration_anchors(
    node_id  BIGINT REFERENCES exploration_nodes(id) ON DELETE CASCADE,
    asset_id BIGINT REFERENCES assets(id) ON DELETE CASCADE,
    PRIMARY KEY (node_id, asset_id)
  )
  ```
  附带反向索引 `idx_anchor_asset ON exploration_anchors(asset_id)`，使“从资产反查所有相关探索节点”成为 $O(1)$ 索引查询。

### RedTrace 的借鉴与差异化设计

| ARTEX 机制 | RedTrace 是否借鉴 | 具体取舍与原因 |
|---|---|---|
| **同库双图、逻辑分表** | **借鉴** | 复用 RedTrace 现有单 SQLite（`node:sqlite` + `WAL` + `PRAGMA foreign_keys=ON`），零新基础设施、跨图写入天然原子事务 |
| **FK 锚点桥表 + `ON DELETE CASCADE`** | **借鉴** | 引入 `surface_anchors(project_id, graph_id, surface_handle, fact_id)`，删项目/删节点自动级联清理，无悬空引用 |
| **确定性去重键（Upsert）** | **借鉴** | 用规范化后的 `handle` 作为唯一主键实现幂等写入，多人/多 Worker 发现同一目标自动合并 |
| **强类型资产枚举与重属性列（`root_domain`/`endpoint`、`technologies` 等）** | **只借类型与去重键，不锁死枚举、不搬重属性列** | 数据库层保持分类盲（不加 `CHECK` 枚举、不建二十几个指纹列，细节留在 FGS `Fact`），以兼容 Pwn/逆向/代码审计/Agent；但在 Web 与内网场景下，直接将 ARTEX 的资产类型收编为**标准前缀与去重规范**（见 §4.2） |
| **跨任务长期资产库（`company_scope`/`task_ids`）** | **暂不引入** | RedTrace 以 `project_id + graph_id` 为隔离边界；若未来需要跨项目复用，只需在 `surface_nodes` 外层加归属视图，不污染当前最小模型 |

---

## 3. 数据模型与 SQLite Schema

在 `packages/redtrace-engine/src/store.ts` 现有单 SQLite 库中新增三张表，完全独立于 FGS 的 `nodes` 表。

### 3.1 状态机

`status` 仅保留 **4 个自解释状态**（不区分“待定/排队/跳过”等流程噪音）：

- `discovered`：已发现、尚未开展专项测试
- `in_progress`：当前正在测试/分析中
- `done`：已完成一轮排查（无论结果是无洞、受限还是暂未突破，具体结论看锚定 Fact）
- `hit`：已命中有效突破口、凭据、权限或漏洞

> 状态转换不做硬编码单向锁死（例如 `done` 在获得新凭据后可被模型重新标回 `in_progress` 或 `hit`），但 `mark_surface` 默认遵循幂等语义：重复上报同一 `handle` 时，若传入 `status` 则更新，若省略 `status` 则保留原状态。

### 3.2 DDL（SQLite）

```sql
-- 1. 攻击面节点表（按 project_id + graph_id + handle 唯一去重）
CREATE TABLE IF NOT EXISTS surface_nodes (
  project_id  TEXT    NOT NULL,
  graph_id    TEXT    NOT NULL,
  handle      TEXT    NOT NULL,
  status      TEXT    NOT NULL DEFAULT 'discovered'
              CHECK (status IN ('discovered', 'in_progress', 'done', 'hit')),
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (project_id, graph_id, handle),
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
);

-- 2. 攻击面结构边表（有向关系：包含、连通、访问、凭据关联等）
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

-- 3. 跨图锚点桥表（对齐 ARTEX exploration_anchors）
CREATE TABLE IF NOT EXISTS surface_anchors (
  project_id      TEXT    NOT NULL,
  graph_id        TEXT    NOT NULL,
  surface_handle  TEXT    NOT NULL,
  fact_id         TEXT    NOT NULL,
  created_at      INTEGER NOT NULL,
  PRIMARY KEY (project_id, graph_id, surface_handle, fact_id),
  FOREIGN KEY (project_id, graph_id, surface_handle)
    REFERENCES surface_nodes(project_id, graph_id, handle) ON DELETE CASCADE,
  FOREIGN KEY (project_id, fact_id)
    REFERENCES nodes(project_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_surface_nodes_status
  ON surface_nodes(project_id, graph_id, status);
CREATE INDEX IF NOT EXISTS idx_surface_edges_dst
  ON surface_edges(project_id, graph_id, dst);
CREATE INDEX IF NOT EXISTS idx_surface_anchors_fact
  ON surface_anchors(project_id, fact_id);
```

### 3.3 事务与事件边界（避免唤醒风暴）

在 `store.ts` 中：

- 写入 `surface_nodes` / `surface_edges` / `surface_anchors` 时，发射轻量事件 `surface.updated`（归入与 `run.fingerprint`、`step.completed` 同一类的**非规划触发事件**）。
- **不递增 `p.planningRevision`，不唤醒 Planner**。原因：攻击面表是白板记录，真正需要触发 Planner 重新决策的是 FGS 的 `fact.added` / `step.completed` / `goal.completed`。
- 前端 SSE / 轮询监听 `surface.updated` 即可实时增量刷新 3D 攻击面视图。

---

## 4. 攻击面抽象规范（核心难点）

第二张图最难的不是存储，而是**粒度控制**：太粗（整台机器一个点）没有导航价值，太细（每个 HTTP 头或每行代码一个点）会迅速膨胀成噪声堆。

### 4.1 统一建点判据（唯一第一性原则）

> **只有当一个对象是“值得单独发起一轮探索/测试的独立入口、资产、能力或信任边界”时，才建一个 `SurfaceNode`。**

不按行业资产类别强行枚举，只用这一条跨领域判据约束模型；通过 `handle` 的 `<prefix>:<identifier>` 命名惯例实现可读性与自然聚类（前缀不限死枚举，仅给推荐范式）。

### 4.2 Web / 内网标准前缀规范（对齐 ARTEX 资产模型）

Web 与内网是 RedTrace 最高频的场景，直接收编 ARTEX `assets` 表的 6 种核心类型 + `task_scope` 的 `cidr` + `task_intelligence` 的 `credential` 与内网跳板，作为**标准前缀词表与规范化去重键**（仅作 Prompt 与扫描器约定，数据库不加 `CHECK` 锁死，也不复制 ARTEX 的 `technologies`/`page_title`/`params` 等重指纹列，指纹细节留在锚定 `Fact`）：

| 前缀 | 来源对齐 | 规范化去重规则（借鉴 ARTEX 唯一索引） | 示例 |
|---|---|---|---|
| `root_domain:` | ARTEX `assets` | 小写、去尾点 | `root_domain:corp.com` |
| `subdomain:` | ARTEX `assets` | 小写、去尾点 | `subdomain:api.corp.com` |
| `cidr:` | ARTEX `task_scope` | 标准 CIDR 表示 | `cidr:10.10.2.0/24` |
| `ip:` | ARTEX `assets` | 规范 IP（无 IP 的内网主机名用 `host:`） | `ip:10.10.2.15` |
| `app:` | ARTEX `assets` | `bundle_id` 或应用名 | `app:com.corp.wallet` |
| `service:` | ARTEX `assets` | HTTP 按规范 `host:port(http/https)`；其他按 `host:port(proto)` | `service:10.0.0.5:8080(http)`、`service:10.10.2.15:445(smb)` |
| `endpoint:` | ARTEX `assets` | 大写 `METHOD` + 规范路径（挂在所属 `service:` 下） | `endpoint:POST /api/auth/login` |
| `cred:` | ARTEX `task_intelligence` | 账号/主体标识 | `cred:svc_backup@corp.local` |
| `pivot:` | 内网补齐 | 代理/隧道协议 + 锚点主机 | `pivot:socks:10.10.2.15` |

标准层级链（`ingest_scan` 与模型统一遵守）：
- 外网 / Web：`root_domain` → `subdomain` → `ip` → `service` → `endpoint`
- 内网：`cidr` → `ip` → `service`，横向与权限跳变靠 `reaches` / `auth_to` / `pivot` 串联

### 4.3 跨领域粒度对照（写入 System Prompt 的 Few-Shot 锚点）

| 场景 | 正确粒度（建点） | 错误粒度（过细，应留在 FGS Fact） |
|---|---|---|
| **Web 应用** | `subdomain:api.corp.com`、`service:10.0.0.5:9000(minio)`、`endpoint:POST /api/auth/login`、`endpoint:POST /api/upload` | `param:username`、`header:X-Forwarded-For`、`cookie:session_id` |
| **内网渗透** | `cidr:10.10.2.0/24`、`ip:10.10.2.15`、`service:10.10.2.15:445(smb)`、`cred:svc_backup@corp.local`、`pivot:socks:10.10.2.15` | 单次 `nmap` 原始回显、单条 `arp` 记录、某个不可达端口的超时日志 |
| **Pwn / 逆向** | `bin:httpd`、`fn:parse_packet`、`iface:ioctl_0x4004`、`mem:heap_chunk_pool` | 单条汇编指令、某个寄存器值、临时栈地址 |
| **代码审计** | `mod:auth/jwt.ts`、`fn:FileController.download`、`sink:exec_shell` | 单个局部变量、注释、普通工具函数 |
| **Agent / 社工** | `tool:execute_sql`、`ctx:system_prompt`、`chan:support_bot` | 单轮对话内容、某次失败的 prompt 变体 |

### 4.4 先粗后细的层次生长（`contains` 边）

允许节点随探索深入自然细化，而不需要一开始就想全：

1. 初始发现端口或服务时，先建粗节点：`ip:10.0.0.5` → `contains` → `service:10.0.0.5:8080(http)`。
2. 枚举出核心路由后，再挂细节点：`service:10.0.0.5:8080(http)` → `contains` → `endpoint:GET /api/admin/export`。
3. 发现横向或因果可达关系时，补结构边：
   - `cred:admin` → `auth_to` → `service:10.0.0.5:22(ssh)`
   - `ip:10.0.0.5` → `reaches` → `ip:10.10.2.15`
   - `endpoint:POST /api/upload` → `writes_to` → `fs:/var/www/html`
4. **独立节点无需强行连边**：如果某个新发现的资产/入口（如一个泄露的 `cred:` 或独立的 `bin:`）暂时与其他节点无明确结构关系，**直接作为孤立点记录**，不造伪边；等后续探索发现关系再补边即可。

推荐常用边关系标签（软约定，不设数据库 CHECK 锁死）：`contains`、`reaches`、`auth_to`、`calls`、`reads_from`、`writes_to`。

---

## 5. 工具契约与读写路径

### 5.1 新增 `mark_surface`（Planner + Worker 共享）

幂等 Upsert 工具，单次调用支持批量记录节点与边：

```ts
interface MarkSurfaceInput {
  items: Array<{
    handle: string;                       // 规范化唯一标识，如 "ip:10.0.0.5" 或 "endpoint:POST /api/login"
    status?: 'discovered' | 'in_progress' | 'done' | 'hit';
    factIds?: string[];                   // 可选：锚定到已有 FGS Fact ID
  }>;
  edges?: Array<{
    src: string;                          // 若端点不存在，自动以 status='discovered' 创建
    dst: string;
    rel: string;                          // 如 "contains" | "reaches" | "auth_to" | "calls"
  }>;
}
```

- **规范化规则**：`handle` 做 `trim()` + 折叠连续空白；域名/IP/协议前缀小写并去尾点，保留路径与函数名的大小写敏感段。
- **幂等性**：同一 `handle` 多次写入不报错、不产生重复点；`factIds` 与 `edges` 均按主键 `INSERT OR IGNORE`。

### 5.2 新增 `read_surface`（Planner + Worker 共享，取代 `read_frontier`）

返回中性、紧凑的全景结构图，直接替代当前 Planner 专属的 `read_frontier`：

```ts
interface ReadSurfaceInput {
  status?: Array<'discovered' | 'in_progress' | 'done' | 'hit'>; // 默认全量返回
  prefix?: string;                                                // 可选前缀过滤，如 "ip:" 或 "endpoint:"
}
```

返回格式为紧凑文本（低 token 成本、信息零丢失）：

```text
[SURFACE] total=7 (discovered=2, in_progress=1, done=3, hit=1)

NODES:
- ip:10.0.0.5 [done] <- F-001(Port scan 10.0.0.5)
- service:10.0.0.5:8080(http) [done] <- F-002(HTTP service fingerprint)
- endpoint:POST /api/login [done] <- F-008(Auth brute & SQLi negative)
- endpoint:POST /api/upload [hit] <- F-012(Unrestricted file upload -> webshell)
- ip:10.10.2.15 [in_progress] <- F-015(Internal subnet discovered from /etc/hosts)
- service:10.10.2.15:445(smb) [discovered] <- F-016(SMB port open)
- cred:svc_backup [discovered] <- F-014(Found in .env backup)

EDGES:
- ip:10.0.0.5 --contains--> service:10.0.0.5:8080(http)
- service:10.0.0.5:8080(http) --contains--> endpoint:POST /api/login
- service:10.0.0.5:8080(http) --contains--> endpoint:POST /api/upload
- ip:10.0.0.5 --reaches--> ip:10.10.2.15
- ip:10.10.2.15 --contains--> service:10.10.2.15:445(smb)
```

- **联表呈现 `fact.title`**：`<- F-008(Auth brute & SQLi negative)` 由 SQL `JOIN nodes` 在读时实时拼出，图 2 本身不存任何重复摘要。
- **零偏置**：不按“推荐度”排序（仅按 `created_at` 或字典序稳定输出），不隐藏 `done`，不附带“建议探索 X”文案。

### 5.3 现有工具与自动化管线的瘦身

1. **`submit_fact`（`runner.ts:124`）大幅减负**：
   - 删除 `observation`、`payloadClass="reachability"`、`subjectKind`/`targetKind`、`leavesUntested`、`candidate` 等耦合字段。
   - 仅保留可选的轻量参数 `surfaces?: Array<{ handle: string; status?: SurfaceStatus }>`：模型在提交一条 `Fact` 时，可顺手把该 `Fact` 锚定到对应攻击面节点并更新状态（底层在同一事务内调用 `mark_surface` + 写 `surface_anchors`），减少工具调用轮次。
2. **`ingest_scan`（`runner.ts:137`）**：
   - 扫描器解析出的主机、端口、服务、路由**直接写入 `surface_nodes`（`status='discovered'`）与 `surface_edges`（`contains`）**，仅在 FGS 中写一条汇总 `Fact`（如 `F-003: nmap scan completed on 10.0.0.0/24`）并通过 `surface_anchors` 关联，彻底消除扫描结果把 FGS 灌爆成几百条 candidate `Fact` 的问题。
3. **`reachabilityProbe` / `AutoEnricher`**：
   - 同样改写为只更新 `surface_nodes` + `surface_edges`（如 `host:A --reaches--> host:B`），不再往 FGS 注入结构化 `Observation` 伪造 Fact。
4. **`plannerTools`（`runner.ts:155`）与 Worker 工具集**：
   - 移除 `read_frontier`；将 `read_surface` 与 `mark_surface` 同时开放给 Planner 和 Worker。

---

## 6. Harness 调整：彻底移除 Convergence

基于“Harness 只管安全边界与执行秩序，不干预模型探索策略”的原则，对 `packages/redtrace-engine/src/scheduler.ts` 与 `types.ts` 做减法：

1. **删除代码**：
   - `scheduler.ts`：删除 `buildConvergenceIndex`、`stepConvergence` 以及 `convergenceGatedScheduling` 排序覆盖分支（原第 136、145 行）。
   - `types.ts`：删除 `EngineConfig.convergenceGatedScheduling`、`Observation`、`ObservationCondition`、`ObservationOutcome`、`REACH_ENTITY_KINDS`、`Fact.observation`。
   - 删除 `projectFrontier` / `readFrontierRollup` / `projectTopology` 等基于 FGS `Fact` 反推攻击面与拓扑的脆弱投影代码。
2. **保留机制**：
   - 调度排序回归纯净的 `b.priority - a.priority` + FIFO（完全尊重 Planner 指定的优先级）。
   - 保留全部正交硬约束：`maxSteps`（`planningCapacity.remainingSteps === 0`）、budget phase、单步 timeout、`failureCount` 重试上限、watchdog、Goal 完成级联。

---

## 7. 前端统一视图：2D FGS + 3D 攻击面

### 7.1 导航栏 4 合 2（`static/index.html`）

将 `rt-seg`（`static/index.html:681`）现有的 4 个 Tab：

`[ 图 | 攻击面 | 内网拓扑 | 3D 总览 ]`

收口为 **2 个核心 Tab**：

**`[ FGS 图 | 攻击面 ]`**

- **`FGS 图`（`mode='graph'`）**：保持现有 2D Cytoscape DAG 渲染（`static/fgs-view.js`），专注展示 `Goal → Step → Fact → Finding` 的因果与执行过程。
- **`攻击面`（`mode='surface'`）**：**直接复用现有 `static/fgs-overview.js` 的 Three.js（v0.187.0）+ `3d-force-graph`（v1.80.3）渲染底座**，把原“攻击面”、“内网拓扑”、“3D 总览”三个割裂视图合而为一。

### 7.2 为什么 3D 力导向图最契合攻击面抽象

- **有关系就成链/成簇**：`contains`、`reaches`、`auth_to` 等边通过 3D 弹簧力自然拉出树状或网状结构（例如 Web 路由树、内网多跳拓扑），立体空间彻底避免 2D 交叉打结。
- **无关系就按前缀聚类**：攻击面探索中天然存在彼此独立的发现（孤立凭据、独立二进制、未关联子域）。在 3D 力场中为无边节点加一层轻量的**前缀引力（prefix cluster force）**：同前缀（如 `subdomain:`、`ip:`、`service:`、`endpoint:`、`cred:`、`bin:`）自然聚成柔和的星团，互不重叠又不强行连假边。

### 7.3 视觉编码与交互（复用 `fgs-overview.js` 能力）

直接沿用 `fgs-overview.js` 已验证的组件（`ForceGraph3D`、`THREE.MeshPhysicalMaterial` 球体、`fgsRingTexture` 选中环、`fgsLabelSprite` 标签、`ResizeObserver`、`autoRotate`、`freezeOverview`、`fgsOverviewSearch`），仅替换数据源与配色映射：

- **节点颜色（按 `status` 4 态编码）**：
  - `discovered`：冷蓝 / 靛青（待探索）
  - `in_progress`：琥珀黄 + 轻微呼吸光环（探索中）
  - `done`：中性灰绿 / 哑光灰（已排查，保持可见但视觉退后）
  - `hit`：高亮猩红 / 霓虹橙 + 较大球径（已命中突破）
- **边样式（按 `rel` 区分）**：
  - `contains`：细实线、低不透明度（层级骨架）
  - `reaches` / `auth_to`：带方向粒子（`linkDirectionalParticles`），一眼看出内网跳转与权限路径
- **顶部极简 HUD**：
  - 仅保留 **4 态筛选胶囊**（`全部 / 待测 / 进行中 / 已测 / 命中`）+ 搜索框（复用 `fgsOverviewSearch`）+ 冻结/旋转开关。
  - **彻底移除**收敛度仪表盘（convergence meter）和原 `fgs-surface.js` 的独立列表视图。
- **右侧详情抽屉下钻（复用 `static/index.html:790` `surfaceFocus`）**：
  - 点击任意 3D 攻击面节点 → 右侧 `surfaceFocus` 面板展示该节点的 `handle`、`status`、上下游邻接边，以及联表返回的锚定 `facts: [{ id, title }]`。
  - 点击任意 `factId` 按钮 → 调用现有 `setFgsMode('graph'); selectFgsNode('fact', fid)`，**一键切回 2D FGS 图并高亮定位到对应证据节点**。

### 7.4 API 收口（`packages/redtrace-engine/src/graph-api.ts`）

`GET /v2/projects/:project/graph` 返回体简化为清晰的对称双图结构：

```ts
{
  fgs: {
    nodes: FgsNode[];
    edges: FgsEdge[];
  },
  surface: {
    nodes: Array<{
      handle: string;
      status: 'discovered' | 'in_progress' | 'done' | 'hit';
      prefix: string;          // 从 handle 提取的前缀，供 3D 聚类力使用
      factIds: string[];
      facts: Array<{ id: string; title: string }>; // 联表只读投影，供右侧抽屉直接展示
      updatedAt: number;
    }>;
    edges: Array<{
      src: string;
      dst: string;
      rel: string;
    }>;
  }
}
```

移除旧字段 `attackSurface: projectFrontier(graph)` 与 `topology: projectTopology(graph)`。

---

## 8. 分阶段落地路线与影响文件

建议按 4 个独立可验证的阶段增量实施，每阶段结束后都能跑通编译与冒烟测试：

| 阶段 | 核心变更 | 涉及文件 | 验收标准 |
|---|---|---|---|
| **Phase 1：数据层** | 新增 `surface_nodes` / `surface_edges` / `surface_anchors` DDL、幂等 CRUD（`upsertSurface` / `readSurface`）与 `surface.updated` 事件（不 bump `planningRevision`） | `packages/redtrace-engine/src/store.ts`<br>`packages/redtrace-engine/src/types.ts` | 单元测试覆盖幂等去重、自动补点建边、删项目/删 Fact 级联清理、`planningRevision` 不变 |
| **Phase 2：工具与 Harness** | 新增 `mark_surface` / `read_surface`（Planner+Worker 共享）；瘦身 `submit_fact`；改写 `ingest_scan`；删除 `read_frontier`、`convergence` 与 `convergenceGatedScheduling`；更新 Planner/Worker System Prompt 加入第 4 节建点判据与 Few-Shot | `packages/redtrace-engine/src/runner.ts`<br>`packages/redtrace-engine/src/scheduler.ts`<br>相关 prompt / ingest 文件 | 跑一轮完整任务：扫描结果进 `surface_nodes` 不灌爆 FGS；模型能主动调用 `mark_surface` / `read_surface`；调度仅按 `priority + FIFO` |
| **Phase 3：API 收口** | `graph-api.ts` 直接查三张 surface 表并返回 `fgs` + `surface`；移除 `projectFrontier` / `projectTopology` | `packages/redtrace-engine/src/graph-api.ts` | `GET /v2/projects/:project/graph` 正确返回双图与联表 `facts` |
| **Phase 4：前端 4 合 2** | `index.html` 将 `rt-seg` 改为 `[FGS 图 | 攻击面]`；改造 `fgs-overview.js` 渲染 `surface`（4 态配色 + 前缀聚类力 + 方向粒子 + 4 态 HUD）；对接右侧 `surfaceFocus` 下钻 FGS；清理废弃的 `fgs-surface.js` 及旧拓扑视图代码 | `static/index.html`<br>`static/fgs-overview.js`<br>`static/fgs-overview.css`<br>`static/fgs-surface.js`（移除） | 切换 2 个 Tab 流畅；无边节点按前缀聚类不重叠；有边节点呈清晰 3D 链路；点击节点可一键下钻定位到 FGS Fact |
