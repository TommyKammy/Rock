#!/bin/bash
# Starts everything: database, tables + synthetic data (first time only), the web build, and the server.
set -euo pipefail
cd "$(dirname "$0")/.."
PORT="${PORT:-8790}"; export PORT
ROCK_ENV="${ROCK_ENV:-development}"; export ROCK_ENV
if lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then
  echo "ポート $PORT は使用中です。Rock が起動済みなら、そのまま http://127.0.0.1:$PORT を開いてください。"; exit 0
fi
./scripts/db.sh
mise exec -- pnpm install --frozen-lockfile --silent
mise exec -- pnpm --silent db:setup
mise exec -- pnpm --silent build >/dev/null
exec mise exec -- node apps/server/src/main.ts
