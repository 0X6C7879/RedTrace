---
name: shell-and-pivot
description: "已有执行/立足点后的稳壳与网络枢纽：回连、PTY/ConPTY、listener、文件交换，以及 SSH/Chisel/GOST/多跳 SOCKS 代理与端口转发（须实测可达）。"
---

# 稳壳与网络枢纽（Shell & Pivot）

> **定位**：仅处理**已有执行原语或 foothold 之后**的两类基础设施动作——① 把脆弱/一次性执行升级为稳定可操作的 Shell/文件通道；② 把原本不可达的内网 IP/Port/Subnet 变成实测可达。不负责初始漏洞利用、凭据爆破或服务攻击。

## 开局与收尾
- 读取当前 Step 契约、引用 Fact 与已验证通道；优先复用 `$REDTRACE_TOOLS_BIN` 中的离线靶机隧道二进制（按目标 OS/arch 匹配），避免公网下载。
- 通道/隧道建立后**必须实测可达**（实际执行命令或连通内网目标端口），仅启动进程或注册配置不算成功。
- 关键命令、拓扑路径与验证输出留存工作目录证据文件，调用 `fgs_publish({action:"fact",title,description,evidence:[{description,path}]})` 提交；确认可交付成果再通过 `fgs_publish({action:"finding",...})` 引用。

## 一、稳壳与会话操作（`references/shell/`）
适用输入：单命令执行、raw reverse/bind shell、WebShell、容器 shell、弱 cmd/PowerShell 通道。
- 完整操作手册：[references/shell/playbook.md](references/shell/playbook.md)
- 从单命令建立回连：[references/shell/session-bootstrap.md](references/shell/session-bootstrap.md)
- Linux PTY 升级与稳定化：[references/shell/linux-pty.md](references/shell/linux-pty.md)
- Windows ConPTY 与交互修复：[references/shell/windows-conpty.md](references/shell/windows-conpty.md)
- Listener、断线恢复与会话复用：[references/shell/listeners-recovery.md](references/shell/listeners-recovery.md)
- 无交互/受限环境文件传输：[references/shell/file-transfer.md](references/shell/file-transfer.md)

## 二、网络可达与多跳枢纽（`references/tunnel/`）
先确认边界：需要单端口转发、反向转发、SOCKS 代理还是多跳路由，以及出站/入站限制。
- 完整选型与验证手册：[references/tunnel/playbook.md](references/tunnel/playbook.md)
- 原生转发（SSH `-L`/`-R`/`-D`、netsh、socat）：[references/tunnel/native-forwarding.md](references/tunnel/native-forwarding.md)
- Chisel / GOST 隧道：[references/tunnel/chisel-gost.md](references/tunnel/chisel-gost.md)
- Ligolo-ng（注：托管 `pivot_manage` 禁用 Ligolo，需手动作业且符合授权范围时参考）：[references/tunnel/ligolo-ng.md](references/tunnel/ligolo-ng.md)
- 多跳级联枢纽：[references/tunnel/multi-hop.md](references/tunnel/multi-hop.md)
- 受限出站备选传输（DNS/HTTP/QUIC）：[references/tunnel/fallback-transports.md](references/tunnel/fallback-transports.md)
- Dev Tunnels：[references/tunnel/dev-tunnels.md](references/tunnel/dev-tunnels.md)

## 相关 Skills
`privesc`（本机提权）、`service-attack`（经枢纽直连内网服务）、`ad-attack`（域内横向与攻击链）
