#!/bin/bash
# Restore a Rock custom-format backup into a fresh (or explicitly forced) database, verify it, and ensure migrations.
# Usage: ./scripts/restore.sh <backup.dump> <target_db>
#   target_db must match rock_mvp / rock_mvp_test_<slug>.
#   Existing targets are refused unless ROCK_RESTORE_FORCE=1 (DESTRUCTIVE: drops and recreates the target).
set -euo pipefail
cd "$(dirname "$0")/.."
if [ "$#" -ne 2 ]; then echo "使い方: $0 <backup.dump> <target_db>" >&2; exit 2; fi
BACKUP="$1"; TARGET="$2"; CONTAINER="${ROCK_PG_CONTAINER:-rock-mvp-pg}"
[ -f "$BACKUP" ] || { echo "バックアップが見つかりません: $BACKUP" >&2; exit 1; }
[[ "$TARGET" =~ ^rock_mvp(_test(_[a-z0-9_]+)?)?$ ]] || { echo "不正な復元先 DB 名です: $TARGET" >&2; exit 1; }
if [ -f "$BACKUP.sha256" ]; then
  EXPECTED="$(awk '{print $1}' "$BACKUP.sha256")"
  if command -v shasum >/dev/null 2>&1; then ACTUAL="$(shasum -a 256 "$BACKUP" | awk '{print $1}')"; else ACTUAL="$(sha256sum "$BACKUP" | awk '{print $1}')"; fi
  [ "$EXPECTED" = "$ACTUAL" ] || { echo "チェックサムが一致しません: $BACKUP" >&2; exit 1; }
else
  echo "警告: $BACKUP.sha256 がないためチェックサム検証を省略します。" >&2
fi
docker ps --format '{{.Names}}' | grep -qx "$CONTAINER" || { echo "PostgreSQL コンテナ $CONTAINER が起動していません。" >&2; exit 1; }
EXISTS="$(docker exec "$CONTAINER" psql -U postgres -d postgres -Atc "select 1 from pg_database where datname = '$TARGET'")"
if [ "$EXISTS" = "1" ]; then
  if [ "${ROCK_RESTORE_FORCE:-0}" != "1" ]; then
    echo "復元先 $TARGET は既に存在します。上書きする場合は ROCK_RESTORE_FORCE=1 を指定してください（既存データは失われます）。" >&2; exit 1
  fi
  echo "ROCK_RESTORE_FORCE=1: 既存の $TARGET を削除して再作成します。"
  docker exec "$CONTAINER" psql -U postgres -d postgres -v ON_ERROR_STOP=1 -c "drop database if exists \"$TARGET\" with (force)" >/dev/null
fi
# Ensure the least-privilege runtime role exists before restoring grants/ACLs.
PW="${ROCK_APP_PASSWORD:-rock_app_local_only}"
ROLE_EXISTS="$(docker exec "$CONTAINER" psql -U postgres -d postgres -Atc "select 1 from pg_roles where rolname = 'rock_app'")"
if [ "$ROLE_EXISTS" != "1" ]; then
  docker exec "$CONTAINER" psql -U postgres -d postgres -v ON_ERROR_STOP=1 -v pw="$PW" -c "create role rock_app login password :'pw'" >/dev/null
fi
docker exec "$CONTAINER" psql -U postgres -d postgres -v ON_ERROR_STOP=1 -c "create database \"$TARGET\"" >/dev/null
docker exec -i "$CONTAINER" pg_restore -U postgres -d "$TARGET" --no-owner --exit-on-error < "$BACKUP"
# Apply any newer migrations, verify checksums, and sync role password using the owner connection.
ROCK_DB="$TARGET" ROCK_APP_PASSWORD="$PW" node packages/db/src/migrate.ts
COUNTS="$(docker exec "$CONTAINER" psql -U postgres -d "$TARGET" -Atc "select (select count(*) from rock.deal), (select count(*) from rock.account), (select count(*) from rock.app_user), (select max(version) from rock.schema_migration), (select count(*) from rock.audit_event)")"
echo "復元と検証が完了しました: $TARGET"
echo "件数 (deals|accounts|users|latest_migration|audit_events): $COUNTS"
