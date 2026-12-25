#!/bin/bash
# Read-only verification of sing-box TUN coexistence with aTrust and ZeroTier on macOS.
# Works for both temporary trial mode (trial-tun.sh) and LaunchDaemon mode (install-tun.sh).
# Makes zero changes to routes, configs, or services.
set -u

# shellcheck source=common.sh
source "$(cd -- "$(dirname -- "$0")" && pwd -P)/common.sh"
load_active_env

BIN="$(resolve_repo_path "${SINGBOX_BIN:-/opt/homebrew/bin/sing-box}")"
CONF="$(resolve_repo_path "${TUN_CONFIG:-./configs/tun.json}")"
LABEL="${LAUNCHD_LABEL:-com.singbox.tun}"
TUN_IP="${TUN_IPV4:-172.31.255.1/30}"
TUN_IP="${TUN_IP%%/*}"
if [ -f "$CONF" ]; then
  config_tun_ip="$(config_tun_ipv4 "$CONF" || true)"
  [ -n "$config_tun_ip" ] && TUN_IP="$config_tun_ip"
fi
TRIAL_PID_FILE="/var/run/singbox-tun-trial/singbox-tun.pid"
TRIAL_LOG_FILE="/var/run/singbox-tun-trial/singbox-tun.log"
DAEMON_LOG_FILE="/Library/Application Support/sing-box-tun/sing-box.log"
fail=0

section() { printf '\n== %s ==\n' "$*"; }
ok()      { printf '  [OK]   %s\n' "$*"; }
warn()    { printf '  [WARN] %s\n' "$*"; }
bad()     { printf '  [FAIL] %s\n' "$*"; fail=$((fail + 1)); }

section "Active Network Profile"
printf '  active profile: %s (source=%s, matched=%s)\n' \
  "${COEXIST_ACTIVE_PROFILE:-base}" "${COEXIST_PROFILE_SOURCE:-unknown}" "${COEXIST_PROFILE_MATCHED:-0}"
printf '  network: interface=%s gateway=%s ipv6=%s aTrust=%s dns=%s\n' \
  "${COEXIST_NET_DEFAULT_INTERFACE:-unknown}" "${COEXIST_NET_GATEWAY:-unknown}" \
  "${COEXIST_NET_IPV6:-unknown}" "${COEXIST_NET_ATRUST:-unknown}" "${COEXIST_NET_DNS:-unknown}"
freshness="$(runtime_freshness || true)"
if [ "$freshness" = "fresh" ]; then
  ok "runtime state matches the current network ($(runtime_active_profile))"
elif [ "$freshness" = "missing" ]; then
  warn "runtime state missing; run ./scripts/apply-profile.sh auto to refresh"
else
  warn "runtime state is ${freshness:-unknown} for the current network; run ./scripts/apply-profile.sh auto before starting/restarting TUN"
fi

section "Config Invariants"
if [ -f "$CONF" ]; then
  if /usr/bin/python3 "$SCRIPTS_DIR/render-config.py" --check-only "$CONF" >/dev/null 2>&1; then
    ok "$CONF passes coexistence invariant validation"
  else
    bad "$CONF failed coexistence invariant validation"
  fi
  uplink_if="$(config_uplink_interface "$CONF" || true)"
  if [ -n "$uplink_if" ] && interface_exists "$uplink_if"; then
    ok "configured uplink interface exists: $uplink_if"
  else
    bad "configured uplink interface is unavailable: ${uplink_if:-unknown}"
  fi
else
  warn "rendered TUN config not found: $CONF"
fi

section "Process & TUN Interface"
if launchctl print "system/$LABEL" 2>/dev/null | grep -q 'state = running'; then
  pid="$(launchctl print "system/$LABEL" 2>/dev/null | awk '/pid =/{print $3; exit}')"
  ok "LaunchDaemon $LABEL running (pid $pid)"
elif [ -f "$TRIAL_PID_FILE" ] && kill -0 "$(cat "$TRIAL_PID_FILE" 2>/dev/null)" 2>/dev/null; then
  trial_pid="$(cat "$TRIAL_PID_FILE" 2>/dev/null)"
  if pid_matches_tun "$trial_pid" "$BIN" "$CONF"; then
    ok "trial TUN running (pid $trial_pid)"
  else
    bad "trial PID file points to an unrelated process (pid $trial_pid)"
  fi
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
if [ -n "$def_if" ] && [ "$pri_if" = "$def_if" ]; then
  ok "PrimaryInterface matches default route ($pri_if)"
else
  bad "PrimaryInterface ${pri_if:-unknown} does not match default route ${def_if:-none}"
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
  if [ -n "$ts_json" ]; then
    ts_exit_state="$(tailscale_exit_state "$ts_json")"
    if [ "$ts_exit_state" = "inactive" ]; then
      ok "Tailscale exit node is not active"
    elif [ "$ts_exit_state" = "active" ]; then
      bad "Tailscale exit node is active; it conflicts with a global TUN default route"
    else
      bad "cannot determine Tailscale exit-node state from 'tailscale status --json'"
    fi
  else
    bad "Tailscale interface is present but status verification failed"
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
    expected_ns_if="$def_if"
    if [ "$ns" = "100.100.100.100" ] && [ -n "$ts_if" ]; then
      expected_ns_if="$ts_if"
    fi
    if [ -n "$ns_if" ] && [ "$ns_if" = "$expected_ns_if" ] && [ "$ns_if" != "$TUN" ]; then
      ok "system DNS $ns -> $ns_if (expected $expected_ns_if)"
    else
      bad "system DNS $ns -> ${ns_if:-none} (expected $expected_ns_if; must NOT route to ${TUN:-TUN})"
    fi
  done
fi

section "aTrust Isolation"
atrust_if="$(detect_atrust_if || true)"
if [[ "$atrust_if" =~ ^utun[0-9]+$ ]]; then
  if [ "$atrust_if" != "$TUN" ] && { [ -z "$ts_if" ] || [ "$atrust_if" != "$ts_if" ]; }; then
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
    first_sys_dns="$(/usr/sbin/scutil --dns | first_unscoped_ipv4_dns || true)"
    got_direct="$(/usr/bin/dig +noall +answer +time=2 +tries=1 "@$ATRUST_DNS_SERVER" "$ATRUST_DNS_DOMAIN" A | first_a_record || true)"
    got_pf=""
    if [ -n "$first_sys_dns" ]; then
      got_pf="$(/usr/bin/dig +noall +answer +time=2 +tries=1 "@$first_sys_dns" "$ATRUST_DNS_DOMAIN" A | first_a_record || true)"
    fi
    got_sys="$(/usr/bin/dscacheutil -q host -a name "$ATRUST_DNS_DOMAIN" 2>/dev/null | /usr/bin/awk '$1=="ip_address:"{print $2; exit}' || true)"
    if [ "$got_direct" = "$ATRUST_DNS_EXPECTED_IP" ] &&
       [ "$got_pf" = "$ATRUST_DNS_EXPECTED_IP" ] &&
       [ "$got_sys" = "$ATRUST_DNS_EXPECTED_IP" ]; then
      ok "aTrust split-DNS $ATRUST_DNS_DOMAIN -> $got_sys"
    else
      bad "aTrust split-DNS $ATRUST_DNS_DOMAIN direct=${got_direct:-empty} pf=${got_pf:-empty} system=${got_sys:-empty} (expected $ATRUST_DNS_EXPECTED_IP)"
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

if [ -n "${BLOCKED_HTTP_URLS:-}" ]; then
  section "Blocked-domain Proxy Probes"
  if [ -f "$CONF" ]; then
    core_addr="$(config_core_endpoint "$CONF" || true)"
    if [ -n "$core_addr" ]; then
      read -r core_host core_port <<< "$core_addr"
      for url in $BLOCKED_HTTP_URLS; do
        code="$(/usr/bin/curl -q --noproxy '' --proxy "http://${core_host}:${core_port}" --connect-timeout 5 --max-time 12 -sS -o /dev/null -w '%{http_code}' "$url" 2>/dev/null || echo 000)"
        case "$code" in
          2*|3*) ok "blocked-domain proxy $url -> HTTP $code (via ${core_host}:${core_port})" ;;
          *)     bad "blocked-domain proxy $url -> HTTP $code (via ${core_host}:${core_port})" ;;
        esac
      done
    else
      bad "cannot read core endpoint from $CONF for blocked-domain probes"
    fi
  else
    bad "rendered TUN config not found: $CONF"
  fi
fi

if [ -n "${ZEROTIER_PROBE_IPS:-}" ] || command -v zerotier-cli >/dev/null 2>&1; then
  section "ZeroTier Coexistence"
  for zt_ip in ${ZEROTIER_PROBE_IPS:-}; do
    zt_if="$(route_if "$zt_ip" || true)"
    if [[ "$zt_if" =~ ^feth[0-9]+$ ]] && [ "$zt_if" != "$TUN" ]; then
      ok "ZeroTier target $zt_ip -> $zt_if (feth)"
    else
      bad "ZeroTier target $zt_ip -> ${zt_if:-none} (expected feth*, not ${TUN:-TUN})"
    fi
  done
  if command -v zerotier-cli >/dev/null 2>&1; then
    zt_json="$(zerotier_networks_json || true)"
    zt_states=""
    if [ -n "$zt_json" ]; then
      zt_states="$(printf '%s' "$zt_json" | parse_zerotier_states || true)"
    fi
    if [ -n "$zt_states" ] && ! printf '%s\n' "$zt_states" | grep -qv '^OK$'; then
      ok "ZeroTier networks online ($(printf '%s\n' "$zt_states" | wc -l | tr -d ' ') OK)"
    elif [ -n "$zt_states" ]; then
      bad "ZeroTier network state degraded: $(printf '%s' "$zt_states" | tr '\n' ' ')"
    elif [ -n "$zt_json" ]; then
      warn "zerotier-cli returned no joined networks"
    else
      warn "could not query ZeroTier network state via zerotier-cli -j"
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
