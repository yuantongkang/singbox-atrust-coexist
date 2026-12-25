import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import unittest
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parents[1]


def load_render_module():
    spec = importlib.util.spec_from_file_location(
        "render_config", REPO_ROOT / "scripts" / "render-config.py"
    )
    mod = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(mod)
    return mod


RENDER = load_render_module()


class TemplateAndValidatorTests(unittest.TestCase):
    def test_example_configs_are_valid_json_and_meet_invariants(self):
        tun_cfg = json.loads((REPO_ROOT / "configs" / "tun.example.json").read_text("utf-8"))
        RENDER.validate_tun_config(tun_cfg)

        egress = json.loads((REPO_ROOT / "configs" / "core-egress.example.json").read_text("utf-8"))
        self.assertEqual(RENDER.validate_egress_interface(egress["bind_interface"]), "en0")

        canary = json.loads((REPO_ROOT / "configs" / "canary.example.json").read_text("utf-8"))
        self.assertEqual(len(canary["inbounds"]), 1)
        self.assertEqual(canary["inbounds"][0]["dns_mode"], "disabled")
        self.assertEqual(len(canary["inbounds"][0]["route_address"]), 1)
        self.assertTrue(canary["inbounds"][0]["route_address"][0].endswith("/32"))

        core = json.loads((REPO_ROOT / "configs" / "core-snippet.example.json").read_text("utf-8"))
        self.assertFalse(core["route"]["auto_detect_interface"])
        core_outs = {o["tag"]: o for o in core["outbounds"]}
        self.assertEqual(core_outs["direct"].get("bind_interface"), "en0")
        self.assertEqual(core_outs["proxy"].get("bind_interface"), "en0")
        self.assertNotIn("bind_interface", core_outs["direct-native"])

        single = json.loads((REPO_ROOT / "configs" / "single-process.example.json").read_text("utf-8"))
        self.assertEqual({i["type"] for i in single["inbounds"]}, {"mixed", "tun"})
        tun_in = next(i for i in single["inbounds"] if i["type"] == "tun")
        self.assertEqual(tun_in["dns_mode"], "disabled")
        self.assertFalse(tun_in["strict_route"])
        self.assertFalse(single["route"]["auto_detect_interface"])

    def test_build_tun_config_modes_and_normalization(self):
        cfg = RENDER.build_tun_config(
            uplink_interface="en7",
            core_port=17890,
            system_dns_ips=["223.5.5.5", "119.29.29.29", "223.5.5.5"],
            corp_domains=["corp.example.com"],
            corp_public_cidrs=["203.0.113.5", "198.51.100.0/24"],
            extra_process_names=["sing-box-v1.14.8"],
            geoip_cn_path="/tmp/geoip-cn.srs",
        )
        tun = cfg["inbounds"][0]
        self.assertIn("223.5.5.5/32", tun["route_exclude_address"])
        self.assertIn("119.29.29.29/32", tun["route_exclude_address"])
        self.assertIn("203.0.113.5/32", tun["route_exclude_address"])
        self.assertIn("198.51.100.0/24", tun["route_exclude_address"])
        self.assertIn("100.64.0.0/10", tun["route_exclude_address"])
        self.assertIn("fd7a:115c:a1e0::/48", tun["route_exclude_address"])
        self.assertEqual(tun["route_exclude_address"].count("223.5.5.5/32"), 1)
        self.assertEqual(cfg["route"]["rule_set"][0]["type"], "local")
        self.assertEqual(cfg["route"]["rule_set"][0]["path"], "/tmp/geoip-cn.srs")
        uplink = next(o for o in cfg["outbounds"] if o["tag"] == "uplink")
        self.assertEqual(uplink["bind_interface"], "en7")
        core = next(o for o in cfg["outbounds"] if o["tag"] == "existing-core")
        self.assertEqual(core["server_port"], 17890)

        cfg_none = RENDER.build_tun_config(geoip_cn_path="none")
        self.assertNotIn("route_exclude_address_set", cfg_none["inbounds"][0])
        self.assertNotIn("rule_set", cfg_none["route"])

    def test_rejects_unsafe_interfaces_and_broken_invariants(self):
        for bad_if in ("utun9", "feth0", "lo0", "", "en0;rm"):
            with self.assertRaises(ValueError):
                RENDER.validate_egress_interface(bad_if)

        with self.assertRaises(ValueError):
            RENDER.build_canary_config(canary_ip="10.0.0.1")

        base = RENDER.build_tun_config()
        for mutator in (
            lambda c: c["inbounds"][0].__setitem__("strict_route", True),
            lambda c: c["inbounds"][0].__setitem__("dns_mode", "hijack"),
            lambda c: c["inbounds"][0]["route_exclude_address"].remove("198.18.0.0/15"),
            lambda c: c["inbounds"][0]["route_exclude_address"].remove("2.0.0.0/16"),
            lambda c: c["inbounds"][0]["route_exclude_address"].remove("100.64.0.0/10"),
            lambda c: c["inbounds"][0]["route_exclude_address"].remove("fd7a:115c:a1e0::/48"),
            lambda c: c["route"].__setitem__("auto_detect_interface", True),
            lambda c: c["outbounds"][0].__setitem__("bind_interface", "en0"),
        ):
            broken = json.loads(json.dumps(base))
            mutator(broken)
            with self.assertRaises(ValueError):
                RENDER.validate_tun_config(broken)

    def test_parse_scutil_dns_extracts_unique_public_ipv4(self):
        sample = """
resolver #1
  nameserver[0] : 223.5.5.5
  nameserver[1] : 119.29.29.29
  nameserver[2] : 10.0.0.1
  nameserver[3] : 127.0.0.1
  nameserver[4] : 2400:3200::1
resolver #2
  nameserver[0] : 223.5.5.5
"""
        self.assertEqual(RENDER.parse_scutil_dns(sample), ["223.5.5.5", "119.29.29.29"])

    def test_cli_renders_and_checks_end_to_end(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            env_file = tmp_path / "coexist.env"
            env_file.write_text(
                "\n".join(
                    [
                        'UPLINK_INTERFACE="en0"',
                        'CORE_PORT="7890"',
                        'COEXIST_PROFILE="base"',
                        'SYSTEM_DNS_IPS="223.5.5.5 119.29.29.29"',
                        'CORP_DOMAINS="corp.example.com"',
                        'CORP_PUBLIC_CIDRS="203.0.113.0/24"',
                        'GEOIP_CN_PATH=""',
                    ]
                )
                + "\n",
                encoding="utf-8",
            )
            tun_out = tmp_path / "tun.json"
            canary_out = tmp_path / "canary.json"
            egress_out = tmp_path / "core-egress.json"

            rc = RENDER.main(
                [
                    "--env-file",
                    str(env_file),
                    "--output",
                    str(tun_out),
                    "--canary-output",
                    str(canary_out),
                    "--core-egress-output",
                    str(egress_out),
                ]
            )
            self.assertEqual(rc, 0)
            self.assertEqual(RENDER.main(["--check-only", str(tun_out)]), 0)
            self.assertEqual(json.loads(egress_out.read_text("utf-8")), {"bind_interface": "en0"})
            self.assertTrue(canary_out.is_file())

    def test_tailscale_ipv6_excludes_are_normalized_and_deduped(self):
        cfg = RENDER.build_tun_config(
            tailscale_ipv6_excludes=[
                "fd7a:115c:a1e0:0:1::/64",
                "fd7a:115c:a1e0:0:1::/64",
            ]
        )
        excludes = cfg["inbounds"][0]["route_exclude_address"]
        self.assertIn("fd7a:115c:a1e0::/64", excludes)
        self.assertEqual(excludes.count("fd7a:115c:a1e0::/64"), 1)

    def test_env_paths_are_resolved_against_repo_root(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            geoip = tmp_path / "geoip-cn.srs"
            geoip.write_bytes(b"fixture")
            tun_out = tmp_path / "tun.json"
            canary_out = tmp_path / "canary.json"
            geoip_rel = os.path.relpath(geoip, REPO_ROOT)
            env_file = tmp_path / "coexist.env"
            env_file.write_text(
                "\n".join(
                    [
                        f'TUN_CONFIG="{tun_out}" # rendered TUN file',
                        f"CANARY_CONFIG='{canary_out}'",
                        f'GEOIP_CN_PATH="{geoip_rel}"',
                        'COEXIST_PROFILE="base"',
                        'UPLINK_INTERFACE="en7" # active NIC',
                        'SYSTEM_DNS_IPS="223.5.5.5 119.29.29.29"',
                    ]
                )
                + "\n",
                encoding="utf-8",
            )

            self.assertEqual(RENDER.main(["--env-file", str(env_file)]), 0)
            self.assertTrue(tun_out.is_file())
            self.assertTrue(canary_out.is_file())
            tun_cfg = json.loads(tun_out.read_text("utf-8"))
            self.assertEqual(
                tun_cfg["route"]["rule_set"][0]["path"],
                str(geoip.resolve()),
            )
            uplink = next(o for o in tun_cfg["outbounds"] if o["tag"] == "uplink")
            self.assertEqual(uplink["bind_interface"], "en7")

    def test_cli_rejects_missing_local_geoip_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            env_file = tmp_path / "coexist.env"
            env_file.write_text(
                "\n".join(
                    [
                        f'TUN_CONFIG="{tmp_path / "tun.json"}"',
                        'COEXIST_PROFILE="base"',
                        'GEOIP_CN_PATH="missing-geoip-cn.srs"',
                    ]
                )
                + "\n",
                encoding="utf-8",
            )
            with self.assertRaisesRegex(ValueError, "GEOIP_CN_PATH"):
                RENDER.main(["--env-file", str(env_file)])

    def test_validator_rejects_broken_route_references_and_cidrs(self):
        base = RENDER.build_tun_config()
        mutations = (
            lambda c: c["inbounds"][0]["route_address"].remove("0.0.0.0/0"),
            lambda c: c["inbounds"][0]["route_exclude_address"].append("not-a-cidr"),
            lambda c: c["inbounds"][0].__setitem__("route_exclude_address_set", ["missing"]),
            lambda c: c["route"]["rules"][0].__setitem__("outbound", "missing"),
            lambda c: c["route"].__setitem__("final", "missing"),
            lambda c: c["route"]["rule_set"][0].__delitem__("url"),
            lambda c: next(o for o in c["outbounds"] if o["tag"] == "existing-core").__setitem__(
                "server_port", 0
            ),
        )
        for mutator in mutations:
            broken = json.loads(json.dumps(base))
            mutator(broken)
            with self.assertRaises(ValueError):
                RENDER.validate_tun_config(broken)


class NetworkProfileTests(unittest.TestCase):
    @staticmethod
    def office_context(**overrides):
        ctx = {
            "default_interface": "en7",
            "gateway": "172.16.32.1",
            "ipv6_available": False,
            "system_dns": ["223.5.5.5", "119.29.29.29"],
            "atrust_interface": "utun5",
            "atrust_online": True,
            "tailscale_interface": "utun3",
            "ssid": "OfficeWiFi",
        }
        ctx.update(overrides)
        return ctx

    @staticmethod
    def home_context(**overrides):
        ctx = {
            "default_interface": "en0",
            "gateway": "192.168.1.1",
            "ipv6_available": True,
            "system_dns": ["223.5.5.5"],
            "atrust_interface": None,
            "atrust_online": False,
            "tailscale_interface": "utun3",
            "ssid": "HomeWiFi",
        }
        ctx.update(overrides)
        return ctx

    def write_profile_tree(self, tmp_path: Path):
        profiles_dir = tmp_path / "profiles"
        profiles_dir.mkdir()
        (profiles_dir / "office.env").write_text(
            "\n".join(
                [
                    'MATCH_ATRUST="online"',
                    'MATCH_GATEWAY_CIDR="172.16.0.0/12"',
                    'MATCH_IPV6="no"',
                    'UPLINK_INTERFACE="auto"',
                    'SYSTEM_DNS_IPS="auto"',
                    'TUN_IPV6=""',
                    'GEOIP_CN_MODE="route"',
                    'BLOCKED_DOMAINS="douyin.com *.game.example.com Douyin.com"',
                    'CORE_BLOCKED_OUTBOUND="proxy"',
                ]
            )
            + "\n",
            encoding="utf-8",
        )
        (profiles_dir / "home.env").write_text(
            "\n".join(
                [
                    'MATCH_ATRUST="offline"',
                    'MATCH_GATEWAY_CIDR="192.168.0.0/16"',
                    'UPLINK_INTERFACE="auto"',
                    'SYSTEM_DNS_IPS="auto"',
                    'TUN_IPV6="auto"',
                    'GEOIP_CN_MODE="exclude"',
                    'BLOCKED_DOMAINS=""',
                ]
            )
            + "\n",
            encoding="utf-8",
        )
        env_file = tmp_path / "coexist.env"
        env_file.write_text(
            "\n".join(
                [
                    'COEXIST_PROFILE="auto"',
                    f'PROFILES_DIR="{profiles_dir}"',
                    'UPLINK_INTERFACE="auto"',
                    'SYSTEM_DNS_IPS="auto"',
                    'TUN_IPV6="auto"',
                    'TUN_IPV4="172.31.255.1/30"',
                    'CORE_PORT="7890"',
                    'GEOIP_CN_MODE="exclude"',
                    'GEOIP_CN_PATH=""',
                ]
            )
            + "\n",
            encoding="utf-8",
        )
        return env_file

    def test_parse_network_detection_fixtures(self):
        route_sample = """
   route to: default
destination: default
       mask: default
    gateway: 172.16.32.1
  interface: en0
      flags: <UP,GATEWAY,DONE,STATIC,PRCLONING,GLOBAL>
"""
        self.assertEqual(
            RENDER.parse_route_get(route_sample),
            {"gateway": "172.16.32.1", "interface": "en0"},
        )

        self.assertFalse(
            RENDER.parse_ifconfig_global_ipv6(
                "en0: flags=8863<UP>\n\tinet6 fe80::1%en0 prefixlen 64 scopeid 0x5\n"
            )
        )
        self.assertFalse(
            RENDER.parse_ifconfig_global_ipv6(
                "en0: flags=8863<UP>\n\tinet6 fd7a:115c:a1e0::6701:2a17 prefixlen 64\n"
            )
        )
        self.assertTrue(
            RENDER.parse_ifconfig_global_ipv6(
                "en0: flags=8863<UP>\n\tinet6 240e:3b7:1234::1 prefixlen 64 autoconf\n"
            )
        )

        ifconfig_sample = """
utun0: flags=8051<UP,POINTOPOINT,RUNNING,MULTICAST> mtu 1380
\tinet 10.8.76.137 --> 10.8.76.137 netmask 0xffffff00
utun5: flags=8051<UP,POINTOPOINT,RUNNING,MULTICAST> mtu 1280
\tinet 100.64.1.2 --> 100.64.1.2 netmask 0xffffffff
"""
        self.assertEqual(RENDER.parse_ifconfig_tailscale_utun(ifconfig_sample), "utun5")
        self.assertEqual(RENDER.parse_ifconfig_tailscale_utun(""), "")

    def test_profile_matching_conditions_and_specificity(self):
        context = self.office_context()
        full_office = {
            "MATCH_ATRUST": "online",
            "MATCH_GATEWAY_CIDR": "172.16.0.0/12",
            "MATCH_IPV6": "no",
            "MATCH_DEFAULT_INTERFACE": "en0 en7",
            "MATCH_SSID": "OfficeWiFi GuestWiFi",
        }
        matched, specificity = RENDER.evaluate_profile_match(full_office, context)
        self.assertTrue(matched)
        self.assertEqual(specificity, 5)

        for overrides in (
            {"atrust_online": False},
            {"ipv6_available": True},
            {"default_interface": "en9"},
            {"gateway": "192.168.1.1"},
            {"ssid": ""},
        ):
            matched, _ = RENDER.evaluate_profile_match(
                full_office, self.office_context(**overrides)
            )
            self.assertFalse(matched, overrides)

        with self.assertRaises(ValueError):
            RENDER.evaluate_profile_match({"MATCH_ATRUST": "maybe"}, context)
        with self.assertRaises(ValueError):
            RENDER.evaluate_profile_match({"MATCH_GATEWAY_CIDR": "not-a-cidr"}, context)
        with self.assertRaises(ValueError):
            RENDER.evaluate_profile_match({"MATCH_IPV6": "sometimes"}, context)
        with self.assertRaises(ValueError):
            RENDER.evaluate_profile_match({"MATCH_UNKNOWN": "x"}, context)

        profiles = {
            "office": {"MATCH_GATEWAY_CIDR": "172.16.0.0/12"},
            "office_specific": {
                "MATCH_GATEWAY_CIDR": "172.16.0.0/12",
                "MATCH_ATRUST": "online",
            },
            "home": {"MATCH_GATEWAY_CIDR": "192.168.0.0/16"},
        }
        name, env, specificity = RENDER.select_profile(profiles, context)
        self.assertEqual((name, specificity), ("office_specific", 2))
        self.assertEqual(env["MATCH_ATRUST"], "online")

        ambiguous = {
            "a": {"MATCH_GATEWAY_CIDR": "172.16.0.0/12"},
            "b": {"MATCH_GATEWAY_CIDR": "172.16.0.0/16"},
        }
        with self.assertRaisesRegex(ValueError, "ambiguous"):
            RENDER.select_profile(ambiguous, context)

        name, env, specificity = RENDER.select_profile(
            {"home": profiles["home"]}, context
        )
        self.assertEqual((name, env, specificity), ("base", {}, 0))
        with self.assertRaisesRegex(ValueError, "no network profile matched"):
            RENDER.select_profile(
                {"home": profiles["home"]}, context, require_match=True
            )

    def test_resolve_effective_env_auto_values_and_blocked_domains(self):
        base = {
            "UPLINK_INTERFACE": "auto",
            "SYSTEM_DNS_IPS": "auto",
            "TUN_IPV6": "auto",
            "GEOIP_CN_MODE": "exclude",
            "BLOCKED_DOMAINS": "",
        }
        office = dict(
            base,
            TUN_IPV6="",
            GEOIP_CN_MODE="route",
            BLOCKED_DOMAINS="douyin.com *.game.example.com Douyin.com",
        )
        effective = RENDER.resolve_effective_env(office, self.office_context())
        self.assertEqual(effective["UPLINK_INTERFACE"], "en7")
        self.assertEqual(effective["SYSTEM_DNS_IPS"], "223.5.5.5 119.29.29.29")
        self.assertEqual(effective["TUN_IPV6"], "")
        self.assertEqual(effective["GEOIP_CN_MODE"], "route")
        self.assertEqual(
            effective["BLOCKED_DOMAINS"], "douyin.com game.example.com"
        )
        self.assertEqual(effective["CORE_BLOCKED_OUTBOUND"], "proxy")

        home = RENDER.resolve_effective_env(base, self.home_context())
        self.assertEqual(home["UPLINK_INTERFACE"], "en0")
        self.assertEqual(home["TUN_IPV6"], RENDER.DEFAULT_TUN_IPV6)
        self.assertEqual(home["SYSTEM_DNS_IPS"], "223.5.5.5")

        with self.assertRaisesRegex(ValueError, "BLOCKED_DOMAINS requires GEOIP_CN_MODE=route"):
            RENDER.resolve_effective_env(
                dict(base, GEOIP_CN_MODE="exclude", BLOCKED_DOMAINS="douyin.com"),
                self.office_context(),
            )
        with self.assertRaisesRegex(ValueError, "invalid BLOCKED_DOMAINS"):
            RENDER.resolve_effective_env(
                dict(base, BLOCKED_DOMAINS="bad_domain"), self.office_context()
            )
        with self.assertRaisesRegex(ValueError, "not IP addresses"):
            RENDER.resolve_effective_env(
                dict(base, BLOCKED_DOMAINS="1.2.3.4"), self.office_context()
            )
        with self.assertRaisesRegex(ValueError, "GEOIP_CN_MODE"):
            RENDER.resolve_effective_env(
                dict(base, GEOIP_CN_MODE="proxy"), self.office_context()
            )
        with self.assertRaisesRegex(ValueError, "no physical en"):
            RENDER.resolve_effective_env(base, self.office_context(default_interface=""))

    def test_build_tun_config_office_route_mode_with_blocked_domains(self):
        cfg = RENDER.build_tun_config(
            uplink_interface="en7",
            system_dns_ips=["223.5.5.5"],
            corp_domains=["corp.example.com"],
            geoip_cn_mode="route",
            blocked_domains=["Douyin.com", "*.game.example.com", "douyin.com"],
            tun_ipv6=None,
        )
        tun = cfg["inbounds"][0]
        self.assertNotIn("route_exclude_address_set", tun)
        self.assertEqual(tun["address"], ["172.31.255.1/30"])
        self.assertEqual(tun["route_address"], ["0.0.0.0/0"])
        self.assertFalse(any(":" in cidr for cidr in tun["route_exclude_address"]))

        rules = cfg["route"]["rules"]
        sniff_index = next(i for i, r in enumerate(rules) if r.get("action") == "sniff")
        blocked_index = next(
            i
            for i, r in enumerate(rules)
            if r.get("outbound") == "existing-core" and r.get("domain_suffix")
        )
        geoip_index = next(
            i for i, r in enumerate(rules) if "geoip-cn" in (r.get("rule_set") or [])
        )
        corp_index = next(
            i
            for i, r in enumerate(rules)
            if r.get("outbound") == "native" and "corp.example.com" in (r.get("domain_suffix") or [])
        )
        self.assertLess(sniff_index, blocked_index)
        self.assertLess(blocked_index, corp_index)
        self.assertLess(corp_index, geoip_index)
        self.assertEqual(rules[blocked_index]["domain_suffix"], ["douyin.com", "game.example.com"])
        self.assertEqual(rules[geoip_index]["outbound"], "uplink")
        self.assertEqual(cfg["route"]["final"], "existing-core")

        with self.assertRaisesRegex(ValueError, "blocked_domains require geoip_cn_mode='route'"):
            RENDER.build_tun_config(blocked_domains=["douyin.com"])

        cfg_off = RENDER.build_tun_config(
            geoip_cn_mode="off", blocked_domains=["douyin.com"], tun_ipv6=None
        )
        RENDER.validate_tun_config(cfg_off)
        self.assertNotIn("route_exclude_address_set", cfg_off["inbounds"][0])
        self.assertNotIn("rule_set", cfg_off["route"])

    def test_validator_rejects_unsafe_office_rule_ordering(self):
        base = RENDER.build_tun_config(
            geoip_cn_mode="route",
            blocked_domains=["douyin.com"],
            tun_ipv6=None,
        )
        self.assertNotIn("route_exclude_address_set", base["inbounds"][0])

        def block_index(c):
            return next(
                i
                for i, r in enumerate(c["route"]["rules"])
                if r.get("outbound") == "existing-core" and r.get("domain_suffix")
            )

        def drop_sniff(c):
            c["route"]["rules"] = [
                r for r in c["route"]["rules"] if r.get("action") != "sniff"
            ]

        def bubble_geoip_before_blocked(c):
            rules = c["route"]["rules"]
            gi = next(i for i, r in enumerate(rules) if "geoip-cn" in (r.get("rule_set") or []))
            bi = block_index(c)
            geoip_rule = rules.pop(gi)
            rules.insert(bi, geoip_rule)

        mutations = (
            drop_sniff,
            bubble_geoip_before_blocked,
            lambda c: next(
                r for r in c["route"]["rules"] if "geoip-cn" in (r.get("rule_set") or [])
            ).__setitem__("outbound", "native"),
            lambda c: c["route"]["rules"].__setitem__(
                slice(None),
                [
                    r
                    for r in c["route"]["rules"]
                    if "geoip-cn" not in (r.get("rule_set") or [])
                ],
            ),
            lambda c: c["inbounds"][0].__setitem__(
                "route_exclude_address_set", ["geoip-cn"]
            ),
        )
        for mutator in mutations:
            broken = json.loads(json.dumps(base))
            mutator(broken)
            with self.assertRaises(ValueError):
                RENDER.validate_tun_config(broken)

        exclude_base = RENDER.build_tun_config(blocked_domains=[])
        broken = json.loads(json.dumps(exclude_base))
        sniff_index = next(
            i for i, r in enumerate(broken["route"]["rules"]) if r.get("action") == "sniff"
        )
        broken["route"]["rules"].insert(
            sniff_index + 1,
            {"domain_suffix": ["douyin.com"], "outbound": "existing-core"},
        )
        with self.assertRaisesRegex(ValueError, "blocked-domain rules cannot work"):
            RENDER.validate_tun_config(broken)

        broken_v6 = json.loads(json.dumps(base))
        broken_v6["inbounds"][0]["route_address"].append("2000::/3")
        with self.assertRaisesRegex(ValueError, "IPv6 routes"):
            RENDER.validate_tun_config(broken_v6)

    def test_cli_auto_profile_renders_office_and_home_outputs(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            env_file = self.write_profile_tree(tmp_path)
            tun_out = tmp_path / "tun.json"
            state_out = tmp_path / "runtime.env"
            blocked_out = tmp_path / "rulesets" / "blocked-domains.json"
            snippet_out = tmp_path / "rulesets" / "core-blocked-snippet.json"

            with mock.patch.object(
                RENDER, "detect_network_context", return_value=self.office_context()
            ) as detect:
                with contextlib.redirect_stdout(io.StringIO()):
                    rc = RENDER.main(
                        [
                            "--env-file",
                            str(env_file),
                            "--profile",
                            "auto",
                            "--output",
                            str(tun_out),
                            "--state-output",
                            str(state_out),
                            "--blocked-ruleset-output",
                            str(blocked_out),
                            "--core-blocked-snippet-output",
                            str(snippet_out),
                        ]
                    )
                self.assertEqual(rc, 0)
                detect.assert_called_once()

                tun_cfg = json.loads(tun_out.read_text("utf-8"))
                RENDER.validate_tun_config(tun_cfg)
                tun = tun_cfg["inbounds"][0]
                self.assertNotIn("route_exclude_address_set", tun)
                self.assertEqual(tun["route_address"], ["0.0.0.0/0"])
                self.assertEqual(
                    next(o for o in tun_cfg["outbounds"] if o["tag"] == "uplink")["bind_interface"],
                    "en7",
                )
                self.assertIn(
                    {"domain_suffix": ["douyin.com", "game.example.com"], "outbound": "existing-core"},
                    tun_cfg["route"]["rules"],
                )
                self.assertIn(
                    {"rule_set": ["geoip-cn"], "outbound": "uplink"},
                    tun_cfg["route"]["rules"],
                )

                state_text = state_out.read_text("utf-8")
                self.assertIn("COEXIST_ACTIVE_PROFILE=office\n", state_text)
                self.assertIn("COEXIST_PROFILE_MATCHED=1\n", state_text)
                self.assertIn("COEXIST_NET_GATEWAY=172.16.32.1\n", state_text)
                self.assertIn("UPLINK_INTERFACE=en7\n", state_text)
                self.assertIn("SYSTEM_DNS_IPS=223.5.5.5 119.29.29.29\n", state_text)
                self.assertIn("TUN_IPV6=\n", state_text)
                self.assertIn("GEOIP_CN_MODE=route\n", state_text)
                self.assertIn("BLOCKED_DOMAINS=douyin.com game.example.com\n", state_text)
                fingerprint = next(
                    line.split("=", 1)[1]
                    for line in state_text.splitlines()
                    if line.startswith("COEXIST_FINGERPRINT=")
                )

                ruleset = json.loads(blocked_out.read_text("utf-8"))
                self.assertEqual(ruleset["version"], 3)
                self.assertEqual(
                    ruleset["rules"],
                    [{"domain_suffix": ["douyin.com", "game.example.com"]}],
                )
                snippet = json.loads(snippet_out.read_text("utf-8"))
                self.assertEqual(
                    Path(snippet["route"]["rule_set"][0]["path"]).resolve(),
                    blocked_out.resolve(),
                )
                self.assertEqual(snippet["route"]["rules"][0]["action"], "sniff")
                self.assertEqual(
                    snippet["route"]["rules"][1],
                    {"rule_set": ["blocked-domains"], "outbound": "proxy"},
                )

                with contextlib.redirect_stdout(io.StringIO()) as fp_out:
                    self.assertEqual(
                        RENDER.main(
                            ["--env-file", str(env_file), "--profile", "auto", "--fingerprint"]
                        ),
                        0,
                    )
                self.assertEqual(fp_out.getvalue().strip(), fingerprint)

                with contextlib.redirect_stdout(io.StringIO()) as detect_out:
                    self.assertEqual(
                        RENDER.main(
                            ["--env-file", str(env_file), "--profile", "auto", "--detect-json"]
                        ),
                        0,
                    )
                detect_payload = json.loads(detect_out.getvalue())
                self.assertEqual(detect_payload["profile"], "office")
                self.assertTrue(detect_payload["matched"])
                self.assertEqual(detect_payload["uplink_interface"], "en7")
                self.assertEqual(detect_payload["geoip_cn_mode"], "route")
                self.assertEqual(detect_payload["blocked_domains"], ["douyin.com", "game.example.com"])

            with mock.patch.object(
                RENDER, "detect_network_context", return_value=self.home_context()
            ):
                with contextlib.redirect_stdout(io.StringIO()):
                    self.assertEqual(
                        RENDER.main(
                            [
                                "--env-file",
                                str(env_file),
                                "--profile",
                                "auto",
                                "--output",
                                str(tun_out),
                                "--state-output",
                                str(state_out),
                                "--blocked-ruleset-output",
                                str(blocked_out),
                                "--core-blocked-snippet-output",
                                str(snippet_out),
                            ]
                        ),
                        0,
                    )
            home_cfg = json.loads(tun_out.read_text("utf-8"))
            RENDER.validate_tun_config(home_cfg)
            home_tun = home_cfg["inbounds"][0]
            self.assertEqual(home_tun["route_exclude_address_set"], ["geoip-cn"])
            self.assertIn("2000::/3", home_tun["route_address"])
            self.assertNotIn(
                {"rule_set": ["geoip-cn"], "outbound": "uplink"}, home_cfg["route"]["rules"]
            )
            self.assertEqual(json.loads(blocked_out.read_text("utf-8"))["rules"], [])
            home_state = state_out.read_text("utf-8")
            self.assertIn("COEXIST_ACTIVE_PROFILE=home\n", home_state)
            self.assertIn("GEOIP_CN_MODE=exclude\n", home_state)
            self.assertIn(f"TUN_IPV6={RENDER.DEFAULT_TUN_IPV6}\n", home_state)

    def test_profile_examples_parse_and_match_their_intended_network(self):
        profiles_dir = REPO_ROOT / "profiles"
        office = RENDER.load_env_file(profiles_dir / "office.env.example")
        home = RENDER.load_env_file(profiles_dir / "home.env.example")
        office_example_context = self.office_context(gateway="10.12.34.1")
        matched, specificity = RENDER.evaluate_profile_match(office, office_example_context)
        self.assertTrue(matched)
        self.assertGreaterEqual(specificity, 1)
        matched, _ = RENDER.evaluate_profile_match(home, self.home_context())
        self.assertTrue(matched)
        self.assertGreaterEqual(len(office["BLOCKED_DOMAINS"].split()), 5)
        self.assertEqual(office["GEOIP_CN_MODE"], "route")
        self.assertEqual(home["GEOIP_CN_MODE"], "exclude")

        # *.env.example must never be auto-loaded as a live profile.
        loaded = RENDER._load_profiles(profiles_dir)
        self.assertFalse(any(name.endswith(".example") for name in loaded))

    def test_core_snippet_example_sniffs_before_domain_rule(self):
        core = json.loads((REPO_ROOT / "configs" / "core-snippet.example.json").read_text("utf-8"))
        rules = core["route"]["rules"]
        sniff_index = next(i for i, r in enumerate(rules) if r.get("action") == "sniff")
        domain_index = next(
            i for i, r in enumerate(rules) if r.get("domain_suffix") is not None
        )
        self.assertLess(sniff_index, domain_index)


class RepoHygieneTests(unittest.TestCase):
    def run_common_bash(self, script, *args, input_text=None, extra_env=None):
        env = os.environ.copy()
        if extra_env:
            env.update(extra_env)
        return subprocess.run(
            ["/bin/bash", "-c", script, "common-test", str(REPO_ROOT / "scripts" / "common.sh"), *args],
            input=input_text,
            capture_output=True,
            text=True,
            check=True,
            env=env,
        )

    def test_env_parser_handles_inline_comments_and_env_override(self):
        with tempfile.TemporaryDirectory() as tmp:
            env_file = Path(tmp) / "coexist.env"
            env_file.write_text(
                "\n".join(
                    [
                        'COEXIST_TEST_QUOTED="hello # world" # trailing comment',
                        "COEXIST_TEST_UNQUOTED=value # trailing comment",
                        "COEXIST_TEST_OVERRIDE=from-file",
                        'COEXIST_TEST_EMPTY=""',
                    ]
                )
                + "\n",
                encoding="utf-8",
            )
            result = self.run_common_bash(
                'source "$1"; COEXIST_ENV="$2" load_coexist_env; '
                'printf "%s|%s|%s|%s\\n" "$COEXIST_TEST_QUOTED" "$COEXIST_TEST_UNQUOTED" '
                '"$COEXIST_TEST_OVERRIDE" "${COEXIST_TEST_EMPTY:-}"',
                str(env_file),
                extra_env={"COEXIST_TEST_OVERRIDE": "from-env"},
            )
            self.assertEqual(result.stdout.strip(), "hello # world|value|from-env|")

    def test_tailscale_exit_state_uses_json_values(self):
        cases = {
            '{"ExitNodeStatus": null}': "inactive",
            '{"ExitNodeStatus": {}}': "inactive",
            '{"ExitNodeStatus": {"Online": true}}': "active",
            '{"ExitNodeIP": "100.64.0.1"}': "active",
            "not-json": "unknown",
        }
        for payload, expected in cases.items():
            with self.subTest(payload=payload):
                result = self.run_common_bash(
                    'source "$1"; payload="$(</dev/stdin)"; tailscale_exit_state "$payload"',
                    input_text=payload,
                )
                self.assertEqual(result.stdout.strip(), expected)

    def test_zerotier_json_and_dig_parsers(self):
        result = self.run_common_bash(
            'source "$1"; parse_zerotier_states',
            input_text='[{"status":"OK"},{"status":"ACCESS_DENIED"}]',
        )
        self.assertEqual(result.stdout.strip().splitlines(), ["OK", "ACCESS_DENIED"])

        dig_output = (
            "corp.example.com. 60 IN CNAME edge.example.com.\n"
            "edge.example.com. 60 IN A 203.0.113.10\n"
        )
        result = self.run_common_bash(
            'source "$1"; first_a_record',
            input_text=dig_output,
        )
        self.assertEqual(result.stdout.strip(), "203.0.113.10")

    def test_config_helpers_read_rendered_endpoint_and_uplink(self):
        result = self.run_common_bash(
            'source "$1"; config_core_endpoint "$2"; config_uplink_interface "$2"; config_tun_ipv4 "$2"',
            str(REPO_ROOT / "configs" / "tun.example.json"),
        )
        self.assertEqual(result.stdout.strip().splitlines(), ["127.0.0.1 7890", "en0", "172.31.255.1"])

    def test_dns_probe_uses_first_unscoped_ipv4_server(self):
        command = [
            "/bin/bash", "-c", 'source "$1"; first_unscoped_ipv4_dns',
            "dns-probe", str(REPO_ROOT / "scripts" / "common.sh"),
        ]
        for preferred_dns in ("100.100.100.100", "192.0.2.53", ""):
            with self.subTest(preferred_dns=preferred_dns):
                sample = "DNS configuration\n  nameserver[0] : 2001:db8::53\n"
                if preferred_dns:
                    sample += f"  nameserver[1] : {preferred_dns}\n"
                sample += "DNS configuration (for scoped queries)\n  nameserver[0] : 198.51.100.53\n"
                result = subprocess.run(command, input=sample, capture_output=True, text=True, check=True)
                self.assertEqual(result.stdout.strip(), preferred_dns)

    def test_pid_alive_matches_live_and_dead_processes(self):
        result = self.run_common_bash(
            'source "$1"; pid_alive "$$" && printf alive; '
            'if pid_alive 999999; then printf bad; else printf dead; fi'
        )
        self.assertEqual(result.stdout.strip(), "alivedead")

    def test_resolve_repo_path_expands_tilde_and_relative_paths(self):
        result = self.run_common_bash(
            'source "$1"; resolve_repo_path "~/.config/test" ; resolve_repo_path "./configs/tun.json"'
        )
        lines = result.stdout.strip().splitlines()
        self.assertEqual(lines[0], f"{os.environ['HOME']}/.config/test")
        self.assertEqual(lines[1], str(REPO_ROOT / "configs" / "tun.json"))

    def test_runtime_env_loader_overlays_base_env(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            runtime = tmp_path / "runtime.env"
            runtime.write_text(
                "\n".join(
                    [
                        "# generated runtime state",
                        "COEXIST_ACTIVE_PROFILE=office",
                        "COEXIST_TEST_VALUE=office",
                        "COEXIST_TEST_SPACES=one two three",
                    ]
                )
                + "\n",
                encoding="utf-8",
            )
            env_file = tmp_path / "coexist.env"
            env_file.write_text(
                "\n".join(
                    [
                        f'RUNTIME_STATE="{runtime}"',
                        'COEXIST_TEST_VALUE="base"',
                        'COEXIST_TEST_SPACES="base spaces"',
                    ]
                )
                + "\n",
                encoding="utf-8",
            )
            result = self.run_common_bash(
                'source "$1"; COEXIST_ENV="$2" load_active_env; '
                'printf "%s|%s|%s\\n" "$COEXIST_TEST_VALUE" "$COEXIST_ACTIVE_PROFILE" "$COEXIST_TEST_SPACES"',
                str(env_file),
            )
            self.assertEqual(result.stdout.strip(), "office|office|one two three")

    def test_shell_scripts_pass_bash_syntax_check(self):
        scripts = sorted((REPO_ROOT / "scripts").glob("*.sh"))
        self.assertGreaterEqual(len(scripts), 5)
        for script in scripts:
            res = subprocess.run(
                ["/bin/bash", "-n", str(script)],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res.returncode, 0, f"{script.name}: {res.stderr}")

    def test_no_hardcoded_macos_user_home_paths(self):
        pattern = re.compile(r"/Users/[A-Za-z0-9._-]+/")
        local_generated = {
            "coexist.env",
            "configs/tun.json",
            "configs/canary.json",
            "configs/core-egress.json",
            "configs/core.json",
            "configs/runtime.env",
        }
        for path in REPO_ROOT.rglob("*"):
            if not path.is_file():
                continue
            rel = path.relative_to(REPO_ROOT)
            if (
                ".git" in rel.parts
                or "__pycache__" in rel.parts
                or rel.parts[0] == "rulesets"
                or rel.as_posix() in local_generated
                or (rel.parts[0] == "profiles" and len(rel.parts) == 2 and rel.name.endswith(".env"))
            ):
                continue
            text = path.read_text("utf-8", errors="ignore")
            self.assertIsNone(
                pattern.search(text),
                f"hardcoded /Users/<name>/ path found in {rel}",
            )


if __name__ == "__main__":
    unittest.main()
