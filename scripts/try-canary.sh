#!/bin/bash
# Bounded 25-second single-/32 canary test before enabling full TUN.
# Captures ONLY one public IPv4 /32 (e.g. www.gstatic.com) while verifying that
# the default route and an active aTrust route/intranet endpoint remain untouched.
#
# Usage:
#   ./scripts/try-canary.sh https://your-intranet-endpoint.corp.example.com
set -euo pipefail

# shellcheck source=common.sh
source "$(cd -- "$(dirname -- "$0")" && pwd -P)/common.sh"
load_coexist_env

fail() { printf '[FAIL] %s\n' "$*" >&2; exit 1; }

[[ $EUID != 0 && $# == 1 && $1 == https://* ]] || fail "Run as normal user: bash $0 https://your-intranet-endpoint"

BIN="$(resolve_repo_path "${SINGBOX_BIN:-/opt/homebrew/bin/sing-box}")"
if [ -n "${CANARY_CONFIG:-}" ]; then
  CANARY_CONF="$(resolve_repo_path "$CANARY_CONFIG")"
else
  CANARY_CONF="$REPO_ROOT/configs/canary.json"
  [ -f "$CANARY_CONF" ] || CANARY_CONF="$REPO_ROOT/configs/canary.example.json"
fi
HOST="${CANARY_HOST:-www.gstatic.com}"
TUN_IP="${TUN_IPV4:-172.31.255.1/30}"
TUN_IP="${TUN_IP%%/*}"
if [ -f "$CANARY_CONF" ]; then
  config_tun_ip="$(config_tun_ipv4 "$CANARY_CONF" || true)"
  [ -n "$config_tun_ip" ] && TUN_IP="$config_tun_ip"
fi

command -v jq >/dev/null 2>&1 || fail "jq is required"
[ -x "$BIN" ] || fail "sing-box binary not executable: $BIN"
[ -f "$CANARY_CONF" ] || fail "canary config not found: $CANARY_CONF"

core_addr="$(config_core_endpoint "$CANARY_CONF")" || fail "cannot read existing-core endpoint from $CANARY_CONF"
read -r CORE_HOST CORE_PORT <<< "$core_addr"

ip=$(jq -er '
  .inbounds | select(length == 1) | .[0] |
  select(.type == "tun" and .auto_route == true and .dns_mode == "disabled"
    and (.address | type == "array" and length == 1)
    and (.address[0] | test("^[0-9]+(\\.[0-9]+){3}/[0-9]+$"))
    and (.route_address_set // []) == []) |
  .route_address | select(length == 1) | .[0] |
  select(test("^[0-9]+(\\.[0-9]+){3}/32$")) | split("/")[0]
' "$CANARY_CONF") || fail "config is not a single-IPv4 /32 canary; aborting."

"$BIN" check -c "$CANARY_CONF"
existing_tun="$(find_tun_if "$TUN_IP" || true)"
[ -z "$existing_tun" ] || fail "TUN interface $existing_tun already holds $TUN_IP; stop it before canary."
uplink_if="$(config_uplink_interface "$CANARY_CONF" || true)"
if [ -n "$uplink_if" ]; then
  interface_exists "$uplink_if" || fail "configured uplink interface does not exist: $uplink_if"
fi

company_probe() {
  local reply code peer iface
  reply=$(/usr/bin/curl -q --proto '=https' --noproxy '*' -4 --connect-timeout 3 --max-time 6 \
    -sS -o /dev/null -w '%{http_code} %{remote_ip}' -- "$1") || return 1
  read -r code peer <<< "$reply"
  [[ $code == 2[0-9][0-9] || $code == 3[0-9][0-9] ]] || return 1
  iface=$(route_if "$peer") || return 1
  [[ $iface =~ ^utun[0-9]+$ ]] || return 1
  printf '%s %s %s\n' "$code" "$peer" "$iface"
}

public_probe() {
  local code
  code=$(/usr/bin/curl -q "$@" -4 --connect-timeout 3 --max-time 6 \
    --resolve "$HOST:443:$ip" -sS -o /dev/null -w '%{http_code}' "https://$HOST/generate_204") || return 1
  [[ $code == 204 ]]
}

atrust_if="$(detect_atrust_if || true)"
[[ "$atrust_if" =~ ^utun[0-9]+$ ]] || fail "no active aTrust utun route found; connect aTrust first."

before=$(company_probe "$1") || fail "intranet URL did not return 2xx/3xx via utun; aborting."
read -r company_code company_ip company_if <<< "$before"
[[ "$company_if" == "$atrust_if" ]] || fail "intranet URL routed via $company_if, not aTrust $atrust_if."

physical="$(route_if default || true)"
[[ "$physical" =~ ^en[0-9]+$ ]] || fail "default route is not on a physical en* interface ($physical)."

check_routes_before() {
  local routes
  [[ $(route_if default) == "$physical" && $(route_if "$ip") == "$physical" && $(route_if "$TUN_IP") == "$physical" && $(route_if "$company_ip") == "$company_if" ]] || fail "baseline routes mismatch; aborting."
  routes=$(/usr/sbin/netstat -rn -f inet) || fail "cannot read IPv4 routing table."
  if /usr/bin/awk -v ip="$ip" -v tip="$TUN_IP" '$1==ip || $1==ip "/32" || $1==tip || $1==tip "/32" {found=1} END {exit !found}' <<< "$routes"; then
    fail "conflicting route already exists for $ip or $TUN_IP."
  fi
}

check_routes_before
public_probe --noproxy '' --proxy "socks5://${CORE_HOST}:${CORE_PORT}" || fail "upstream core ${CORE_HOST}:${CORE_PORT} failed baseline check."
printf '[BASELINE] intranet HTTP %s via %s; upstream core OK; canary %s routes via %s.\n' "$company_code" "$company_if" "$ip" "$physical"

/usr/bin/sudo -v || fail "sudo authorization failed."
check_routes_before

verify_during() {
  local iface i
  for ((i=0; i<35; i++)); do
    iface="$(route_if "$ip" || true)"
    if [[ $iface =~ ^utun[0-9]+$ && $iface != "$company_if" ]] && [ "$(find_tun_if "$TUN_IP" || true)" = "$iface" ]; then
      [[ $(route_if default) == "$physical" ]] || fail "canary altered default route."
      public_probe --noproxy '*' || fail "canary IP via TUN did not return HTTP 204."
      [[ $(company_probe "$1") == "$before" && $(route_if 198.18.0.2) == "$atrust_if" ]] || fail "intranet endpoint or aTrust route drifted during canary."
      printf '[CANARY] public HTTP 204 via %s; intranet HTTP %s remains on %s.\n' "$iface" "$company_code" "$company_if"
      return 0
    fi
    sleep 0.2
  done
  fail "canary target $ip did not switch to new TUN interface."
}

verify_during "$1" &
verifier=$!
status=0
/usr/bin/sudo -n -- /usr/bin/timeout -s TERM -k 4s 25s "$BIN" run -c "$CANARY_CONF" || status=$?
verified=0
wait "$verifier" || verified=$?

[[ $(route_if "$ip") == "$physical" && $(route_if default) == "$physical" && $(route_if "$company_ip") == "$company_if" ]] || fail "post-stop routes did not match baseline."
printf '[RESTORED] canary %s returned to %s; default and aTrust routes intact.\n' "$ip" "$physical"
[[ $status == 124 && $verified == 0 ]] || fail "timeout status=$status verify status=$verified"
