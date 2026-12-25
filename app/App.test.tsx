import { expect, open, test } from "nsh/test";
import type { DoctorReportView, StatusSnapshotView } from "./types";

function makeSnapshot(overrides?: Partial<StatusSnapshotView>): StatusSnapshotView {
  return {
    timestamp: "2026-12-25T10:30:00.000Z",
    config_path: "/tmp/coexist.yaml",
    profile: {
      active: "office",
      detected: "office",
      available: ["auto", "base", "home", "office"],
      source: "auto",
      freshness: "fresh",
      geoip_cn_mode: "route",
      blocked_domains: 69,
    },
    network: {
      default_interface: "en0",
      primary_interface: "en0",
      primary_service: "Wi-Fi",
      gateway: "172.17.32.1",
      ipv6_available: false,
      ipv6_reachable: false,
      system_dns: ["100.100.100.100", "119.29.29.29"],
      atrust_interface: "utun9",
      atrust_online: true,
      tailscale_interface: "utun11",
      tailscale_online: true,
      tailscale_exit_state: "inactive",
      tailscale_online_peers: ["100.116.60.95"],
      zerotier_interfaces: ["feth4412"],
      ssid: "",
    },
    tun: {
      running: true,
      mode: "trial",
      pid: 95015,
      interface: "utun12",
      tun_ipv4: "172.31.255.1/30",
      config_path: "/tmp/tun.json",
      config_exists: true,
      freshness: "fresh",
      recent_logs: [],
    },
    core: {
      healthy: true,
      pid: 81563,
      version: "sing-box 1.14.8",
      proxy_pids: [81563],
      api_pids: [81563],
      occupied: true,
      selector_group: "🚀 节点选择",
      current_outbound: "🆕 备用|fenghuang",
      expected_outbound: "🆕 备用|fenghuang",
      clash_api_url: "http://127.0.0.1:9090",
    },
    proxy: {
      ok: true,
      service: "Wi-Fi",
      http_ok: true,
      https_ok: true,
      missing_bypass: [],
      owned: true,
      enabled: true,
      pac_enabled: false,
      foreign_socks: false,
      paused: false,
      decision: "ok",
    },
    watcher: {
      installed: true,
      running: true,
      pid: 74408,
      label: "com.singbox.coexist.watch",
    },
    ...overrides,
  };
}

test("renders 4-stack coexistence dashboard, pauses proxy, switches core, and runs doctor", async () => {
  let current = makeSnapshot();
  const invoked: string[] = [];

  const app = await open("./App.tsx", {
    platform: "macos",
    width: 960,
    height: 700,
    modules: {
      "fs/promises": {
        exists: () => false,
      },
      os: {
        homedir: () => "/tmp",
      },
      process: {
        run: (bin: string, args: string[] = []) => {
          const key = `${bin} ${args.join(" ")}`;
          invoked.push(key);
          if (args[0] === "status") {
            return { code: 0, stdout: JSON.stringify(current), stderr: "" };
          }
          if (args[0] === "proxy" && args[1] === "pause") {
            current = makeSnapshot({
              proxy: { ...current.proxy, paused: true, enabled: false, ok: false, decision: "paused" },
            });
            return { code: 0, stdout: "[OK] system proxy OFF (paused=true)", stderr: "" };
          }
          if (args[0] === "core" && args[1] === "switch") {
            current = makeSnapshot({
              core: { ...current.core, current_outbound: "🆕 手动|doohok" },
            });
            return { code: 0, stdout: "[OK] switched to ipv6", stderr: "" };
          }
          if (args[0] === "doctor") {
            const report: DoctorReportView = {
              timestamp: "2026-12-25T10:31:00.000Z",
              summary: { ok: 2, warn: 0, fail: 0, skip: 0 },
              checks: [
                { id: "tun", group: "TUN", label: "TUN process & interface", status: "ok", detail: "utun12" },
                { id: "atrust", group: "aTrust", label: "aTrust interface isolation", status: "ok", detail: "utun9" },
              ],
            };
            return { code: 0, stdout: JSON.stringify(report), stderr: "" };
          }
          return { code: 1, stdout: "", stderr: `unexpected command: ${key}` };
        },
      },
    },
  });

  await app.waitFor("utun12");
  expect(app.texts()).toContain("SingBox Coexist");
  expect(app.texts()).toContain("aTrust utun9");
  expect(app.texts()).toContain("sing-box 1.14.8 · 81563");

  await app.press("暂停系统代理");
  await app.waitFor("已暂停");
  expect(invoked.some((c) => c.includes("proxy pause"))).toBe(true);

  await app.press("IPv6 出口");
  await app.waitFor("🆕 手动|doohok");
  expect(invoked.some((c) => c.includes("core switch ipv6"))).toBe(true);

  await app.press("全链路体检");
  await app.waitFor("全链路体检结果");
  expect(app.texts()).toContain("TUN · TUN process & interface");
  expect(app.texts()).toContain("aTrust · aTrust interface isolation");
});

test("displays actionable error banner when CLI fails", async () => {
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 960,
    height: 700,
    modules: {
      "fs/promises": { exists: () => false },
      os: { homedir: () => "/tmp" },
      process: {
        run: () => ({ code: 1, stdout: "", stderr: "Config file not found: coexist.yaml" }),
      },
    },
  });

  await app.waitFor("Config file not found: coexist.yaml");
  expect(app.texts()).toContain("Config file not found: coexist.yaml");
});
