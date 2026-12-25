---
name: ghidra-headless
description: "Ghidra 无界面反编译及函数/字符串/符号/调用图导出（可见时优先 leanrea）。"
allowed-tools:
  - Bash
  - Read
  - Grep
  - Glob
---

# Ghidra Headless

Prefer `leanrea` when available. Do not reinstall Ghidra/Java during evaluation. Read exported outputs before citing as verified Fact.

## Usage

```bash
{baseDir}/scripts/ghidra-analyze.sh [options] <binary>
```

Options: `-o <dir>` output dir (default `.`), `-s <script>` post-script (repeatable), `-a <args>` args for last script, `--script-path <dir>`, `-p <processor>` arch ID, `-c <cspec>` (`gcc`|`windows`), `--no-analysis` skip auto-analysis (fast symbols/functions), `--timeout <sec>`, `--keep-project`, `--project-dir <dir>` (default `/tmp`), `--project-name <name>`, `-v`.

## Built-in Scripts & Outputs

| Script | Outputs |
|---|---|
| `ExportAll.java` | `{name}_summary.txt`, `{name}_decompiled.c`, `{name}_functions.json`, `{name}_strings.txt`, `{name}_interesting.txt` (no calls/symbols) |
| `ExportDecompiled.java` | `{name}_decompiled.c` |
| `ExportFunctions.java` | `{name}_functions.json` (can feed `ingest_scan` `ghidra-json`) |
| `ExportStrings.java` | `{name}_strings.json` |
| `ExportCalls.java` | `{name}_calls.json` (can feed `ingest_scan` `ghidra-json`) |
| `ExportSymbols.java` | `{name}_symbols.json` |

## Processor IDs (`-p`)

- x86 32/64: `x86:LE:32:default` / `x86:LE:64:default`
- ARM 32/64: `ARM:LE:32:v7` / `AARCH64:LE:64:v8A`
- MIPS 32 BE/LE: `MIPS:BE:32:default` / `MIPS:LE:32:default`
- PowerPC 32: `PowerPC:BE:32:default`

## Troubleshooting

- Locate Ghidra: `{baseDir}/scripts/find-ghidra.sh` or set `GHIDRA_HOME=/path/to/ghidra`.
- OOM: `export MAXMEM=4G`. Slow binary: pass `--timeout 300` or `--no-analysis`.
