#!/usr/bin/env python3
"""Render and validate macOS sing-box TUN coexistence configs from coexist.env / CLI flags.

Zero third-party dependencies (Python 3 stdlib only). Never reads personal subscriptions
or proxy credentials; generates only the TUN frontend and optional core-egress sidecar.
"""

from __future__ import annotations

import argparse
import ipaddress
import json
from pathlib import Path
import re
import shlex
import subprocess
import sys
from typing import Any

UPLINK_RE = re.compile(r"^en[0-9]+$")
REMOTE_GEOIP_CN_URL = (
    "https://raw.githubusercontent.com/SagerNet/sing-geoip/rule-set/geoip-cn.srs"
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


def validate_egress_interface(interface: str) -> str:
    if not UPLINK_RE.fullmatch(interface):
        raise ValueError(
            f"uplink interface must be a macOS physical en* interface (e.g. en0), got {interface!r}"
        )
    return interface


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

    excludes = list(MANDATORY_IPV4_EXCLUDES) + list(DEFAULT_TAILSCALE_IPV6_EXCLUDES)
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
        "route_address": ["0.0.0.0/0", "2000::/3"] if tun_ipv6 else ["0.0.0.0/0"],
        "route_exclude_address": excludes,
        "udp_timeout": udp_timeout,
        "udp_nat_max": udp_nat_max,
    }

    rule_sets: list[dict[str, Any]] = []
    geoip_mode = geoip_cn_path.strip()
    if geoip_mode.lower() != "none":
        inbound["route_exclude_address_set"] = ["geoip-cn"]
        if geoip_mode:
            expanded = str(Path(geoip_mode).expanduser())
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

    route_section: dict[str, Any] = {
        "auto_detect_interface": False,
        "rules": [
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
            {
                "domain_suffix": domains,
                "outbound": "native",
            },
        ],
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
    if not all(cidr in excludes for cidr in DEFAULT_TAILSCALE_IPV6_EXCLUDES):
        raise ValueError("route_exclude_address must include Tailscale ULA range")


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
        "--output",
        default=None,
        help="Output path for rendered TUN config JSON (defaults to TUN_CONFIG or configs/tun.json)",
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
    uplink = args.uplink_interface or env.get("UPLINK_INTERFACE") or "en0"
    core_host = args.core_host or env.get("CORE_HOST") or "127.0.0.1"
    core_port = args.core_port if args.core_port is not None else int(env.get("CORE_PORT") or 7890)
    tun_ipv4 = env.get("TUN_IPV4") or "172.31.255.1/30"
    tun_ipv6 = env.get("TUN_IPV6") or "fd42:7362:7475::1/126"
    if args.geoip_cn_path is not None:
        geoip_cn_path = args.geoip_cn_path.strip()
        geoip_base = Path.cwd()
    else:
        geoip_cn_path = env.get("GEOIP_CN_PATH", "").strip()
        geoip_base = repo_root
    if geoip_cn_path and geoip_cn_path.lower() != "none":
        resolved_geoip = resolve_env_path(geoip_cn_path, geoip_base)
        if not resolved_geoip.is_file():
            raise ValueError(f"GEOIP_CN_PATH does not point to a readable file: {resolved_geoip}")
        geoip_cn_path = str(resolved_geoip)

    system_dns = _split_words(env.get("SYSTEM_DNS_IPS"))
    if args.auto_detect_dns or not system_dns:
        system_dns = _dedupe(system_dns + detect_system_dns())
    corp_domains = _split_words(env.get("CORP_DOMAINS"))
    corp_public_cidrs = _split_words(env.get("CORP_PUBLIC_CIDRS"))
    extra_processes = _split_words(env.get("EXTRA_PROCESS_NAMES"))
    custom_tailscale_v6 = _split_words(env.get("TAILSCALE_IPV6_EXCLUDES"))
    bin_name = Path(env.get("SINGBOX_BIN") or "sing-box").name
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
    )

    if args.output is not None:
        out_path = Path(args.output).expanduser()
    elif env.get("TUN_CONFIG", "").strip():
        out_path = resolve_env_path(env["TUN_CONFIG"].strip(), repo_root)
    else:
        out_path = repo_root / "configs" / "tun.json"
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(cfg, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"[OK] wrote TUN config -> {out_path} (uplink={uplink}, dns_excludes={len(system_dns)})")

    canary_output = args.canary_output
    if canary_output is None and env.get("CANARY_CONFIG", "").strip():
        canary_output = str(resolve_env_path(env["CANARY_CONFIG"].strip(), repo_root))
    if canary_output:
        canary_cfg = build_canary_config(
            canary_ip=env.get("CANARY_IP") or "142.251.154.120",
            tun_ipv4=tun_ipv4,
            core_host=core_host,
            core_port=core_port,
        )
        cpath = Path(canary_output).expanduser()
        cpath.parent.mkdir(parents=True, exist_ok=True)
        cpath.write_text(json.dumps(canary_cfg, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        print(f"[OK] wrote canary config -> {cpath}")

    if args.core_egress_output:
        epath = Path(args.core_egress_output).expanduser()
        epath.parent.mkdir(parents=True, exist_ok=True)
        epath.write_text(
            json.dumps({"bind_interface": uplink}, indent=2) + "\n",
            encoding="utf-8",
        )
        print(f"[OK] wrote core-egress sidecar -> {epath}")

    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (OSError, ValueError) as exc:
        print(f"[FAIL] {exc}", file=sys.stderr)
        raise SystemExit(2)
