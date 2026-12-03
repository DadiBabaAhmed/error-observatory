#!/usr/bin/env bash
# P2 end-to-end acceptance on the running stack (P1 + P2 together).
# Drives the REAL instrumented app through Caddy, then checks in Loki that each
# error source recorded it with the same request_id (plan sections 4, 5, 11).
#
# Needs: docker compose up -d --build   (override file publishes Loki on 127.0.0.1:3100)
# Usage: scripts/e2e_p2.sh            exit 0 = every check passed
set -uo pipefail
cd "$(dirname "$0")/.."

BASE_URL="${BASE_URL:-http://localhost}"
LOKI="${LOKI_URL:-http://127.0.0.1:3100}"
TIMEOUT="${E2E_TIMEOUT:-60}"
uuid() { cat /proc/sys/kernel/random/uuid 2>/dev/null || python3 -c 'import uuid;print(uuid.uuid4())'; }
NOW="$(date -u +%Y-%m-%dT%H:%M:%S.000Z)"
status=0
pass() { echo "  PASS  $1"; }
fail() { echo "  FAIL  $1"; status=1; }

# ---------------------------------------------------------------- 1. drive the app
echo "== Driving the app through Caddy ($BASE_URL/app/)"
code="$(curl -s -o /dev/null -w '%{http_code}' "$BASE_URL/app/")"
[ "$code" = "200" ] && pass "frontend served at /app/ (HTTP $code)" || fail "frontend at /app/ answered HTTP $code"

RID_SQL="$(uuid)"     # section 7 scenario: failing INSERT
headers="$(curl -s -D - -o /dev/null -X POST "$BASE_URL/app/api/orders" \
  -H 'Content-Type: application/json' -H "X-Request-ID: $RID_SQL" -d '{"item":"sugar","quantity":0}')"
echo "$headers" | grep -q "^HTTP/[0-9.]* 500" && pass "failing INSERT answered 500" || fail "failing INSERT did not answer 500"
echo "$headers" | grep -qi "^x-request-id: $RID_SQL" && pass "X-Request-ID echoed back" || fail "X-Request-ID not echoed back"

# Browser side of the same request, exactly what the Faro SDK posts (frontend/src/telemetry.ts).
curl -s -o /dev/null -X POST "$BASE_URL/collect" -H 'Content-Type: application/json' \
  -d "{\"meta\":{\"sdk\":{\"name\":\"@grafana/faro-web-sdk\",\"version\":\"2.16.0\",\"integrations\":[]},\"app\":{\"name\":\"orders-frontend\",\"version\":\"0.1.0\",\"environment\":\"production\"},\"session\":{\"id\":\"e2e-session\"},\"page\":{\"url\":\"$BASE_URL/app/\"}},\"exceptions\":[{\"type\":\"ApiError\",\"value\":\"POST api/orders failed with HTTP 500\",\"timestamp\":\"$NOW\",\"context\":{\"request_id\":\"$RID_SQL\",\"http_status\":\"500\"},\"stacktrace\":{\"frames\":[{\"filename\":\"$BASE_URL/app/assets/index.js\",\"function\":\"request\",\"lineno\":1,\"colno\":1}]}}]}"

declare -A RIDS=([boom]="$(uuid)" [sql-fail]="$(uuid)" [upstream-500]="$(uuid)" [timeout]="$(uuid)")
declare -A EXPECT=([boom]=500 [sql-fail]=500 [upstream-500]=502 [timeout]=504)
for scenario in boom sql-fail upstream-500 timeout; do
  code="$(curl -s -o /dev/null -w '%{http_code}' -H "X-Request-ID: ${RIDS[$scenario]}" "$BASE_URL/app/debug/$scenario")"
  [ "$code" = "${EXPECT[$scenario]}" ] && pass "/debug/$scenario answered $code" \
    || fail "/debug/$scenario answered $code, expected ${EXPECT[$scenario]} (ENABLE_DEBUG_ROUTES=true?)"
done

echo "== Startup crash before the logger exists (bad LOG_COMPONENT)"
CRASH_TAG="e2e-crash-$(uuid | cut -c1-8)"
docker compose run --rm --no-deps -T -e LOG_COMPONENT="$CRASH_TAG" app >/dev/null 2>&1
[ $? -ne 0 ] && pass "misconfigured app exits non-zero" || fail "misconfigured app did not exit"

# ---------------------------------------------------------------- 2. check Loki
echo "== Waiting for Loki (up to ${TIMEOUT}s)"
NAMES=(
  "backend   api error, failing INSERT"
  "database  failing SQL carries request_id"
  "database  application_name=api"
  "webserver Caddy logged the 500"
  "frontend  Faro exception with request_id"
  "backend   /debug/boom"
  "backend   /debug/sql-fail (42P01)"
  "upstream  component=upstream:payments"
  "backend   timeout (504)"
  "stderr    startup crash"
)
QUERIES=(
  "{source=\"backend\", component=\"api\", level=\"error\"} |= \"$RID_SQL\""
  "{source=\"database\"} |= \"request_id=$RID_SQL\""
  "{source=\"database\"} |= \"$RID_SQL\" |= \"\\\"application_name\\\":\\\"api\\\"\""
  "{source=\"webserver\"} |= \"$RID_SQL\" |= \"\\\"status\\\":500\""
  "{source=\"frontend\"} |= \"$RID_SQL\""
  "{source=\"backend\"} |= \"${RIDS[boom]}\" |= \"DemoFailureError\""
  "{source=\"backend\"} |= \"${RIDS[sql-fail]}\" |= \"42P01\""
  "{source=\"backend\", component=\"upstream:payments\"} |= \"${RIDS[upstream-500]}\""
  "{source=\"backend\"} |= \"${RIDS[timeout]}\" |= \"Timeout\""
  "{source=\"backend\", stream=\"stderr\"} |= \"$CRASH_TAG\""
)

found() {
  curl -s -G "$LOKI/loki/api/v1/query_range" --data-urlencode "query=$1" \
    --data-urlencode "start=$(( ($(date +%s) - 900) * 1000000000 ))" --data-urlencode "limit=5" \
    | grep -q '"values":\[\['
}

declare -a OK=()
remaining=${#QUERIES[@]}
deadline=$(( $(date +%s) + TIMEOUT ))
while [ "$remaining" -gt 0 ] && [ "$(date +%s)" -lt "$deadline" ]; do
  for i in "${!QUERIES[@]}"; do
    [ -n "${OK[$i]:-}" ] && continue
    if found "${QUERIES[$i]}"; then OK[$i]=1; remaining=$((remaining - 1)); fi
  done
  [ "$remaining" -gt 0 ] && sleep 3
done
for i in "${!QUERIES[@]}"; do
  if [ -n "${OK[$i]:-}" ]; then pass "${NAMES[$i]}"; else fail "${NAMES[$i]}   query: ${QUERIES[$i]}"; fi
done

# ---------------------------------------------------------------- 3. help P3 verify field names
echo "== Raw Faro line as stored by Alloy (P3: check where request_id lands, plan §7)"
curl -s -G "$LOKI/loki/api/v1/query_range" --data-urlencode "query={source=\"frontend\"} |= \"$RID_SQL\"" \
  --data-urlencode "start=$(( ($(date +%s) - 900) * 1000000000 ))" --data-urlencode "limit=1" \
  | grep -o '"values":\[\[[^]]*' | head -c 1500; echo

echo
echo "Trace request_id for the demo: $RID_SQL"
[ "$status" -eq 0 ] && echo "E2E P2: OK" || echo "E2E P2: FAIL"
exit "$status"
