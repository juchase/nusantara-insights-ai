#!/usr/bin/env bash
set -euo pipefail

: "${MF02_RUNTIME_DATABASE_URL:?runtime URL is required}"
: "${MF02_POSTGRES_SERVER_ADDRESS:?disposable PostgreSQL service address is required}"
report_dir="${MF02_E2E_REPORT_DIR:-mf02-e2e-report}"
mkdir -p "$report_dir"
summary="$report_dir/summary.md"
touch "$summary"

append_result() {
  printf '%s\n' "$1" >> "$summary"
}

run_python_suite() {
  local title="$1" flag="$2" module="$3" log total skipped passed failed failures errors command
  log="$(mktemp)"
  command="(cd ai-service && PYTHON_DOTENV_DISABLED=1 PYTHONPATH=. DATABASE_URL=\$MF02_RUNTIME_DATABASE_URL $flag=1 python -B -m unittest -v $module)"
  if (cd ai-service && env PYTHON_DOTENV_DISABLED=1 PYTHONPATH=. DATABASE_URL="$MF02_RUNTIME_DATABASE_URL" "$flag=1" python -B -m unittest -v "$module") >"$log" 2>&1; then
    total="$(sed -nE 's/^Ran ([0-9]+) tests?.*/\1/p' "$log" | tail -n 1)"
    skipped="$(sed -nE 's/.*skipped=([0-9]+).*/\1/p' "$log" | tail -n 1)"
    total="${total:-0}"; skipped="${skipped:-0}"; passed="$((total - skipped))"
    append_result "| $title | PASS | $passed | 0 | $skipped | \`$command\` |"
  else
    total="$(sed -nE 's/^Ran ([0-9]+) tests?.*/\1/p' "$log" | tail -n 1)"
    failures="$(sed -nE 's/.*failures=([0-9]+).*/\1/p' "$log" | tail -n 1)"
    errors="$(sed -nE 's/.*errors=([0-9]+).*/\1/p' "$log" | tail -n 1)"
    skipped="$(sed -nE 's/.*skipped=([0-9]+).*/\1/p' "$log" | tail -n 1)"
    total="${total:-0}"; failures="${failures:-0}"; errors="${errors:-0}"; skipped="${skipped:-0}"
    failed="$((failures + errors))"; passed="$((total - failed - skipped))"
    append_result "| $title | FAIL | $passed | $failed | $skipped | \`$command\` |"
    rm -f "$log"
    return 1
  fi
  rm -f "$log"
}

run_node_suite() {
  local title="$1" flag="$2" file="$3" log tests passed failed skipped command
  log="$(mktemp)"
  command="DATABASE_URL=\$MF02_RUNTIME_DATABASE_URL $flag=1 node --test --test-reporter=tap $file"
  if env DATABASE_URL="$MF02_RUNTIME_DATABASE_URL" "$flag=1" node --test --test-reporter=tap "$file" >"$log" 2>&1; then
    tests="$(sed -nE 's/^# tests ([0-9]+).*/\1/p' "$log" | tail -n 1)"
    passed="$(sed -nE 's/^# pass ([0-9]+).*/\1/p' "$log" | tail -n 1)"
    failed="$(sed -nE 's/^# fail ([0-9]+).*/\1/p' "$log" | tail -n 1)"
    skipped="$(sed -nE 's/^# skipped ([0-9]+).*/\1/p' "$log" | tail -n 1)"
    append_result "| $title | PASS | ${passed:-0} | ${failed:-0} | ${skipped:-0} | \`$command\` |"
  else
    tests="$(sed -nE 's/^# tests ([0-9]+).*/\1/p' "$log" | tail -n 1)"
    passed="$(sed -nE 's/^# pass ([0-9]+).*/\1/p' "$log" | tail -n 1)"
    failed="$(sed -nE 's/^# fail ([0-9]+).*/\1/p' "$log" | tail -n 1)"
    skipped="$(sed -nE 's/^# skipped ([0-9]+).*/\1/p' "$log" | tail -n 1)"
    append_result "| $title | FAIL | ${passed:-0} | ${failed:-0} | ${skipped:-0} | \`$command\` |"
    rm -f "$log"
    return 1
  fi
  rm -f "$log"
}

cat >> "$summary" <<'EOF'

## PostgreSQL integration suites (serial)

| Suite | Status | Passed | Failed | Skipped | Command |
|---|---:|---:|---:|---:|---|
EOF

run_python_suite "Keyword stage write fencing" "MF02_RUN_POSTGRES_INTEGRATION" "app.tests.test_keyword_stage_write_fencing_integration"
run_python_suite "Insight outbox producer" "MF02_RUN_OUTBOX_INTEGRATION" "app.tests.test_insight_outbox_producer_integration"
run_python_suite "Notification outbox dispatcher" "MF02_RUN_OUTBOX_DISPATCHER_INTEGRATION" "app.tests.test_notification_outbox_dispatcher_integration"
run_python_suite "Notification outbox materializer" "MF02_RUN_OUTBOX_MATERIALIZER_INTEGRATION" "app.tests.test_notification_outbox_materializer_integration"
run_node_suite "Dataset processing stage worker" "MF02_WORKER_STAGE_PG" "script/tests/dataset-processing-stage-worker.integration.test.mjs"
run_node_suite "Dataset processing stage retry" "MF02_WORKER_STAGE_RETRY_PG" "script/tests/dataset-processing-stage-retry.integration.test.mjs"
run_node_suite "Keyword summary worker reliability" "MF02_WORKER_RELIABILITY_PG" "script/tests/keyword-summary-worker-reliability.integration.test.mjs"

append_result ""
append_result "All seven suites completed serially; the PostgreSQL service is destroyed with the job."
