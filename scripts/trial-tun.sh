#!/bin/bash
# Non-persistent temporary sing-box TUN launcher with fail-closed coexistence rollback.
# Does NOT install a LaunchDaemon or auto-start on boot.
# Usage:
#   sudo ./scripts/trial-tun.sh start
#   sudo ./scripts/trial-tun.sh stop
#   ./scripts/trial-tun.sh status
set -euo pipefail

# shellcheck source=common.sh
source "$(cd -- "$(dirname -- "$0")" && pwd -P)/common.sh"
load_coexist_env

BIN="$(resolve_repo_path "${SINGBOX_BIN:-/opt/homebrew/bin/sing-box}")"
CONF="$(resolve_repo_path "${TUN_CONFIG:-./configs/tun.json}")"
CORE_HOST="${CORE_HOST:-127.0.0.1}"
CORE_PORT="${CORE_PORT:-7890}"
TUN_IP="${TUN_IPV4:-172.31.255.1/30}"
TUN_IP="${TUN_IP%%/*}"
STATE_DIR="/var/run/singbox-tun-trial"
PID_FILE="$STATE_DIR/singbox-tun.pid"
LOG_FILE="$STATE_DIR/singbox-tun.log"
RUN_USER="${SUDO_USER:-$(/usr/bin/stat -f '%Su' "$REPO_ROOT")}"

run_as_user() {
  if [ "$(id -u)" -eq 0 ] && [ -n "$RUN_USER" ] && [ "$RUN_USER" != "root" ]; then
    /usr/bin/sudo -u "$RUN_USER" -- "$@"
  else
    "$@"
  fi
}

stop_proc() {
  local pid=""
  if [ -f "$PID_FILE" ]; then
    pid="$(cat "$PID_FILE" 2>/dev/null || true)"
  fi
  if [ -z "$pid" ]; then
    pid="$(/usr/bin/pgrep -f "$BIN run -c $CONF" | head -n 1 || true)"
  fi
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
    kill -TERM "$pid" 2>/dev/null || true
    for _ in $(seq 1 30); do
      kill -0 "$pid" 2>/dev/null || break
      sleep 0.2
    done
    if kill -0 "$pid" 2>/dev/null; then
      kill -KILL "$pid" 2>/dev/null || true
      sleep 0.3
    fi
  fi
  rm -f "$PID_FILE"
}

cmd_start() {
  [ "$(id -u)" -eq 0 ] || { echo "[FAIL] root required: sudo $0 start" >&2; exit 1; }
  [ -x "$BIN" ] || { echo "[FAIL] sing-box binary not executable: $BIN" >&2; exit 1; }
  [ -f "$CONF" ] || { echo "[FAIL] TUN config not found: $CONF (run scripts/render-config.py first)" >&2; exit 1; }
  "$BIN" check -c "$CONF"

  local existing_tun
  existing_tun="$(find_tun_if "$TUN_IP" || true)"
  if [ -n "$existing_tun" ]; then
    echo "[FAIL] TUN interface ($existing_tun) already holds $TUN_IP; stop it first." >&2
    exit 1
  fi
  if [ -f "$PID_FILE" ]; then
    local old_pid
    old_pid="$(cat "$PID_FILE" 2>/dev/null || true)"
    if [ -n "$old_pid" ] && kill -0 "$old_pid" 2>/dev/null; then
      echo "[FAIL] trial TUN already running (pid=$old_pid)." >&2
      exit 1
    fi
    rm -f "$PID_FILE"
  fi
  if ! /usr/bin/nc -z -G 2 "$CORE_HOST" "$CORE_PORT" >/dev/null 2>&1; then
    echo "[FAIL] upstream core ${CORE_HOST}:${CORE_PORT} is not listening; TUN not started." >&2
    exit 1
  fi

  local default_if atrust_if dns_ips tailscale_if ts_json ts_bin
  default_if="$(route_if default || true)"
  [[ "$default_if" =~ ^en[0-9]+$ ]] || {
    echo "[FAIL] default route is not on a physical en* interface (${default_if:-none}); TUN not started." >&2
    exit 1
  }
  atrust_if="$(detect_atrust_if || true)"
  dns_ips="$(detect_system_dns_ips || true)"
  tailscale_if="$(find_tailscale_if || true)"
  ts_bin="$(command -v tailscale || true)"
  ts_json=""
  if [ -n "$ts_bin" ]; then
    ts_json="$(run_as_user "$ts_bin" status --json 2>/dev/null || true)"
  fi
  if [ -n "$ts_json" ] && tailscale_exit_active "$ts_json"; then
    echo "[FAIL] Tailscale exit node is active; an exit node and a global sing-box TUN cannot share the default route." >&2
    echo "[HINT] Turn off the exit node in Tailscale first. Tailnet-only access does not need an exit node." >&2
    exit 1
  fi

  local zt_targets=() zt_base_ifs=() ip iface
  for ip in ${ZEROTIER_PROBE_IPS:-}; do
    iface="$(route_if "$ip" || true)"
    if [[ "$iface" =~ ^feth[0-9]+$ ]]; then
      zt_targets+=("$ip")
      zt_base_ifs+=("$iface")
    fi
  done

  /usr/bin/install -d -m 755 -o root -g wheel "$STATE_DIR"
  : > "$LOG_FILE"
  chmod 644 "$LOG_FILE"

  # Use Python start_new_session instead of nohup so it also works under
  # macOS AuthorizationExecuteWithPrivileges (osascript administrator dialog).
  local tun_pid
  tun_pid="$(/usr/bin/python3 - "$BIN" "$CONF" "$LOG_FILE" <<'PY'
import subprocess, sys
bin_path, conf_path, log_path = sys.argv[1], sys.argv[2], sys.argv[3]
with open(log_path, "ab", buffering=0) as log:
    p = subprocess.Popen(
        [bin_path, "run", "-c", conf_path],
        stdin=subprocess.DEVNULL,
        stdout=log,
        stderr=subprocess.STDOUT,
        start_new_session=True,
        close_fds=True,
    )
print(p.pid)
PY
)"
  printf '%s\n' "$tun_pid" > "$PID_FILE"
  chmod 644 "$PID_FILE"

  rollback_and_fail() {
    local reason="$1"
    echo "[ROLLBACK] coexistence gate failed: $reason" >&2
    stop_proc
    sleep 0.5
    echo "[ROLLBACK] TUN stopped; 1.1.1.1 -> $(route_if 1.1.1.1 || echo none), 198.18.0.2 -> $(route_if 198.18.0.2 || echo none)" >&2
    if [ -s "$LOG_FILE" ]; then
      echo "--- TUN log tail ---" >&2
      tail -n 15 "$LOG_FILE" >&2
    fi
    exit 1
  }

  local tun_if=""
  for _ in $(seq 1 40); do
    kill -0 "$tun_pid" 2>/dev/null || rollback_and_fail "sing-box exited prematurely"
    tun_if="$(find_tun_if "$TUN_IP" || true)"
    [ -n "$tun_if" ] && break
    sleep 0.2
  done
  [ -n "$tun_if" ] || rollback_and_fail "TUN interface ($TUN_IP) did not appear within 8s"

  # Allow route installation and gVisor stack warm-up.
  sleep 0.8

  # 1. Default route and macOS PrimaryInterface stay on physical NIC.
  local cur_def cur_pri
  cur_def="$(route_if default || true)"
  cur_pri="$(primary_iface || true)"
  [ "$cur_def" = "$default_if" ] || rollback_and_fail "default route changed to ${cur_def:-none} (expected $default_if)"
  [ "$cur_pri" = "$default_if" ] || rollback_and_fail "PrimaryInterface changed to ${cur_pri:-none} (expected $default_if)"

  # 2. aTrust route and optional split-DNS gates (when aTrust was online at baseline).
  local dns_summary="skip"
  if [[ "$atrust_if" =~ ^utun[0-9]+$ ]]; then
    [ "$tun_if" != "$atrust_if" ] || rollback_and_fail "TUN interface collided with aTrust ($tun_if)"
    local target got
    for target in 2.0.0.1 198.18.0.2 ${ATRUST_PROBE_IPS:-}; do
      got="$(route_if "$target" || true)"
      [ "$got" = "$atrust_if" ] || rollback_and_fail "aTrust target $target moved to ${got:-none} (expected $atrust_if)"
    done

    if [ -n "${ATRUST_DNS_SERVER:-}" ] && [ -n "${ATRUST_DNS_DOMAIN:-}" ] && [ -n "${ATRUST_DNS_EXPECTED_IP:-}" ]; then
      local first_sys_dns dns_direct dns_pf dns_sys
      first_sys_dns="$(/usr/sbin/scutil --dns | first_unscoped_ipv4_dns || true)"
      [ -n "$first_sys_dns" ] || rollback_and_fail "无法找到系统 IPv4 DNS，不能验证 aTrust 分流"
      dns_direct="$(run_as_user /usr/bin/dig +short +time=2 +tries=1 "@$ATRUST_DNS_SERVER" "$ATRUST_DNS_DOMAIN" A | head -n 1 || true)"
      dns_sys="$(run_as_user /usr/bin/dscacheutil -q host -a name "$ATRUST_DNS_DOMAIN" | /usr/bin/awk '$1=="ip_address:"{print $2; exit}' || true)"
      [ "$dns_direct" = "$ATRUST_DNS_EXPECTED_IP" ] || rollback_and_fail "aTrust DNS @$ATRUST_DNS_SERVER returned ${dns_direct:-empty} (expected $ATRUST_DNS_EXPECTED_IP)"
      [ "$dns_sys" = "$ATRUST_DNS_EXPECTED_IP" ] || rollback_and_fail "system resolver for $ATRUST_DNS_DOMAIN returned ${dns_sys:-empty} (expected $ATRUST_DNS_EXPECTED_IP)"
      dns_pf="$(run_as_user /usr/bin/dig +noall +answer +time=2 +tries=1 "@$first_sys_dns" "$ATRUST_DNS_DOMAIN" A | /usr/bin/awk '$4=="A" && !found { print $5; found=1 }' || true)"
      [ "$dns_pf" = "$ATRUST_DNS_EXPECTED_IP" ] || rollback_and_fail "aTrust DNS 探针 @$first_sys_dns 返回 ${dns_pf:-空}（期望 ${ATRUST_DNS_EXPECTED_IP}）"
      dns_summary="${dns_direct}/${dns_pf}"
    fi
  fi

  # 3. System DNS servers must NOT be captured by TUN.
  local ns got_ns expected_ns_if
  for ns in $dns_ips; do
    got_ns="$(route_if "$ns" || true)"
    expected_ns_if="$default_if"
    if [ "$ns" = 100.100.100.100 ] && [ -n "$tailscale_if" ]; then
      expected_ns_if="$tailscale_if"
    fi
    [ "$got_ns" = "$expected_ns_if" ] || rollback_and_fail "系统 DNS $ns 路由为 ${got_ns:-无}（期望 ${expected_ns_if}）"
  done

  # 4. ZeroTier routes stay on their baseline feth* interfaces.
  local idx
  for idx in "${!zt_targets[@]}"; do
    got="$(route_if "${zt_targets[$idx]}" || true)"
    [ "$got" = "${zt_base_ifs[$idx]}" ] || rollback_and_fail "ZeroTier target ${zt_targets[$idx]} moved to ${got:-none} (expected ${zt_base_ifs[$idx]})"
  done

  # 5. Tailscale tailnet / MagicDNS routes must stay on the Tailscale utun.
  local ts_target ts_got ts_peer=""
  if [ -n "$tailscale_if" ]; then
    [ "$tun_if" != "$tailscale_if" ] || rollback_and_fail "TUN interface collided with Tailscale ($tun_if)"
    for ts_target in 100.100.100.100 ${TAILSCALE_PROBE_IPS:-}; do
      ts_got="$(route_if "$ts_target" || true)"
      [ "$ts_got" = "$tailscale_if" ] || rollback_and_fail "Tailscale target $ts_target moved to ${ts_got:-none} (expected $tailscale_if)"
    done
    ts_peer="$(printf '%s' "$ts_json" | /usr/bin/python3 -c 'import json,sys
try:
    data=json.load(sys.stdin)
except Exception:
    data={}
for peer in (data.get("Peer") or {}).values():
    ips=peer.get("TailscaleIPs") or []
    if peer.get("Online") and ips:
        print(ips[0]); break' 2>/dev/null || true)"
    if [ -n "$ts_peer" ]; then
      ts_got="$(route_if "$ts_peer" || true)"
      [ "$ts_got" = "$tailscale_if" ] || rollback_and_fail "Tailscale online peer $ts_peer moved to ${ts_got:-none} (expected $tailscale_if)"
    fi
  fi

  # 6. Non-CN public traffic enters TUN and succeeds without proxy env vars.
  local pub_if cf_code
  pub_if="$(route_if 1.1.1.1 || true)"
  [ "$pub_if" = "$tun_if" ] || rollback_and_fail "public IP 1.1.1.1 routed to ${pub_if:-none} (expected $tun_if)"
  cf_code="$(run_as_user /usr/bin/curl -q --noproxy '*' -4 --connect-timeout 5 --max-time 12 -sS -o /dev/null -w '%{http_code}' https://1.1.1.1/cdn-cgi/trace || echo 000)"
  [ "$cf_code" = "200" ] || rollback_and_fail "direct-to-TUN probe https://1.1.1.1/cdn-cgi/trace returned HTTP $cf_code (expected 200)"

  # 7. Optional domestic direct bypass and corporate HTTPS direct probes.
  local cn_code="skip"
  if [ "${SKIP_CN_CHECK:-0}" != "1" ]; then
    cn_code="$(run_as_user /usr/bin/curl -q --noproxy '*' -4 --connect-timeout 5 --max-time 10 -sS -o /dev/null -w '%{http_code}' https://www.baidu.com/ || echo 000)"
    [[ "$cn_code" == 2* || "$cn_code" == 3* ]] || rollback_and_fail "direct CN probe returned HTTP $cn_code"
  fi
  local url code
  for url in ${CORP_HTTP_URLS:-}; do
    code="$(run_as_user /usr/bin/curl -q --noproxy '*' -4 --connect-timeout 5 --max-time 10 -sS -o /dev/null -w '%{http_code}' "$url" || echo 000)"
    [[ "$code" == 2* || "$code" == 3* ]] || rollback_and_fail "corporate URL $url returned HTTP $code"
  done

  printf '[OK] sing-box TUN trial started (pid=%s, iface=%s)\n' "$tun_pid" "$tun_if"
  printf '[ROUTES] default=%s primary=%s 1.1.1.1=%s aTrust=%s dns_if=%s zerotier=%d\n' \
    "$cur_def" "$cur_pri" "$pub_if" "${atrust_if:-offline}" "$default_if" "${#zt_targets[@]}"
  printf '[TAILSCALE] iface=%s peer=%s exit=%s\n' \
    "${tailscale_if:-offline}" "${ts_peer:-none}" "$([ -n "$ts_json" ] && echo checked || echo absent)"
  printf '[PROBES] 1.1.1.1(TUN)=%s cn_direct=%s atrust_dns=%s\n' \
    "$cf_code" "$cn_code" "$dns_summary"
}

cmd_stop() {
  [ "$(id -u)" -eq 0 ] || { echo "[FAIL] root required: sudo $0 stop" >&2; exit 1; }
  stop_proc
  sleep 0.5
  local left_tun
  left_tun="$(find_tun_if "$TUN_IP" || true)"
  if [ -n "$left_tun" ]; then
    echo "[WARN] interface $left_tun still holds $TUN_IP" >&2
    exit 1
  fi
  printf '[STOPPED] TUN stopped; default=%s 1.1.1.1=%s 198.18.0.2=%s\n' \
    "$(route_if default || echo none)" \
    "$(route_if 1.1.1.1 || echo none)" \
    "$(route_if 198.18.0.2 || echo none)"
}

cmd_status() {
  local pid="" alive="no" tun_if
  [ -f "$PID_FILE" ] && pid="$(cat "$PID_FILE" 2>/dev/null || true)"
  if [ -n "$pid" ] && ps -p "$pid" >/dev/null 2>&1; then
    alive="yes"
  fi
  tun_if="$(find_tun_if "$TUN_IP" || true)"
  printf 'pid=%s alive=%s tun_if=%s tailscale=%s default=%s primary=%s 1.1.1.1=%s aTrust=%s\n' \
    "${pid:-none}" \
    "$alive" \
    "${tun_if:-none}" \
    "$(find_tailscale_if || echo none)" \
    "$(route_if default || echo none)" \
    "$(primary_iface || echo none)" \
    "$(route_if 1.1.1.1 || echo none)" \
    "$(detect_atrust_if || echo offline)"
  if [ -r "$LOG_FILE" ]; then
    tail -n 10 "$LOG_FILE"
  fi
}

cmd_restart() {
  [ "$(id -u)" -eq 0 ] || { echo "[FAIL] root required: sudo $0 restart" >&2; exit 1; }
  local ts_bin ts_json
  ts_bin="$(command -v tailscale || true)"
  if [ -n "$ts_bin" ]; then
    ts_json="$(run_as_user "$ts_bin" status --json 2>/dev/null || true)"
    if [ -n "$ts_json" ] && tailscale_exit_active "$ts_json"; then
      echo "[FAIL] Tailscale exit node is active; existing TUN was not stopped." >&2
      exit 1
    fi
  fi
  cmd_stop
  cmd_start
}

case "${1:-status}" in
  start) cmd_start ;;
  stop) cmd_stop ;;
  status) cmd_status ;;
  restart) cmd_restart ;;
  *) echo "Usage: $0 start | stop | restart | status" >&2; exit 2 ;;
esac
