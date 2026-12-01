# LeanREA 集成验收（2026-12-01）

## 已执行结果

- 当前源码基于 `main` / `b9e2fc8d48c0db8c03348fa11a1a843be8df9de5`，保留开始时全部未提交改动；未暂存、提交或推送。
- 官方 Skill 固定提交及原始/适配 SHA-256 见 [upstream.json](../plugins/reverse/upstream.json)，适配细节见 [集成说明](leanrea-integration.md)。许可证和署名随源码保留。

| 检查 | 实际结果 |
| --- | --- |
| 根依赖 `npm ci` | 通过；根锁文件依赖条目 153 → 15（包括平台可选条目，不是运行时内存指标） |
| `npm run dsh:build` | macOS ARM64 通过；Kali ARM64 在全新 Docker 构建中完成上游、适配层及原生 Rust / system.node 构建 |
| Engine `npm run check` | 通过 |
| DSH `npm run dsh:test` | macOS / Kali ARM64 各 95 项：94 通过、0 失败、1 项浏览器管理页测试按默认条件跳过 |
| 相关 Engine 回归 | capabilities / task-plugins / coordinator-tools / tool-catalog，macOS / Kali 各 10 项全部通过 |
| Engine 完整测试 | 583 项：571 通过、11 失败、1 跳过；不是全绿 |
| 失败基线复核 | 在修改前源码的独立副本中运行对应 48 项：37 通过、相同 11 项失败；未为使本任务变绿修改无关代码 |
| 原生 Skill 行为 | 不可见 → 启用后按需加载；目录仅一项；重复加载不新增 Schema 或常驻系统提示词；停用后不可加载、原生 Shell 正常；再次启用恢复；两个会话不互相继承 Provider |
| Electron / 原生样本 | 自建隐藏 `.webpack` 文件经原生 DSH Shell 的 asar 打包/提取，保留内容并计算 `answer(8)=50`；本机编译样本的符号、字符串和反汇编可读取 |
| Kali 断网样本 | `docker run --rm --network none … bash packages/redtrace-dsh/test/leanrea-linux.sh`：ELF / radare2 / Ghidra、WASM、Go、Java JAR、SQLite、PCAP、Electron 通过 |
| 非逆向浏览器烟测 | Chromium 在断网容器读取自建 data URL，标题正确、JavaScript 返回 42，正常关闭 |
| 源码与安装残留检查 | 实现、依赖锁、构建/部署、配置、Skill、测试和文档无退役实现引用或入口；只保留必要第三方署名 |
| 本地持久化数据检查 | 仅 114 个历史 Session 审计文件包含过往工具内容；未重写审计、运行数据或 Git 历史，无匹配的活动配置或已安装旧运行入口 |
| Shell / diff / 文档 | 修改的 Shell 脚本语法、Git diff 空白检查及相关文档链接检查通过 |

## Kali 实跑发现并修正的问题

1. WABT 1.0.42 的发行包不提供上游示例中的 `wasm-decompile`；直接使用已安装的 `wasm-objdump` / `wasm2wat`，无补装或回退实现。
2. jadx 1.5.7 的 Kali 启动器会改变 cwd；输入和输出改用绝对路径，真实生成并反编译 Java JAR 得到 `return i + 42;`。
3. 当前 Ghidra 12.2 使用 JDK 25；Kali 安装及 Linux 部署 JDK 要求同步为 25。实际反编译 ELF 得到 `return value + 0x2a;`。

验证环境：Kali Rolling 2026.3、ARM64、Node 24.22.3、OpenJDK 25.0.5.1、radare2 6.0.4、tshark 4.6.10。运行时工具无网络安装；网络只用于项目外临时虚拟机中的构建依赖下载。

## 原有失败与边界

11 项原有失败涉及：DSH 源模块导入白名单、Commander 巡检/会话夹具、部分 Planner 夹具缺少 `legion_tasks` 表、模型 Provider 重复注册、MCP 状态夹具的旧配置接口、角色 Schema 夹具、提示词冗余断言、两个 Goal 证据夹具的 Graph 归属。完整名称和堆栈保存在外部证据，不删除测试、不加重试、不通过改角色或状态机掩盖问题。

未端到端运行会安装全部可选工具并启动真实服务的本地 deploy.sh / Windows 部署；Kali 新镜像中的实际安装、构建与运行已验证。本地安装脚本另完成 Shell 语法和 apt 模式 dry-run。

未调用真实模型或真实 Benchmark；未验证 Windows 原生执行、Kali x86_64 实机、完整 APK / .NET / Hermes / Flutter 专项流程或管理页面交互。Kali x86_64 的镜像断网样本已加入现有 CI，但配置 CI 不等于本次已运行该平台。可选专项工具未部署时必须明确报告缺失，不能声称分析成功。

没有新增 MCP、Tool Schema、代理、运行时工具封装、锁、队列、权限机制、自动安装或回退层；原有角色职责、并发、调度、隔离和错误传播不变。主 Skill 文件从 13,110 降至 9,844 字节，资料树从 46,001 降至 9,844 字节，并移除专用常驻系统提示词；这些是文件/上下文载荷观察，不是实测计费 Token、成功率或端到端提速。

最终打包复验：`redtrace-leanrea-final` 镜像 manifest 为 `sha256:e35ad4a43cb9096397b4910051b62390fae2242e8370fb509d490f43e92305fa`；没有任何源码/Skill 绑定挂载，在 `--network none` 下全部离线样本通过。11 个关键运行源码、Skill、元数据、依赖锁、Docker/部署/测试文件的 SHA-256 与工作区一致。

外部逐命令证据、原始 stdout/stderr/退出码、只含本次修改的二进制 patch、修改快照及独立副本还原验证：`/private/tmp/redtrace-leanrea-y_p0xr_j/VERIFICATION.txt`。最终镜像打包复验和源文件哈希也记录于该文件。
