#!/usr/bin/env bash
# Builds the freellmapi router (server only) next to the runner.
set -euo pipefail
REF="${FREELLMAPI_REF:-322fba953c901a38022382f4fd7adfe2e603070c}"
DIR="$(cd "$(dirname "$0")/.." && pwd)/vendor/freellmapi"
rm -rf "$DIR"
git clone --filter=blob:none https://github.com/tashfeenahmed/freellmapi.git "$DIR"
cd "$DIR"
git checkout -q "$REF"
npm ci --workspace shared --workspace server --include-workspace-root --no-audit --no-fund
npm run build -w server
echo "freellmapi built at $(git rev-parse --short HEAD)"
