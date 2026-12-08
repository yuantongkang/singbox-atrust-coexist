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

    # Strip matching surrounding quotes without eval.
    val="${val#"${val%%[![:space:]]*}"}"
    val="${val%"${val##*[![:space:]]}"}"
    if [[ "$val" == \"*\" && "$val" == *\" ]]; then
      val="${val:1:${#val}-2}"
    elif [[ "$val" == \'*\' && "$val" == *\' ]]; then
      val="${val:1:${#val}-2}"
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

detect_atrust_if() {
  local target iface
  for target in ${ATRUST_PROBE_IPS:-} 2.0.0.1 198.18.0.2; do
    iface="$(route_if "$target" || true)"
    if [[ "$iface" =~ ^utun[0-9]+$ ]]; then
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

tailscale_status_json() {
  command -v tailscale >/dev/null 2>&1 || return 1
  tailscale status --json 2>/dev/null
}

tailscale_exit_active() {
  local json="${1:-}"
  [ -n "$json" ] || json="$(tailscale_status_json || true)"
  [ -n "$json" ] || return 1
  printf '%s' "$json" | /usr/bin/grep -Eq '"ExitNodeStatus"[[:space:]]*:[[:space:]]*\{|"ExitNodeIP"[[:space:]]*:[[:space:]]*"[^"]+"'
}
