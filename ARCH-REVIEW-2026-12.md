# RedTrace 架构与资源审查（2026-12-09）

基于实测数据的增量审查，排除已有 `OPTIMIZATION-REPORT.md` / `TOKEN-COST-AUDIT.md` 已覆盖项，只列**仍有收益**的点，按 收益/成本 排序。

---

## 结论速览

| # | 问题 | 收益 | 成本 | 风险 |
|---|------|------|------|------|
| 1 | vendor/deepseek-harness 入库了 310 个闭包外包 | 磁盘 ~506M→~120-150M，.git 增量大幅下降 | 中（改 1 个脚本） | 低 |
| 2 | engine.db 无 VACUUM、sessions 无保留策略 | 本地 ~500M 运行时可回收 | 低 | 低 |
| 3 | 工具 schema 歧义导致 agent 猜形状、空转重试 | 省模型回合=省 token | 低-中 | 低 |
| 4 | 「unknown tool」瞬时错误触发重试 | 省回合 | 中（需定位根因） | — |
| 5 | skills/plugins 剪枝 | 冷启动/磁盘小幅 | 低 | 需确认 benchmark 覆盖 |

架构主体（engine 核心 51 文件 / 7.2K LOC，DSH 闭包按 profile 动态裁剪）是干净的，**不建议大改**。真正的浪费都在「入库/运行时数据」和「工具契约清晰度」两处，不在代码架构。

---

## 1. 磁盘：入库了用不到的 harness（最大、最值得做）

`vendor/deepseek-harness` 是**入库**的（8357 个 tracked 文件，506M，占 .git 77M 的主体）。

实测闭包：`scripts/dsh-runtime.mjs` 的 `planDshRuntime()` 从 `profiles/redtrace/dsh-packages.json` 算出运行时+构建闭包 = **122 个包**；而 vendor 里 `packages/*` 共 **419 个**，**310 个（74%）在闭包之外**——包括：
- `packages/experimental`（61M，除 `tool-terminal` 外全未用）
- `packages/client`（27M，纯 UI：onboarding webp、locales.ts，headless 引擎不需要）
- `test-support`、`telemetry`、`workflow`、`team`、`web-search-deepseek` 等。

`scripts/update-dsh.mjs:49` 复制 `packages` 时只排除了 `tests/docs/lib/node_modules/README`，**没有按闭包裁剪**。而 `prepareDshRuntime()` 其实已经把 workspace globs 重写成了 `buildPackages`——也就是说这 310 个包**对构建/运行已经是死代码，只是还躺在树里和 git 历史里**。

**改法（最小）**：在 `update-dsh.mjs` 复制 `packages` 时，用 `planDshRuntime().buildPackages` 做 filter（闭包计算自带校验，缺包会 throw，天然 fail-fast）。保留 `experimental/tool-terminal` 等闭包内项。预计入库体积 506M→~120-150M。

> 校验：`npm run dsh:build` 通过 + `npm run dsh:test` 通过即证明闭包完整。

---

## 2. 运行时数据只增不减（本地磁盘）

- `.redtrace/engine.db` = 96M。`deletion.ts` 有按项目的 `DELETE`，但**全库无 `VACUUM`**——SQLite 删行只标空闲页、文件不缩。删过几个项目后 96M 里有相当比例是空洞。
- `.redtrace/sessions` = 114M / **32298 个 jsonl 文件**（125 个会话），无保留/归档策略。
- `.redtrace/runtime` = 305M、`workspaces` = 285M，均为任务产物，无 TTL。

**改法**：项目删除收尾处加一次 `PRAGMA incremental_vacuum` 或低频 `VACUUM`；给 sessions/workspaces 加「已结束 campaign N 天后归档/清理」的运维脚本（不入热路径）。纯回收，不碰架构。

---

## 3. 工具契约歧义 → agent 空转（直接等于 token 浪费）

运行日志里 agent 的 reasoning 多次出现猜 schema 形状：
- `"Schema variants: accept may require \"reason\""`、`"The union doesn't include accept?"`、`"must have required propertie..."`——即某个 verb（如 `accept`）的**联合类型/必填项不清晰，模型靠试错收敛**，每次试错是一整个失败回合。

这类比「少调一次工具」更值钱：一次 schema 猜错 = 一个废回合 + 一次错误上下文注入。`TOKEN-COST-AUDIT` 的 4.4 提到 schema 面，但这里是**可直接消除的**：收紧对应工具的 JSON Schema（必填项显式、联合分支加 `description`/`title`），让错误形状在校验层一次性报清，而不是让模型反复猜。

> 对照 `capability-verbs.ts`（440 行）里相关 verb 的 schema 定义去收紧。

---

## 4. 「unknown tool」瞬时错误（15 次，触发重试）

日志里 agent reasoning：`"unknown tool. Maybe transient. Retry once"`、`"namespaced as functions.legion_inspect — I used that. Odd"`。说明工具**偶发注册不到/命名空间错位**，模型只能靠「重试一次」兜底——每次兜底又是一个回合。

这不是模型问题，是**工具注册时序/命名**问题（`compat/rewrite_tool_names`、`inspectToolCatalog` 一带）。建议定位：是注册竞态、还是 catalog 在某些轮次未就绪。修掉比让模型重试划算。日志关键字计数里 `conflict`(113) 经核查基本是 reasoning 文本误命中，非真实工具冲突，可不管。

---

## 5. skills / plugins 剪枝

- 项目 `skills/` 共 **30 个**（CTF-* 与 pentest 类，4.0M；ctf-crypto/web/pwn 各 ~0.5M 最大）。这些是领域能力，**是否可剪取决于 benchmark 覆盖面**——不建议盲删。可做的是：按最近 N 次 benchmark 的 skill 命中率，把**从未被选中**的 skill 降级为按需安装（它们的 node_modules 已 gitignore，本身入库体积不大）。
- `plugins/` 只有 `reverse/`；运行时 `.redtrace/plugins.json` 已移除 3 个（credentials/file-references/lsp）。**这里没什么可剪了**。

> 需要我按 benchmark 日志统计 skill 命中率，才能给出「可剪名单」——现有证据不足以点名删除。

---

## 另注（非本项目，但影响你每次开发会话）

这台机器的 **Claude Code 全局配置**挂了极多 MCP server 与 skill（bio-research、design、semrush、canva、tinyfish、firecrawl、huggingface、rust 全家桶…）。它们和 RedTrace 无关，但每个会话都要加载其工具目录，直接拖慢**你调试 RedTrace 时**的响应与 token。如果平时不用，`/mcp` 里关掉无关 server 是对「开发效率」最立竿见影的一步。

---

## 建议执行顺序

1. **#1 harness 裁剪**（一次性大收益，改一个脚本）
2. **#3 + #4 工具契约**（持续省 token，直接影响成功率）
3. **#2 运行时回收**（运维脚本）
4. **#5** 需先出命中率数据再定
