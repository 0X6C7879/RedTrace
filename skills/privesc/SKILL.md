---
name: privesc
description: "Linux/Windows 本机提权：Linux（sudo/SUID/caps/systemd/cron/危险组/容器逃逸/LPE）至 root，Windows（Potato/Token/服务/DLL/任务/COM/UAC/LPE）至 Administrator/SYSTEM。"
---

# 本机提权（Linux / Windows）

> **定位**：已有低权限本机 foothold，打到 **`uid=0(root)`**（Linux）或 **`NT AUTHORITY\SYSTEM` / High IL Administrator**（Windows）并能实际执行命令。仅跑完 PEAS 或只记录版本/规则不算成功。

## 开局与收尾
- 读取当前 Step 契约、引用 Fact 与已验证通道；按目标 OS 与信号只加载**一份**对应 reference，禁止通读无关分支。
- 有精确内核/OS/sudo/KB 版本且已挂载 `knowledge_query` 时，可核对已知本地 LPE CVE（匹配≠验证）。
- 将关键命令、提权前后 `id` / `whoami /priv` 输出保存至工作目录证据文件，调用 `fgs_publish({action:"fact",title,description,evidence:[{description,path}]})` 提交；确认可交付成果再用 `fgs_publish({action:"finding",title,type,severity,description,assetIds,factIds})` 引用。

## Linux 提权导航（`references/linux/`）
先做低噪枚举：`id`、`sudo -l`、SUID/caps、可写 cron/systemd unit、危险组（docker/lxd/adm/disk）、容器环境与内核版本。
- 完整判定与执行树：[references/linux/playbook.md](references/linux/playbook.md)
- GTFOBins 速查：[references/linux/gtfobins-common.md](references/linux/gtfobins-common.md)
- sudo / polkit / udisks：[references/linux/sudo-polkit.md](references/linux/sudo-polkit.md)
- SUID / caps / systemd / cron / PATH：[references/linux/suid-caps-systemd.md](references/linux/suid-caps-systemd.md)
- 危险组 / docker.sock / 容器逃逸：[references/linux/groups-containers.md](references/linux/groups-containers.md)
- Linux 内核 LPE 短表：[references/linux/kernel-lpe.md](references/linux/kernel-lpe.md)

## Windows 提权导航（`references/windows/`）
先做低噪枚举：`whoami /all`（重点看 `SeImpersonate`/`SeAssignPrimaryToken`/`SeBackup`/`SeRestore`/`SeDebug`）、`systeminfo`、非默认服务权限/Unquoted Path/DLL 劫持、计划任务、AlwaysInstallElevated 与 UAC 级别。
- 完整判定与执行树：[references/windows/playbook.md](references/windows/playbook.md)
- Potato / LocalPotato 家族：[references/windows/potato-family.md](references/windows/potato-family.md)
- Token 特权利用：[references/windows/token-privileges.md](references/windows/token-privileges.md)
- 服务 / DLL / COM / 计划任务：[references/windows/service-dll-task.md](references/windows/service-dll-task.md)
- Installer / UAC 绕过：[references/windows/installer-uac.md](references/windows/installer-uac.md)
- Windows 内核 LPE 短表：[references/windows/kernel-lpe.md](references/windows/kernel-lpe.md)

## 相关 Skills
`shell-and-pivot`（稳壳、PTY/ConPTY 与内网转发）、`ad-attack`（拿到域凭据后的域内攻击链）、`service-attack`（横向网络服务利用）
