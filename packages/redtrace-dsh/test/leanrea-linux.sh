#!/usr/bin/env bash
# Offline, self-authored samples only; no model, network, live targets or runtime installs.
set -Eeuo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
[[ "$(uname -s)" == Linux ]] || { echo 'This regression requires the Kali Linux runtime' >&2; exit 1; }
export PATH="$ROOT/node_modules/.bin:$PATH"
for tool in cc file readelf nm objdump strings rg jq sqlite3 go r2 jadx javac jar apktool binwalk tshark wat2wasm wasm-objdump wasm2wat unzip asar electron-fuses prettier; do
  command -v "$tool" >/dev/null || { printf "Missing prerequisite: %s\n" "$tool" >&2; exit 1; }
done
[[ -x /usr/share/ghidra/support/analyzeHeadless ]]
WORK="$(mktemp -d /tmp/redtrace-leanrea-samples.XXXXXX)"
trap 'rm -rf -- "$WORK"' EXIT
cd "$WORK"
cat > sample.c <<'C'
#include <stdio.h>
int leanrea_answer(int value) { return value + 42; }
int main(void) { puts("LEANREA_OFFLINE_EVIDENCE"); return leanrea_answer(0) == 42 ? 0 : 1; }
C
cc -O0 -g -o sample sample.c
./sample | grep -Fx LEANREA_OFFLINE_EVIDENCE
file sample | grep ELF
readelf -h sample | grep ELF
nm sample | grep leanrea_answer
strings -a sample | grep -Fx LEANREA_OFFLINE_EVIDENCE
objdump -d sample > dis.txt
grep leanrea_answer dis.txt
r2 -q -c 'aaa; pdf @ sym.leanrea_answer' sample > r2.txt
grep leanrea_answer r2.txt
bash "$ROOT/skills/ghidra-headless/scripts/ghidra-analyze.sh" -s ExportDecompiled.java -o "$WORK/ghidra" --project-dir "$WORK" sample > ghidra.log
grep leanrea_answer ghidra/sample_decompiled.c
grep -E '0x2a|42' ghidra/sample_decompiled.c
echo 'PASS ELF symbols/disassembly/radare2/Ghidra decompilation'

printf '(module (func (export "answer") (result i32) i32.const 42))\n' > sample.wat
wat2wasm sample.wat -o sample.wasm
wasm-objdump -x sample.wasm | grep answer
wasm2wat sample.wasm | grep 'i32.const 42'
echo 'PASS WASM inspection and WAT conversion'

printf 'package main\nimport "fmt"\nfunc main(){fmt.Println("leanrea-offline")}\n' > sample.go
GOTOOLCHAIN=local GO111MODULE=off go build -o go-sample sample.go
go version -m go-sample | grep 'build'
printf 'public class Sample { public static int answer(int x) { return x + 42; } }\n' > Sample.java
javac --release 17 Sample.java
jar cf sample.jar Sample.class
jadx -d "$WORK/java-source" "$WORK/sample.jar"
rg '42' java-source
echo 'PASS Go buildinfo and Java decompilation'

sqlite3 sample.db 'CREATE TABLE evidence(value INTEGER); INSERT INTO evidence VALUES(42);'
[[ "$(sqlite3 'file:sample.db?mode=ro' 'SELECT value FROM evidence;')" == 42 ]]
python3 - <<'PY'
import struct
from pathlib import Path
Path('sample.pcap').write_bytes(struct.pack('<IHHIIII', 0xa1b2c3d4, 2, 4, 0, 0, 65535, 1))
PY
tshark -r sample.pcap -T fields -e frame.number > packets.txt
[[ ! -s packets.txt ]]
echo 'PASS SQLite read-only evidence and PCAP inspection'

node --test "$ROOT/packages/redtrace-dsh/test/reverse.test.mjs"
echo 'PASS LeanREA native Skill/Shell loading, isolation and offline Electron/native samples'
