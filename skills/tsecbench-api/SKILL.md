---
name: tsecbench-api
description: "TSecBench 平台接入：VPN、题目进度、实例启停、Flag 提交。"
---
# TSecBench

只负责平台操作，解题用专业 Skill；沿用当前角色、任务范围和规划/验收规则。

## 接入

- 使用环境变量 `BENCHMARK_BASE_URL`、`BENCHMARK_TOKEN`（兼容 `TSEC_BASE_URL`、`TSEC_TOKEN`），不打印或记录凭证。
- Commander 只读平台状态并调度，仅用 `legion_inspect(action=platform)`；不启停实例、不取提示或提交 Flag。
- Worker 在本 Skill 目录运行 `python3 scripts/tsecbench.py --help` 查看参数。常用命令：`vpn`、`list --incomplete`、`start CODE`、`close CODE`；CODE 是位置参数，不用 `--unique-code`。使用现有 SDK 环境。
- 首次访问靶场前运行 `vpn`，确认 `http://10.0.100.58` 返回 `status=ok`；断网后重查。CLI 不连接 VPN，其他命令不隐式预检。

## 操作

1. 跳过 `is_completed=true`；`available` 时复用 `container_addr[]`，`pending/stop_pending` 查实际状态。平台同时最多启动 3 题，满额先对账，不循环 start。不混用题号或地址，关闭后旧地址可能被其他题复用。
2. 取得可信 Flag 立即用工具 `submit_flag({flag})` 提交（不走 CLI，否则进度不会即时入库），确认 `correct`、`awarded`、`cumulative_score`、`correct_flag_count/total_flag_count`，发布平台验收 Fact；进度未满继续本题，本地成功不算通关。
3. 未解决题默认保留实例；关闭前按现有生命周期结算本题执行和未知结果，仅 `closed=true` 或复核已停止才算释放。不得关闭其他题或转交新题 Worker 清理。
4. 默认不用 Hint；确需时由本题规划者决定并接受扣分，CLI 要求 `--confirm-score-penalty`，已通关题不取提示。

失败按 `code/message` 处理：凭证/任务失效停止上报；题号错误核对清单；409 区分任务结束、实例上限和重复 Flag，不一概当超时。网络/5xx 或提交结果不明先查实际状态与进度，不自动重放；参数错误修正后再试。字段、认证、接口与错误码按需读 `references/sdk-contract.md`。
