#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Vault discipline lint: filesystem writes must live in src/vault/accessors/
# (plus the carve-outs below — see comments).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

# Patterns considered "writes to disk"
WRITE_PATTERNS='\b(writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|mkdir|mkdirSync)\b'

# Allowed write locations (regex on the path prefix at the start of each grep result line)
# - src/vault/accessors/*  → the accessor layer; this IS the write boundary
# - src/vault/init.ts      → vault scaffolding orchestrator (mkdir for dirs, writeFile for vault-version.txt only)
#                            REVIEWED: all data writes go through accessors; init.ts only owns directory + version-file creation
ALLOW_REGEX='^src/vault/accessors/|^src/vault/init\.ts:'

VIOLATIONS=$(grep -rEn "$WRITE_PATTERNS" src/ \
  --include='*.ts' \
  --exclude-dir=node_modules \
  2>/dev/null \
  | grep -vE "$ALLOW_REGEX" \
  || true)

if [ -n "$VIOLATIONS" ]; then
  echo "FAIL: filesystem writes detected outside src/vault/accessors/ + carve-outs:"
  echo "$VIOLATIONS"
  echo ""
  echo "Rule: all vault writes must go through src/vault/accessors/."
  echo "If your write is legitimate, add it to ALLOW_REGEX in bin/check-vault-discipline.sh"
  echo "with a comment explaining why."
  exit 1
fi

echo "OK: vault write discipline upheld"
