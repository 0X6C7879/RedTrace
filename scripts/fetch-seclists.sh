#!/usr/bin/env bash
# Sparse SecLists checkout: only the files listed in tools/wordlists/seclists.sparse.
# Usage: fetch-seclists.sh DEST [git global options...]
set -euo pipefail
dest="$1"; shift
list="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)/tools/wordlists/seclists.sparse"
git "$@" clone --depth=1 --filter=blob:none --no-checkout https://github.com/danielmiessler/SecLists.git "$dest"
trap 'rm -rf "$dest"' EXIT # a half checkout would be skipped as "already exists" next run
git -C "$dest" sparse-checkout set --no-cone --stdin < "$list"
git "$@" -C "$dest" checkout
trap - EXIT
