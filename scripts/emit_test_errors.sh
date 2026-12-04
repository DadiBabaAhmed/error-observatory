#!/usr/bin/env bash
# Emit one test error per source: backend JSON, stderr, Postgres, web server, Faro.
# Needs the stack running (docker compose up -d). Every error carries $RID
# so smoke.sh can find it. Usage: RID=<uuid> scripts/emit_test_errors.sh
set -euo pipefail
cd "$(dirname "$0")/.."

BASE_URL="${BASE_URL:-http://localhost}"
RID="${RID:-$(cat /proc/sys/kernel/random/uuid 2>/dev/null || python3 -c 'import uuid;print(uuid.uuid4())')}"
NOW="$(date -u +%Y-%m-%dT%H:%M:%S.000Z)"

append_to_app_logs() {  # $1 = file name in the app-logs volume, stdin = line
  docker compose --profile app run --rm --no-deps -T --entrypoint sh app \
    -c "cat >> /var/log/app/$1"
}

echo "[1/5] backend  -> app.json"
printf '{"timestamp":"%s","level":"error","component":"api","message":"smoke test backend error %s","error_type":"SmokeError","request_id":"%s","http":{"method":"GET","path":"/smoke","status":500,"duration_ms":12},"context":{}}\n' \
  "$NOW" "$RID" "$RID" | append_to_app_logs app.json

echo "[2/5] stderr   -> stderr.log"
printf 'Traceback (most recent call last): smoke test fatal startup crash %s\n' "$RID" \
  | append_to_app_logs stderr.log

echo "[3/5] database -> failing SQL (Postgres jsonlog)"
docker compose exec -T db psql -U app -d appdb \
  -c "/* request_id=$RID */ SELECT * FROM smoke_missing_table" >/dev/null 2>&1 || true

echo "[4/5] webserver -> HTTP 503 through Caddy"
code="$(curl -s -o /dev/null -w '%{http_code}' "$BASE_URL/debug/status/503?rid=$RID" || true)"
[ "$code" -ge 500 ] 2>/dev/null || echo "  warning: got HTTP '$code', expected 5xx (is /debug/status served by admin-api?)"

echo "[5/5] frontend -> Faro exception via /collect"
curl -s -o /dev/null -w '  /collect answered HTTP %{http_code}\n' -X POST "$BASE_URL/collect" \
  -H 'Content-Type: application/json' \
  -d "{\"meta\":{\"sdk\":{\"name\":\"@grafana/faro-core\",\"version\":\"1.0.0\",\"integrations\":[]},\"app\":{\"name\":\"smoke-test\",\"version\":\"0.0.0\",\"environment\":\"test\"},\"session\":{\"id\":\"smoke-session\"},\"page\":{\"url\":\"$BASE_URL/\"}},\"exceptions\":[{\"type\":\"Error\",\"value\":\"smoke test frontend error $RID\",\"timestamp\":\"$NOW\",\"stacktrace\":{\"frames\":[{\"filename\":\"$BASE_URL/main.js\",\"function\":\"onClick\",\"lineno\":10,\"colno\":5}]}}]}"

echo "RID=$RID"
