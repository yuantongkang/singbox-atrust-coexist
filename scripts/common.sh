#!/bin/bash
# Shared helpers for singbox-atrust-coexist shell scripts (macOS).
# Sourced by trial-tun.sh, verify-tun.sh, try-canary.sh, install-tun.sh.

SCRIPTS_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
REPO_ROOT="$(cd -- "$SCRIPTS_DIR/.." && pwd -P)"

load_coexist_env() {
  local env_file="${COEXIST_ENV:-$REPO_ROOT/coexist.env}"
  [ -f "$env_file" ] || return 0

  local line key val
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line#"${line%%[![:space:]]*}"}"
    [ -z "$line" ] && continue
    [[ "$line" == \#* ]] && continue
    [[ "$line" == *=* ]] || continue
    key="${line%%=*}"
    val="${line#*=}"
    key="${key%"${key##*[![:space:]]}"}"
    [[ "$key" =~ ^[A-Z][A-Z0-9_]*$ ]] || continue

    # Parse simple KEY=VALUE assignments without eval, including inline comments.
    val="${val#"${val%%[![:space:]]*}"}"
    if [[ "$val" == \"* ]]; then
      val="${val:1}"
      val="${val%%\"*}"
    elif [[ "$val" == \'* ]]; then
      val="${val:1}"
      val="${val%%\'*}"
    else
      val="${val%%[[:space:]]#*}"
      val="${val%"${val##*[![:space:]]}"}"
    fi

    # Caller-supplied environment variables override coexist.env.
    if [ -z "${!key+x}" ]; then
      printf -v "$key" '%s' "$val"
    fi
  done < "$env_file"
}

resolve_repo_path() {
  local p="$1"
  case "$p" in
    /*) printf '%s\n' "$p" ;;
    "~"/*) printf '%s/%s\n' "$HOME" "${p#~/}" ;;
    *) printf '%s/%s\n' "$REPO_ROOT" "${p#./}" ;;
  esac
}

interface_exists() {
  [ -n "${1:-}" ] && /sbin/ifconfig "$1" >/dev/null 2>&1
}

core_listening() {
  local host="${1:-127.0.0.1}"
  local port="${2:-7890}"
  /usr/bin/nc -z -G 2 "$host" "$port" >/dev/null 2>&1
}

config_core_endpoint() {
  local conf="${1:-}"
  [ -f "$conf" ] || return 1
  /usr/bin/python3 - "$conf" <<'PY'
import json
import sys

try:
    with open(sys.argv[1], encoding="utf-8") as handle:
        data = json.load(handle)
    for outbound in data.get("outbounds", []):
        if outbound.get("tag") == "existing-core":
            print(outbound["server"], int(outbound["server_port"]))
            raise SystemExit(0)
except Exception:
    pass
raise SystemExit(1)
PY
}

config_uplink_interface() {
  local conf="${1:-}"
  [ -f "$conf" ] || return 1
  /usr/bin/python3 - "$conf" <<'PY'
import json
import sys

try:
    with open(sys.argv[1], encoding="utf-8") as handle:
        data = json.load(handle)
    for outbound in data.get("outbounds", []):
        if outbound.get("tag") == "uplink":
            print(outbound["bind_interface"])
            raise SystemExit(0)
except Exception:
    pass
raise SystemExit(1)
PY
}

config_tun_ipv4() {
  local conf="${1:-}"
  [ -f "$conf" ] || return 1
  /usr/bin/python3 - "$conf" <<'PY'
import ipaddress
import json
import sys

try:
    with open(sys.argv[1], encoding="utf-8") as handle:
        data = json.load(handle)
    for inbound in data.get("inbounds", []):
        if inbound.get("type") != "tun":
            continue
        for address in inbound.get("address", []):
            parsed = ipaddress.ip_interface(address)
            if isinstance(parsed, ipaddress.IPv4Interface):
                print(parsed.ip)
                raise SystemExit(0)
except Exception:
    pass
raise SystemExit(1)
PY
}

route_if() {
  /sbin/route -n get "$1" 2>/dev/null | /usr/bin/awk '$1=="interface:" {print $2; found=1} END {exit !found}'
}

primary_iface() {
  /usr/sbin/scutil <<< 'show State:/Network/Global/IPv4' 2>/dev/null | /usr/bin/awk '$1=="PrimaryInterface" {print $3; exit}'
}

find_tun_if() {
  local tun_ip="${1:-172.31.255.1}"
  tun_ip="${tun_ip%%/*}"
  /sbin/ifconfig 2>/dev/null | /usr/bin/awk -v ip="$tun_ip" '
    /^utun[0-9]+:/ { i=$1; sub(":", "", i) }
    $1=="inet" && $2==ip { print i; exit }
  '
}

detect_system_dns_ips() {
  if [ -n "${SYSTEM_DNS_IPS:-}" ]; then
    printf '%s\n' "$SYSTEM_DNS_IPS"
    return 0
  fi
  /usr/sbin/scutil --dns 2>/dev/null | /usr/bin/awk '
    /nameserver\[[0-9]+\] : [0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/ {
      ip = $3
      if (ip !~ /^(10\.|127\.|169\.254\.|172\.(1[6-9]|2[0-9]|3[01])\.|192\.168\.)/) {
        if (!seen[ip]++) out = (out ? out " " : "") ip
      }
    }
    END { print out }
  '
}

first_unscoped_ipv4_dns() {
  /usr/bin/awk '
    /^DNS configuration \(for scoped queries\)/ { scoped=1 }
    !scoped && !found && $1 ~ /^nameserver\[[0-9]+\]$/ && $3 ~ /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/ { print $3; found=1 }
  '
}

first_a_record() {
  /usr/bin/awk '$4=="A" && $5 ~ /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/ { print $5; exit }'
}

detect_atrust_if() {
  local target iface tailscale_if
  tailscale_if="$(find_tailscale_if || true)"
  for target in ${ATRUST_PROBE_IPS:-} 2.0.0.1 198.18.0.2; do
    iface="$(route_if "$target" || true)"
    if [[ "$iface" =~ ^utun[0-9]+$ ]] && { [ -z "$tailscale_if" ] || [ "$iface" != "$tailscale_if" ]; }; then
      printf '%s\n' "$iface"
      return 0
    fi
  done
  return 1
}

find_tailscale_if() {
  /sbin/ifconfig 2>/dev/null | /usr/bin/awk '
    /^utun[0-9]+:/ { i=$1; sub(":", "", i) }
    $1=="inet" && $2 ~ /^100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\./ { print i; exit }
  '
}

find_tailscale_bin() {
  local candidate
  for candidate in \
    "$(command -v tailscale 2>/dev/null || true)" \
    "/Applications/Tailscale.app/Contents/MacOS/Tailscale" \
    "/usr/local/bin/tailscale" \
    "/opt/homebrew/bin/tailscale"; do
    if [ -n "$candidate" ] && [ -x "$candidate" ]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
}

tailscale_status_json() {
  local ts_bin
  ts_bin="$(find_tailscale_bin || true)"
  [ -n "$ts_bin" ] || return 1
  "$ts_bin" status --json 2>/dev/null
}

tailscale_exit_state() {
  local json="${1:-}"
  if [ -z "$json" ]; then
    printf 'unknown\n'
    return 0
  fi
  printf '%s' "$json" | /usr/bin/python3 -c '
import json
import sys

try:
    data = json.load(sys.stdin)
except Exception:
    print("unknown")
    raise SystemExit(0)

if not isinstance(data, dict):
    print("unknown")
    raise SystemExit(0)

status = data.get("ExitNodeStatus")
exit_ip = data.get("ExitNodeIP")
active = bool(exit_ip) or (isinstance(status, dict) and bool(status))
print("active" if active else "inactive")
' 2>/dev/null || printf 'unknown\n'
}

tailscale_exit_active() {
  local json="${1:-}"
  [ -n "$json" ] || json="$(tailscale_status_json || true)"
  [ "$(tailscale_exit_state "$json")" = "active" ]
}

zerotier_networks_json() {
  command -v zerotier-cli >/dev/null 2>&1 || return 1
  zerotier-cli -j listnetworks 2>/dev/null
}

parse_zerotier_states() {
  /usr/bin/python3 -c '
import json
import sys

try:
    data = json.load(sys.stdin)
except Exception:
    raise SystemExit(1)

if not isinstance(data, list):
    raise SystemExit(1)

for item in data:
    if isinstance(item, dict):
        print(item.get("status", "UNKNOWN"))
' 2>/dev/null
}

pid_matches_tun() {
  local pid="${1:-}"
  local bin="${2:-}"
  local conf="${3:-}"
  local cmd
  [ -n "$pid" ] && [ -n "$bin" ] && [ -n "$conf" ] || return 1
  cmd="$(/bin/ps -ww -p "$pid" -o command= 2>/dev/null || true)"
  case "$cmd" in
    "$bin run -c $conf"|"$bin run -c $conf "*) return 0 ;;
  esac
  return 1
}

find_tun_pid() {
  local bin="${1:-}"
  local conf="${2:-}"
  local needle pid
  [ -n "$bin" ] && [ -n "$conf" ] || return 1
  needle="$bin run -c $conf"
  for pid in $(/bin/ps -ww -axo pid=,command= | /usr/bin/awk -v needle="$needle" 'index($0, needle) { print $1 }'); do
    if pid_matches_tun "$pid" "$bin" "$conf"; then
      printf '%s\n' "$pid"
      return 0
    fi
  done
  return 1
}
