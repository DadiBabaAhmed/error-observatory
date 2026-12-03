#!/usr/bin/env bash
# P1 acceptance: one test error per source must reach Loki (plan P1-04).
# Needs: docker compose up -d (override file publishes Loki on 127.0.0.1:3100).
# Usage: scripts/smoke.sh        exit 0 = all 5 sources visible in Loki
set -uo pipefail
cd "$(dirname "$0")/.."

LOKI="${LOKI_URL:-http://127.0.0.1:3100}"
TIMEOUT="${SMOKE_TIMEOUT:-60}"
export RID="$(cat /proc/sys/kernel/random/uuid 2>/dev/null || python3 -c 'import uuid;print(uuid.uuid4())')"

./scripts/emit_test_errors.sh || { echo "SMOKE: FAIL (could not emit test errors)"; exit 1; }

declare -A QUERIES=(
  [backend]="{source=\"backend\", level=\"error\"} |= \"$RID\""
  [stderr]="{source=\"backend\", stream=\"stderr\"} |= \"$RID\""
  [database]="{source=\"database\"} |= \"$RID\""
  [webserver]="{source=\"webserver\"} |= \"$RID\""
  [frontend]="{source=\"frontend\"} |= \"$RID\""
)

found() {  # $1 = LogQL; true when Loki returns at least one entry
  curl -s -G "$LOKI/loki/api/v1/query_range" \
    --data-urlencode "query=$1" \
    --data-urlencode "start=$(( ($(date +%s) - 900) * 1000000000 ))" \
    --data-urlencode "limit=5" | grep -q '"values":\[\['
}

declare -A OK=()
deadline=$(( $(date +%s) + TIMEOUT ))
while [ "$(date +%s)" -lt "$deadline" ] && [ "${#OK[@]}" -lt "${#QUERIES[@]}" ]; do
  for name in "${!QUERIES[@]}"; do
    [ -n "${OK[$name]:-}" ] && continue
    found "${QUERIES[$name]}" && OK[$name]=1
  done
  [ "${#OK[@]}" -lt "${#QUERIES[@]}" ] && sleep 3
done

status=0
for name in backend stderr database webserver frontend; do
  if [ -n "${OK[$name]:-}" ]; then echo "  PASS  $name"; else echo "  FAIL  $name"; status=1; fi
done
[ "$status" -eq 0 ] && echo "SMOKE: OK (RID=$RID)" || echo "SMOKE: FAIL (RID=$RID), see docs/INSTALL.md section Depannage"
exit "$status"
