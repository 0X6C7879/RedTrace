---
name: api-testing
description: "REST/GraphQL API 测试：端点/文档发现、API 层 JWT/Token 鉴权、BOLA/BFLA 越权、mass assignment、动词篡改、introspection 及限流（登录/SSO/OAuth 流程见 auth-access-control）。"
---

# API 安全测试

> 复用当前 Step 的已验证凭据/Cookie；关键确证通过 `fgs_publish({action:"fact",title,description,evidence:[{description,path}]})` 提交，确认漏洞再用 `fgs_publish({action:"finding",title,type,severity,description,assetIds,factIds})` 引用。

## Methodology

### 1. 面发现

| 来源 | 位置 |
|------|------|
| 文档 | `/swagger` `/swagger.json` `/openapi.json` `/api-docs` `/v1\|v2\|v3/` `/graphql` |
| 被动 | `playwright-skill` 捕获网络请求、前端 JS bundle 硬编码端点（见 `web-recon`） |
| 主动 | `web-recon`（ffuf）枚举 API 路径与参数 |

### 2. 认证与会话

- **JWT**：解码看 alg/claims → `alg: none` 与弱密钥、claim 篡改（sub/role/exp）重放
- **令牌泄露**：token 在 URL（进日志/Referer）、前端 JS 硬编码 API key、localStorage 长期 token
- **令牌作用域**：低权 token 访问管理 API、登出后 token 仍有效、刷新令牌无轮换

### 3. BOLA / BFLA / Mass Assignment / 动词篡改

建立测试账号 A/B，以 A 捕获 CRUD 请求，再用 B 的 token 对照重放，检查同级/嵌套端点、替代 HTTP 动词及角色敏感函数：

| 测试面 | 示例 |
|---|---|
| 对象读取（BOLA） | `/api/v1/orders/123`、嵌套对象 `/api/v1/users/1/invoices/9`（别漏查 Header/Cookie/GraphQL 中的 ID 与子资源鉴权） |
| 管理/内部函数（BFLA） | `/api/v1/admin/users`、`/api/users/admin` |
| 动词篡改 | `GET` → `POST` / `PUT` / `PATCH` / `DELETE` |
| Mass Assignment | 资料/注册/更新请求追加 `{"role":"admin"}`、`{"isAdmin":true}`、`{"org":"..."}`、`{"verified":true}`、`{"tier":"..."}` |
| 错误信息 | 栈迹/SQL 片段/内部字段名泄露 |

### 4. GraphQL 专项

- Introspection 开放 → 导出完整 schema
- 字段建议错误信息枚举（拼写提示还原隐藏字段/mutation）
- Mutation 对象 ID 越权（与 REST BOLA 同理）
- 查询深度/批量（batching）滥用——仅验证存在性，不施压

### 5. 限流与滥用

- 登录/验证码/敏感操作端点连续请求观察限流；控制速率与并发，不做拒绝服务压力

---

## Testing Checklist

- [ ] 收集 API 面与文档端点（swagger/openapi/graphql）
- [ ] JWT 解码篡改重放、token 泄露位置与作用域
- [ ] BOLA / BFLA（A/B 账号对照重放）、Mass assignment、动词篡改
- [ ] GraphQL：introspection / 字段建议 / mutation 越权
- [ ] 限流验证
- [ ] 每个确认点保存完整请求/响应对照，提交 Fact 后再建 Finding

---

## 相关 Skills

`auth-access-control`（认证/会话/越权深度）、`web-recon`（前端端点/密钥提取与 ffuf 枚举）、`targeted-pentest`（SQLi/XSS/SSRF/逻辑/竞态/走私定向验证）

## 深度参考

- `references/api-gateway.md`——API 网关安全测试（限流绕过、路由/鉴权层缺陷、网关特有攻击面）
- `references/graphql-deep.md`——GraphQL 深度手册（introspection、字段建议枚举、batching/深度滥用、权限边界）
