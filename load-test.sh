#!/usr/bin/env bash
set -euo pipefail

BASE_URL="${BASE_URL:-http://localhost:8080}"
DURATION_SECONDS="${DURATION_SECONDS:-30}"
FREE_WORKERS="${FREE_WORKERS:-25}"
FREE_SLEEP_SECONDS="${FREE_SLEEP_SECONDS:-0.04}"
PRO_WORKERS="${PRO_WORKERS:-2}"
ENTERPRISE_WORKERS="${ENTERPRISE_WORKERS:-2}"

TMP_DIR="$(mktemp -d)"
FREE_LOG="$TMP_DIR/free.log"
PRO_LOG="$TMP_DIR/pro.log"
ENT_LOG="$TMP_DIR/enterprise.log"

cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

request_once() {
  local tier="$1"
  curl -s -o /dev/null -w "%{http_code} %{time_total}\n" \
    -H "X-Tenant-Tier: $tier" \
    "$BASE_URL/api/data"
}

run_worker() {
  local tier="$1"
  local log_file="$2"
  local sleep_seconds="$3"
  local end_time="$4"

  while [ "$(date +%s)" -lt "$end_time" ]; do
    request_once "$tier" >> "$log_file" || true
    sleep "$sleep_seconds"
  done
}

run_tier_group() {
  local tier="$1"
  local workers="$2"
  local sleep_seconds="$3"
  local log_file="$4"
  local end_time="$5"

  for _ in $(seq 1 "$workers"); do
    run_worker "$tier" "$log_file" "$sleep_seconds" "$end_time" &
  done
}

print_summary() {
  local tier="$1"
  local file="$2"

  local total ok too_many unavailable other avg
  total=$(wc -l < "$file" | tr -d ' ')
  ok=$(grep -c '^200 ' "$file" || true)
  too_many=$(grep -c '^429 ' "$file" || true)
  unavailable=$(grep -c '^503 ' "$file" || true)
  other=$((total - ok - too_many - unavailable))
  avg=$(awk '{sum += $2} END {if (NR > 0) printf "%.4f", sum/NR; else print "0.0000"}' "$file")

  echo "Tier: $tier"
  echo "  total=$total status_200=$ok status_429=$too_many status_503=$unavailable other=$other avg_latency_sec=$avg"
}

echo "Starting load test against $BASE_URL for ${DURATION_SECONDS}s"
echo "Goal: saturate free tier while keeping pro/enterprise responsive"

end_time=$(( $(date +%s) + DURATION_SECONDS ))

run_tier_group "free" "$FREE_WORKERS" "$FREE_SLEEP_SECONDS" "$FREE_LOG" "$end_time"
run_tier_group "pro" "$PRO_WORKERS" "0.3" "$PRO_LOG" "$end_time"
run_tier_group "enterprise" "$ENTERPRISE_WORKERS" "0.3" "$ENT_LOG" "$end_time"

# Metrics sampler while traffic runs
while [ "$(date +%s)" -lt "$end_time" ]; do
  echo "----- metrics snapshot -----"
  curl -s "$BASE_URL/metrics/bulkheads" || true
  echo
  sleep 5
done

wait

echo ""
echo "===== Load Test Summary ====="
print_summary "free" "$FREE_LOG"
print_summary "pro" "$PRO_LOG"
print_summary "enterprise" "$ENT_LOG"

echo ""
echo "Interpretation: free should show many 429/503 under sustained pressure,"
echo "while pro and enterprise should remain mostly 200 with low average latency."