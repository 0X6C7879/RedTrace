---
name: tsecbench-api
description: "TSecBench 平台接入：VPN、题目进度、实例启停、Flag 提交。"
---
# TSecBench

只负责平台操作，解题用专业 Skill；沿用当前角色、任务范围和规划/验收规则。

## 接入

- 使用环境变量 `BENCHMARK_BASE_URL`、`BENCHMARK_TOKEN`（兼容 `TSEC_BASE_URL`、`TSEC_TOKEN`），不打印或记录凭证。
- 引擎定期 `list`、派题，全部 Flag 被接受后停执行、关实例、验收。Commander 不启停实例、不取提示或提交 Flag。
- Worker 在本 Skill 目录用现有 SDK 环境运行 `python3 scripts/tsecbench.py --help` 查看参数。常用：`vpn`、`list --incomplete`、`start CODE`、`close CODE`（CODE 为位置参数）。
- 首次访问靶场前运行 `vpn`，确认 `http://10.0.100.58` 返回 `status=ok`；断网后重查。CLI 不连接 VPN，其他命令不预检。

## 操作

1. 跳过 `is_completed=true`；`available` 时复用 `container_addr[]`，`pending/stop_pending` 查实际状态。平台同时最多启动 3 题，满额先对账，不循环 start。不混用题号或地址，关闭后旧地址可能被其他题复用。
2. 取得可信 Flag 立即用工具 `submit_flag({flag})` 提交，不走 CLI（进度不会即时入库）。提交前（含离线题）确认本题容器 `available`；`stopped` 会静默返回 `correct=false`，须先 `start CODE`。核对 `correct`、`awarded`、`cumulative_score`、`correct_flag_count/total_flag_count`；进度未满继续本题，本地成功不算通关；返回 `completed` 即结束，由引擎收尾。
3. 未解决题默认保留实例。手动关闭前先结算本题执行和未知结果，仅 `closed=true` 或复核已停止才算释放；不得关闭其他题或转交新题 Worker 清理。
4. 默认不用 Hint；确需时由本题规划者决定并接受扣分，CLI 要求 `--confirm-score-penalty`，已通关题不取提示。

失败按 `code/message` 处理：凭证/任务失效停止上报；题号错误核对清单；409 区分任务结束、实例上限和重复 Flag，不一概当超时；参数错误修正后再试。网络/5xx 或提交结果不明时 `submit_flag` 已用 `list` 对账，按返回进度判断，不自动重放。字段、认证、接口与错误码按需读 `references/sdk-contract.md`。
