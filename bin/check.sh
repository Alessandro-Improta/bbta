#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

echo "=== bbta local check ==="

echo "[1/4] typecheck (tsc --noEmit)"
bunx tsc --noEmit

echo "[2/4] SPDX header check"
MISSING=0
while IFS= read -r f; do
  if ! head -3 "$f" | grep -q "SPDX-License-Identifier: Apache-2.0"; then
    echo "  MISSING SPDX header: $f"
    MISSING=$((MISSING + 1))
  fi
done < <(find src bin -type f \( -name "*.ts" -o -name "*.sh" \) 2>/dev/null)

if [ "$MISSING" -gt 0 ]; then
  echo "FAIL: $MISSING file(s) missing SPDX header"
  exit 1
fi

echo "[3/4] vault write discipline (AST)"
bun bin/check-vault-discipline.ts

echo "[4/4] tests (bun test)"
bun test --bail 2>&1 || { echo "FAIL: bun test"; exit 1; }

echo ""
echo "OK: all checks passed — bbta foundation is healthy"
