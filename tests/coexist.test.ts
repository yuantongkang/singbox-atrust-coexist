import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  parseCoexistConfig,
  resolveEffectiveConfig,
  selectProfile,
} from "../src/config.ts";
import { parseIfconfigGlobalIPv6, parseNetworkServiceOrder, parseScutilDns, parseTailscaleStatus } from "../src/network.ts";
import { computeGuardDecision } from "../src/proxy.ts";
import { renderArtifacts, validateTunConfig } from "../src/render.ts";
import type { NetworkContext } from "../src/types.ts";
import { ipv4InCidr, isGlobalIPv6, isPublicIPv4 } from "../src/util.ts";
import { parseYaml } from "../src/yaml.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

function baseContext(overrides?: Partial<NetworkContext>): NetworkContext {
  return {
    default_interface: "en0",
    primary_interface: "en0",
    primary_service: "Wi-Fi",
    gateway: "172.17.32.1",
    ipv6_available: false,
    ipv6_reachable: false,
    system_dns: ["100.100.100.100", "119.29.29.29", "223.5.5.5"],
    atrust_interface: "",
    atrust_online: false,
    tailscale_interface: "utun11",
    tailscale_online: true,
    tailscale_exit_state: "inactive",
    tailscale_online_peers: ["100.116.60.95"],
    zerotier_interfaces: ["feth4412"],
    ssid: "",
    ...overrides,
  };
}

function sampleConfig() {
  const raw = parseYaml(fs.readFileSync(path.join(REPO_ROOT, "coexist.yaml.example"), "utf8"));
  const cfg = parseCoexistConfig(raw);
  // Point office CIDR to 172.17.32.0/22 for test fixture
  cfg.profiles[1].match = { gateway_cidrs: ["172.17.32.0/22"] };
  return cfg;
}

describe("profile matching, rendering, and invariants", () => {
  it("selects office profile by gateway CIDR and renders valid route-mode TUN config", () => {
    const cfg = sampleConfig();
    const ctx = baseContext({ gateway: "172.17.32.1", ipv6_available: false });
    const eff = resolveEffectiveConfig(cfg, path.join(REPO_ROOT, "coexist.yaml"), ctx);

    assert.equal(eff.profile, "office");
    assert.equal(eff.resolved.geoip_cn_mode, "route");
    assert.equal(eff.resolved.tun_ipv6, "");
    assert.ok(eff.resolved.blocked_domains.includes("douyin.com"));

    const artifacts = renderArtifacts(eff, { checkGeoipFile: false });
    assert.deepEqual(validateTunConfig(artifacts.tun_config), []);

    const tun = (artifacts.tun_config.inbounds as any[])[0];
    assert.equal(tun.dns_mode, "disabled");
    assert.equal(tun.strict_route, false);
    assert.equal(tun.route_exclude_address_set, undefined);
    assert.ok(tun.route_exclude_address.includes("2.0.0.0/16"));
    assert.ok(tun.route_exclude_address.includes("198.18.0.0/15"));
    assert.ok(tun.route_exclude_address.includes("100.64.0.0/10"));
    assert.ok(tun.route_exclude_address.includes("119.29.29.29/32"));

    const rules = (artifacts.tun_config.route as any).rules as any[];
    const sniffIdx = rules.findIndex((r) => r.action === "sniff");
    const blockedIdx = rules.findIndex((r) => Array.isArray(r.domain_suffix) && r.outbound === "existing-core");
    const geoipIdx = rules.findIndex((r) => Array.isArray(r.rule_set) && r.rule_set.includes("geoip-cn"));
    assert.ok(sniffIdx >= 0 && blockedIdx > sniffIdx && geoipIdx > blockedIdx);
    assert.equal(rules[geoipIdx].outbound, "uplink");
  });

  it("keeps config_hash identical when aTrust flips online/offline (zero-disruption)", () => {
    const cfg = sampleConfig();
    const offlineCtx = baseContext({ atrust_online: false, atrust_interface: "" });
    const onlineCtx = baseContext({ atrust_online: true, atrust_interface: "utun9" });

    const effOff = resolveEffectiveConfig(cfg, path.join(REPO_ROOT, "coexist.yaml"), offlineCtx);
    const effOn = resolveEffectiveConfig(cfg, path.join(REPO_ROOT, "coexist.yaml"), onlineCtx);

    const artOff = renderArtifacts(effOff, { checkGeoipFile: false });
    const artOn = renderArtifacts(effOn, { checkGeoipFile: false });

    assert.equal(artOff.config_hash, artOn.config_hash);
    assert.notEqual(artOff.context_hash, artOn.context_hash);
  });

  it("selects home profile with exclude mode and IPv6 when at home", () => {
    const cfg = sampleConfig();
    const ctx = baseContext({ gateway: "192.168.1.1", ipv6_available: true, ipv6_reachable: true });
    const eff = resolveEffectiveConfig(cfg, path.join(REPO_ROOT, "coexist.yaml"), ctx);

    assert.equal(eff.profile, "home");
    assert.equal(eff.resolved.geoip_cn_mode, "exclude");
    assert.ok(eff.resolved.tun_ipv6.includes(":"));
    assert.deepEqual(eff.resolved.blocked_domains, []);

    const art = renderArtifacts(eff, { checkGeoipFile: false });
    const tun = (art.tun_config.inbounds as any[])[0];
    assert.deepEqual(tun.route_exclude_address_set, ["geoip-cn"]);
    assert.ok(tun.route_exclude_address.includes("fd7a:115c:a1e0::/48"));
    assert.deepEqual((art.blocked_ruleset as any).rules, []);
  });

  it("fails closed on ambiguous profile tie and on blocked_domains with exclude mode", () => {
    const cfg = sampleConfig();
    cfg.profiles.push({
      name: "office-dup",
      match: { gateway_cidrs: ["172.17.0.0/16"] },
    });
    assert.throws(() => selectProfile(cfg, baseContext({ gateway: "172.17.32.1" })), /Ambiguous profile match/);

    const bad = sampleConfig();
    bad.tun.geoip_cn_mode = "exclude";
    bad.tun.blocked_domains = ["douyin.com"];
    assert.throws(
      () => resolveEffectiveConfig(bad, path.join(REPO_ROOT, "coexist.yaml"), baseContext(), "base"),
      /requires tun\.geoip_cn_mode="route"/,
    );
  });
});

describe("network parsers, CIDR math, and proxy guard decisions", () => {
  it("evaluates IPv4/IPv6 CIDR and public IP checks", () => {
    assert.equal(ipv4InCidr("172.17.32.1", "172.17.32.0/22"), true);
    assert.equal(ipv4InCidr("172.17.36.1", "172.17.32.0/22"), false);
    assert.equal(isPublicIPv4("223.5.5.5"), true);
    assert.equal(isPublicIPv4("100.100.100.100"), false);
    assert.equal(isPublicIPv4("172.24.63.190"), false);
    assert.equal(isGlobalIPv6("2409:8a00::1"), true);
    assert.equal(isGlobalIPv6("fe80::1"), false);
    assert.equal(isGlobalIPv6("fd7a:115c:a1e0::1"), false);
  });

  it("parses scutil DNS, networkserviceorder, global IPv6, and Tailscale JSON", () => {
    const dns = parseScutilDns("nameserver[0] : 100.100.100.100\nnameserver[1] : 192.168.1.1\nnameserver[2] : 223.5.5.5\n");
    assert.deepEqual(dns, ["100.100.100.100", "223.5.5.5"]);

    const order = "(1) Wi-Fi\n(Hardware Port: Wi-Fi, Device: en0)\n(*) Disabled LAN\n(Hardware Port: USB, Device: en5)\n";
    assert.equal(parseNetworkServiceOrder(order, "en0"), "Wi-Fi");
    assert.equal(parseNetworkServiceOrder(order, "en5"), "");

    assert.deepEqual(parseIfconfigGlobalIPv6("\tinet6 fe80::1%en0\n\tinet6 2409:8a00::42 prefixlen 64\n"), [
      "2409:8a00::42",
    ]);

    const ts = parseTailscaleStatus(
      JSON.stringify({
        ExitNodeStatus: null,
        Peer: { a: { Online: true, TailscaleIPs: ["100.116.60.95", "fd7a::1"] } },
      }),
    );
    assert.equal(ts.exit_state, "inactive");
    assert.deepEqual(ts.online_peers, ["100.116.60.95"]);
  });

  it("computes all proxy guard decisions safely", () => {
    const healthyCore = { healthy: true, occupied: true };
    const deadCore = { healthy: false, occupied: false };
    const foreignCore = { healthy: false, occupied: true };

    assert.equal(
      computeGuardDecision(healthyCore, { ok: true, owned: true, enabled: true, pac_enabled: false, foreign_socks: false }, false),
      "ok",
    );
    assert.equal(
      computeGuardDecision(healthyCore, { ok: false, owned: true, enabled: false, pac_enabled: false, foreign_socks: false }, false),
      "repair",
    );
    assert.equal(
      computeGuardDecision(healthyCore, { ok: false, owned: true, enabled: false, pac_enabled: false, foreign_socks: false }, true),
      "paused",
    );
    assert.equal(
      computeGuardDecision(healthyCore, { ok: false, owned: false, enabled: true, pac_enabled: true, foreign_socks: false }, false),
      "foreign-proxy",
    );
    assert.equal(
      computeGuardDecision(deadCore, { ok: true, owned: true, enabled: true, pac_enabled: false, foreign_socks: false }, false),
      "off",
    );
    assert.equal(
      computeGuardDecision(foreignCore, { ok: false, owned: false, enabled: false, pac_enabled: false, foreign_socks: false }, false),
      "unhealthy-or-foreign-core",
    );
  });

  it("contains no hardcoded /Users/<name>/ paths in tracked source or docs", () => {
    const pattern = /\/Users\/[A-Za-z0-9._-]+\//;
    const dirsToScan = ["src", "app", "tests", "docs", "configs"];
    const rootFiles = ["README.md", "coexist.yaml.example", "package.json", "nsh.json", "tsconfig.json"];
    const files: string[] = rootFiles
      .map((f) => path.join(REPO_ROOT, f))
      .filter((f) => fs.existsSync(f));

    for (const d of dirsToScan) {
      const full = path.join(REPO_ROOT, d);
      if (!fs.existsSync(full)) continue;
      for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
        if (entry.name === ".nsh" || entry.name === "__pycache__") continue;
        if (d === "configs" && !entry.name.includes(".example.")) continue;
        const p = path.join(full, entry.name);
        if (entry.isFile()) files.push(p);
      }
    }

    for (const f of files) {
      const text = fs.readFileSync(f, "utf8");
      assert.equal(pattern.test(text), false, `hardcoded user home path found in ${path.relative(REPO_ROOT, f)}`);
    }
  });
});
