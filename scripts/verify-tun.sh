#!/bin/bash
# Read-only verification of sing-box TUN coexistence with aTrust and ZeroTier on macOS.
# Works for both temporary trial mode (trial-tun.sh) and LaunchDaemon mode (install-tun.sh).
# Makes zero changes to routes, configs, or services.
set -u

# shellcheck source=common.sh
source "$(cd -- "$(dirname -- "$0")" && pwd -P)/common.sh"
load_coexist_env

LABEL="${LAUNCHD_LABEL:-com.singbox.tun}"
TUN_IP="${TUN_IPV4:-172.31.255.1/30}"
TUN_IP="${TUN_IP%%/*}"
TRIAL_PID_FILE="/var/run/singbox-tun-trial/singbox-tun.pid"
TRIAL_LOG_FILE="/var/run/singbox-tun-trial/singbox-tun.log"
DAEMON_LOG_FILE="/Library/Application Support/sing-box-tun/sing-box.log"
fail=0

section() { printf '\n== %s ==\n' "$*"; }
ok()      { printf '  [OK]   %s\n' "$*"; }
warn()    { printf '  [WARN] %s\n' "$*"; }
bad()     { printf '  [FAIL] %s\n' "$*"; fail=$((fail + 1)); }

section "Process & TUN Interface"
if launchctl print "system/$LABEL" 2>/dev/null | grep -q 'state = running'; then
  pid="$(launchctl print "system/$LABEL" 2>/dev/null | awk '/pid =/{print $3; exit}')"
  ok "LaunchDaemon $LABEL running (pid $pid)"
elif [ -f "$TRIAL_PID_FILE" ] && kill -0 "$(cat "$TRIAL_PID_FILE" 2>/dev/null)" 2>/dev/null; then
  ok "trial TUN running (pid $(cat "$TRIAL_PID_FILE"))"
else
  warn "neither LaunchDaemon $LABEL nor trial PID file active"
fi

TUN="$(find_tun_if "$TUN_IP" || true)"
if [ -n "$TUN" ]; then
  ok "TUN interface $TUN holds $TUN_IP"
else
  bad "no utun interface found with address $TUN_IP"
fi

section "Default Route & Public Traffic"
def_if="$(route_if default || true)"
pri_if="$(primary_iface || true)"
if [[ "$def_if" =~ ^en[0-9]+$ ]]; then
  ok "default route remains on physical NIC: $def_if (PrimaryInterface=${pri_if:-unknown})"
else
  bad "default route is ${def_if:-none} (expected physical en*)"
fi

pub_if="$(route_if 1.1.1.1 || true)"
if [ -n "$TUN" ] && [ "$pub_if" = "$TUN" ]; then
  ok "1.1.1.1 routes via $pub_if (TUN)"
else
  bad "1.1.1.1 routes via ${pub_if:-none} (expected ${TUN:-tun})"
fi

cf_code="$(/usr/bin/curl -q --noproxy '*' -4 --connect-timeout 5 --max-time 12 -sS -o /dev/null -w '%{http_code}' https://1.1.1.1/cdn-cgi/trace 2>/dev/null || echo 000)"
if [ "$cf_code" = "200" ]; then
  ok "transparent TUN probe https://1.1.1.1/cdn-cgi/trace -> HTTP 200"
else
  bad "transparent TUN probe https://1.1.1.1/cdn-cgi/trace -> HTTP $cf_code"
fi

section "Tailscale Coexistence"
ts_if="$(find_tailscale_if || true)"
ts_json="$(tailscale_status_json || true)"
if [ -n "$ts_if" ]; then
  ok "Tailscale interface $ts_if"
  if [ "$ts_if" != "$TUN" ]; then
    ok "Tailscale and TUN interfaces are distinct ($ts_if / $TUN)"
  else
    bad "Tailscale interface collided with TUN ($ts_if)"
  fi
  for ts_target in 100.100.100.100 ${TAILSCALE_PROBE_IPS:-}; do
    ts_got="$(route_if "$ts_target" || true)"
    if [ "$ts_got" = "$ts_if" ]; then
      ok "Tailscale target $ts_target -> $ts_got"
    else
      bad "Tailscale target $ts_target -> ${ts_got:-none} (expected $ts_if)"
    fi
  done
  if [ -n "$ts_json" ] && tailscale_exit_active "$ts_json"; then
    bad "Tailscale exit node is active; it conflicts with a global TUN default route"
  else
    ok "Tailscale exit node is not active"
  fi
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
    if [ "$ts_got" = "$ts_if" ]; then
      ok "Tailscale online peer $ts_peer -> $ts_got"
    else
      bad "Tailscale online peer $ts_peer -> ${ts_got:-none} (expected $ts_if)"
    fi
  fi
  if [ -n "${TAILSCALE_DNS_NAME:-}" ] && [ -n "${TAILSCALE_DNS_EXPECTED_IP:-}" ]; then
    ts_dns_ip="$(/usr/bin/dscacheutil -q host -a name "$TAILSCALE_DNS_NAME" 2>/dev/null | /usr/bin/awk '$1=="ip_address:"{print $2; exit}')"
    if [ "$ts_dns_ip" = "$TAILSCALE_DNS_EXPECTED_IP" ]; then
      ok "Tailscale MagicDNS $TAILSCALE_DNS_NAME -> $ts_dns_ip"
    else
      bad "Tailscale MagicDNS $TAILSCALE_DNS_NAME -> ${ts_dns_ip:-empty} (expected $TAILSCALE_DNS_EXPECTED_IP)"
    fi
  fi
else
  warn "Tailscale appears offline (no utun with a 100.64.0.0/10 address)"
fi

section "System DNS Bypass (Required for aTrust PF Split-DNS)"
dns_ips="$(detect_system_dns_ips || true)"
if [ -z "$dns_ips" ]; then
  warn "no public IPv4 system DNS detected (set SYSTEM_DNS_IPS in coexist.env)"
else
  for ns in $dns_ips; do
    ns_if="$(route_if "$ns" || true)"
    if [ -n "$ns_if" ] && [ "$ns_if" != "$TUN" ]; then
      ok "system DNS $ns -> $ns_if"
    else
      bad "system DNS $ns -> ${ns_if:-none} (must NOT route to $TUN)"
    fi
  done
fi

section "aTrust Isolation"
atrust_if="$(detect_atrust_if || true)"
if [[ "$atrust_if" =~ ^utun[0-9]+$ ]]; then
  if [ "$atrust_if" != "$TUN" ]; then
    ok "aTrust detected on $atrust_if (distinct from $TUN)"
  else
    bad "aTrust interface collided with TUN ($TUN)"
  fi
  for target in 2.0.0.1 198.18.0.2 ${ATRUST_PROBE_IPS:-}; do
    got="$(route_if "$target" || true)"
    if [ "$got" = "$atrust_if" ]; then
      ok "aTrust route $target -> $got"
    else
      bad "aTrust route $target -> ${got:-none} (expected $atrust_if)"
    fi
  done
  if [ -n "${ATRUST_DNS_SERVER:-}" ] && [ -n "${ATRUST_DNS_DOMAIN:-}" ] && [ -n "${ATRUST_DNS_EXPECTED_IP:-}" ]; then
    got_direct="$(/usr/bin/dig +short +time=2 +tries=1 "@$ATRUST_DNS_SERVER" "$ATRUST_DNS_DOMAIN" A | head -n 1 || true)"
    got_sys="$(/usr/bin/dscacheutil -q host -a name "$ATRUST_DNS_DOMAIN" 2>/dev/null | /usr/bin/awk '$1=="ip_address:"{print $2; exit}' || true)"
    if [ "$got_direct" = "$ATRUST_DNS_EXPECTED_IP" ] && [ "$got_sys" = "$ATRUST_DNS_EXPECTED_IP" ]; then
      ok "aTrust split-DNS $ATRUST_DNS_DOMAIN -> $got_sys"
    else
      bad "aTrust split-DNS $ATRUST_DNS_DOMAIN direct=${got_direct:-empty} system=${got_sys:-empty} (expected $ATRUST_DNS_EXPECTED_IP)"
    fi
  fi
else
  warn "aTrust appears offline (no active utun route for 2.0.0.1 / 198.18.0.2 / ATRUST_PROBE_IPS); intranet coexistence NOT proven in this run"
fi

if [ -n "${CORP_HTTP_URLS:-}" ]; then
  section "Corporate Direct HTTPS Probes"
  for url in $CORP_HTTP_URLS; do
    code="$(/usr/bin/curl -q --noproxy '*' -4 --connect-timeout 5 --max-time 10 -sS -o /dev/null -w '%{http_code}' "$url" 2>/dev/null || echo 000)"
    case "$code" in
      2*|3*) ok "direct $url -> HTTP $code" ;;
      *)     bad "direct $url -> HTTP $code" ;;
    esac
  done
fi

if [ -n "${ZEROTIER_PROBE_IPS:-}" ] || command -v zerotier-cli >/dev/null 2>&1; then
  section "ZeroTier Coexistence"
  for zt_ip in ${ZEROTIER_PROBE_IPS:-}; do
    zt_if="$(route_if "$zt_ip" || true)"
    if [ -n "$zt_if" ] && [ "$zt_if" != "$TUN" ]; then
      ok "ZeroTier target $zt_ip -> $zt_if"
    else
      bad "ZeroTier target $zt_ip -> ${zt_if:-none} (must bypass $TUN)"
    fi
  done
  if command -v zerotier-cli >/dev/null 2>&1; then
    zt_states="$(zerotier-cli listnetworks 2>/dev/null | /usr/bin/awk 'NR>1{print $6}')"
    if [ -n "$zt_states" ] && ! printf '%s\n' "$zt_states" | grep -qv '^OK$'; then
      ok "ZeroTier networks online ($(printf '%s\n' "$zt_states" | wc -l | tr -d ' ') OK)"
    elif [ -n "$zt_states" ]; then
      bad "ZeroTier network state degraded: $(printf '%s' "$zt_states" | tr '\n' ' ')"
    else
      warn "zerotier-cli returned no joined networks"
    fi
  fi
fi

section "Recent TUN Logs"
if [ -r "$TRIAL_LOG_FILE" ] && [ -f "$TRIAL_PID_FILE" ]; then
  printf '  (%s)\n' "$TRIAL_LOG_FILE"
  tail -n 10 "$TRIAL_LOG_FILE"
elif [ -r "$DAEMON_LOG_FILE" ] && launchctl print "system/$LABEL" 2>/dev/null | grep -q 'state = running'; then
  printf '  (%s)\n' "$DAEMON_LOG_FILE"
  tail -n 10 "$DAEMON_LOG_FILE"
else
  printf '  (no active trial or LaunchDaemon log readable without sudo)\n'
fi

printf '\nSummary: %d failure(s)\n' "$fail"
exit $((fail > 0))
