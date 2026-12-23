import importlib.util
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import unittest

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
        for path in REPO_ROOT.rglob("*"):
            if not path.is_file() or ".git" in path.parts or "__pycache__" in path.parts:
                continue
            text = path.read_text("utf-8", errors="ignore")
            self.assertIsNone(
                pattern.search(text),
                f"hardcoded /Users/<name>/ path found in {path.relative_to(REPO_ROOT)}",
            )


if __name__ == "__main__":
    unittest.main()
