#!/bin/bash
# Render the active network profile (or a named profile) and apply it safely.
# - Validates the rendered config with render-config.py invariants + `sing-box check`
# - Writes atomically-backed outputs with rollback if a running TUN service fails to restart
# - Supports temporary trial mode (`trial-tun.sh`) and LaunchDaemon mode (`install-tun.sh`)
#
# Usage:
#   ./scripts/apply-profile.sh [auto|base|<profile>] [--force] [--no-restart]
#
# Typical use: run after switching between home Wi-Fi and office network.
set -euo pipefail

# shellcheck source=common.sh
source "$(cd -- "$(dirname -- "$0")" && pwd -P)/common.sh"
load_coexist_env

usage() {
  sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'
}

TARGET="auto"
FORCE=0
RESTART=1
for arg in "$@"; do
  case "$arg" in
    --force) FORCE=1 ;;
    --no-restart) RESTART=0 ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      TARGET="$arg"
      ;;
  esac
done

ENV_FILE="${COEXIST_ENV:-$REPO_ROOT/coexist.env}"
if [ ! -f "$ENV_FILE" ]; then
  echo "[FAIL] coexist.env not found: $ENV_FILE (copy coexist.env.example first)" >&2
  exit 1
fi

BIN="$(resolve_repo_path "${SINGBOX_BIN:-/opt/homebrew/bin/sing-box}")"
if [ ! -x "$BIN" ]; then
  echo "[FAIL] sing-box binary not executable: $BIN" >&2
  exit 1
fi

CONF="$(resolve_repo_path "${TUN_CONFIG:-./configs/tun.json}")"
STATE="$(resolve_repo_path "${RUNTIME_STATE:-./configs/runtime.env}")"
BLOCKED_OUT="$(resolve_repo_path "${BLOCKED_RULESET_PATH:-./rulesets/blocked-domains.json}")"
SNIPPET_OUT="$(resolve_repo_path "${CORE_BLOCKED_SNIPPET_PATH:-./rulesets/core-blocked-snippet.json}")"
CANARY_OUT=""
if [ -n "${CANARY_CONFIG:-}" ]; then
  CANARY_OUT="$(resolve_repo_path "$CANARY_CONFIG")"
fi

TMP="$(mktemp -d "${TMPDIR:-/tmp}/singbox-apply-profile.XXXXXX")"
cleanup() {
  rm -rf "$TMP"
}
trap cleanup EXIT

render_args=(
  "$SCRIPTS_DIR/render-config.py"
  --env-file "$ENV_FILE"
  --profile "$TARGET"
  --output "$TMP/tun.json"
  --state-output "$TMP/runtime.env"
  --blocked-ruleset-output "$TMP/blocked.json"
  --core-blocked-snippet-output "$TMP/snippet.json"
)
if [ -n "$CANARY_OUT" ]; then
  render_args+=(--canary-output "$TMP/canary.json")
fi

if ! /usr/bin/python3 "${render_args[@]}"; then
  echo "[FAIL] render-config.py failed for profile '${TARGET}'; nothing was changed." >&2
  exit 1
fi

if ! /usr/bin/python3 "$SCRIPTS_DIR/render-config.py" --check-only "$TMP/tun.json" >/dev/null; then
  echo "[FAIL] rendered TUN config failed coexistence invariant validation; nothing was changed." >&2
  exit 1
fi
if ! "$BIN" check -c "$TMP/tun.json" >/dev/null; then
  echo "[FAIL] sing-box check rejected the rendered TUN config; nothing was changed." >&2
  exit 1
fi

# The temp snippet references the temp rule-set path; point it at the final path.
/usr/bin/python3 - "$TMP/snippet.json" "$BLOCKED_OUT" "$TMP/snippet.final.json" <<'PY'
import json
import sys
src, blocked_path, dst = sys.argv[1:4]
with open(src, encoding="utf-8") as handle:
    data = json.load(handle)
data["route"]["rule_set"][0]["path"] = str(blocked_path)
with open(dst, "w", encoding="utf-8") as handle:
    json.dump(data, handle, indent=2, ensure_ascii=False)
    handle.write("\n")
PY

new_fp="$(/usr/bin/awk -F= '$1=="COEXIST_FINGERPRINT"{print substr($0, index($0,"=")+1); exit}' "$TMP/runtime.env")"
new_profile="$(/usr/bin/awk -F= '$1=="COEXIST_ACTIVE_PROFILE"{print substr($0, index($0,"=")+1); exit}' "$TMP/runtime.env")"
old_fp=""
if [ -f "$STATE" ]; then
  old_fp="$(/usr/bin/awk -F= '$1=="COEXIST_FINGERPRINT"{print substr($0, index($0,"=")+1); exit}' "$STATE")"
fi

if [ "$FORCE" -eq 0 ] && [ -n "$old_fp" ] && [ "$old_fp" = "$new_fp" ] && \
   [ -f "$CONF" ] && [ -f "$STATE" ] && [ -f "$BLOCKED_OUT" ] && [ -f "$SNIPPET_OUT" ]; then
  echo "[OK] profile unchanged: ${new_profile} (fingerprint=${new_fp:0:12})"
  exit 0
fi

TRIAL_PID_FILE="/var/run/singbox-tun-trial/singbox-tun.pid"
DAEMON_LABEL="${LAUNCHD_LABEL:-com.singbox.tun}"
MODE="none"
if [ -f "$TRIAL_PID_FILE" ]; then
  trial_pid="$(cat "$TRIAL_PID_FILE" 2>/dev/null || true)"
  if [ -n "$trial_pid" ] && pid_matches_tun "$trial_pid" "$BIN" "$CONF" && kill -0 "$trial_pid" 2>/dev/null; then
    MODE="trial"
  fi
fi
if launchctl print "system/$DAEMON_LABEL" >/dev/null 2>&1; then
  if [ "$MODE" = "trial" ]; then
    echo "[FAIL] both trial TUN and LaunchDaemon $DAEMON_LABEL appear active; stop one before applying a profile." >&2
    exit 1
  fi
  MODE="daemon"
fi

backup_paths=("$CONF" "$STATE" "$BLOCKED_OUT" "$SNIPPET_OUT")
if [ -n "$CANARY_OUT" ]; then
  backup_paths+=("$CANARY_OUT")
fi
mkdir -p "$TMP/backup"
for path in "${backup_paths[@]}"; do
  if [ -e "$path" ]; then
    mkdir -p "$TMP/backup$(dirname "$path")"
    cp -p "$path" "$TMP/backup$path"
  fi
done

restore_files() {
  local path
  for path in "${backup_paths[@]}"; do
    if [ -e "$TMP/backup$path" ]; then
      mkdir -p "$(dirname "$path")"
      cp -p "$TMP/backup$path" "$path"
    else
      rm -f "$path"
    fi
  done
}

install_one() {
  local src="$1" dst="$2"
  mkdir -p "$(dirname "$dst")"
  cp "$src" "$dst"
  fix_owner "$dst"
}

# The LaunchDaemon watcher runs as root; keep generated files/dirs under the repo
# owned by the repo owner so the user can still run apply-profile.sh normally.
if [ "$(id -u)" -eq 0 ]; then
  REPO_OWNER="$(/usr/bin/stat -f '%Su' "$REPO_ROOT")"
else
  REPO_OWNER=""
fi
fix_owner() {
  local path="$1" dir
  [ -n "$REPO_OWNER" ] && [ "$REPO_OWNER" != "root" ] || return 0
  case "$path" in
    "$REPO_ROOT"/*) ;;
    *) return 0 ;;
  esac
  /usr/bin/chown "$REPO_OWNER" "$path" 2>/dev/null || true
  dir="$(dirname "$path")"
  while [[ "$dir" == "$REPO_ROOT"/* ]]; do
    /usr/bin/chown "$REPO_OWNER" "$dir" 2>/dev/null || true
    dir="$(dirname "$dir")"
  done
}

install_one "$TMP/tun.json" "$CONF"
install_one "$TMP/runtime.env" "$STATE"
install_one "$TMP/blocked.json" "$BLOCKED_OUT"
install_one "$TMP/snippet.final.json" "$SNIPPET_OUT"
if [ -n "$CANARY_OUT" ]; then
  install_one "$TMP/canary.json" "$CANARY_OUT"
fi

restart_tun() {
  if [ "$MODE" = "trial" ]; then
    if [ "$(id -u)" -eq 0 ]; then
      "$SCRIPTS_DIR/trial-tun.sh" restart
    else
      sudo "$SCRIPTS_DIR/trial-tun.sh" restart
    fi
  elif [ "$MODE" = "daemon" ]; then
    if [ "$(id -u)" -eq 0 ]; then
      "$SCRIPTS_DIR/install-tun.sh" reapply
    else
      sudo "$SCRIPTS_DIR/install-tun.sh" reapply
    fi
  fi
}

if [ "$MODE" != "none" ] && [ "$RESTART" -eq 1 ]; then
  if ! restart_tun; then
    echo "[ROLLBACK] restart with profile '${new_profile}' failed; restoring previous config." >&2
    restore_files
    restart_tun || echo "[WARN] restoring the previous TUN config also failed; inspect manually." >&2
    exit 1
  fi
fi

case "$MODE" in
  none)
    echo "[OK] rendered profile=${new_profile} (TUN not running; config is ready for next start)"
    ;;
  trial|daemon)
    if [ "$RESTART" -eq 0 ]; then
      echo "[WARN] rendered profile=${new_profile}; running ${MODE} TUN was NOT restarted (--no-restart) and still uses the old config" >&2
    else
      echo "[OK] applied profile=${new_profile} and restarted ${MODE} TUN"
    fi
    ;;
esac