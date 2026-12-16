---
name: capability-primitive-search
description: "低危原语组合与停滞破局：以 read/write/exec/ssrf 原语和状态空间搜索组合 RCE 等式 A-F；并在 Step 多轮无新证据时定位具体阻塞、选有判断标准的最小验证。"
metadata:
  tags: [渗透测试, penetration-testing, 红队]
---

# 能力原语组合与停滞破局

## 一、能力原语 + 状态空间搜索（单洞不足时）

把每个 Fact 抽象成**当前拥有的能力 + 边界限制**（而非孤立漏洞名）：
`read(path)` / `write(path)` / `exec(cmd)` / `ssrf(url)` / `sqli` / `redirect(url)` / `eval_expr` / `idor(id)` / `cred(svc,priv)` / `coerce_auth` / `write_acl`

### RCE 六条等式（拆成缺失原语逐段凑齐）
- **A.** 写文件 + 文件被当代码执行（上传绕过/日志投毒/OUTFILE/路径穿越）= RCE
- **B.** 控配置/env + 配置指向可控代码（模板/连接串/LD_PRELOAD/CI配置）= RCE
- **C.** 进管理面 + 面板自带合法执行功能（任务计划/插件/SQL控制台/webhook/导入导出）= RCE
- **D.** 有凭据 + 服务有合法执行入口（云临时凭据/SSH/WinRM/管理 API）= RCE
- **E.** 任意读 + 读到凭据/密钥 + 凭据登录或伪造高权会话 = RCE
- **F.** 控数据 + 流入危险 sink（eval/SSTI/反序列化/原型链污染/SQL）= RCE

### 破局推导（正反向相遇）
- **正向**：问每个已有能力能解锁什么，每对能力能拼出什么（`read+write=改配置`、`ssrf+内网Redis/云元数据=C/D`、`XSS/CSRF+管理员=借权执行C`）。
- **反向（卡住时主用）**：选距现状最近的一条等式 → 把缺失原语设为子目标 → 从低危/info 泄露/合法功能/凭据复用/跨协议跳跃（`gopher`/`dict`/`file`）/解析差异/时间窗口（TOCTOU）里找拼图。
- **假设取反**：列出“以为不可能”的前提，逐条用最小实验检验（如“只能读日志”→ 测 `/proc/self/environ`；常见等价 RCE sink 包括 `crontab`/`.bashrc`/`authorized_keys`/`systemd unit`/CI 配置）。

## 二、停滞诊断与最小区分实验（多轮无进展时）

连续多轮同一机制未产生新证据、新能力或缩小候选范围时，**停止重复扫描或盲目换字典/线程数**，先按阻塞类型选最小可判实验：

| 阻塞类型 | 最小破局动作 |
|---|---|
| 同类尝试无新增信息 | 回看原始响应与失败条件，设计一个能直接证伪/证实当前假设的小测试；无新依据不扩大扫描 |
| 信息缺口 | 明确阻止推进的**单个**缺失条件并定向获取，不做全端口/全目录/全服务喷洒 |
| 多个线索串不起来 | 标出缺少的唯一连接条件，先验证该连接点，不把组合假设写成 confirmed Fact |
| 语法/引号/多步状态错 | 读完整报错与退出码，复杂载荷写入本地脚本先验证一个已知正常基线输入 |
| 工具/环境异常 | 核对当前可见工具 schema、执行位置与长任务状态（避免重复启动未结束作业）；不可自解时如实上报阻塞 |
| 响应矛盾 | 区分目标响应与代理/网关/认证层/本机响应，不凭单状态码或改 Host 后的陌生服务做结论 |

## 证据与收尾约束
- 推导出的组合链只是假设；每步实测并留存证据文件后，再通过 `fgs_publish({action:"fact",title,description,evidence:[{description,path}],observation})` 提交，确认漏洞再 `fgs_publish({action:"finding",...})`。
- 否定性结论如实写结构化 `observation`（`outcome` + `leavesUntested`），确实无合理动作时汇总阻塞交由任务 Planner 调整计划，不伪造成功或扩大未授权范围。
