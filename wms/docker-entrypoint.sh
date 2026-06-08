#!/bin/sh
# DB 가 살아날 때까지 prisma migrate deploy 를 재시도한 뒤, 옵션에 따라 seed 실행 후 CMD 로 진입.
#
# 이전 버전은 모든 출력을 /dev/null 로 버려 "왜 DB 가 안 닿는지" 디버깅이 불가능했다.
# 여기서는 첫 시도와 매 10회마다, 그리고 최종 실패 직전 한 번을 stderr 로 그대로 보여준다.
set -e

if [ -z "${DATABASE_URL:-}" ]; then
  echo "[wms] DATABASE_URL is empty; skipping migrate/seed and starting the app." >&2
  exec "$@"
fi

# user:password 부분은 가린 채 host 만 노출
DSN_HOST=$(printf '%s' "$DATABASE_URL" | sed 's|^.*@||; s|/.*$||')
echo "[wms] DATABASE_URL host = ${DSN_HOST}" >&2

MAX_ATTEMPTS=${MIGRATE_MAX_ATTEMPTS:-60}
SLEEP_SEC=${MIGRATE_SLEEP_SEC:-2}
attempt=1

while [ "$attempt" -le "$MAX_ATTEMPTS" ]; do
  # 첫 시도, 매 10회마다, 마지막 시도는 verbose. 나머지는 quiet (재시도 spam 방지).
  if [ "$attempt" -eq 1 ] || [ "$((attempt % 10))" -eq 0 ] || [ "$attempt" -eq "$MAX_ATTEMPTS" ]; then
    echo "[wms] prisma migrate deploy (attempt ${attempt}/${MAX_ATTEMPTS})..." >&2
    if npx --no-install prisma migrate deploy; then
      break
    fi
  else
    if npx --no-install prisma migrate deploy >/dev/null 2>&1; then
      break
    fi
  fi
  attempt=$((attempt + 1))
  sleep "$SLEEP_SEC"
done

if [ "$attempt" -gt "$MAX_ATTEMPTS" ]; then
  echo "[wms] migrations failed after ${MAX_ATTEMPTS} attempts; see error above. aborting." >&2
  exit 1
fi

echo "[wms] migrations applied" >&2

if [ "${SEED_ON_START:-0}" = "1" ]; then
  echo "[wms] seeding database..." >&2
  # seed.ts 는 builder 단계에서 esbuild 로 prisma/seed.js 로 번들된다.
  # 런타임에 tsx/esbuild 를 호출하지 않으므로 cross-arch 빌드에 안전.
  if ! node prisma/seed.js; then
    echo "[wms] seed failed (ignored)" >&2
  fi
fi

exec "$@"
