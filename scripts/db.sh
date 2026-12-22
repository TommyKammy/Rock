#!/bin/bash
# Starts Rock's own PostgreSQL container (data is kept in the volume rock-mvp-data).
set -euo pipefail
NAME=rock-mvp-pg
docker info >/dev/null 2>&1 || { echo "Docker に接続できません。先に colima start を実行してください。" >&2; exit 1; }
if [ -z "$(docker ps -q -f "name=^${NAME}$")" ]; then
  if [ -n "$(docker ps -aq -f "name=^${NAME}$")" ]; then docker start "$NAME" >/dev/null
  else docker run -d --name "$NAME" -p 127.0.0.1:55440:5432 -e POSTGRES_PASSWORD=rock_local_only -v rock-mvp-data:/var/lib/postgresql postgres:18.7 >/dev/null; fi
fi
for _ in $(seq 60); do docker exec "$NAME" pg_isready -q -h 127.0.0.1 -U postgres && exit 0; sleep 0.5; done
echo "PostgreSQL が起動しません。docker logs ${NAME} を見てください。" >&2; exit 1
