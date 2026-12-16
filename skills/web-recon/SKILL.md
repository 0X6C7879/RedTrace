---
name: web-recon
description: "Web 攻击面测绘：浏览器页面/表单/路由 crawl、前端 JS/webpack/source map 接口与密钥逆向、ffuf 认证目录/参数/子域 fuzz。"
---

# Web 攻击面测绘（Crawl + JS 分析 + ffuf Fuzz）

> 复用当前 Step 的已验证凭据/Cookie；真实浏览器爬取使用 `playwright-skill`；词表优先复用 `$REDTRACE_WORDLISTS_DIR`；关键确证通过 `fgs_publish({action:"fact",title,description,evidence:[{description,path}]})` 提交，确认漏洞再用 `fgs_publish({action:"finding",title,type,severity,description,assetIds,factIds})` 引用。

## 标准测绘顺序（从便宜到贵）

1. **页面与表单基线（Crawl）**：用 `curl` 或 `playwright-skill` 采集入口页、链接、表单（含 hidden 字段）、AUTH 登录墙边界与响应头；只跟同 host，跨 host 记为线索不越界访问。
2. **前端 JS 与 Source Map 逆向**：拉取打包后的 `app.*.js` / chunk / `.js.map`，提取隐藏 API 路由、管理路径、客户端签名/加密逻辑、GraphQL query 与硬编码密钥/token。详见 [references/js-analysis.md](references/js-analysis.md) 与 [references/js-reverse.md](references/js-reverse.md)。
3. **定向目录/参数/子域 Fuzz（ffuf）**：
   - **必须自动校准**：始终带 `-ac` 过滤通配符/自定义 404 噪声，先小样本确认状态码与长度基线再放量。
   - **控制速率**：默认 `-t 10`（生产或脆弱目标加 `-rate 2`），禁止无过滤跑 220k 大字典。
   - **认证请求**：优先保存原始 HTTP 请求用 `ffuf -request req.txt -request-proto https -w <wordlist> -ac`，比拼接 `-H`/`-b` 更可靠。详见 [references/request-templates.md](references/request-templates.md) 与 [references/wordlists.md](references/wordlists.md)。
4. **结构化收敛**：将确认的新端点、鉴权边界、隐藏参数落盘并提交增量 Fact（未测候选填 `observation.candidate=true`），交由任务 Planner 拆解或转入专项验证。

## 常用命令速查

```bash
# 目录/文件发现（复用本地 SecLists）
ffuf -u https://target/FUZZ -w "$REDTRACE_WORDLISTS_DIR/Discovery/Web-Content/common.txt" -ac -t 10 -o ffuf-dir.json -of json

# 认证后参数/端点 Fuzz（原始请求文件）
ffuf -request req.txt -request-proto https -w "$REDTRACE_WORDLISTS_DIR/Discovery/Web-Content/api/api-endpoints.txt" -ac -t 10

# 虚拟主机 / 子域探测
ffuf -u https://target -H "Host: FUZZ.target" -w "$REDTRACE_WORDLISTS_DIR/Discovery/DNS/subdomains-top1million-5000.txt" -ac -t 10
```

## 相关 Skills
`playwright-skill`（真实浏览器爬取与 SPA 渲染）、`api-testing`（API 端点与越权测试）、`auth-access-control`（认证与路由守卫绕过）、`targeted-pentest`（单假设定向漏洞验证）
