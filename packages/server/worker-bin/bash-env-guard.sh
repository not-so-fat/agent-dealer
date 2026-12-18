# Sourced via BASH_ENV for coordinator-managed worker shells. Overrides bash
# builtins so guarded PATH shims run before /usr/bin/kill (NOT-1168).
case "${AGENT_DEALER_WORKER_SANDBOX:-}" in
  1) ;;
  *) return 0 2>/dev/null || exit 0 ;;
esac

_guard_bin="${AGENT_DEALER_WORKER_GUARD_BIN:-}"
[[ -n "$_guard_bin" && -d "$_guard_bin" ]] || return 0 2>/dev/null || exit 0

kill() {
  if [[ -x "$_guard_bin/kill" ]]; then
    "$_guard_bin/kill" "$@"
    return $?
  fi
  command kill "$@"
}

pkill() {
  if [[ -x "$_guard_bin/pkill" ]]; then
    "$_guard_bin/pkill" "$@"
    return $?
  fi
  command pkill "$@"
}

fuser() {
  if [[ -x "$_guard_bin/fuser" ]]; then
    "$_guard_bin/fuser" "$@"
    return $?
  fi
  command fuser "$@"
}