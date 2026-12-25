<p align="center">
  <img src="docs/assets/hero.svg" alt="RedX：证据驱动的多 Agent 运行时，用于获得授权的安全研究" width="100%">
</p>

<p align="center">
  <b>把一个长任务拆给多个 Agent 并行推进，让每条结论都能追溯到证据。</b><br>
  面向授权安全测试、研究与 CTF 的本地多 Agent 系统
</p>

<p align="center">
  <a href="#核心能力">核心能力</a> ·
  <a href="#架构">架构</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#配置">配置</a> ·
  <a href="#开发与测试">开发与测试</a> ·
  <a href="#授权与安全">授权与安全</a> ·
  <a href="docs/README.md">文档</a>
</p>

> [!IMPORTANT]
> RedX 只用于已获得明确授权的目标、竞赛和实验环境。使用本项目不代表获得对任何目标的访问授权。

RedX 不把对话历史当作唯一状态。目标、步骤、事实和成果都写进一张可审计的图，多个 Worker 按各自的模型与角色领取步骤，把验证过的结论写回去，供其他 Worker 接着用。

## 核心能力

| 能力 | 说明 |
|---|---|
| **证据图谱** | `Goal → Step → Fact → Finding` 记录过程和来源，另有一张攻击面图记录资产、关系与测试状态 |
| **双模式协作** | Benchmark 每题一张独立图，由 Commander / General / Soldier 分工；Standard 每个项目一张主图，由 Main / Planner / Worker 分工 |
| **多模型路由** | 每个 Worker 声明自己的 Provider、模型、角色、并发与优先级；多家 Provider 配置同一模型 ID 时，自动轮询并在首次输出前切换故障供应商 |
| **运行中同步** | 新证据以增量形式送达正在运行的 Agent，不必等到下一轮任务 |
| **恢复与审计** | 会话、工具调用、输出、Token 用量和取消记录都会落库；中断后沿用原会话继续，结果未知的操作不自动重放 |
| **执行工具链** | Shell、持久终端、后台任务、文件检索、Web 搜索与抓取、LSP，可按需启停 |
| **逆向与漏洞情报** | 按需加载 LeanREA 与 Ghidra Skill；CVE、组件版本和本地模板可离线检索 |
| **操作面** | 统一登记和审计 WebShell、C2 会话、凭证与网络路径，外部框架通过同一份 Adapter 合约接入 |
| **Web 控制台** | 图谱、对话、发现、工作空间、日志，以及模型、Skill、MCP、工具与插件管理 |

## 架构

```mermaid
flowchart LR
    U([用户 / Web 控制台]) <--> API[Node 引擎<br/>REST · SSE]
    API <--> DB[(SQLite<br/>证据图谱 · 攻击面 · 审计)]
    DB --> B[Benchmark<br/>Commander · General · Soldier<br/>每题一张图]
    DB --> S[Standard<br/>Main · Planner · Worker<br/>每项目一张图]
    B --> Q[调度器<br/>角色 · 容量 · 优先级]
    S --> Q
    Q --> A[[并行 Agent × N<br/>独立会话与工作目录]]
    A <--> M[模型 Provider 池]
    A <--> T[工具 · Skill · MCP]
    A ==>|Fact / Finding| DB
    DB -.->|增量证据| A

    classDef red fill:#d92f3a,stroke:#ff4b4f,color:#fff
    classDef ink fill:#12151b,stroke:#7d8ba1,color:#f5f7fa
    class DB,Q red
    class U,API,B,S,A,M,T ink
```

所有组件运行在一个 Node 进程里：引擎保存唯一的持久状态并调度步骤，[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）负责 Agent 循环、会话和工具，Rust 原生模块处理审计投影、文本压缩等热路径。

一次任务的过程：

1. 创建项目，选择模式，写明授权范围和目标。
2. 协调者与规划者读取图谱，建立目标和可执行的步骤。
3. 调度器按角色、容量和优先级把步骤派给 Worker，各自在独立的会话与工作目录中执行。
4. Worker 提交带来源的事实和发现，规划者据此验收目标或调整方向。

细节见 [Node FGS 运行时](docs/specs/node-fgs-runtime.md)和[角色与工具系统](docs/role-tool-system.md)。

## 快速开始

需要：

- Node.js 24.22.3–24.x，或 26.13.1 及以上
- Rust 1.88+ 与本机 C 链接器（Docker 方式不需要）
- 一个 OpenAI 或 Anthropic 兼容的模型端点与密钥

### 本机运行

```bash
git clone https://github.com/0X6C7879/RedX.git
cd RedX
cp redx.local.example.yaml redx.yaml   # 填写 providers.<name>.api_key
./install/start-redx.sh
```

Windows（PowerShell）：

```powershell
Copy-Item redx.local.example.yaml redx.yaml
.\install\start-redx.cmd
```

首次启动会安装锁定的依赖并完成构建，之后直接启动。打开 <http://127.0.0.1:8000> 即可使用。

### Docker

```bash
cp redx.local.example.yaml redx.yaml
docker compose up --build
```

镜像基于 Kali Linux，自带常用逆向工具。端口默认只发布到本机回环地址。Compose 会以只读方式挂载 `~/.claude`、`~/.codex` 和 `~/.pi`，这些目录需要事先存在。

### 不接模型先试跑

Mock Worker 不调用外部模型，适合检查界面和调度：

```bash
./install/start-redx.sh --config redx.mock.example.yaml --mock
```

`--mock` 会把当前数据目录中的 Worker 配置替换为 Mock，请在新的检出中使用。

### 安装脚本

| 脚本 | 用途 |
|---|---|
| `install/start-redx.sh`、`.cmd` | 启动；依赖或构建缺失时自动补齐 |
| `install/build-dsh.sh`、`.cmd` | 安装依赖并构建 DSH 运行时 |
| `install/deploy.sh`、`deploy.ps1` | 部署并启动；Linux / macOS 版还会安装可选的安全工具链 |
| `install/install-security-toolchain.sh` | 单独安装安全工具链，`--dry-run` 只看计划 |
| `install/install-tools.sh`、`.cmd` | 安装常用工具、Python 包与字典，`--check` 只检查 |
| `install/install-knowledge.sh` | 准备或导入[离线漏洞库](docs/offline-knowledge.md) |

`deploy.sh` 默认监听 `127.0.0.1`；如需局域网访问请通过 `REDX_HOST=<本机具体IP>` 指定地址，运行时拒绝 `0.0.0.0` 这类通配地址。

## 配置

`redx.yaml` 是首次启动的配置来源。启动后实际生效的是 `.redx/redx.yaml`，之后请在 Web 控制台修改，保存即热加载。

| 配置域 | 说明 |
|---|---|
| `providers` | API 协议、端点、密钥与模型列表 |
| `workers` | 模型路由、角色、并发与优先级 |
| `runtime` | 活动项目数和单项目并发 |
| `tasks` | 各角色超时、最大活跃步骤数、Benchmark 同时推进的题目数 |
| `common_env` | 传给 Worker 的环境变量 |

API Key 加密保存在 `.redx/.redx-secrets/`，查询接口不回显。`.redx/`、`workspaces/` 与 `redx.yaml` 均不提交到 Git。

轮询、容量、工具绑定、运行时更新等说明见[配置与运维参考](docs/operations.md)。

## 开发与测试

```bash
npm ci
npm ci --prefix packages/redx-engine
npm run dsh:install
npm run dsh:build

npm run check --prefix packages/redx-engine   # 类型检查
npm test --prefix packages/redx-engine        # 引擎测试
npm run dsh:test                              # DSH 扩展测试
```

离线知识库的测试需要 Python 3.12+：先安装 `tools/knowledge/requirements.txt`，再把 `REDX_KNOWLEDGE_PYTHON` 指向该解释器。CI 在 Ubuntu 和 macOS 上运行以上步骤，并在 Kali 镜像内检查逆向工具链；Windows 目前不在 CI 覆盖范围内。

本地性能基准：`npm run bench:runtime`、`npm run bench:agent`、`npm run bench:graph`，不访问外部目标或付费模型。

| 路径 | 内容 |
|---|---|
| `packages/redx-engine/` | 图谱存储、调度、API、配置与审计，含 Rust 原生模块 |
| `packages/redx-dsh/` | 接入 DSH 的插件、角色与工具 |
| `vendor/deepseek-harness/` | 随仓库提供的 DSH 运行时，本地补丁在 `scripts/dsh-local.patch` |
| `profiles/redx/` | 运行时组装配置 |
| `static/` | Web 控制台 |
| `skills/`、`mcp/`、`plugins/` | 共享 Skill、MCP 配置与自定义插件 |
| `install/`、`scripts/`、`tools/` | 安装启动、构建基准与知识库工具 |

## 授权与安全

- 只对你拥有或已取得书面授权的目标使用，并在创建项目时写清范围。
- Agent 默认继承启动用户的宿主机权限。请在专用、隔离的环境中运行；`isolated` 执行配置可以启用沙箱。
- HTTP 接口没有内置登录鉴权，请保持监听本机回环地址。确需远程访问时，自行加上认证与网络限制。
- 审计记录原样保存工具输出，可能包含凭据和目标数据，请按敏感数据保管 `.redx/` 与 `workspaces/`。

## 许可证

本项目基于 [**GNU AGPLv3**](LICENSE) 发布，商业授权请联系维护者。随附的第三方组件保留各自的许可证，见 [DSH](vendor/deepseek-harness/LICENSE)、[DSH 第三方声明](vendor/deepseek-harness/THIRD_PARTY_NOTICES.md)和 [LeanREA](https://github.com/aicodeking/leanrea)（MIT）。
