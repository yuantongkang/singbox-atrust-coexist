import { expect, open, test } from "nsh/test";
import type { DoctorReportView, StatusSnapshotView } from "./types";

function makeSnapshot(overrides?: Partial<StatusSnapshotView>): StatusSnapshotView {
  return {
    timestamp: "2026-12-25T10:30:00.000Z",
    config_path: "/tmp/coexist.yaml",
    profile: {
      active: "office",
      detected: "office",
      available: ["auto", "base", "office"],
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
      version: "sing-box 1.14.4-patched",
      proxy_pids: [81563],
      api_pids: [81563],
      occupied: true,
      selector_group: "🚀 节点选择",
      current_outbound: "🇭🇰 香港02",
      expected_outbound: "🇭🇰 香港02",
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
      pid: 27684,
      label: "com.singbox.coexist.watch",
    },
    ...overrides,
  };
}

test("navigates sidebar tabs, switches proxy nodes, views connections, and runs doctor", async () => {
  const current = makeSnapshot();
  let selectedNode = "🇭🇰 香港02";
  const putTargets: string[] = [];

  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1080,
    height: 740,
    network: {
      "GET http://127.0.0.1:9090/proxies": () => ({
        status: 200,
        body: JSON.stringify({
          proxies: {
            "🚀 节点选择": {
              name: "🚀 节点选择",
              type: "Selector",
              now: selectedNode,
              all: ["🇭🇰 香港02", "🇯🇵 日本03"],
            },
            "🇭🇰 香港02": { name: "🇭🇰 香港02", type: "AnyTLS", history: [{ time: "", delay: 48 }] },
            "🇯🇵 日本03": { name: "🇯🇵 日本03", type: "AnyTLS", history: [{ time: "", delay: 92 }] },
          },
        }),
      }),
      "PUT http://127.0.0.1:9090/proxies/*": (req) => {
        const body = JSON.parse(req.body || "{}") as { name?: string };
        if (body.name) {
          selectedNode = body.name;
          putTargets.push(body.name);
        }
        return { status: 204, body: "" };
      },
      "GET http://127.0.0.1:9090/connections": () => ({
        status: 200,
        body: JSON.stringify({
          downloadTotal: 1048576,
          uploadTotal: 65536,
          connections: [
            {
              id: "c1",
              upload: 2048,
              download: 16384,
              start: new Date().toISOString(),
              chains: ["🇭🇰 香港02", "🚀 节点选择"],
              rule: "domain_suffix",
              rulePayload: "github.com",
              metadata: {
                network: "tcp",
                sourceIP: "127.0.0.1",
                sourcePort: "50000",
                destinationIP: "140.82.112.4",
                destinationPort: "443",
                host: "api.github.com",
                processPath: "/usr/bin/curl",
              },
            },
          ],
        }),
      }),
      "GET http://127.0.0.1:9090/rules": () => ({
        status: 200,
        body: JSON.stringify({
          rules: [{ type: "domain_suffix", payload: "hithium.com", proxy: "direct-native" }],
        }),
      }),
    },
    modules: {
      process: {
        run: (_bin: string, args: string[] = []) => {
          if (args[0] === "status") return { code: 0, stdout: JSON.stringify(current), stderr: "" };
          if (args[0] === "core" && args[1] === "api") {
            return {
              code: 0,
              stdout: JSON.stringify({
                url: "http://127.0.0.1:9090",
                secret: "test-secret",
                selector_group: "🚀 节点选择",
                ipv6_group: "",
                ipv4_group: "",
                healthy: false,
              }),
              stderr: "",
            };
          }
          if (args[0] === "blocked") {
            return {
              code: 0,
              stdout: JSON.stringify({
                profile: "office",
                geoip_cn_mode: "route",
                domains: ["douyin.com", "bilibili.com"],
                probes: [],
              }),
              stderr: "",
            };
          }
          if (args[0] === "doctor") {
            const report: DoctorReportView = {
              timestamp: "2026-12-25T10:31:00.000Z",
              summary: { ok: 2, warn: 0, fail: 0, skip: 0 },
              checks: [
                { id: "tun", group: "TUN", label: "TUN process & interface", status: "ok", detail: "utun12" },
                { id: "atrust", group: "aTrust", label: "aTrust split-DNS", status: "ok", detail: "172.24.63.126" },
              ],
            };
            return { code: 0, stdout: JSON.stringify(report), stderr: "" };
          }
          return { code: 0, stdout: "{}", stderr: "" };
        },
      },
    },
  });

  // Overview renders live status & 4-stack strip
  await app.waitFor("当前场景 · office");
  expect(app.texts()).toContain("utun12");
  expect(app.texts()).toContain("utun9");

  // Switch to Proxies tab and click a node to switch Clash selector
  await app.press("代理节点");
  await app.waitFor("🇯🇵 日本03");
  await app.press("🇯🇵 日本03");
  await app.waitFor("已切换 🚀 节点选择 → 🇯🇵 日本03");
  expect(putTargets).toContain("🇯🇵 日本03");

  // Switch to Connections tab and inspect active host/process
  await app.press("实时连接");
  await app.waitFor("api.github.com:443");
  expect(app.texts()).toContain("curl");

  // Switch to Rules tab and inspect blocked domains
  await app.press("规则与阻断");
  await app.waitFor("hithium.com");
  await app.press("办公室阻断域名 (2)");
  await app.waitFor("douyin.com");

  // Run Doctor from Coexistence tab
  await app.press("四栈共存");
  await app.press("运行全链路体检 (Doctor)");
  await app.waitFor("TUN · TUN process & interface");
  expect(app.texts()).toContain("aTrust · aTrust split-DNS");
});
