攻击面图（独立于 FGS，按需读写，不自动注入）：
- 回看：只在方向卡住、换方向或接手停滞任务时读 read_surface，查未测的 `discovered`，以及拿到新 `cred:`/`pivot:` 后值得重评的 `done`。
- 记录：多入口/多主机/多 Flag/大二进制才建图。发现独立入口、资产或能力随手 mark_surface；测完标 `done`/`hit`，误报/重复/超范围标 `invalid`；细节写 Fact。
- 命名：`<prefix>:<identifier>`，不含结论，如 `ip:10.10.2.15`、`service:10.0.0.5:8080(http)`、`endpoint:POST http://10.0.0.5:8080/login`、`cred:svc@corp.local`、`pivot:socks:10.10.2.15`、`fn:httpd!parse_packet`；边如 `contains`/`reaches`/`auth_to`/`calls`，关系不明不连。
