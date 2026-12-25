#!/usr/bin/env python3
"""Render and validate macOS sing-box TUN coexistence configs from coexist.env / CLI flags.

Zero third-party dependencies (Python 3 stdlib only). Never reads personal subscriptions
or proxy credentials; generates only the TUN frontend and optional core-egress sidecar.
"""

from __future__ import annotations

import argparse
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import sys
from typing import Any

UPLINK_RE = re.compile(r"^en[0-9]+$")
DOMAIN_SUFFIX_RE = re.compile(
    r"^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+"
    r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$"
)
REMOTE_GEOIP_CN_URL = (
    "https://raw.githubusercontent.com/SagerNet/sing-geoip/rule-set/geoip-cn.srs"
)
DEFAULT_TUN_IPV6 = "fd42:7362:7475::1/126"
GEOIP_CN_MODES = ("exclude", "route", "off")
PROFILE_MATCH_KEYS = (
    "MATCH_ATRUST",
    "MATCH_IPV6",
    "MATCH_DEFAULT_INTERFACE",
    "MATCH_GATEWAY_CIDR",
    "MATCH_SSID",
)

MANDATORY_IPV4_EXCLUDES = [
    "0.0.0.0/8",
    "2.0.0.0/16",      # Sangfor aTrust macOS utun link/control range (2.0.x.y)
    "10.0.0.0/8",
    "100.64.0.0/10",
    "127.0.0.0/8",
    "169.254.0.0/16",
    "172.16.0.0/12",
    "192.168.0.0/16",
    "198.18.0.0/15",   # Sangfor aTrust virtual SPA / tunnel range
    "224.0.0.0/4",
    "240.0.0.0/4",
]

TAILSCALE_IPv4_EXCLUDES = [
    "100.64.0.0/10",
]

DEFAULT_TAILSCALE_IPV6_EXCLUDES = [
    "fd7a:115c:a1e0::/48",
]

NATIVE_RULE_CIDRS = [
    "10.0.0.0/8",
    "100.64.0.0/10",
    "127.0.0.0/8",
    "169.254.0.0/16",
    "172.16.0.0/12",
    "192.168.0.0/16",
    "198.18.0.0/15",
    "fc00::/7",
    "fe80::/10",
]

DEFAULT_BYPASS_PROCESSES = [
    "sing-box",
    "zerotier-one",
    "MacEthernetTapAgent",
    "aTrust",
    "aTrustAgent",
    "aTrustXtunnel",
    "aTrustHelper",
]

DEFAULT_BYPASS_PATH_REGEX = [
    ".*/aTrust.*",
    ".*/ZeroTier/.*",
]

DEFAULT_LOCAL_DOMAINS = [
    "local",
    "lan",
    "home.arpa",
]


def _dedupe(items: list[str]) -> list[str]:
    seen: set[str] = set()
    out: list[str] = []
    for item in items:
        if item and item not in seen:
            seen.add(item)
            out.append(item)
    return out


def load_env_file(path: Path) -> dict[str, str]:
    """Parse KEY=VALUE lines safely without executing shell code."""
    values: dict[str, str] = {}
    if not path.is_file():
        return values
    for lineno, raw in enumerate(path.read_text(encoding="utf-8").splitlines(), start=1):
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if "=" not in line:
            raise ValueError(f"{path}:{lineno}: invalid assignment (expected KEY=VALUE)")
        key, val = line.split("=", 1)
        key = key.strip()
        if not re.fullmatch(r"[A-Z][A-Z0-9_]*", key):
            raise ValueError(f"{path}:{lineno}: invalid key name {key!r}")
        val = val.strip()
        if val:
            try:
                tokens = shlex.split(val, comments=True)
            except ValueError as exc:
                raise ValueError(f"{path}:{lineno}: invalid value: {exc}") from exc
            val = " ".join(tokens)
        values[key] = val
    return values


def resolve_env_path(raw: str, base_dir: Path) -> Path:
    """Resolve paths from coexist.env relative to the repository root."""
    path = Path(raw).expanduser()
    if not path.is_absolute():
        path = base_dir / path
    return path.resolve()


def parse_scutil_dns(output: str) -> list[str]:
    """Extract unique public IPv4 nameservers from `scutil --dns` output."""
    found: list[str] = []
    for match in re.finditer(r"nameserver\[\d+\]\s*:\s*([0-9]+\.[0-9]+\.[0-9]+\.[0-9]+)", output):
        ip_str = match.group(1)
        try:
            addr = ipaddress.IPv4Address(ip_str)
        except ValueError:
            continue
        if not (
            addr.is_private
            or addr.is_loopback
            or addr.is_link_local
            or addr.is_multicast
            or addr.is_unspecified
            or addr.is_reserved
        ):
            found.append(ip_str)
    return _dedupe(found)


def detect_system_dns() -> list[str]:
    try:
        res = subprocess.run(
            ["/usr/sbin/scutil", "--dns"],
            check=False,
            capture_output=True,
            text=True,
            timeout=5,
        )
    except OSError:
        return []
    if res.returncode != 0:
        return []
    return parse_scutil_dns(res.stdout)


def _run_output(args: list[str], timeout: float = 5) -> str:
    """Run a read-only macOS diagnostic command and return stdout ('' on failure)."""
    try:
        res = subprocess.run(
            args,
            check=False,
            capture_output=True,
            text=True,
            timeout=timeout,
        )
    except OSError:
        return ""
    if res.returncode != 0:
        return ""
    return res.stdout


def parse_route_get(output: str) -> dict[str, str]:
    """Extract gateway/interface fields from `route -n get ...` output."""
    fields: dict[str, str] = {}
    for raw in output.splitlines():
        if ":" not in raw:
            continue
        key, val = raw.split(":", 1)
        key = key.strip()
        if key in ("gateway", "interface"):
            fields[key] = val.strip()
    return fields


def parse_ifconfig_global_ipv6(output: str) -> bool:
    """Return True if an ifconfig block has a non-ULA, non-link-local IPv6 address."""
    ula = ipaddress.IPv6Network("fc00::/7")
    for raw in output.splitlines():
        parts = raw.split()
        if len(parts) < 2 or parts[0] != "inet6":
            continue
        addr = parts[1].split("%", 1)[0].split("/", 1)[0]
        try:
            ip = ipaddress.IPv6Address(addr)
        except ValueError:
            continue
        if (
            ip.is_link_local
            or ip.is_loopback
            or ip.is_unspecified
            or ip.is_multicast
            or ip in ula
        ):
            continue
        return True
    return False


def parse_ifconfig_tailscale_utun(output: str) -> str:
    """Find the utun interface holding a Tailscale 100.64.0.0/10 address."""
    cgnat = ipaddress.IPv4Network("100.64.0.0/10")
    current = ""
    for raw in output.splitlines():
        header = re.match(r"^(utun[0-9]+):", raw)
        if header:
            current = header.group(1)
            continue
        parts = raw.split()
        if not current or len(parts) < 2 or parts[0] != "inet":
            continue
        try:
            ip = ipaddress.IPv4Address(parts[1])
        except ValueError:
            continue
        if ip in cgnat:
            return current
    return ""


def detect_ssid(interface: str) -> str:
    if not interface or not UPLINK_RE.fullmatch(interface):
        return ""
    out = _run_output(["/usr/sbin/networksetup", "-getairportnetwork", interface])
    match = re.search(r"Current Wi-Fi Network:\s*(.+)", out)
    if not match:
        return ""
    return match.group(1).strip()


def detect_network_context(
    atrust_probe_ips: list[str] | None = None,
    include_ssid: bool = False,
) -> dict[str, Any]:
    """Detect the current macOS network context used for profile matching.

    Read-only: runs `route`, `scutil`, `ifconfig` and optionally `networksetup`.
    Never inspects proxy credentials or sends traffic.
    """
    default_if = ""
    gateway = ""
    route_out = _run_output(["/sbin/route", "-n", "get", "default"])
    route_info = parse_route_get(route_out)
    default_if = route_info.get("interface", "")
    gateway = route_info.get("gateway", "")

    ifconfig_all = _run_output(["/sbin/ifconfig"])
    tailscale_if = parse_ifconfig_tailscale_utun(ifconfig_all)

    ipv6_available = False
    if default_if:
        v6_route = parse_route_get(
            _run_output(["/sbin/route", "-n", "get", "-inet6", "default"])
        )
        if v6_route.get("interface", "") == default_if:
            ifconfig_if = _run_output(["/sbin/ifconfig", default_if])
            ipv6_available = parse_ifconfig_global_ipv6(ifconfig_if)

    atrust_if = ""
    targets = _dedupe(
        [ip for ip in (atrust_probe_ips or []) if ip] + ["2.0.0.1", "198.18.0.2"]
    )
    for target in targets:
        info = parse_route_get(_run_output(["/sbin/route", "-n", "get", target]))
        iface = info.get("interface", "")
        if iface.startswith("utun") and iface != tailscale_if:
            atrust_if = iface
            break

    return {
        "default_interface": default_if,
        "gateway": gateway,
        "ipv6_available": ipv6_available,
        "system_dns": detect_system_dns(),
        "atrust_interface": atrust_if or None,
        "atrust_online": bool(atrust_if),
        "tailscale_interface": tailscale_if or None,
        "ssid": detect_ssid(default_if) if include_ssid else "",
    }


def validate_egress_interface(interface: str) -> str:
    if not UPLINK_RE.fullmatch(interface):
        raise ValueError(
            f"uplink interface must be a macOS physical en* interface (e.g. en0), got {interface!r}"
        )
    return interface


def _parse_bool_word(raw: str, *, field: str, allow_any: bool = False) -> bool | None:
    word = raw.strip().lower()
    if allow_any and word in ("any", "auto", ""):
        return None
    if word in ("yes", "true", "1", "on"):
        return True
    if word in ("no", "false", "0", "off"):
        return False
    raise ValueError(f"{field}: expected yes/no, got {raw!r}")


def _load_profiles(profiles_dir: Path) -> dict[str, dict[str, str]]:
    """Load optional profiles/<name>.env files (never *.env.example)."""
    profiles: dict[str, dict[str, str]] = {}
    if not profiles_dir.is_dir():
        return profiles
    for path in sorted(profiles_dir.glob("*.env")):
        if not path.is_file():
            continue
        profiles[path.stem] = load_env_file(path)
    return profiles


def evaluate_profile_match(
    profile_env: dict[str, str], context: dict[str, Any]
) -> tuple[bool, int]:
    """Return (matched, specificity) for one profile against a network context.

    All MATCH_* conditions present in the profile must hold (logical AND).
    Each effective condition raises specificity by 1 so more specific profiles win.
    """
    unknown = sorted(
        key
        for key in profile_env
        if key.startswith("MATCH_") and key not in PROFILE_MATCH_KEYS
    )
    if unknown:
        raise ValueError(f"unsupported profile condition keys: {unknown}")

    specificity = 0

    if "MATCH_ATRUST" in profile_env:
        want = profile_env["MATCH_ATRUST"].strip().lower()
        if want not in ("online", "offline", "any"):
            raise ValueError(f"MATCH_ATRUST: expected online/offline/any, got {want!r}")
        if want != "any":
            specificity += 1
            if bool(context.get("atrust_online")) != (want == "online"):
                return False, 0

    if "MATCH_IPV6" in profile_env:
        want_v6 = _parse_bool_word(
            profile_env["MATCH_IPV6"], field="MATCH_IPV6", allow_any=True
        )
        if want_v6 is not None:
            specificity += 1
            if bool(context.get("ipv6_available")) != want_v6:
                return False, 0

    if "MATCH_DEFAULT_INTERFACE" in profile_env:
        allowed = _split_words(profile_env["MATCH_DEFAULT_INTERFACE"])
        for iface in allowed:
            validate_egress_interface(iface)
        specificity += 1
        if str(context.get("default_interface") or "") not in allowed:
            return False, 0

    if "MATCH_GATEWAY_CIDR" in profile_env:
        raw_nets = _split_words(profile_env["MATCH_GATEWAY_CIDR"])
        networks: list[ipaddress.IPv4Network | ipaddress.IPv6Network] = []
        for raw_net in raw_nets:
            try:
                networks.append(ipaddress.ip_network(raw_net, strict=False))
            except ValueError as exc:
                raise ValueError(
                    f"MATCH_GATEWAY_CIDR: invalid CIDR {raw_net!r}: {exc}"
                ) from exc
        if not networks:
            raise ValueError("MATCH_GATEWAY_CIDR: at least one CIDR is required")
        specificity += 1
        gateway = str(context.get("gateway") or "")
        try:
            gw_addr = ipaddress.ip_address(gateway)
        except ValueError:
            return False, 0
        if not any(
            gw_addr.version == net.version and gw_addr in net for net in networks
        ):
            return False, 0

    if "MATCH_SSID" in profile_env:
        allowed_ssids = _split_words(profile_env["MATCH_SSID"])
        specificity += 1
        if not context.get("ssid") or context["ssid"] not in allowed_ssids:
            return False, 0

    return True, specificity


def select_profile(
    profiles: dict[str, dict[str, str]],
    context: dict[str, Any],
    *,
    require_match: bool = False,
) -> tuple[str, dict[str, str], int]:
    """Pick the most specific matching profile; fail on ties, optionally on no match."""
    matches: list[tuple[int, str]] = []
    for name in sorted(profiles):
        matched, specificity = evaluate_profile_match(profiles[name], context)
        if matched:
            matches.append((specificity, name))
    if not matches:
        if require_match:
            raise ValueError(
                "no network profile matched the current network; refusing fallback "
                "(PROFILE_REQUIRE_MATCH=1)"
            )
        return "base", {}, 0
    matches.sort(key=lambda item: (-item[0], item[1]))
    top_specificity = matches[0][0]
    top_names = [name for specificity, name in matches if specificity == top_specificity]
    if len(top_names) > 1:
        raise ValueError(
            "ambiguous network profiles match with equal specificity: "
            f"{top_names}; add a more specific MATCH_* condition or remove one"
        )
    chosen = matches[0][1]
    return chosen, dict(profiles[chosen]), top_specificity


def normalize_blocked_domains(raw: str | list[str]) -> list[str]:
    """Validate and normalize BLOCKED_DOMAINS suffixes (config-ready domain_suffix)."""
    items = raw if isinstance(raw, list) else _split_words(raw)
    out: list[str] = []
    for item in items:
        domain = str(item).strip().lower().rstrip(".")
        if domain.startswith("*."):
            domain = domain[2:]
        domain = domain.lstrip(".")
        if not domain:
            continue
        try:
            ipaddress.ip_address(domain)
        except ValueError:
            pass
        else:
            raise ValueError(
                f"BLOCKED_DOMAINS must contain domain suffixes, not IP addresses: {item!r}"
            )
        if not DOMAIN_SUFFIX_RE.fullmatch(domain):
            raise ValueError(f"invalid BLOCKED_DOMAINS domain suffix: {item!r}")
        if domain not in out:
            out.append(domain)
    return out


def _needs_network_context(env: dict[str, str]) -> bool:
    uplink = (env.get("UPLINK_INTERFACE") or "").strip().lower()
    dns = (env.get("SYSTEM_DNS_IPS") or "").strip().lower()
    tun_v6 = (env.get("TUN_IPV6") or "").strip().lower()
    return uplink in ("", "auto") or dns in ("", "auto") or tun_v6 == "auto"


def resolve_effective_env(
    effective_env: dict[str, str], context: dict[str, Any] | None = None
) -> dict[str, str]:
    """Resolve auto values and validate profile policy against a network context."""
    context = context or {}
    env = dict(effective_env)

    raw_uplink = (env.get("UPLINK_INTERFACE") or "en0").strip()
    if raw_uplink.lower() == "auto" or not raw_uplink:
        detected = str(context.get("default_interface") or "")
        if not UPLINK_RE.fullmatch(detected):
            raise ValueError(
                "UPLINK_INTERFACE=auto but no physical en* default interface was detected"
            )
        raw_uplink = detected
    env["UPLINK_INTERFACE"] = validate_egress_interface(raw_uplink)

    raw_dns = (env.get("SYSTEM_DNS_IPS") or "").strip()
    if raw_dns.lower() == "auto" or not raw_dns:
        dns_ips = list(context.get("system_dns") or [])
    else:
        dns_ips = _split_words(raw_dns)
    for raw_ip in dns_ips:
        ipaddress.IPv4Address(raw_ip.split("/", 1)[0])
    env["SYSTEM_DNS_IPS"] = " ".join(_dedupe(dns_ips))

    if "TUN_IPV6" in env and env["TUN_IPV6"].strip().lower() == "auto":
        env["TUN_IPV6"] = DEFAULT_TUN_IPV6 if context.get("ipv6_available") else ""
    elif "TUN_IPV6" not in env:
        env["TUN_IPV6"] = DEFAULT_TUN_IPV6
    # Explicit empty string means "disable IPv6 in TUN".

    mode = (env.get("GEOIP_CN_MODE") or "exclude").strip().lower()
    if mode not in GEOIP_CN_MODES:
        raise ValueError(
            f"GEOIP_CN_MODE must be one of {list(GEOIP_CN_MODES)}, got {mode!r}"
        )
    if (env.get("GEOIP_CN_PATH") or "").strip().lower() == "none":
        mode = "off"
    env["GEOIP_CN_MODE"] = mode

    blocked = normalize_blocked_domains(env.get("BLOCKED_DOMAINS") or "")
    if blocked and mode == "exclude":
        raise ValueError(
            "BLOCKED_DOMAINS requires GEOIP_CN_MODE=route (or off): with geoip-cn "
            "excluded from TUN routes, blocked domestic domains can never reach the proxy path"
        )
    env["BLOCKED_DOMAINS"] = " ".join(blocked)
    env.setdefault("GEOIP_CN_PATH", "")

    outbound = (env.get("CORE_BLOCKED_OUTBOUND") or "proxy").strip()
    if not outbound:
        raise ValueError("CORE_BLOCKED_OUTBOUND must not be empty")
    env["CORE_BLOCKED_OUTBOUND"] = outbound
    return env


def _atomic_write_text(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.tmp.{os.getpid()}")
    tmp.write_text(text, encoding="utf-8")
    os.replace(tmp, path)


def render_runtime_env(
    *,
    active_profile: str,
    profile_source: str,
    matched: bool,
    context: dict[str, Any],
    effective_env: dict[str, str],
    fingerprint: str,
) -> str:
    """Serialize the active runtime state as shell-loadable KEY=VALUE lines."""
    lines = [
        "# Generated by scripts/render-config.py; do not edit by hand.",
        f"COEXIST_ACTIVE_PROFILE={active_profile}",
        f"COEXIST_PROFILE_SOURCE={profile_source}",
        f"COEXIST_PROFILE_MATCHED={1 if matched else 0}",
        f"COEXIST_FINGERPRINT={fingerprint}",
        f"COEXIST_NET_DEFAULT_INTERFACE={context.get('default_interface') or ''}",
        f"COEXIST_NET_GATEWAY={context.get('gateway') or ''}",
        f"COEXIST_NET_IPV6={'yes' if context.get('ipv6_available') else 'no' if context else ''}",
        f"COEXIST_NET_ATRUST={'online' if context.get('atrust_online') else 'offline' if context else ''}",
        f"COEXIST_NET_TAILSCALE={context.get('tailscale_interface') or ''}",
        f"COEXIST_NET_DNS={' '.join(context.get('system_dns') or [])}",
        f"COEXIST_NET_SSID={context.get('ssid') or ''}",
    ]
    for key in sorted(effective_env):
        value = str(effective_env[key])
        if "\n" in value or "\r" in value:
            raise ValueError(f"runtime env value for {key} must be single-line")
        lines.append(f"{key}={value}")
    return "\n".join(lines) + "\n"


def compute_fingerprint(
    *, profile: str, source: str, context: dict[str, Any] | None, effective_env: dict[str, str]
) -> str:
    payload = {
        "profile": profile,
        "source": source,
        "context": context or {},
        "env": effective_env,
    }
    raw = json.dumps(payload, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def _normalize_ipv4_cidr(raw: str) -> str:
    if "/" not in raw:
        addr = ipaddress.IPv4Address(raw)
        return f"{addr}/32"
    net = ipaddress.IPv4Network(raw, strict=False)
    return str(net)


def _validate_port(port: int) -> int:
    if not (1 <= port <= 65535):
        raise ValueError(f"core_port out of range (1..65535): {port}")
    return port


def _validate_tun_addresses(tun_ipv4: str, tun_ipv6: str | None) -> list[str]:
    v4 = ipaddress.IPv4Interface(tun_ipv4)
    addrs = [str(v4)]
    if tun_ipv6:
        v6 = ipaddress.IPv6Interface(tun_ipv6)
        addrs.append(str(v6))
    return addrs


def build_tun_config(
    *,
    uplink_interface: str = "en0",
    core_host: str = "127.0.0.1",
    core_port: int = 7890,
    tun_ipv4: str = "172.31.255.1/30",
    tun_ipv6: str | None = "fd42:7362:7475::1/126",
    system_dns_ips: list[str] | None = None,
    corp_domains: list[str] | None = None,
    corp_public_cidrs: list[str] | None = None,
    extra_process_names: list[str] | None = None,
    tailscale_ipv6_excludes: list[str] | None = None,
    geoip_cn_path: str = "",
    geoip_cn_mode: str = "exclude",
    blocked_domains: list[str] | None = None,
    udp_timeout: str = "1m",
    udp_nat_max: int = 512,
    log_level: str = "warn",
) -> dict[str, Any]:
    uplink = validate_egress_interface(uplink_interface)
    port = _validate_port(int(core_port))
    ipaddress.ip_address(core_host)
    addresses = _validate_tun_addresses(tun_ipv4, tun_ipv6)
    if udp_nat_max <= 0 or udp_nat_max > 4096:
        raise ValueError(f"udp_nat_max must be between 1 and 4096, got {udp_nat_max}")

    geoip_raw = geoip_cn_path.strip()
    mode = (geoip_cn_mode or "exclude").strip().lower()
    if mode not in GEOIP_CN_MODES:
        raise ValueError(
            f"geoip_cn_mode must be one of {list(GEOIP_CN_MODES)}, got {geoip_cn_mode!r}"
        )
    if geoip_raw.lower() == "none":
        mode = "off"

    blocked = normalize_blocked_domains(blocked_domains or [])
    if blocked and mode == "exclude":
        raise ValueError(
            "blocked_domains require geoip_cn_mode='route' (or 'off'): with geoip-cn "
            "excluded from TUN routes, blocked domestic domains can never reach the proxy path"
        )

    has_ipv6 = bool(tun_ipv6)
    excludes = list(MANDATORY_IPV4_EXCLUDES)
    if has_ipv6:
        excludes += list(DEFAULT_TAILSCALE_IPV6_EXCLUDES)
        for raw_cidr in tailscale_ipv6_excludes or []:
            excludes.append(str(ipaddress.IPv6Network(raw_cidr, strict=False)))
    for raw_cidr in corp_public_cidrs or []:
        excludes.append(_normalize_ipv4_cidr(raw_cidr))
    for raw_dns in system_dns_ips or []:
        addr = ipaddress.IPv4Address(raw_dns.split("/", 1)[0])
        excludes.append(f"{addr}/32")
    excludes = _dedupe(excludes)

    inbound: dict[str, Any] = {
        "type": "tun",
        "tag": "tun-in",
        "address": addresses,
        "mtu": 1500,
        "auto_route": True,
        "strict_route": False,
        "dns_mode": "disabled",
        "stack": "gvisor",
        "route_address": ["0.0.0.0/0", "2000::/3"] if has_ipv6 else ["0.0.0.0/0"],
        "route_exclude_address": excludes,
        "udp_timeout": udp_timeout,
        "udp_nat_max": udp_nat_max,
    }

    rule_sets: list[dict[str, Any]] = []
    if mode != "off":
        if mode == "exclude":
            inbound["route_exclude_address_set"] = ["geoip-cn"]
        if geoip_raw:
            expanded = str(Path(geoip_raw).expanduser())
            rule_sets.append(
                {
                    "type": "local",
                    "tag": "geoip-cn",
                    "format": "binary",
                    "path": expanded,
                }
            )
        else:
            rule_sets.append(
                {
                    "type": "remote",
                    "tag": "geoip-cn",
                    "format": "binary",
                    "url": REMOTE_GEOIP_CN_URL,
                    "download_detour": "existing-core",
                }
            )

    processes = _dedupe(DEFAULT_BYPASS_PROCESSES + list(extra_process_names or []))
    domains = _dedupe(list(corp_domains or []) + DEFAULT_LOCAL_DOMAINS)

    rules: list[dict[str, Any]] = [
        {
            "ip_cidr": list(NATIVE_RULE_CIDRS),
            "outbound": "native",
        },
        {
            "process_name": processes,
            "outbound": "uplink",
        },
        {
            "process_path_regex": list(DEFAULT_BYPASS_PATH_REGEX),
            "outbound": "uplink",
        },
        {
            "port": [53],
            "outbound": "uplink",
        },
        {
            "action": "sniff",
            "timeout": "300ms",
        },
    ]
    if blocked:
        # Office-network blocked domains must win over geoip-cn direct routing:
        # sniff recovers the SNI/Host, then existing-core hands it to the proxy core.
        rules.append(
            {
                "domain_suffix": blocked,
                "outbound": "existing-core",
            }
        )
    rules.append(
        {
            "domain_suffix": domains,
            "outbound": "native",
        }
    )
    if mode == "route":
        # All public traffic enters TUN in this mode, so CN direct traffic must NOT
        # use `native` (no bind_interface => loops back into TUN); bind to uplink.
        rules.append(
            {
                "rule_set": ["geoip-cn"],
                "outbound": "uplink",
            }
        )

    route_section: dict[str, Any] = {
        "auto_detect_interface": False,
        "rules": rules,
        "final": "existing-core",
    }
    if rule_sets:
        route_section["rule_set"] = rule_sets

    cfg: dict[str, Any] = {
        "log": {
            "level": log_level,
            "timestamp": True,
        },
        "inbounds": [inbound],
        "outbounds": [
            {
                "type": "direct",
                "tag": "native",
            },
            {
                "type": "direct",
                "tag": "uplink",
                "bind_interface": uplink,
            },
            {
                "type": "socks",
                "tag": "existing-core",
                "server": core_host,
                "server_port": port,
                "version": "5",
            },
        ],
        "route": route_section,
    }
    validate_tun_config(cfg)
    return cfg


def build_canary_config(
    *,
    canary_ip: str = "142.251.154.120",
    tun_ipv4: str = "172.31.255.1/30",
    core_host: str = "127.0.0.1",
    core_port: int = 7890,
) -> dict[str, Any]:
    addr = ipaddress.IPv4Address(canary_ip)
    if addr.is_private or addr.is_loopback or addr.is_link_local or addr.is_reserved:
        raise ValueError(f"canary_ip must be a public IPv4 address, got {canary_ip!r}")
    ipaddress.IPv4Interface(tun_ipv4)
    ipaddress.ip_address(core_host)
    port = _validate_port(int(core_port))
    return {
        "log": {
            "level": "warn",
            "timestamp": True,
        },
        "inbounds": [
            {
                "type": "tun",
                "tag": "canary-tun",
                "address": [tun_ipv4],
                "mtu": 1500,
                "stack": "gvisor",
                "auto_route": True,
                "strict_route": False,
                "dns_mode": "disabled",
                "route_address": [f"{addr}/32"],
            }
        ],
        "outbounds": [
            {
                "type": "socks",
                "tag": "existing-core",
                "server": core_host,
                "server_port": port,
                "version": "5",
            }
        ],
        "route": {
            "auto_detect_interface": False,
            "rules": [
                {
                    "network": "tcp",
                    "port": 443,
                    "outbound": "existing-core",
                },
                {
                    "action": "reject",
                },
            ],
        },
    }


def validate_tun_config(cfg: dict[str, Any]) -> None:
    """Assert critical aTrust/ZeroTier coexistence invariants on a TUN config."""
    inbounds = cfg.get("inbounds", [])
    if len(inbounds) != 1 or inbounds[0].get("type") != "tun":
        raise ValueError("config must contain exactly one tun inbound")
    tun = inbounds[0]
    if tun.get("auto_route") is not True:
        raise ValueError("tun.auto_route must be true")
    if tun.get("strict_route") is not False:
        raise ValueError("tun.strict_route must be false on macOS to avoid hijacking aTrust/ZeroTier")
    if tun.get("dns_mode") != "disabled":
        raise ValueError("tun.dns_mode must be 'disabled' to preserve aTrust PF split-DNS")
    if tun.get("stack") != "gvisor":
        raise ValueError("tun.stack must be 'gvisor'")
    if not isinstance(tun.get("udp_nat_max"), int) or tun["udp_nat_max"] <= 0:
        raise ValueError("tun.udp_nat_max must be a positive integer")
    if not tun.get("udp_timeout"):
        raise ValueError("tun.udp_timeout must be set")

    route_addresses = tun.get("route_address")
    if not isinstance(route_addresses, list) or "0.0.0.0/0" not in route_addresses:
        raise ValueError("tun.route_address must include 0.0.0.0/0")
    for cidr in route_addresses:
        try:
            ipaddress.ip_network(cidr, strict=False)
        except (TypeError, ValueError) as exc:
            raise ValueError(f"invalid tun.route_address entry: {cidr!r}") from exc
    tun_addresses = tun.get("address", [])
    if not isinstance(tun_addresses, list) or not tun_addresses:
        raise ValueError("tun.address must be a non-empty list")
    has_v6_address = any(":" in str(addr) for addr in tun_addresses)
    has_v6_route = any(":" in str(cidr) for cidr in route_addresses)
    if has_v6_route and not has_v6_address:
        raise ValueError("tun.route_address contains IPv6 routes but tun.address has no IPv6 address")

    exclude_list = tun.get("route_exclude_address", [])
    if not isinstance(exclude_list, list):
        raise ValueError("tun.route_exclude_address must be a list")
    for cidr in exclude_list:
        try:
            ipaddress.ip_network(cidr, strict=False)
        except (TypeError, ValueError) as exc:
            raise ValueError(f"invalid tun.route_exclude_address entry: {cidr!r}") from exc

    excludes = set(exclude_list)
    missing = [cidr for cidr in MANDATORY_IPV4_EXCLUDES if cidr not in excludes]
    if missing:
        raise ValueError(f"missing mandatory route_exclude_address entries: {missing}")

    outbounds = {o["tag"]: o for o in cfg.get("outbounds", []) if isinstance(o, dict) and "tag" in o}
    if "native" not in outbounds or "bind_interface" in outbounds["native"]:
        raise ValueError("outbound 'native' must exist and must NOT set bind_interface")
    if "uplink" not in outbounds:
        raise ValueError("outbound 'uplink' must exist")
    validate_egress_interface(str(outbounds["uplink"].get("bind_interface", "")))
    if "existing-core" not in outbounds or outbounds["existing-core"].get("type") != "socks":
        raise ValueError("outbound 'existing-core' must be a socks outbound")
    core = outbounds["existing-core"]
    try:
        ipaddress.ip_address(str(core.get("server", "")))
    except ValueError as exc:
        raise ValueError("outbound 'existing-core' must use an IP address server") from exc
    try:
        _validate_port(int(core.get("server_port", 0)))
    except (TypeError, ValueError) as exc:
        raise ValueError("outbound 'existing-core' must use a valid server_port") from exc

    route = cfg.get("route", {})
    if route.get("auto_detect_interface") is not False:
        raise ValueError("route.auto_detect_interface must be false")

    rule_sets = route.get("rule_set", [])
    if not isinstance(rule_sets, list):
        raise ValueError("route.rule_set must be a list")
    rule_set_tags: set[str] = set()
    for rule_set in rule_sets:
        if not isinstance(rule_set, dict) or not rule_set.get("tag"):
            raise ValueError("every route.rule_set entry must have a tag")
        tag = str(rule_set["tag"])
        if tag in rule_set_tags:
            raise ValueError(f"duplicate route.rule_set tag: {tag}")
        rule_set_tags.add(tag)
        if rule_set.get("type") == "local" and not rule_set.get("path"):
            raise ValueError(f"local rule_set {tag!r} must have a path")
        if rule_set.get("type") == "remote" and not rule_set.get("url"):
            raise ValueError(f"remote rule_set {tag!r} must have a url")

    exclude_sets = tun.get("route_exclude_address_set", [])
    if not isinstance(exclude_sets, list):
        raise ValueError("tun.route_exclude_address_set must be a list")
    missing_sets = [tag for tag in exclude_sets if tag not in rule_set_tags]
    if missing_sets:
        raise ValueError(
            f"tun.route_exclude_address_set references undefined rule_set tags: {missing_sets}"
        )

    rules = route.get("rules", [])
    if not isinstance(rules, list):
        raise ValueError("route.rules must be a list")
    for rule in rules:
        if not isinstance(rule, dict):
            raise ValueError("each route.rules entry must be an object")
        outbound = rule.get("outbound")
        if outbound is not None and outbound not in outbounds:
            raise ValueError(f"route rule references unknown outbound: {outbound!r}")
    final = route.get("final")
    if final is not None and final not in outbounds:
        raise ValueError(f"route.final references unknown outbound: {final!r}")

    has_port53_uplink = any(
        r.get("outbound") == "uplink" and 53 in (r.get("port") or [])
        for r in rules
    )
    if not has_port53_uplink:
        raise ValueError("route.rules must bypass port 53 to 'uplink'")
    has_atrust_bypass = any(
        r.get("outbound") == "uplink"
        and any("aTrust" in p for p in (r.get("process_path_regex") or []))
        for r in rules
    )
    if not has_atrust_bypass:
        raise ValueError("route.rules must bypass aTrust processes to 'uplink'")
    if not all(cidr in excludes for cidr in TAILSCALE_IPv4_EXCLUDES):
        raise ValueError("route_exclude_address must include Tailscale CGNAT range")
    if has_v6_route and not all(cidr in excludes for cidr in DEFAULT_TAILSCALE_IPV6_EXCLUDES):
        raise ValueError("route_exclude_address must include Tailscale ULA range")

    sniff_indices = [
        idx for idx, r in enumerate(rules)
        if r.get("action") == "sniff"
    ]
    sniff_index = sniff_indices[0] if sniff_indices else None
    domain_rule_indices = [
        idx for idx, r in enumerate(rules)
        if r.get("domain_suffix") or r.get("domain") or r.get("domain_keyword")
    ]
    if domain_rule_indices and (sniff_index is None or sniff_index >= min(domain_rule_indices)):
        raise ValueError("route.rules must sniff before any domain rule in TUN mode")

    geoip_excluded = "geoip-cn" in exclude_sets
    geoip_rule_indices = [
        idx for idx, r in enumerate(rules)
        if "geoip-cn" in (r.get("rule_set") or [])
    ]
    blocked_rule_indices = [
        idx for idx, r in enumerate(rules)
        if r.get("outbound") == "existing-core"
        and (r.get("domain_suffix") or r.get("domain"))
    ]
    if blocked_rule_indices:
        if geoip_excluded:
            raise ValueError(
                "blocked-domain rules cannot work while geoip-cn is excluded from TUN routes; "
                "use GEOIP_CN_MODE=route"
            )
        if sniff_index is None or sniff_index >= min(blocked_rule_indices):
            raise ValueError("blocked-domain rules must come after the sniff action")
        if len(blocked_rule_indices) > 1:
            raise ValueError("only one blocked-domain rule is supported")
    if geoip_rule_indices:
        if geoip_excluded:
            raise ValueError(
                "route.rules cannot route geoip-cn while tun.route_exclude_address_set excludes it"
            )
        if len(geoip_rule_indices) > 1:
            raise ValueError("only one geoip-cn route rule is supported")
        geoip_rule_index = geoip_rule_indices[0]
        geoip_rule = rules[geoip_rule_index]
        if geoip_rule.get("outbound") != "uplink":
            raise ValueError(
                "geoip-cn route rule must use outbound 'uplink' (bound to the physical NIC) "
                "to avoid looping back into TUN"
            )
        if sniff_index is None or sniff_index >= geoip_rule_index:
            raise ValueError("geoip-cn route rule must come after the sniff action")
        if blocked_rule_indices and max(blocked_rule_indices) >= geoip_rule_index:
            raise ValueError("blocked-domain rules must come before the geoip-cn route rule")
    elif not geoip_excluded and "geoip-cn" in rule_set_tags:
        raise ValueError(
            "rule_set 'geoip-cn' is defined but neither excluded nor routed; "
            "add a geoip-cn route rule or set GEOIP_CN_MODE=exclude/off"
        )


def _split_words(raw: str | None) -> list[str]:
    if not raw:
        return []
    return [w for w in raw.split() if w]


def main(argv: list[str] | None = None) -> int:
    repo_root = Path(__file__).resolve().parents[1]
    parser = argparse.ArgumentParser(
        description="Render macOS sing-box TUN coexistence configs from coexist.env / CLI flags."
    )
    parser.add_argument(
        "--env-file",
        default=str(repo_root / "coexist.env"),
        help="Path to coexist.env (defaults to ./coexist.env if present)",
    )
    parser.add_argument(
        "--profile",
        default=None,
        help="Network profile: auto | base | <name> (overrides COEXIST_PROFILE)",
    )
    parser.add_argument(
        "--output",
        default=None,
        help="Output path for rendered TUN config JSON (defaults to TUN_CONFIG or configs/tun.json)",
    )
    parser.add_argument(
        "--state-output",
        default=None,
        help="Output path for resolved runtime.env (defaults to RUNTIME_STATE or next to TUN config)",
    )
    parser.add_argument(
        "--canary-output",
        default=None,
        help="Output path for single-/32 canary config JSON (defaults to CANARY_CONFIG when set)",
    )
    parser.add_argument(
        "--core-egress-output",
        default="",
        help="Optional output path for core-egress.json sidecar",
    )
    parser.add_argument(
        "--blocked-ruleset-output",
        default=None,
        help="Output path for generated blocked-domain source rule-set (defaults to BLOCKED_RULESET_PATH)",
    )
    parser.add_argument(
        "--core-blocked-snippet-output",
        default=None,
        help="Output path for core-side blocked-domain snippet (defaults to CORE_BLOCKED_SNIPPET_PATH)",
    )
    parser.add_argument("--uplink-interface", default=None)
    parser.add_argument("--core-host", default=None)
    parser.add_argument("--core-port", type=int, default=None)
    parser.add_argument("--geoip-cn-path", default=None)
    parser.add_argument(
        "--auto-detect-dns",
        action="store_true",
        help="Append current macOS scutil --dns IPv4 nameservers to route_exclude_address",
    )
    parser.add_argument(
        "--detect-profile",
        action="store_true",
        help="Print the selected network profile for the current network and exit",
    )
    parser.add_argument(
        "--detect-json",
        action="store_true",
        help="Print detected network context and selected profile as JSON and exit",
    )
    parser.add_argument(
        "--fingerprint",
        action="store_true",
        help="Print the effective runtime fingerprint for change detection and exit",
    )
    parser.add_argument(
        "--check-only",
        metavar="CONFIG_JSON",
        help="Validate an existing TUN config JSON against coexistence invariants and exit",
    )
    args = parser.parse_args(argv)

    if args.check_only:
        data = json.loads(Path(args.check_only).expanduser().read_text(encoding="utf-8"))
        validate_tun_config(data)
        print(f"[OK] coexistence invariants verified: {args.check_only}")
        return 0

    env = load_env_file(Path(args.env_file).expanduser())
    profiles_dir_raw = (env.get("PROFILES_DIR") or "./profiles").strip() or "./profiles"
    profiles_dir = resolve_env_path(profiles_dir_raw, repo_root)
    profiles = _load_profiles(profiles_dir)
    atrust_probes = _split_words(env.get("ATRUST_PROBE_IPS"))

    requested = args.profile
    if requested is None:
        requested = (
            os.environ.get("COEXIST_PROFILE")
            or env.get("COEXIST_PROFILE")
            or ("auto" if profiles else "base")
        )
    requested = requested.strip() or "base"
    if requested.lower() in ("default", "none"):
        requested = "base"
    detect_mode = args.detect_profile or args.detect_json
    if detect_mode and args.profile is None and not os.environ.get("COEXIST_PROFILE"):
        requested = "auto"

    need_ssid = args.detect_json or any("MATCH_SSID" in p for p in profiles.values())
    context: dict[str, Any] | None = None
    if requested.lower() == "auto" or detect_mode:
        context = detect_network_context(atrust_probes, include_ssid=need_ssid)

    if requested.lower() == "auto":
        require_match = (env.get("PROFILE_REQUIRE_MATCH") or "").strip().lower() in (
            "1",
            "true",
            "yes",
            "on",
        )
        profile_name, profile_env, specificity = select_profile(
            profiles, context or {}, require_match=require_match
        )
        profile_source = "auto"
        profile_matched = profile_name != "base"
    elif requested == "base":
        profile_name, profile_env, specificity = "base", {}, 0
        profile_source = "base"
        profile_matched = False
    else:
        if requested not in profiles:
            raise ValueError(
                f"unknown network profile {requested!r}; available: {sorted(profiles) or ['<none>']}"
            )
        profile_name, profile_env, specificity = requested, dict(profiles[requested]), 0
        profile_source = "profile"
        profile_matched = True

    merged = dict(env)
    for key, value in profile_env.items():
        if key.startswith("MATCH_"):
            continue
        merged[key] = value

    if args.uplink_interface is not None:
        merged["UPLINK_INTERFACE"] = args.uplink_interface
    if args.core_host is not None:
        merged["CORE_HOST"] = args.core_host
    if args.core_port is not None:
        merged["CORE_PORT"] = str(args.core_port)
    if args.geoip_cn_path is not None:
        merged["GEOIP_CN_PATH"] = args.geoip_cn_path

    if _needs_network_context(merged) and context is None:
        context = detect_network_context(atrust_probes, include_ssid=need_ssid)

    effective = resolve_effective_env(merged, context or {})

    geoip_cn_path = (effective.get("GEOIP_CN_PATH") or "").strip()
    geoip_base = Path.cwd() if args.geoip_cn_path is not None else repo_root
    if geoip_cn_path and geoip_cn_path.lower() != "none":
        resolved_geoip = resolve_env_path(geoip_cn_path, geoip_base)
        if not resolved_geoip.is_file():
            raise ValueError(f"GEOIP_CN_PATH does not point to a readable file: {resolved_geoip}")
        geoip_cn_path = str(resolved_geoip)
        effective["GEOIP_CN_PATH"] = geoip_cn_path

    system_dns = _split_words(effective.get("SYSTEM_DNS_IPS"))
    if args.auto_detect_dns:
        system_dns = _dedupe(system_dns + detect_system_dns())
        effective["SYSTEM_DNS_IPS"] = " ".join(system_dns)
    blocked_domains = normalize_blocked_domains(effective.get("BLOCKED_DOMAINS") or "")
    effective["BLOCKED_DOMAINS"] = " ".join(blocked_domains)

    fingerprint = compute_fingerprint(
        profile=profile_name,
        source=profile_source,
        context=context,
        effective_env=effective,
    )

    if args.detect_profile:
        print(profile_name)
        return 0
    if args.detect_json:
        payload = {
            "requested": requested,
            "profile": profile_name,
            "matched": profile_matched,
            "specificity": specificity,
            "source": profile_source,
            "fingerprint": fingerprint,
            "context": context or {},
            "blocked_domains": blocked_domains,
            "geoip_cn_mode": effective.get("GEOIP_CN_MODE"),
            "uplink_interface": effective.get("UPLINK_INTERFACE"),
        }
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return 0
    if args.fingerprint:
        print(fingerprint)
        return 0

    uplink = effective["UPLINK_INTERFACE"]
    core_host = effective.get("CORE_HOST") or "127.0.0.1"
    core_port = int(effective.get("CORE_PORT") or 7890)
    tun_ipv4 = effective.get("TUN_IPV4") or "172.31.255.1/30"
    tun_ipv6 = (effective.get("TUN_IPV6") or "").strip() or None
    corp_domains = _split_words(effective.get("CORP_DOMAINS"))
    corp_public_cidrs = _split_words(effective.get("CORP_PUBLIC_CIDRS"))
    extra_processes = _split_words(effective.get("EXTRA_PROCESS_NAMES"))
    custom_tailscale_v6 = _split_words(effective.get("TAILSCALE_IPV6_EXCLUDES"))
    bin_name = Path(effective.get("SINGBOX_BIN") or "sing-box").name
    if bin_name and bin_name != "sing-box":
        extra_processes = _dedupe(extra_processes + [bin_name])

    cfg = build_tun_config(
        uplink_interface=uplink,
        core_host=core_host,
        core_port=core_port,
        tun_ipv4=tun_ipv4,
        tun_ipv6=tun_ipv6,
        system_dns_ips=system_dns,
        corp_domains=corp_domains,
        corp_public_cidrs=corp_public_cidrs,
        extra_process_names=extra_processes,
        tailscale_ipv6_excludes=custom_tailscale_v6,
        geoip_cn_path=geoip_cn_path,
        geoip_cn_mode=str(effective.get("GEOIP_CN_MODE") or "exclude"),
        blocked_domains=blocked_domains,
    )

    if args.output is not None:
        out_path = Path(args.output).expanduser()
    elif effective.get("TUN_CONFIG", "").strip():
        out_path = resolve_env_path(effective["TUN_CONFIG"].strip(), repo_root)
    else:
        out_path = repo_root / "configs" / "tun.json"
    _atomic_write_text(out_path, json.dumps(cfg, indent=2, ensure_ascii=False) + "\n")
    print(
        f"[OK] wrote TUN config -> {out_path} (profile={profile_name}, uplink={uplink}, "
        f"dns_excludes={len(system_dns)}, geoip={effective.get('GEOIP_CN_MODE')}, "
        f"blocked={len(blocked_domains)})"
    )

    if args.state_output is not None:
        state_path: Path | None = (
            Path(args.state_output).expanduser() if args.state_output else None
        )
    elif effective.get("RUNTIME_STATE", "").strip():
        state_path = resolve_env_path(effective["RUNTIME_STATE"].strip(), repo_root)
    else:
        state_path = out_path.parent / "runtime.env"
    if state_path is not None:
        state_text = render_runtime_env(
            active_profile=profile_name,
            profile_source=profile_source,
            matched=profile_matched,
            context=context or {},
            effective_env=effective,
            fingerprint=fingerprint,
        )
        _atomic_write_text(state_path, state_text)
        print(f"[OK] wrote runtime state -> {state_path} (profile={profile_name})")

    blocked_ruleset_output = args.blocked_ruleset_output
    if blocked_ruleset_output is None and effective.get("BLOCKED_RULESET_PATH", "").strip():
        blocked_ruleset_output = str(
            resolve_env_path(effective["BLOCKED_RULESET_PATH"].strip(), repo_root)
        )
    elif blocked_ruleset_output is None and blocked_domains:
        blocked_ruleset_output = str(repo_root / "rulesets" / "blocked-domains.json")

    core_snippet_output = args.core_blocked_snippet_output
    if core_snippet_output is None and effective.get("CORE_BLOCKED_SNIPPET_PATH", "").strip():
        core_snippet_output = str(
            resolve_env_path(effective["CORE_BLOCKED_SNIPPET_PATH"].strip(), repo_root)
        )
    elif core_snippet_output is None and blocked_domains:
        core_snippet_output = str(repo_root / "rulesets" / "core-blocked-snippet.json")

    if core_snippet_output and not blocked_ruleset_output:
        blocked_ruleset_output = str(repo_root / "rulesets" / "blocked-domains.json")

    blocked_path: Path | None = None
    if blocked_ruleset_output:
        blocked_path = Path(blocked_ruleset_output).expanduser()
        ruleset_rules: list[dict[str, Any]] = []
        if blocked_domains:
            ruleset_rules.append({"domain_suffix": blocked_domains})
        _atomic_write_text(
            blocked_path,
            json.dumps(
                {"version": 3, "rules": ruleset_rules}, indent=2, ensure_ascii=False
            )
            + "\n",
        )
        print(
            f"[OK] wrote blocked rule-set -> {blocked_path} "
            f"({len(blocked_domains)} domain suffix(es))"
        )

    if core_snippet_output:
        assert blocked_path is not None
        snippet = {
            "route": {
                "rule_set": [
                    {
                        "type": "local",
                        "tag": "blocked-domains",
                        "format": "source",
                        "path": str(blocked_path.resolve()),
                    }
                ],
                "rules": [
                    {"action": "sniff", "timeout": "300ms"},
                    {
                        "rule_set": ["blocked-domains"],
                        "outbound": effective.get("CORE_BLOCKED_OUTBOUND") or "proxy",
                    },
                ],
            }
        }
        spath = Path(core_snippet_output).expanduser()
        _atomic_write_text(spath, json.dumps(snippet, indent=2, ensure_ascii=False) + "\n")
        print(f"[OK] wrote core blocked-domain snippet -> {spath}")

    canary_output = args.canary_output
    if canary_output is None and effective.get("CANARY_CONFIG", "").strip():
        canary_output = str(resolve_env_path(effective["CANARY_CONFIG"].strip(), repo_root))
    if canary_output:
        canary_cfg = build_canary_config(
            canary_ip=effective.get("CANARY_IP") or "142.251.154.120",
            tun_ipv4=tun_ipv4,
            core_host=core_host,
            core_port=core_port,
        )
        cpath = Path(canary_output).expanduser()
        _atomic_write_text(cpath, json.dumps(canary_cfg, indent=2, ensure_ascii=False) + "\n")
        print(f"[OK] wrote canary config -> {cpath}")

    if args.core_egress_output:
        epath = Path(args.core_egress_output).expanduser()
        _atomic_write_text(epath, json.dumps({"bind_interface": uplink}, indent=2) + "\n")
        print(f"[OK] wrote core-egress sidecar -> {epath}")

    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (OSError, ValueError) as exc:
        print(f"[FAIL] {exc}", file=sys.stderr)
        raise SystemExit(2)
