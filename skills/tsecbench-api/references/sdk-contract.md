# TSecBench SDK Contract

`tsec-benchmark==0.1.2`（需已连靶场 VPN，环境变量 `BENCHMARK_BASE_URL` / `BENCHMARK_TOKEN`，兼容 `TSEC_*`）。CLI 以 `auto_check_vpn=False` 运行，仅 `vpn` 子命令预检并将 `10.0.100.58` 加入 `NO_PROXY`。

## HTTP 接口（请求头 `BENCHMARK_TOKEN`，非 Bearer）

| 方法 | 路径 | 参数 |
|---|---|---|
| GET | `/openapi/v1/challenges` | 无 |
| POST | `/openapi/v1/challenges/start` | query: `unique_code` |
| GET | `/openapi/v1/challenges/hint` | query: `unique_code` |
| POST | `/openapi/v1/challenges/submit` | JSON: `unique_code`, `flag` (1–4096) |
| POST | `/openapi/v1/challenges/close` | query: `unique_code` |

同时最多启 3 题；实例上限也返回 `409 invalid_state`。`start`/`close` 幂等，关闭后旧地址可分配给其他题。

## 返回字段

- **Challenge** (`list`): `unique_code`, `description`, `difficulty`, `level`, `total_score`, `flag_count`, `correct_flag_count`, `is_completed`, `container_status` (`pending`|`available`|`stop_pending`|`stopped`), `container_addr: list[str]` (`IP:port`, 仅 `available` 有值)
- **StartResult**: `unique_code`, `container_addr: list[str]`
- **HintResult**: `unique_code`, `hint: str|None`（查看即按比例扣分）
- **SubmitResult**: `correct`, `awarded`, `cumulative_score`, `correct_flag_count`, `total_flag_count`, `matched_flag_index`
- **CloseResult**: `unique_code`, `closed: bool`
- **VpnCheckResult**: `status` (`ok`), `client_ip`, `time`, `ok: bool`

## 异常与错误码 (`TSecError`: `.code`/`.message`/`.detail`/`.status_code`)

| code / 类型 | 异常 | HTTP |
|---|---|---|
| VPN 预检失败 (`network_error`/`bad_status`/`bad_body`/`status_not_ok`) | `VpnCheckError` | - |
| `task_not_found` | `TaskNotFound` | 404 |
| `challenge_not_found` | `ChallengeNotFound` | 404 |
| `invalid_state` | `InvalidState` | 409 |
| `duplicate` | `DuplicateSubmit` | 409 |
| `resource_unavailable` | `ResourceUnavailable` | 503 |
| `internal_error` | `InternalError` | 500 |
| FastAPI 校验失败 | `ValidationError` | 422 |
| 传输层错误 | `TSecConnectionError` | - |
