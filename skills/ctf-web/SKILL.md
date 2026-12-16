---
name: ctf-web
description: "CTF HTTP/API/浏览器/模板/身份/Web3 漏洞主路径；非原生内存利用、独立程序逆向、取证或纯密码题。"
license: MIT
metadata:
  user-invocable: "false"
---

# CTF Web Exploitation

Use this skill as a routing and execution guide for CTF web challenges. Keep the first pass short: map the app, confirm the trust boundary, and read only the needed supporting files below. Use preinstalled local tools (`curl`, `python3`, `sqlmap`, `ffuf`, `hashcat`, `jq`, `playwright-skill`) and `$REDTRACE_PAYLOADS_DIR` when available; do not install packages or clone repositories during evaluation.

## CTF-Specific Resources (in this directory)

- [server-side-2.md](server-side-2.md) - XXE (OOB/DOCX), XML injection via XFF, PHP variable variables/uniqid, command injection, GraphQL
- [server-side-advanced-3.md](server-side-advanced-3.md) - WAV polyglot upload, multi-slash bypass, Xalan XSLT, SoapClient CRLF, `gopher:///` tricks
- [server-side-advanced-4.md](server-side-advanced-4.md) - WeasyPrint SSRF (CVE-2024-28184), MongoDB blind regex, Pongo2 SSTI, RSC Flight RCE, CairoSVG XXE
- [auth-and-access-2.md](auth-and-access-2.md) - Bucket collision auth bypass, Unicode homograph username collision, SRP auth bypass, ArangoDB AQL
- [web3.md](web3.md) - Solidity and Web3 challenge notes
- [python-requests.md](python-requests.md) - Python `requests`/`httpx` async fuzzer, session scaffold, cookie/JWT spray
- [pat-reference.md](pat-reference.md) - Offline PayloadsAllTheThings directory index (use `$REDTRACE_PAYLOADS_DIR` via `bash` `rg`/`ls`)
- `scripts/async_fuzz.py` - Lightweight async HTTP fuzzing script

## Shared Web Exploit References (in `../targeted-pentest/references/`)

General web references are deduplicated under `targeted-pentest` — read only what matches observed signals:
- SQLi: `../targeted-pentest/references/sql-injection.md`
- Server-side / SSTI / SSRF / LFI / Exec / Deser: `../targeted-pentest/references/server-side.md`, `server-side-exec.md`, `server-side-exec-2.md`, `server-side-deser.md`, `server-side-advanced.md`, `server-side-advanced-2.md`
- Client-side / XSS / CSP / Bot: `../targeted-pentest/references/client-side.md`, `client-side-advanced.md`
- Auth / JWT / OAuth / Node / CVEs / Field notes: `../targeted-pentest/references/auth-and-access.md`, `auth-jwt.md`, `auth-infra.md`, `node-and-prototype.md`, `cves.md`, `field-notes.md`

## When to Pivot

- Native binary, custom VM, or firmware -> load `leanrea` when visible or switch to `ctf-reverse`.
- Memory corruption / seccomp escape after getting code exec -> `ctf-pwn`.
- Custom crypto / JWT math / MAC oracle -> `ctf-crypto`.
- Log / PCAP / disk artifact recovery -> `ctf-forensics`.

## First-Pass Workflow

1. Identify the real boundary: browser only, backend only, mixed app, or auth flow.
2. Capture one normal request/response pair for every major feature before fuzzing.
3. Enumerate hidden functionality from JS bundles, response headers, routes, `/robots.txt`, `/.well-known/`, `/.git/`, `/.env`, and alternate HTTP methods/content-types.
4. Classify the bug family and build the smallest proof first: leak, bypass, or primitive.
5. Retain proof in workspace evidence files and publish via `fgs_publish({action:"fact",...})` / `fgs_publish({action:"finding",...})`.

## Common Flag Locations

- Files: `/flag.txt`, `/flag`, `/app/flag.txt`, `/home/*/flag*`
- Environment: `/proc/self/environ`, process command line, debug config dumps
- Database: tables named `flag`, `flags`, `secret`, or seeded challenge content
- HTTP / Browser: custom headers, hidden routes, admin exports, hidden DOM nodes, `data-*`, source maps
