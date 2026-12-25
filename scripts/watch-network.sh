#!/bin/bash
# Watch the current network and auto-apply a matching network profile when it changes.
# Compares the freshly computed profile fingerprint against configs/runtime.env, waits for
# the new network to be stable across consecutive polls, then runs apply-profile.sh auto.
#
# Usage:
#   ./scripts/watch-network.sh --once [--interval 15]
#   ./scripts/watch-network.sh --daemon [--interval 15] [--stable 2] [--log FILE]
#
# Installed as LaunchDaemon <label>.watch by `install-tun.sh install` unless WATCH_NETWORK=0.
set -u

# shellcheck source=common.sh
source "$(cd -- "$(dirname -- "$0")" && pwd -P)/common.sh"
load_coexist_env

usage() {
  sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'
}

ONCE=0
DAEMON=0
INTERVAL="${WATCH_INTERVAL:-15}"
STABLE="${WATCH_STABLE_POLLS:-2}"
LOG_FILE=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --once) ONCE=1 ;;
    --daemon) DAEMON=1 ;;
    --interval)
      shift
      [ "$#" -gt 0 ] || { echo "[FAIL] --interval requires a value" >&2; exit 2; }
      INTERVAL="$1"
      ;;
    --stable)
      shift
      [ "$#" -gt 0 ] || { echo "[FAIL] --stable requires a value" >&2; exit 2; }
      STABLE="$1"
      ;;
    --log)
      shift
      [ "$#" -gt 0 ] || { echo "[FAIL] --log requires a value" >&2; exit 2; }
      LOG_FILE="$1"
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "[FAIL] unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
  shift
done

case "$INTERVAL" in
  ''|*[!0-9]*) echo "[FAIL] --interval must be an integer >= 3" >&2; exit 2 ;;
esac
[ "$INTERVAL" -ge 3 ] || { echo "[FAIL] --interval must be >= 3 seconds" >&2; exit 2; }
case "$STABLE" in
  ''|*[!0-9]*) echo "[FAIL] --stable must be a positive integer" >&2; exit 2 ;;
esac
[ "$STABLE" -ge 1 ] || { echo "[FAIL] --stable must be >= 1" >&2; exit 2; }

if [ -n "$LOG_FILE" ]; then
  LOG_FILE="$(resolve_repo_path "$LOG_FILE")"
  mkdir -p "$(dirname "$LOG_FILE")"
fi
if [ "$ONCE" -eq 1 ]; then
  STABLE=1
fi

ENV_FILE="${COEXIST_ENV:-$REPO_ROOT/coexist.env}"
STATE_FILE="$(runtime_state_file)"

log() {
  local line
  line="$(date '+%F %T') [watch-network] $*"
  if [ -n "$LOG_FILE" ]; then
    printf '%s\n' "$line" >> "$LOG_FILE"
  else
    printf '%s\n' "$line"
  fi
}

current_fp() {
  [ -f "$STATE_FILE" ] || return 0
  /usr/bin/awk -F= '$1=="COEXIST_FINGERPRINT"{print substr($0, index($0,"=")+1); exit}' "$STATE_FILE"
}

current_profile() {
  [ -f "$STATE_FILE" ] || { printf 'base'; return 0; }
  /usr/bin/awk -F= '$1=="COEXIST_ACTIVE_PROFILE"{print substr($0, index($0,"=")+1); exit}' "$STATE_FILE"
}

compute_fp() {
  /usr/bin/python3 "$SCRIPTS_DIR/render-config.py" --env-file "$ENV_FILE" --fingerprint 2>&1
}

log "started (once=${ONCE}, daemon=${DAEMON}, interval=${INTERVAL}s, stable=${STABLE}, state=${STATE_FILE})"
pending_fp=""
pending_count=0
last_error=""
rc=0

while true; do
  if fp="$(compute_fp)"; then
    last_error=""
    cur_fp="$(current_fp)"
    if [ "$fp" = "$cur_fp" ]; then
      if [ "$ONCE" -eq 1 ]; then
        log "profile unchanged: $(current_profile) (fingerprint=${fp:0:12})"
      fi
      pending_fp=""
      pending_count=0
    else
      if [ "$fp" = "$pending_fp" ]; then
        pending_count=$((pending_count + 1))
      else
        pending_fp="$fp"
        pending_count=1
      fi
      if [ "$pending_count" -ge "$STABLE" ]; then
        log "change detected (profile=$(current_profile) fingerprint=${cur_fp:0:12} -> ${fp:0:12}); applying profile"
        if COEXIST_ENV="$ENV_FILE" "$SCRIPTS_DIR/apply-profile.sh" auto; then
          log "profile applied: $(current_profile) (fingerprint=${fp:0:12})"
        else
          log "apply-profile failed; will retry on a later stable poll"
          rc=1
        fi
        pending_fp=""
        pending_count=0
      fi
    fi
  else
    # Transient states (Wi-Fi down, no default route, ambiguous profile) are not applied.
    if [ "$fp" != "$last_error" ]; then
      log "network context unavailable: ${fp}"
      last_error="$fp"
    fi
    pending_fp=""
    pending_count=0
    rc=1
  fi
  [ "$ONCE" -eq 1 ] && break
  sleep "$INTERVAL" || break
done
exit "$rc"