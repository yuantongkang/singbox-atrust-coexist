import fs from "node:fs";
import { resolveConfiguredPath } from "./config.ts";
import { getCoreStatus } from "./core.ts";
import { interfaceExists, routeInterface } from "./network.ts";
import { getProxyStatus } from "./proxy.ts";
import { readRuntimeState, validateTunConfig } from "./render.ts";
import { getTunStatus } from "./tun.ts";
import type { CheckItem, DoctorReport, EffectiveConfig } from "./types.ts";
import { runCmd } from "./util.ts";

function probeHttp(url: string, options?: { proxy?: string; ipv4Only?: boolean; maxTimeSec?: number }): string {
  const args = ["-q", "-sS", "-o", "/dev/null", "-w", "%{http_code}", "--connect-timeout", "5"];
  args.push("--max-time", String(options?.maxTimeSec ?? 10));
  if (options?.ipv4Only) args.push("-4");
  if (options?.proxy) {
    args.push("--noproxy", "", "--proxy", options.proxy);
  } else {
    args.push("--noproxy", "*");
  }
  args.push(url);
  const res = runCmd("/usr/bin/curl", args, { timeoutMs: ((options?.maxTimeSec ?? 10) + 4) * 1000 });
  return res.stdout.trim() || "000";
}

function digA(server: string, domain: string): string {
  const res = runCmd("/usr/bin/dig", ["+noall", "+answer", "+time=3", "+tries=1", `@${server}`, domain, "A"], {
    timeoutMs: 5000,
  });
  if (res.status !== 0) return "";
  for (const line of res.stdout.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length >= 5 && parts[3] === "A") return parts[4];
  }
  return "";
}

function dscacheIp(domain: string): string {
  const res = runCmd("/usr/bin/dscacheutil", ["-q", "host", "-a", "name", domain], { timeoutMs: 4000 });
  if (res.status !== 0) return "";
  const m = res.stdout.match(/^ip_address:\s*(\S+)/m);
  return m ? m[1] : "";
}

export function runDoctor(effective: EffectiveConfig): DoctorReport {
  const checks: CheckItem[] = [];
  const add = (id: string, group: string, label: string, status: CheckItem["status"], detail: string) => {
    checks.push({ id, group, label, status, detail });
  };

  const statePath = resolveConfiguredPath(effective.config.paths.state_file, effective.config_dir);
  const savedState = readRuntimeState(statePath);
  const tun = getTunStatus(effective);
  const core = getCoreStatus(effective);
  const proxy = getProxyStatus(effective, core);
  const ctx = effective.context;

  // 1. Profile & Runtime Freshness
  if (tun.freshness === "fresh") {
    add("profile-fresh", "Profile", "Runtime state freshness", "ok", `active=${savedState?.active_profile ?? effective.profile} matches current network`);
  } else if (tun.freshness === "context-changed") {
    add("profile-fresh", "Profile", "Runtime state freshness", "ok", `rendered config unchanged (context refreshed for profile=${effective.profile})`);
  } else if (tun.freshness === "missing") {
    add("profile-fresh", "Profile", "Runtime state freshness", "warn", "state/runtime.json not found (run 'singbox-coexist render')");
  } else {
    add("profile-fresh", "Profile", "Runtime state freshness", "fail", `config-changed or error (${tun.freshness}); run 'singbox-coexist apply'`);
  }

  // 2. Config Invariants
  if (tun.config_exists) {
    try {
      const parsed = JSON.parse(fs.readFileSync(tun.config_path, "utf8")) as Record<string, unknown>;
      const errs = validateTunConfig(parsed);
      if (errs.length === 0) {
        add("config-invariants", "Config", "TUN coexistence invariants", "ok", tun.config_path);
      } else {
        add("config-invariants", "Config", "TUN coexistence invariants", "fail", errs.join("; "));
      }
    } catch (err) {
      add("config-invariants", "Config", "TUN coexistence invariants", "fail", String(err));
    }
  } else {
    add("config-invariants", "Config", "TUN config file", "fail", `missing: ${tun.config_path}`);
  }

  add(
    "uplink-exists",
    "Config",
    "Uplink interface",
    interfaceExists(effective.resolved.uplink_interface) ? "ok" : "fail",
    effective.resolved.uplink_interface,
  );

  // 3. TUN Process & Interface
  if (tun.running) {
    add("tun-process", "TUN", "TUN process & interface", "ok", `${tun.mode} pid=${tun.pid} iface=${tun.interface} (${tun.tun_ipv4})`);
  } else {
    add("tun-process", "TUN", "TUN process & interface", "fail", `not running (pid=${tun.pid ?? "none"}, iface=${tun.interface || "none"})`);
  }

  // 4. 7890 Core & Clash API
  if (core.healthy) {
    const grpInfo = core.selector_group
      ? ` group=${core.selector_group} -> ${core.current_outbound || "unknown"}`
      : "";
    add("core-health", "Core", "7890 proxy core & Clash API", "ok", `${core.version} pid=${core.pid}${grpInfo}`);
  } else {
    add("core-health", "Core", "7890 proxy core & Clash API", "fail", `unhealthy (proxy_pids=${core.proxy_pids.join(",") || "none"}, api_pids=${core.api_pids.join(",") || "none"})`);
  }

  // 5. System Proxy Guard
  if (!effective.config.proxy.enabled) {
    add("proxy-guard", "Proxy", "macOS system proxy guard", "skip", "disabled in config");
  } else if (proxy.paused) {
    add("proxy-guard", "Proxy", "macOS system proxy guard", "warn", `explicitly paused (${proxy.service})`);
  } else if (proxy.ok) {
    add("proxy-guard", "Proxy", "macOS system proxy guard", "ok", `${proxy.service} -> ${effective.config.core.host}:${effective.config.core.port} (bypass intact)`);
  } else {
    add(
      "proxy-guard",
      "Proxy",
      "macOS system proxy guard",
      proxy.decision === "foreign-proxy" ? "warn" : "fail",
      `decision=${proxy.decision} service=${proxy.service} missing_bypass=${proxy.missing_bypass.length}`,
    );
  }

  // 6. Default Route & Transparent TUN
  const defPhysical = /^en[0-9]+$/.test(ctx.default_interface);
  add(
    "default-route",
    "Routing",
    "Default route on physical NIC",
    defPhysical ? "ok" : "fail",
    `default=${ctx.default_interface || "none"} primary=${ctx.primary_interface || "none"} gw=${ctx.gateway || "none"}`,
  );

  const r1111 = routeInterface("1.1.1.1");
  add(
    "route-1111",
    "Routing",
    "1.1.1.1 routed via TUN",
    tun.interface && r1111 === tun.interface ? "ok" : "fail",
    `1.1.1.1 -> ${r1111 || "none"} (expected ${tun.interface || "tun"})`,
  );

  const traceCode = probeHttp("https://1.1.1.1/cdn-cgi/trace", { ipv4Only: true, maxTimeSec: 10 });
  add(
    "probe-1111",
    "Routing",
    "Transparent TUN probe (1.1.1.1)",
    traceCode === "200" ? "ok" : "fail",
    `HTTP ${traceCode}`,
  );

  // 7. System DNS Bypass
  for (const dnsIp of effective.resolved.system_dns) {
    const iface = routeInterface(dnsIp);
    const expected = dnsIp === "100.100.100.100" && ctx.tailscale_interface ? ctx.tailscale_interface : ctx.default_interface;
    const ok = iface !== "" && iface !== tun.interface && (!expected || iface === expected);
    add("dns-" + dnsIp, "DNS", `System DNS ${dnsIp}`, ok ? "ok" : "fail", `${dnsIp} -> ${iface || "none"} (expected ${expected || "non-TUN"})`);
  }

  // 8. aTrust Isolation & Split-DNS
  if (ctx.atrust_online) {
    const distinct = ctx.atrust_interface !== tun.interface;
    add("atrust-if", "aTrust", "aTrust interface isolation", distinct ? "ok" : "fail", `aTrust=${ctx.atrust_interface} vs TUN=${tun.interface || "none"}`);
    for (const target of ["2.0.0.1", "198.18.0.2", ...effective.config.probes.atrust_ips]) {
      const got = routeInterface(target);
      add(
        `atrust-route-${target}`,
        "aTrust",
        `aTrust route ${target}`,
        got === ctx.atrust_interface ? "ok" : "fail",
        `${target} -> ${got || "none"} (expected ${ctx.atrust_interface})`,
      );
    }
    const adns = effective.config.probes.atrust_dns;
    if (adns.server && adns.domain && adns.expected_ip) {
      const dIp = digA(adns.server, adns.domain);
      const sIp = dscacheIp(adns.domain);
      const pfServer = effective.resolved.system_dns[0] ?? "";
      const pIp = pfServer ? digA(pfServer, adns.domain) : dIp;
      const ok = dIp === adns.expected_ip && pIp === adns.expected_ip && sIp === adns.expected_ip;
      add(
        "atrust-dns",
        "aTrust",
        `aTrust 3-way split-DNS (${adns.domain})`,
        ok ? "ok" : "fail",
        `direct=${dIp || "err"} pf@${pfServer}=${pIp || "err"} sys=${sIp || "err"} (expected ${adns.expected_ip})`,
      );
    }
  } else {
    add("atrust-if", "aTrust", "aTrust online status", "warn", "aTrust is offline (coexistence cannot be proven while disconnected)");
  }

  // 9. Tailscale Coexistence
  if (ctx.tailscale_online) {
    add(
      "tailscale-if",
      "Tailscale",
      "Tailscale interface distinct",
      ctx.tailscale_interface !== tun.interface ? "ok" : "fail",
      `Tailscale=${ctx.tailscale_interface} vs TUN=${tun.interface || "none"}`,
    );
    add(
      "tailscale-exit",
      "Tailscale",
      "Tailscale exit node inactive",
      ctx.tailscale_exit_state === "inactive" ? "ok" : "fail",
      `exit_state=${ctx.tailscale_exit_state}`,
    );
    const peer = ctx.tailscale_online_peers[0] ?? effective.config.probes.tailscale_ips[0];
    if (peer) {
      const got = routeInterface(peer);
      add(
        "tailscale-peer",
        "Tailscale",
        `Tailscale peer ${peer}`,
        got === ctx.tailscale_interface ? "ok" : "fail",
        `${peer} -> ${got || "none"} (expected ${ctx.tailscale_interface})`,
      );
    }
  } else {
    add("tailscale-if", "Tailscale", "Tailscale status", "skip", "Tailscale interface not detected");
  }

  // 10. ZeroTier Coexistence
  if (effective.config.probes.zerotier_ips.length > 0) {
    for (const ztIp of effective.config.probes.zerotier_ips) {
      const got = routeInterface(ztIp);
      add(
        `zerotier-${ztIp}`,
        "ZeroTier",
        `ZeroTier target ${ztIp}`,
        got.startsWith("feth") ? "ok" : "fail",
        `${ztIp} -> ${got || "none"} (expected feth*)`,
      );
    }
  } else {
    add("zerotier", "ZeroTier", "ZeroTier interfaces", "skip", ctx.zerotier_interfaces.join(", ") || "none configured");
  }

  // 11. Blocked-domain Proxy Probes
  const proxyUrl = `http://${effective.config.core.host}:${effective.config.core.port}`;
  for (const url of effective.config.probes.blocked_http_urls) {
    const code = probeHttp(url, { proxy: proxyUrl, maxTimeSec: 12 });
    const ok = code.startsWith("2") || code.startsWith("3");
    add(`blocked-${url}`, "Blocked Domains", `Proxy probe ${url}`, ok ? "ok" : "fail", `HTTP ${code} via ${proxyUrl}`);
  }

  const summary = { ok: 0, warn: 0, fail: 0, skip: 0 };
  for (const c of checks) summary[c.status]++;

  return {
    timestamp: new Date().toISOString(),
    summary,
    profile: {
      active: savedState?.active_profile ?? effective.profile,
      detected: effective.profile,
      source: effective.profile_source,
      freshness: tun.freshness,
      geoip_cn_mode: effective.resolved.geoip_cn_mode,
      blocked_domains: effective.resolved.blocked_domains.length,
    },
    network: ctx,
    tun,
    core,
    proxy,
    checks,
  };
}
