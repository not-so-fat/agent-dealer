#!/usr/bin/env bash
# NOT-787 operator probe: after a Dealer abort, prove no process still runs with
# TMPDIR/TMP/TEMP pointing at (or under) the aborted session's scratch folder.
#
# Usage:
#   scripts/check-session-processes.sh <worker-session-id>   # resolves $(tmp root)/agent-dealer-session-<id>
#   scripts/check-session-processes.sh /abs/path/to/agent-dealer-session-<id>
#
# The tmp root for a session id is TMPDIR of the probe's own environment (default
# /tmp) — run it with the same TMPDIR the Dealer server has (usually unset → /tmp).
# Read-only: it only reads /proc/<pid>/environ (all users' processes when run with
# sudo, otherwise only your own). Exit 0 = none found; 1 = leftovers listed; 2 = usage.
set -euo pipefail

if [[ $# -ne 1 || -z "${1:-}" ]]; then
  echo "usage: $0 <worker-session-id | /abs/scratch/dir>" >&2
  exit 2
fi

arg="$1"
if [[ "$arg" == /* ]]; then
  dir="${arg%/}"
else
  if [[ "$arg" == */* || "$arg" == "." || "$arg" == ".." ]]; then
    echo "refusing unsafe session id: $arg" >&2
    exit 2
  fi
  dir="${TMPDIR:-/tmp}"
  dir="${dir%/}/agent-dealer-session-$arg"
fi

if [[ ! -d /proc/self ]]; then
  echo "no /proc on this host — cannot scan process environments" >&2
  exit 2
fi

found=0
for envfile in /proc/[0-9]*/environ; do
  pid="${envfile#/proc/}"
  pid="${pid%/environ}"
  [[ "$pid" == "$$" || "$pid" == "$BASHPID" ]] && continue
  hit="$( { tr '\0' '\n' <"$envfile"; } 2>/dev/null | grep -E "^(TMPDIR|TMP|TEMP)=" | while IFS= read -r line; do
    value="${line#*=}"
    value="${value%/}"
    if [[ "$value" == "$dir" || "$value" == "$dir"/* ]]; then
      echo "$line"
      break
    fi
  done || true)"
  if [[ -n "$hit" ]]; then
    found=1
    cmd="$(tr '\0' ' ' <"/proc/$pid/cmdline" 2>/dev/null || true)"
    echo "LEFTOVER pid=$pid $hit cmd=${cmd:-?}"
  fi
done

if [[ "$found" -eq 0 ]]; then
  echo "OK: no process has TMPDIR/TMP/TEMP under $dir"
  if [[ -e "$dir" ]]; then
    echo "note: $dir still exists (kept by AGENT_DEALER_KEEP_SESSION_SCRATCH=1 or awaiting teardown)"
  fi
  exit 0
fi
echo "FAIL: processes above still point at $dir" >&2
exit 1
