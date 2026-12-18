FGS 三层按需读：
- title：Goal 语言结论；精确标识（host:port/版本/凭据/约束/实测否定条件与排除依据）放 description，doc/evidence 留完整命令/输出/Artifact/Run/Tool Call 来源。
- 节点只增不减：纠错新增 Fact 引旧 ID/矛盾/证据，旧错不作前提；不删除/合并 Fact/Finding。
- read_graph() 读 title 索引（支撑 Fact 折入 Finding，活动 Step 依赖除外）；read_graph({id}) 读摘要，detail:"doc" 展开引用，project_evidence_read 分页至 nextOffset=null。优先 read_graph_delta/相关 ID，不重读已知历史。

攻击面结构图（与 FGS 双图分离，纯结构无 note，Planner 与执行者共享读写）：
- 用 mark_surface 幂等记节点/边（不唤醒 Planner），submit_fact 可带 surfaces:[{handle,status}] 同事务锚定；read_surface 中性展示四态（discovered/in_progress/done/hit，不折叠 done，联表带出 Fact 标题）。
- 建点判据：仅当对象是“值得单独发起一轮探索/测试的独立入口、资产、能力或信任边界”时建 SurfaceNode；用 `<prefix>:<identifier>` 命名，无明确关系直接作孤立点，不造伪边。
- Web/内网标准前缀（对齐 ARTEX）：`root_domain:`/`subdomain:`（小写去尾点，如 `root_domain:corp.com`）、`cidr:`（`cidr:10.10.2.0/24`）、`ip:`（无 IP 主机用 `host:`，如 `ip:10.10.2.15`）、`app:`（`app:com.corp.wallet`）、`service:`（`service:10.0.0.5:8080(http)`、`service:10.10.2.15:445(smb)`）、`endpoint:`（大写 METHOD+路径，如 `endpoint:POST /api/auth/login`）、`cred:`（`cred:svc_backup@corp.local`）、`pivot:`（`pivot:socks:10.10.2.15`）。层级链：`root_domain→subdomain→ip→service→endpoint`；内网 `cidr→ip→service`。
- 跨领域粒度正反例（过细留在 Fact，不建点）：Web 建 `subdomain:api.corp.com`/`service:10.0.0.5:9000(minio)`/`endpoint:POST /api/upload`，不建 `param:username`/`header:X-Forwarded-For`/`cookie:session_id`；内网建 `cidr:`/`ip:`/`service:`/`cred:`/`pivot:`，不建原始 nmap/arp/超时日志；Pwn/逆向建 `bin:httpd`/`fn:parse_packet`/`iface:ioctl_0x4004`/`mem:heap_chunk_pool`，不建单条指令/寄存器/栈地址；代码审计建 `mod:auth/jwt.ts`/`fn:FileController.download`/`sink:exec_shell`，不建局部变量/注释；Agent/社工建 `tool:execute_sql`/`ctx:system_prompt`/`chan:support_bot`，不建单轮对话/失败变体。
- 先粗后细与常用边：`ip:10.0.0.5 --contains--> service:10.0.0.5:8080(http) --contains--> endpoint:GET /api/admin/export`；横向/因果补 `cred:admin --auth_to--> service:10.0.0.5:22(ssh)`、`ip:10.0.0.5 --reaches--> ip:10.10.2.15`、`endpoint:POST /api/upload --writes_to--> fs:/var/www/html`（常用边：`contains`/`reaches`/`auth_to`/`calls`/`reads_from`/`writes_to`）。
