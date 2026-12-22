---
name: ctf-web
description: "Web 利用（CTF 与授权渗透）：HTTP/API/GraphQL、注入、SSRF/SSTI/反序列化、XSS/CSP、认证越权、上传、竞态、走私、Web3；含端点与 JS 测绘。"
---

# Web 利用

这些漏洞类型和 curl / ffuf / sqlmap 你都会用。这里只写本环境的约定、容易漏的点和资料索引。

## 环境

- 工具已预装，不装包、不 clone。真实浏览器用 `playwright-skill`。
- 字典在 `$REDTRACE_WORDLISTS_DIR`（SecLists），payload 在 `$REDTRACE_PAYLOADS_DIR`（PayloadsAllTheThings），用 `rg` / `ls` 直接查。
- ffuf 固定带 `-ac`，默认 `-t 10`；带登录态时用 `-request req.txt -request-proto https`。

## 容易漏的点

- 先留一份正常请求/响应作对照，再 fuzz。
- 前端隐藏不等于后端鉴权：从 JS bundle / source map 拿到路由后，直接打后端接口验证。
- 越权用 A/B 两个账号互换 token 对照；别漏 Header、Cookie、GraphQL 里的 ID、嵌套子资源和替代 HTTP 动词。
- 验证码先试：删参数、置空、复用旧码、响应回显、跳过该步骤、并发。
- flag 常见位置：`/flag*`、`/app/flag*`、`/proc/self/environ`、名为 flag/secret 的表、自定义响应头、隐藏路由、admin 导出。

## 资料

都在 `references/` 下。只读与已观察到的信号对应的那一份，不要开局全读。

- SQL / NoSQL：`sql-injection.md`
- SSRF / LFI / XXE / SSTI / 命令注入：`server-side.md`，进阶 `server-side-advanced.md`、`server-side-advanced-2.md`、`server-side-advanced-3.md`
- 代码执行与上传链：`server-side-exec.md`、`server-side-exec-2.md`；反序列化：`server-side-deser.md`
- XSS / CSP / 浏览器：`client-side.md`、`client-side-advanced.md`
- 认证 / JWT / OAuth / 越权：`auth-and-access.md`、`auth-and-access-2.md`、`auth-jwt.md`、`auth-infra.md`
- API 网关 / GraphQL：`api-gateway.md`、`graphql-deep.md`
- Node / 原型链：`node-and-prototype.md`；业务逻辑：`logic-flaws.md`
- 竞态：`race-conditions.md`；请求走私：`request-smuggling.md`
- 已知 CVE：`cves.md`（有 `knowledge_query` 时用它核对版本）；Web3：`web3.md`；长表速查：`field-notes.md`

## 转向

原生二进制或固件转 `leanrea` / `ctf-reverse`；内存破坏转 `ctf-pwn`；密码学转 `ctf-crypto`；流量与取证转 `ctf-forensics`；拿到执行后的提权与内网转 `privesc` / `shell-and-pivot`。
