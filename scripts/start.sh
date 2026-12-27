#!/bin/bash
# Starts everything: database, tables + synthetic data (first time only), the web build, and the server.
set -euo pipefail
cd "$(dirname "$0")/.."
PORT="${PORT:-8790}"; export PORT
ROCK_ENV="${ROCK_ENV:-development}"; export ROCK_ENV
ROCK_HOST="${ROCK_HOST:-127.0.0.1}"; export ROCK_HOST
ROCK_AUTH_MODE="${ROCK_AUTH_MODE:-dev}"; export ROCK_AUTH_MODE
if [ "$ROCK_AUTH_MODE" = "dev" ] && [ -z "${ROCK_DATA_MODE+x}" ]; then
  export ROCK_DATA_MODE="synthetic-only"
  export ROCK_SYNTHETIC_ONLY_APPROVER="${ROCK_SYNTHETIC_ONLY_APPROVER:-local-dev}"
  export ROCK_SYNTHETIC_ONLY_PURPOSE="${ROCK_SYNTHETIC_ONLY_PURPOSE:-local-synthetic-development}"
  if [ -z "${ROCK_SYNTHETIC_ONLY_EXPIRES_AT:-}" ]; then
    ROCK_SYNTHETIC_ONLY_EXPIRES_AT="$(mise exec -- node -e "console.log(new Date(Date.now() + 30 * 86400 * 1000).toISOString())")"
    export ROCK_SYNTHETIC_ONLY_EXPIRES_AT
  fi
fi
if lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then
  echo "ポート $PORT は使用中です。Rock が起動済みなら、そのまま http://127.0.0.1:$PORT を開いてください。"; exit 0
fi
./scripts/db.sh
mise exec -- pnpm install --frozen-lockfile --silent
mise exec -- pnpm --silent db:setup
mise exec -- pnpm --silent build >/dev/null
exec mise exec -- node apps/server/src/main.ts
