# LeanREA 原生 Skill 集成

## 架构与来源

官方来源 https://github.com/aicodeking/leanrea，固定提交 `09ba4aa0217f82cd880f855a60b877f59f39b22b`。Skill 随仓库保存在 `skills/leanrea/SKILL.md`；同目录的 `upstream.json` 保存原始、适配后及许可证 SHA-256。`LICENSE.LeanREA` 与 `NOTICE.md` 保留 MIT 许可证及上游署名；第三方原始许可证仅供署名，不是运行入口。

LeanREA 是 `skills/` 目录中的普通 Skill，与 `ghidra-headless` 走同一个 DSH 原生 skill-filesystem Provider，没有专用插件。挂载该目录的会话（执行 Worker，以及开局录题时持有 Shell 的 Commander）都能看到其名称/描述；正文由原生 `skill({name:"leanrea"})` 按需读取，不增加逆向专用常驻提示词。启停在控制台 Skill 页进行，停用后移入 `skills/.disabled/`，不取消进行中的 Step，不影响原生 Shell、文件或其他工具。在控制台编辑正文会使其偏离 `upstream.json` 锁定的 SHA-256，`reverse.test.mjs` 会报错；有意修改时须同步更新 `skillSha256`。

底层工具直接通过 DSH 原生 Shell 执行。无分析 CLI 封装、MCP 服务、专用 Tool Schema、环境变量、兼容层或回退实现。原 npm 分析包及其独占传递依赖、旧 Skill/references、测试样本和特殊全局 MCP 排除逻辑均删除。通用 `ghidra-headless`、GDB、radare2 与现有安全边界不变。

## Kali 适配

- 优先 `file`、ELF/PE 头、符号、导入和字符串；按需再反汇编/反编译。ELF 使用 readelf/objdump，PE 使用 objdump -x，不在 Kali 运行 Apple 专用工具。
- 用 `mktemp -d` 建立独立目录并复制样本；不使用 APFS cp -c 或删除共享提取目录。
- Ghidra 复用已有 `ghidra-headless` 导出脚本，不假设上游示例 DecompileAll.java 已安装。Kali 路径 `/usr/share/ghidra/support/analyzeHeadless`，JDK 由包依赖选择。
- Electron/JS 使用锁定的本地 `asar`、`electron-fuses`、`prettier`，不在 Mission 运行 npx 或安装依赖。
- Kali jadx 启动器会改变 cwd，输入与输出均使用绝对路径；已用本地生成的 Java JAR 进行实际反编译验证。
- Kali WABT 提供 wasm-objdump / wasm2wat，不假设存在 wasm-decompile。
- macOS、.NET、Hermes、Flutter 等专项工具只有在相应分析环境已部署时可用；缺失时明确报告，不伪造成功，不自动下载。此集成不承诺 Apple 工具在 Linux 上可用。

## 构建与部署

- 仓库自带 Skill，不依赖个人 ~/.claude 或 ~/.codex 安装。根 package-lock 锁定 CLI 及其传递依赖，`npm ci` 可重建。
- `install/build-dsh.sh` / `install/build-dsh.cmd` 安装根依赖并构建 DSH，执行工具挂载时把根 node_modules/.bin 加入 PATH。
- Kali `install/deploy.sh` 调用现有 `install/install-security-toolchain.sh system`，补齐 Ghidra、jadx、WABT 等工具，npm ci 安装 JS CLI，并检查 Skill 和核心命令。`REDX_SKIP_OPTIONAL_TOOLS=1` 不等于免除 LeanREA 核心先决条件。
- `install/deploy.ps1` 安装相同锁定 JS CLI/Skill。Linux 原生工具应部署在 Kali（可用 WSL），不是伪装成 Windows 工具。
- Docker 原生 Rust 构建仍使用原有锁文件，运行层采用 Kali，复制固定 Node 24.22.3 运行时，安装 file/binutils/rg/jq/sqlite3/go/radare2/Ghidra/jadx/apktool/binwalk/tshark/WABT/unzip；COPY 仓库携带 Skill。无需绑定用户 Skill 目录才能获得 LeanREA。

## 验证

`node --test packages/redx-dsh/test/reverse.test.mjs` 通过原生 Skill/Shell 验证按需加载、目录唯一性、重复读取不新增 Schema、会话隔离及自主构造的离线 Electron/本机原生样本。`bash packages/redx-dsh/test/leanrea-linux.sh` 在 Kali 离线验证 ELF、WASM、Ghidra、Go、Java、SQLite 和 pcap 等底层工具；CI 的 leanrea-kali 作业构建镜像后以 `--network none` 执行这些样本；本机通过不能替代 Kali 镜像实跑。未运行真实模型 Benchmark 时，不宣称解题成功率、端到端耗时或计费 Token 改善。
