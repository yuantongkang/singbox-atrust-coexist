#!/bin/bash
# Optional macOS LaunchDaemon installer/uninstaller for the sing-box TUN frontend.
# IMPORTANT: Always stop/uninstall TUN before stopping your upstream 7890 core.
#
# Usage:
#   sudo ./scripts/install-tun.sh install
#   sudo ./scripts/install-tun.sh uninstall
#   ./scripts/install-tun.sh status
set -euo pipefail

# shellcheck source=common.sh
source "$(cd -- "$(dirname -- "$0")" && pwd -P)/common.sh"
load_active_env

BIN="$(resolve_repo_path "${SINGBOX_BIN:-/opt/homebrew/bin/sing-box}")"
CONF="$(resolve_repo_path "${TUN_CONFIG:-./configs/tun.json}")"
TUN_IP="${TUN_IPV4:-172.31.255.1/30}"
TUN_IP="${TUN_IP%%/*}"
if [ -f "$CONF" ]; then
  config_tun_ip="$(config_tun_ipv4 "$CONF" || true)"
  [ -n "$config_tun_ip" ] && TUN_IP="$config_tun_ip"
fi
LABEL="${LAUNCHD_LABEL:-com.singbox.tun}"
WATCH_LABEL="${LABEL}.watch"
WATCH_PLIST="/Library/LaunchDaemons/$WATCH_LABEL.plist"
WATCH_ENABLED="${WATCH_NETWORK:-1}"
WATCH_INTERVAL="${WATCH_INTERVAL:-15}"
DST_DIR="/Library/Application Support/sing-box-tun"
PLIST="/Library/LaunchDaemons/$LABEL.plist"
TRIAL_PID_FILE="/var/run/singbox-tun-trial/singbox-tun.pid"
RUN_USER="${SUDO_USER:-$(/usr/bin/stat -f '%Su' "$REPO_ROOT")}"
BASELINE_DEFAULT_IF=""
BASELINE_PRIMARY_IF=""

run_as_user() {
  if [ "$(id -u)" -eq 0 ] && [ -n "$RUN_USER" ] && [ "$RUN_USER" != "root" ]; then
    /usr/bin/sudo -u "$RUN_USER" -- "$@"
  else
    "$@"
  fi
}

bootout() {
  launchctl bootout "system/$LABEL" >/dev/null 2>&1 || true
  for _ in $(seq 1 25); do
    launchctl print "system/$LABEL" >/dev/null 2>&1 || return 0
    sleep 0.2
  done
  echo "[FAIL] LaunchDaemon $LABEL is still loaded after bootout." >&2
  return 1
}

bootout_watch() {
  launchctl bootout "system/$WATCH_LABEL" >/dev/null 2>&1 || true
  for _ in $(seq 1 25); do
    launchctl print "system/$WATCH_LABEL" >/dev/null 2>&1 || return 0
    sleep 0.2
  done
  echo "[FAIL] LaunchDaemon $WATCH_LABEL is still loaded after bootout." >&2
  return 1
}

install_watch_plist() {
  [ -x "$SCRIPTS_DIR/watch-network.sh" ] || {
    echo "[FAIL] watcher script missing or not executable: $SCRIPTS_DIR/watch-network.sh" >&2
    return 1
  }
  cat > "$WATCH_PLIST" <<PLIST_EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>$WATCH_LABEL</string>
	<key>ProgramArguments</key>
	<array>
		<string>/bin/bash</string>
		<string>$SCRIPTS_DIR/watch-network.sh</string>
		<string>--daemon</string>
		<string>--interval</string>
		<string>$WATCH_INTERVAL</string>
	</array>
	<key>RunAtLoad</key>
	<true/>
	<key>KeepAlive</key>
	<true/>
	<key>ThrottleInterval</key>
	<integer>10</integer>
	<key>StandardOutPath</key>
	<string>$DST_DIR/watch-network.log</string>
	<key>StandardErrorPath</key>
	<string>$DST_DIR/watch-network.log</string>
	<key>EnvironmentVariables</key>
	<dict>
		<key>PATH</key>
		<string>/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
	</dict>
</dict>
</plist>
PLIST_EOF
  chmod 644 "$WATCH_PLIST"
  chown root:wheel "$WATCH_PLIST"
}

rollback_install() {
  local reason="$1"
  echo "[ROLLBACK] install failed: $reason" >&2
  bootout || true
  bootout_watch || true
  rm -f "$PLIST" "$WATCH_PLIST"
  if [ -s "$DST_DIR/sing-box.log" ]; then
    echo "--- sing-box log tail ---" >&2
    tail -n 15 "$DST_DIR/sing-box.log" >&2
  fi
  exit 1
}

check_tailscale_exit_safe() {
  local tailscale_if ts_bin ts_json ts_exit_state
  tailscale_if="$(find_tailscale_if || true)"
  ts_bin="$(find_tailscale_bin || true)"
  if [ -n "$tailscale_if" ] && [ -z "$ts_bin" ]; then
    echo "[FAIL] Tailscale interface is present but the tailscale CLI was not found; cannot verify exit-node state." >&2
    return 1
  fi
  if [ -n "$ts_bin" ]; then
    ts_json="$(run_as_user "$ts_bin" status --json 2>/dev/null || true)"
    if [ -n "$ts_json" ]; then
      ts_exit_state="$(tailscale_exit_state "$ts_json")"
      if [ "$ts_exit_state" = "active" ]; then
        echo "[FAIL] Tailscale exit node is active; turn it off before installing TUN." >&2
        return 1
      elif [ "$ts_exit_state" != "inactive" ]; then
        echo "[FAIL] cannot determine Tailscale exit-node state from 'tailscale status --json'." >&2
        return 1
      fi
    elif [ -n "$tailscale_if" ]; then
      echo "[FAIL] Tailscale is running but status verification failed; refusing to install TUN." >&2
      return 1
    fi
  fi
  return 0
}

preflight_install() {
  local uplink_if core_addr CORE_HOST CORE_PORT existing_tun trial_pid
  local default_if primary_if daemon_loaded=0

  [ -x "$BIN" ] || { echo "[FAIL] sing-box binary not executable: $BIN" >&2; exit 1; }
  [ -f "$CONF" ] || { echo "[FAIL] TUN config not found: $CONF" >&2; exit 1; }
  if ! /usr/bin/python3 "$SCRIPTS_DIR/render-config.py" --check-only "$CONF" >/dev/null; then
    echo "[FAIL] TUN config failed coexistence invariant check: $CONF" >&2
    exit 1
  fi
  "$BIN" check -c "$CONF"

  local freshness
  freshness="$(runtime_freshness || true)"
  if [ "$freshness" = "stale" ] || [ "$freshness" = "error" ]; then
    echo "[FAIL] 当前网络与已渲染的 profile 不一致（runtime state freshness=${freshness:-unknown}）。" >&2
    echo "[HINT] 先运行 ./scripts/apply-profile.sh auto，再安装/重载 TUN。" >&2
    exit 1
  fi

  uplink_if="$(config_uplink_interface "$CONF")" || {
    echo "[FAIL] cannot read uplink interface from $CONF" >&2
    exit 1
  }
  interface_exists "$uplink_if" || {
    echo "[FAIL] configured uplink interface does not exist: $uplink_if" >&2
    exit 1
  }

  core_addr="$(config_core_endpoint "$CONF")" || {
    echo "[FAIL] cannot read existing-core endpoint from $CONF" >&2
    exit 1
  }
  read -r CORE_HOST CORE_PORT <<< "$core_addr"
  core_listening "$CORE_HOST" "$CORE_PORT" || {
    echo "[FAIL] upstream core ${CORE_HOST}:${CORE_PORT} is not listening; service not installed." >&2
    exit 1
  }

  if launchctl print "system/$LABEL" >/dev/null 2>&1; then
    daemon_loaded=1
  fi
  existing_tun="$(find_tun_if "$TUN_IP" || true)"
  if [ -n "$existing_tun" ] && [ "$daemon_loaded" -eq 0 ]; then
    echo "[FAIL] interface $existing_tun already holds $TUN_IP; stop trial/other TUN first." >&2
    exit 1
  fi
  if [ "$daemon_loaded" -eq 0 ] && [ -f "$TRIAL_PID_FILE" ]; then
    trial_pid="$(cat "$TRIAL_PID_FILE" 2>/dev/null || true)"
    if [ -n "$trial_pid" ] && pid_matches_tun "$trial_pid" "$BIN" "$CONF" && kill -0 "$trial_pid" 2>/dev/null; then
      echo "[FAIL] trial TUN is running (pid=$trial_pid); run sudo $SCRIPTS_DIR/trial-tun.sh stop first." >&2
      exit 1
    fi
  fi

  default_if="$(route_if default || true)"
  primary_if="$(primary_iface || true)"
  [[ "$default_if" =~ ^en[0-9]+$ ]] || {
    echo "[FAIL] default route is not on a physical en* interface (${default_if:-none})." >&2
    exit 1
  }
  [ "$primary_if" = "$default_if" ] || {
    echo "[FAIL] PrimaryInterface (${primary_if:-none}) does not match default route ($default_if)." >&2
    exit 1
  }
  BASELINE_DEFAULT_IF="$default_if"
  BASELINE_PRIMARY_IF="$primary_if"

  check_tailscale_exit_safe || exit 1
}

cmd_install() {
  local started=0 tun_if="" cur_def cur_pri

  [ "$(id -u)" -eq 0 ] || { echo "[FAIL] root required: sudo $0 install" >&2; exit 1; }
  preflight_install
  /usr/bin/install -d -m 755 -o root -g wheel "$DST_DIR"
  /usr/bin/install -m 600 -o root -g wheel "$CONF" "$DST_DIR/config.json"
  cat > "$PLIST" <<PLIST_EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>$LABEL</string>
	<key>ProgramArguments</key>
	<array>
		<string>$BIN</string>
		<string>run</string>
		<string>-c</string>
		<string>$DST_DIR/config.json</string>
	</array>
	<key>RunAtLoad</key>
	<true/>
	<key>KeepAlive</key>
	<true/>
	<key>ThrottleInterval</key>
	<integer>10</integer>
	<key>StandardOutPath</key>
	<string>$DST_DIR/sing-box.log</string>
	<key>StandardErrorPath</key>
	<string>$DST_DIR/sing-box.log</string>
	<key>EnvironmentVariables</key>
	<dict>
		<key>PATH</key>
		<string>/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
	</dict>
</dict>
</plist>
PLIST_EOF
  chmod 644 "$PLIST"
  chown root:wheel "$PLIST"
  bootout || rollback_install "existing LaunchDaemon could not be unloaded"
  launchctl bootstrap system "$PLIST" || rollback_install "launchctl bootstrap failed"
  launchctl kickstart -k "system/$LABEL" || rollback_install "launchctl kickstart failed"

  for _ in $(seq 1 40); do
    if launchctl print "system/$LABEL" 2>/dev/null | grep -q 'state = running'; then
      tun_if="$(find_tun_if "$TUN_IP" || true)"
      if [ -n "$tun_if" ]; then
        started=1
        break
      fi
    fi
    sleep 0.2
  done
  [ "$started" -eq 1 ] || rollback_install "LaunchDaemon did not keep running with TUN interface $TUN_IP"

  cur_def="$(route_if default || true)"
  cur_pri="$(primary_iface || true)"
  [ "$cur_def" = "$BASELINE_DEFAULT_IF" ] && [ "$cur_pri" = "$BASELINE_PRIMARY_IF" ] ||
    rollback_install "default route or PrimaryInterface changed (default=${cur_def:-none}, primary=${cur_pri:-none})"

  if [ "$WATCH_ENABLED" != "0" ]; then
    install_watch_plist || rollback_install "network watcher plist could not be written"
    bootout_watch || rollback_install "existing network watcher could not be unloaded"
    launchctl bootstrap system "$WATCH_PLIST" || rollback_install "network watcher bootstrap failed"
    echo "[OK] network watcher $WATCH_LABEL watches every ${WATCH_INTERVAL}s and reapplies profile changes"
  fi

  echo "[OK] installed and started LaunchDaemon $LABEL"
  echo "[OK] TUN interface $tun_if is active; run ./scripts/verify-tun.sh for full coexistence checks"
}

cmd_reapply() {
  local backup="$DST_DIR/config.json.reapply-backup"
  local had_previous=0 started=0 tun_if="" cur_def cur_pri

  [ "$(id -u)" -eq 0 ] || { echo "[FAIL] root required: sudo $0 reapply" >&2; exit 1; }
  launchctl print "system/$LABEL" >/dev/null 2>&1 || {
    echo "[FAIL] LaunchDaemon $LABEL is not loaded; run install first." >&2
    exit 1
  }
  preflight_install
  /usr/bin/install -d -m 755 -o root -g wheel "$DST_DIR"
  if [ -f "$DST_DIR/config.json" ]; then
    cp -p "$DST_DIR/config.json" "$backup" || { echo "[FAIL] cannot back up current config" >&2; exit 1; }
    had_previous=1
  fi
  /usr/bin/install -m 600 -o root -g wheel "$CONF" "$DST_DIR/config.json" || {
    echo "[FAIL] cannot install new config into $DST_DIR" >&2
    exit 1
  }

  rollback_reapply() {
    echo "[ROLLBACK] reapply failed: $1" >&2
    if [ "$had_previous" -eq 1 ] && [ -f "$backup" ]; then
      cp -p "$backup" "$DST_DIR/config.json"
      launchctl kickstart -k "system/$LABEL" >/dev/null 2>&1 || true
    fi
    exit 1
  }

  launchctl kickstart -k "system/$LABEL" || rollback_reapply "launchctl kickstart failed"
  for _ in $(seq 1 40); do
    if launchctl print "system/$LABEL" 2>/dev/null | grep -q 'state = running'; then
      tun_if="$(find_tun_if "$TUN_IP" || true)"
      if [ -n "$tun_if" ]; then
        started=1
        break
      fi
    fi
    sleep 0.2
  done
  [ "$started" -eq 1 ] || rollback_reapply "LaunchDaemon did not keep running with TUN interface $TUN_IP"

  cur_def="$(route_if default || true)"
  cur_pri="$(primary_iface || true)"
  [ "$cur_def" = "$BASELINE_DEFAULT_IF" ] && [ "$cur_pri" = "$BASELINE_PRIMARY_IF" ] ||
    rollback_reapply "default route or PrimaryInterface changed (default=${cur_def:-none}, primary=${cur_pri:-none})"

  rm -f "$backup"
  echo "[OK] reapplied $CONF -> $DST_DIR/config.json ($LABEL, iface=$tun_if, profile=${COEXIST_ACTIVE_PROFILE:-base})"
}

case "${1:-status}" in
  install)
    cmd_install
    ;;
  reapply)
    cmd_reapply
    ;;
  uninstall)
    [ "$(id -u)" -eq 0 ] || { echo "[FAIL] root required: sudo $0 uninstall" >&2; exit 1; }
    bootout || { echo "[FAIL] could not unload $LABEL" >&2; exit 1; }
    bootout_watch || echo "[WARN] could not unload $WATCH_LABEL" >&2
    rm -f "$PLIST" "$WATCH_PLIST"
    echo "[OK] stopped and removed $LABEL and $WATCH_LABEL (config & logs kept in $DST_DIR)"
    ;;
  status)
    if launchctl print "system/$LABEL" >/dev/null 2>&1; then
      launchctl print "system/$LABEL" | /usr/bin/awk '/state =|pid =|last exit code =/'
    else
      echo "$LABEL is not loaded"
    fi
    if launchctl print "system/$WATCH_LABEL" >/dev/null 2>&1; then
      echo "$WATCH_LABEL:"
      launchctl print "system/$WATCH_LABEL" | /usr/bin/awk '/state =|pid =|last exit code =/'
    else
      echo "$WATCH_LABEL is not loaded"
    fi
    ;;
  *)
    echo "Usage: sudo $0 install | reapply | uninstall | status" >&2
    exit 2
    ;;
esac
