#!/usr/bin/env bash
# probe-ci-budgets.sh — replayable boundary probes for the CI timing and
# count gates in .github/workflows/ci.yml (see docs/TESTING.md,
# "2026-12-20 margin restoration").
#
# Each case extracts the step's actual `run:` block from ci.yml and executes
# it under bash with stubbed `date` / `npm` / `git` on PATH, so the numbers
# below exercise the workflow's own comparisons, not a reimplementation.
# No network, no servers, no sleeps: every case finishes in well under 2s.
#
# Usage:
#   bash scripts/probe-ci-budgets.sh                 # all cases
#   bash scripts/probe-ci-budgets.sh unit-limit verify-over ...
#
# Expected limits are pinned here (182s Unit / 224s Verify =
# ceil(1.20 x p90 of 151s/186s over the 16-run sample in docs/TESTING.md,
# ledger 2026-12-20-dealer-ci-budget-margin). If a limit is ever changed
# deliberately, update EXPECTED_* here and docs/TESTING.md together; this
# probe fails until the workflow, the pin and the docs agree.

set -u

EXPECTED_UNIT_LIMIT=182
EXPECTED_VERIFY_LIMIT=224
EXPECTED_SERVER_FLOOR=2963
EXPECTED_WEB_FLOOR=347

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
CI_YML="${PROBE_CI_YML:-$SCRIPT_DIR/../.github/workflows/ci.yml}"
[ -f "$CI_YML" ] || { echo "FAIL setup: workflow not found at $CI_YML" >&2; exit 1; }

if ! WORK=$(mktemp -d "${TMPDIR:-/tmp}/probe-ci-budgets.XXXXXX") || [ -z "$WORK" ] || [ ! -d "$WORK" ]; then
  echo "FAIL setup: cannot create probe scratch directory" >&2
  exit 1
fi
# Validate the shape before arming the cleanup trap: an unexpected existing
# directory (e.g. / or /usr/bin from a stubbed/broken mktemp) must never
# become the rm -rf target or the prefix for stub writes under bin/.
case "$WORK" in
  */probe-ci-budgets.*) ;;
  *)
    echo "FAIL setup: cannot create probe scratch directory" >&2
    exit 1
    ;;
esac
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$WORK/bin" "$WORK/runner-temp"
STUB_STATE="$WORK/stub-state"
mkdir -p "$STUB_STATE"

# --- stubs -----------------------------------------------------------------
# date: call N returns T0 (N=1, unit mode) or T0+ELAPSED (verify mode, where
# the single call must land ELAPSED seconds after the recorded start).
cat > "$WORK/bin/date" <<'STUB'
#!/usr/bin/env bash
count_file="$PROBE_STUB_STATE/date-count"
n=0
[ -f "$count_file" ] && n=$(cat "$count_file")
echo $((n + 1)) > "$count_file"
t0=${PROBE_T0:-1000000}
if [ "$n" -eq 0 ] && [ "${PROBE_DATE_FIRST_ELAPSED:-0}" != "1" ]; then
  echo "$t0"
else
  echo $((t0 + ${PROBE_ELAPSED:-0}))
fi
STUB
# npm: only `npm run test:unit` is probed; prints suite-summary lines in the
# real reporter format (scripts/test/per-file-timing-reporter.mjs).
cat > "$WORK/bin/npm" <<'STUB'
#!/usr/bin/env bash
echo "[agent-dealer] per-file 1.000s fast.test.ts tests=1 pass=1 fail=0"
echo "[agent-dealer] per-file 9.000s slow.test.ts tests=1 pass=1 fail=0"
echo "[agent-dealer] suite-summary files=1 tests=${PROBE_SERVER_TESTS:-2963} pass=${PROBE_SERVER_TESTS:-2963} fail=0 summed=1.0s"
echo "[agent-dealer] suite-summary files=1 tests=${PROBE_WEB_TESTS:-347} pass=${PROBE_WEB_TESTS:-347} fail=0 summed=1.0s"
exit "${PROBE_NPM_STATUS:-0}"
STUB
# git: only the changes detector's diff is probed; prints a canned file list.
cat > "$WORK/bin/git" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "${PROBE_CHANGED_FILES:-}"
STUB
chmod +x "$WORK/bin/date" "$WORK/bin/npm" "$WORK/bin/git"

# --- extraction -------------------------------------------------------------
# Print the `run: |` block of the named step, de-indented by 10 spaces.
extract_block() {
  awk -v name="$1" '
    $0 == "      - name: " name { in_step = 1; next }
    in_step && $0 ~ /^        run: \|/ { in_block = 1; next }
    in_block {
      if ($0 ~ /^          /) { print substr($0, 11); next }
      if ($0 ~ /^ *$/) { print ""; next }
      exit
    }' "$CI_YML"
}

UNIT_BLOCK="$WORK/unit-block.sh"
VERIFY_BLOCK="$WORK/verify-block.sh"
CHANGES_BLOCK="$WORK/changes-block.sh"
extract_block "Unit tests" > "$UNIT_BLOCK"
extract_block "Verify job duration budget" > "$VERIFY_BLOCK"
extract_block "Detect docs-only change" > "$CHANGES_BLOCK"
for f in "$UNIT_BLOCK" "$VERIFY_BLOCK" "$CHANGES_BLOCK"; do
  [ -s "$f" ] || { echo "FAIL setup: empty extracted block $f" >&2; exit 1; }
done

# --- case harness ------------------------------------------------------------
PASS=0
FAIL=0
OUT_FILE="$WORK/out.txt"
GH_OUT="$WORK/github-output.txt"
SUMMARY_FILE="$WORK/step-summary.md"
CASE_EXIT=0

reset_case() {
  rm -f "$STUB_STATE/date-count" \
        "$WORK/runner-temp/verify-job-start.txt" \
        "$WORK/runner-temp/unit-tests.log"
  : > "$GH_OUT"
  : > "$SUMMARY_FILE"
  : > "$OUT_FILE"
  PROBE_T0=1000000
  PROBE_ELAPSED=0
  PROBE_DATE_FIRST_ELAPSED=0
  PROBE_NPM_STATUS=0
  PROBE_SERVER_TESTS=$EXPECTED_SERVER_FLOOR
  PROBE_WEB_TESTS=$EXPECTED_WEB_FLOOR
  PROBE_CHANGED_FILES=""
  FORBID_TESTS_FAILED=0
}

run_block() { # $1 = block file; sets CASE_EXIT, captures stdout+stderr
  CASE_EXIT=0
  env -i \
    PATH="$WORK/bin:/usr/bin:/bin" \
    HOME="$WORK" \
    PROBE_STUB_STATE="$STUB_STATE" \
    PROBE_T0="$PROBE_T0" \
    PROBE_ELAPSED="$PROBE_ELAPSED" \
    PROBE_DATE_FIRST_ELAPSED="$PROBE_DATE_FIRST_ELAPSED" \
    PROBE_NPM_STATUS="$PROBE_NPM_STATUS" \
    PROBE_SERVER_TESTS="$PROBE_SERVER_TESTS" \
    PROBE_WEB_TESTS="$PROBE_WEB_TESTS" \
    PROBE_CHANGED_FILES="$PROBE_CHANGED_FILES" \
    RUNNER_TEMP="$WORK/runner-temp" \
    GITHUB_OUTPUT="$GH_OUT" \
    GITHUB_STEP_SUMMARY="$SUMMARY_FILE" \
    EVENT_NAME="${EVENT_NAME:-pull_request}" \
    BASE_SHA="base000000000000000000000000000000000000" \
    HEAD_SHA="head000000000000000000000000000000000000" \
    bash "$1" > "$OUT_FILE" 2>&1 || CASE_EXIT=$?
}

report() { # $1 = case name, $2 = ok(1/0), rest = failure detail lines
  local name="$1" ok="$2"
  shift 2
  if [ "$ok" -eq 1 ]; then
    PASS=$((PASS + 1))
    echo "PASS $name"
  else
    FAIL=$((FAIL + 1))
    echo "FAIL $name"
    local line
    for line in "$@"; do echo "     $line"; done
    [ -f "$OUT_FILE" ] && sed 's/^/     | /' "$OUT_FILE" | head -12
  fi
}

expect_zero() { # $1 = case name, rest = required substrings in OUT_FILE
  local name="$1"; shift
  local ok=1 detail=""
  [ "$CASE_EXIT" -eq 0 ] || { ok=0; detail="exit=$CASE_EXIT want=0"; }
  local needle
  for needle in "$@"; do
    grep -qF -- "$needle" "$OUT_FILE" || { ok=0; detail="$detail missing-output:$needle"; }
  done
  report "$name" "$ok" "$detail"
}

expect_nonzero() { # $1 = case name, rest = required substrings in OUT_FILE
  local name="$1"; shift
  local ok=1 detail=""
  [ "$CASE_EXIT" -ne 0 ] || { ok=0; detail="exit=0 want=nonzero"; }
  local needle
  for needle in "$@"; do
    grep -qF -- "$needle" "$OUT_FILE" || { ok=0; detail="$detail missing-output:$needle"; }
  done
  # FORBID_TESTS_FAILED=1: budget/count-only failures must not export
  # tests_failed=true, or the baseline-rerun step would burn minutes
  # reproducing failures that are not test failures (ci.yml Unit step).
  if [ "${FORBID_TESTS_FAILED:-0}" = "1" ] && grep -qx 'tests_failed=true' "$GH_OUT"; then
    ok=0; detail="$detail tests_failed=true-exported"
  fi
  report "$name" "$ok" "$detail"
}

# --- cases -------------------------------------------------------------------
case_limits_pin() {
  local unit_limit verify_limit ok=1 detail=""
  unit_limit=$(grep -o 'Unit tests took ${elapsed}s, over the [0-9]*s budget' "$CI_YML" | head -1 | grep -o 'the [0-9]*s' | grep -o '[0-9]*')
  verify_limit=$(grep -o 'Verify job took ${elapsed}s, over the [0-9]*s budget' "$CI_YML" | head -1 | grep -o 'the [0-9]*s' | grep -o '[0-9]*')
  [ "$unit_limit" = "$EXPECTED_UNIT_LIMIT" ] || { ok=0; detail="$detail unit-limit=$unit_limit want=$EXPECTED_UNIT_LIMIT"; }
  [ "$verify_limit" = "$EXPECTED_VERIFY_LIMIT" ] || { ok=0; detail="$detail verify-limit=$verify_limit want=$EXPECTED_VERIFY_LIMIT"; }
  report limits-pin "$ok" "$detail (docs/TESTING.md must agree; update EXPECTED_* and docs together)"
}

case_unit_limit() {
  reset_case
  PROBE_ELAPSED=$EXPECTED_UNIT_LIMIT
  run_block "$UNIT_BLOCK"
  expect_zero unit-limit \
    "Unit tests step duration: ${EXPECTED_UNIT_LIMIT}s (budget ${EXPECTED_UNIT_LIMIT}s)" \
    "Server suite summary:" "Web suite summary:"
}

# 2026-12-22 (owner): budgets are warn-only. A green run over the limit
# exits 0 with a ::warning:: naming the slowest files and a job-summary note.
case_unit_over() {
  reset_case
  PROBE_ELAPSED=$((EXPECTED_UNIT_LIMIT + 1))
  run_block "$UNIT_BLOCK"
  expect_zero unit-limit-plus-1-warns \
    "Unit tests step duration: $((EXPECTED_UNIT_LIMIT + 1))s (budget ${EXPECTED_UNIT_LIMIT}s)" \
    "::warning title=Unit tests over budget::Unit tests took $((EXPECTED_UNIT_LIMIT + 1))s, over the ${EXPECTED_UNIT_LIMIT}s budget (not a failure). Slowest: slow.test.ts (9.000s), fast.test.ts (1.000s)"
  local ok=1 detail=""
  grep -qF "Budget warning:** Unit tests took $((EXPECTED_UNIT_LIMIT + 1))s" "$SUMMARY_FILE" || { ok=0; detail="job summary missing the budget warning"; }
  ! grep -qx 'tests_failed=true' "$GH_OUT" || { ok=0; detail="$detail tests_failed=true-exported"; }
  report unit-over-summary "$ok" "$detail"
}

case_unit_over_and_failing() {
  reset_case
  PROBE_ELAPSED=$((EXPECTED_UNIT_LIMIT + 1))
  PROBE_NPM_STATUS=1
  run_block "$UNIT_BLOCK"
  expect_nonzero unit-over-and-failing \
    "::warning title=Unit tests over budget::"
}

case_unit_failure() {
  reset_case
  PROBE_ELAPSED=5
  PROBE_NPM_STATUS=1
  run_block "$UNIT_BLOCK"
  if grep -qx 'tests_failed=true' "$GH_OUT"; then
    expect_nonzero unit-genuine-failure \
      "Unit tests step duration: 5s (budget ${EXPECTED_UNIT_LIMIT}s)"
  else
    report unit-genuine-failure 0 "tests_failed=true not exported on genuine test failure (baseline rerun would be skipped)"
  fi
}

case_unit_count_floor() {
  reset_case
  PROBE_ELAPSED=5
  PROBE_SERVER_TESTS=$((EXPECTED_SERVER_FLOOR - 1))
  run_block "$UNIT_BLOCK"
  FORBID_TESTS_FAILED=1 expect_nonzero unit-count-floor-server \
    "::error::Unit test counts below floors (server tests=$((EXPECTED_SERVER_FLOOR - 1)) floor $EXPECTED_SERVER_FLOOR; web tests=$EXPECTED_WEB_FLOOR floor $EXPECTED_WEB_FLOOR)"
  reset_case
  PROBE_ELAPSED=5
  PROBE_WEB_TESTS=$((EXPECTED_WEB_FLOOR - 1))
  run_block "$UNIT_BLOCK"
  FORBID_TESTS_FAILED=1 expect_nonzero unit-count-floor-web \
    "::error::Unit test counts below floors (server tests=$EXPECTED_SERVER_FLOOR floor $EXPECTED_SERVER_FLOOR; web tests=$((EXPECTED_WEB_FLOOR - 1)) floor $EXPECTED_WEB_FLOOR)"
}

case_verify_limit() {
  reset_case
  echo "$PROBE_T0" > "$WORK/runner-temp/verify-job-start.txt"
  PROBE_ELAPSED=$EXPECTED_VERIFY_LIMIT
  PROBE_DATE_FIRST_ELAPSED=1
  run_block "$VERIFY_BLOCK"
  expect_zero verify-limit \
    "Verify job duration: ${EXPECTED_VERIFY_LIMIT}s (budget ${EXPECTED_VERIFY_LIMIT}s)"
}

case_verify_over() {
  reset_case
  echo "$PROBE_T0" > "$WORK/runner-temp/verify-job-start.txt"
  PROBE_ELAPSED=$((EXPECTED_VERIFY_LIMIT + 1))
  PROBE_DATE_FIRST_ELAPSED=1
  run_block "$VERIFY_BLOCK"
  expect_zero verify-limit-plus-1-warns \
    "Verify job duration: $((EXPECTED_VERIFY_LIMIT + 1))s (budget ${EXPECTED_VERIFY_LIMIT}s)" \
    "::warning title=Verify job over budget::Verify job took $((EXPECTED_VERIFY_LIMIT + 1))s, over the ${EXPECTED_VERIFY_LIMIT}s budget (not a failure)."
  local ok=1
  grep -qF "Budget warning:** Verify job took $((EXPECTED_VERIFY_LIMIT + 1))s" "$SUMMARY_FILE" || ok=0
  report verify-over-summary "$ok" "job summary missing the budget warning"
}

case_verify_missing_start() {
  reset_case
  PROBE_DATE_FIRST_ELAPSED=1
  run_block "$VERIFY_BLOCK"
  expect_zero verify-missing-start-warns \
    "::warning title=Verify duration unknown::Verify job start timestamp missing; cannot measure the ${EXPECTED_VERIFY_LIMIT}s job budget (not a failure)."
}

case_changes_workflow() {
  # A PR touching the workflow itself plus docs must classify as code=true,
  # or verify is skipped and leaves no timing/boot/count evidence at that head.
  # The canned list mirrors this branch's exact changed-file set vs main
  # (.github/workflows/ci.yml, docs/TESTING.md, scripts/probe-ci-budgets.sh),
  # so the branch itself can never land as "docs-only" with verify skipped.
  # The detector writes code= to $GITHUB_OUTPUT (not stdout), so assert there.
  reset_case
  EVENT_NAME=pull_request
  PROBE_CHANGED_FILES='.github/workflows/ci.yml
docs/TESTING.md
scripts/probe-ci-budgets.sh'
  run_block "$CHANGES_BLOCK"
  local ok=1 detail=""
  [ "$CASE_EXIT" -eq 0 ] || { ok=0; detail="exit=$CASE_EXIT want=0"; }
  grep -qx 'code=true' "$GH_OUT" || { ok=0; detail="$detail GITHUB_OUTPUT missing code=true"; }
  report changes-workflow-is-code "$ok" "$detail"
  reset_case
  EVENT_NAME=pull_request
  PROBE_CHANGED_FILES='docs/TESTING.md'
  run_block "$CHANGES_BLOCK"
  ok=1; detail=""
  [ "$CASE_EXIT" -eq 0 ] || { ok=0; detail="exit=$CASE_EXIT want=0"; }
  grep -qx 'code=false' "$GH_OUT" || { ok=0; detail="$detail GITHUB_OUTPUT missing code=false"; }
  report changes-docs-only "$ok" "$detail"
  EVENT_NAME=pull_request
}

case_changes_draft_not_skipped() {
  # NOT-1404 r4: the changes job must not skip draft PRs. A draft-skip there
  # leaves verify `skipped` at every published draft head, so [ci]-tagged
  # criteria and the frozen CI exit predicate have no passing result at that
  # exact SHA until someone marks the PR ready — a step the publishing
  # coordinator does not take. Docs-only PRs still skip verify via the
  # detector's code=false output, which is separate from this job condition.
  reset_case
  local cond
  cond=$(awk '/^  changes:/ { in_changes = 1; next }
    /^  verify:/ { in_changes = 0 }
    in_changes && /^    if:/ { print; exit }' "$CI_YML")
  local ok=1 detail=""
  case "$cond" in
    *pull_request.draft*) ok=0; detail="changes job condition still skips drafts: $cond" ;;
  esac
  report changes-runs-on-draft "$ok" "$detail"
}

# --- main ----------------------------------------------------------------------
ALL_CASES="limits-pin unit-limit unit-over unit-over-and-failing unit-failure unit-count-floor verify-limit verify-over verify-missing-start changes-workflow changes-draft-not-skipped"
SELECTED="${*:-$ALL_CASES}"
for c in $SELECTED; do
  case "$c" in
    limits-pin) case_limits_pin ;;
    unit-limit) case_unit_limit ;;
    unit-over) case_unit_over ;;
    unit-over-and-failing) case_unit_over_and_failing ;;
    unit-failure) case_unit_failure ;;
    unit-count-floor) case_unit_count_floor ;;
    verify-limit) case_verify_limit ;;
    verify-over) case_verify_over ;;
    verify-missing-start) case_verify_missing_start ;;
    changes-workflow) case_changes_workflow ;;
    changes-draft-not-skipped) case_changes_draft_not_skipped ;;
    *) echo "unknown case: $c" >&2; FAIL=$((FAIL + 1)) ;;
  esac
done

echo "probe-ci-budgets: $PASS passed, $FAIL failed (workflow: $CI_YML)"
[ "$FAIL" -eq 0 ]
