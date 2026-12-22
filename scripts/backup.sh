#!/bin/bash
# Consistent logical backup (custom format) of Rock's PostgreSQL database.
# Usage: ./scripts/backup.sh   (env: ROCK_DB=rock_mvp, ROCK_PG_CONTAINER=rock-mvp-pg, ROCK_BACKUP_DIR=.local/backups, ROCK_BACKUP_KEEP=14)
set -euo pipefail
cd "$(dirname "$0")/.."
DB="${ROCK_DB:-rock_mvp}"
CONTAINER="${ROCK_PG_CONTAINER:-rock-mvp-pg}"
DIR="${ROCK_BACKUP_DIR:-.local/backups}"
KEEP="${ROCK_BACKUP_KEEP:-14}"
[[ "$DB" =~ ^rock_mvp(_test(_[a-z0-9_]+)?)?$ ]] || { echo "不正な DB 名です: $DB" >&2; exit 1; }
[[ "$KEEP" =~ ^[0-9]+$ ]] && [ "$KEEP" -ge 1 ] || { echo "ROCK_BACKUP_KEEP は1以上の整数にしてください。" >&2; exit 1; }
docker ps --format '{{.Names}}' | grep -qx "$CONTAINER" || { echo "PostgreSQL コンテナ $CONTAINER が起動していません。./scripts/db.sh を実行してください。" >&2; exit 1; }
mkdir -p "$DIR"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
FILE="$DIR/${DB}-${STAMP}.dump"
TMP="$FILE.tmp"
trap 'rm -f "$TMP"' EXIT
docker exec "$CONTAINER" pg_dump -U postgres -Fc --no-password "$DB" > "$TMP"
mv "$TMP" "$FILE"
trap - EXIT
if command -v shasum >/dev/null 2>&1; then HASH="$(shasum -a 256 "$FILE" | awk '{print $1}')"; else HASH="$(sha256sum "$FILE" | awk '{print $1}')"; fi
printf '%s  %s\n' "$HASH" "$(basename "$FILE")" > "$FILE.sha256"
# Retention: only prune files matching this database prefix; never touch anything else.
ls -1t "$DIR/${DB}-"*.dump 2>/dev/null | awk -v keep="$KEEP" 'NR > keep {print}' | while IFS= read -r old; do
  rm -f -- "$old" "$old.sha256"
done
SIZE="$(du -h "$FILE" | awk '{print $1}')"
echo "バックアップを作成しました: $FILE ($SIZE)"
echo "SHA-256: $HASH"
