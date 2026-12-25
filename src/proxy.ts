import fs from "node:fs";
import path from "node:path";
import { resolveConfiguredPath } from "./config.ts";
import { listEnabledNetworkServices } from "./network.ts";
import type { CoreStatus, EffectiveConfig, ProxyStatus } from "./types.ts";
import { atomicWriteFile, rotateFileIfNeeded, runCmd } from "./util.ts";

export function parseKeyValueLines(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const idx = line.indexOf(": ");
    if (idx > 0) {
      out[line.slice(0, idx).trim()] = line.slice(idx + 2).trim();
    }
  }
  return out;
}

export function resolveProxyService(effective: EffectiveConfig): string {
  const configured = effective.config.proxy.service.trim();
  if (configured && configured !== "auto") return configured;
  if (effective.context.primary_service) return effective.context.primary_service;

  const statePath = resolveConfiguredPath(effective.config.proxy.service_state_file, effective.config_dir);
  if (fs.existsSync(statePath)) {
    const saved = fs.readFileSync(statePath, "utf8").trim();
    if (saved) return saved;
  }
  return "Wi-Fi";
}

export function computeGuardDecision(
  core: Pick<CoreStatus, "healthy" | "occupied">,
  proxy: Pick<ProxyStatus, "ok" | "owned" | "enabled" | "pac_enabled" | "foreign_socks">,
  paused: boolean,
): ProxyStatus["decision"] {
  if (proxy.pac_enabled || proxy.foreign_socks || (proxy.enabled && !proxy.owned)) {
    return "foreign-proxy";
  }
  if (paused) {
    return "paused";
  }
  if (core.healthy) {
    return proxy.ok ? "ok" : "repair";
  }
  if (core.occupied) {
    return "unhealthy-or-foreign-core";
  }
  return proxy.owned && proxy.enabled ? "off" : "inactive";
}

function getNetworksetup(flag: string, service: string): string {
  return runCmd("/usr/sbin/networksetup", [flag, service], { timeoutMs: 4000 }).stdout;
}

export function getProxyStatus(effective: EffectiveConfig, core: CoreStatus): ProxyStatus {
  const service = resolveProxyService(effective);
  const host = effective.config.core.host;
  const port = String(effective.config.core.port);

  const http = parseKeyValueLines(getNetworksetup("-getwebproxy", service));
  const https = parseKeyValueLines(getNetworksetup("-getsecurewebproxy", service));
  const socks = parseKeyValueLines(getNetworksetup("-getsocksfirewallproxy", service));
  const pac = parseKeyValueLines(getNetworksetup("-getautoproxyurl", service));
  const discovery = getNetworksetup("-getproxyautodiscovery", service);
  const bypassOut = getNetworksetup("-getproxybypassdomains", service);
  const currentBypass = new Set(
    bypassOut
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean),
  );

  const missingBypass = effective.config.proxy.bypass.filter((entry) => !currentBypass.has(entry)).sort();
  const httpOk = http.Enabled === "Yes" && http.Server === host && http.Port === port;
  const httpsOk = https.Enabled === "Yes" && https.Server === host && https.Port === port;
  const enabled = http.Enabled === "Yes" || https.Enabled === "Yes";
  const owned =
    http.Server === host && http.Port === port && https.Server === host && https.Port === port;
  const pacEnabled = pac.Enabled === "Yes" || discovery.includes("On");
  const foreignSocks = socks.Enabled === "Yes";
  const ok = httpOk && httpsOk && missingBypass.length === 0 && !foreignSocks && !pacEnabled;

  const pausePath = resolveConfiguredPath(effective.config.proxy.pause_file, effective.config_dir);
  const paused = fs.existsSync(pausePath);

  const decision = computeGuardDecision(
    core,
    { ok, owned, enabled, pac_enabled: pacEnabled, foreign_socks: foreignSocks },
    paused,
  );

  return {
    ok,
    service,
    http_ok: httpOk,
    https_ok: httpsOk,
    missing_bypass: missingBypass,
    owned,
    enabled,
    pac_enabled: pacEnabled,
    foreign_socks: foreignSocks,
    paused,
    decision,
  };
}

export function enableSystemProxy(
  effective: EffectiveConfig,
  core: CoreStatus,
  options?: { fromGuard?: boolean },
): ProxyStatus {
  const pausePath = resolveConfiguredPath(effective.config.proxy.pause_file, effective.config_dir);
  if (options?.fromGuard && fs.existsSync(pausePath)) {
    return getProxyStatus(effective, core);
  }
  if (!core.healthy) {
    throw new Error("Core proxy is not healthy; refusing to enable macOS system proxy");
  }
  const before = getProxyStatus(effective, core);
  if (before.decision === "foreign-proxy") {
    throw new Error(
      `Foreign proxy / PAC / SOCKS detected on service '${before.service}'; refusing to overwrite`,
    );
  }

  const service = before.service;
  const host = effective.config.core.host;
  const port = String(effective.config.core.port);
  const bypass = effective.config.proxy.bypass;

  const steps: string[][] = [
    ["-setwebproxy", service, host, port],
    ["-setsecurewebproxy", service, host, port],
    ["-setwebproxystate", service, "on"],
    ["-setsecurewebproxystate", service, "on"],
    ["-setsocksfirewallproxystate", service, "off"],
    ["-setproxybypassdomains", service, ...bypass],
  ];

  for (const args of steps) {
    const res = runCmd("/usr/sbin/networksetup", args, { timeoutMs: 5000 });
    if (res.status !== 0) {
      throw new Error(`networksetup ${args[0]} failed: ${res.stderr || res.stdout}`);
    }
  }

  if (options?.fromGuard && fs.existsSync(pausePath)) {
    disableSystemProxy(effective, { setPause: false });
    return getProxyStatus(effective, core);
  }

  if (!options?.fromGuard && fs.existsSync(pausePath)) {
    fs.unlinkSync(pausePath);
  }

  const statePath = resolveConfiguredPath(effective.config.proxy.service_state_file, effective.config_dir);
  atomicWriteFile(statePath, `${service}\n`);

  const after = getProxyStatus(effective, core);
  if (!after.ok) {
    throw new Error(
      `System proxy verification failed after apply (service=${service}, missing_bypass=${after.missing_bypass.join(",")})`,
    );
  }
  return after;
}

export function disableSystemProxy(
  effective: EffectiveConfig,
  options: { setPause: boolean },
): { disabled_services: string[]; paused: boolean } {
  const pausePath = resolveConfiguredPath(effective.config.proxy.pause_file, effective.config_dir);
  if (options.setPause) {
    fs.mkdirSync(path.dirname(pausePath), { recursive: true });
    fs.writeFileSync(pausePath, "", "utf8");
  }

  const host = effective.config.core.host;
  const port = String(effective.config.core.port);
  const services = listEnabledNetworkServices();
  const disabled: string[] = [];

  for (const svc of services) {
    const http = parseKeyValueLines(getNetworksetup("-getwebproxy", svc));
    const https = parseKeyValueLines(getNetworksetup("-getsecurewebproxy", svc));
    let touched = false;
    if (http.Server === host && http.Port === port && http.Enabled === "Yes") {
      runCmd("/usr/sbin/networksetup", ["-setwebproxystate", svc, "off"], { timeoutMs: 4000 });
      touched = true;
    }
    if (https.Server === host && https.Port === port && https.Enabled === "Yes") {
      runCmd("/usr/sbin/networksetup", ["-setsecurewebproxystate", svc, "off"], { timeoutMs: 4000 });
      touched = true;
    }
    if (touched) disabled.push(svc);
  }

  return { disabled_services: disabled, paused: fs.existsSync(pausePath) };
}

export function runProxyGuard(
  effective: EffectiveConfig,
  core: CoreStatus,
): { action: string; decision: ProxyStatus["decision"]; rotated_log: string | null; status: ProxyStatus } {
  let rotatedLog: string | null = null;
  if (effective.config.watch.rotate_core_log) {
    const logPath = resolveConfiguredPath(effective.config.paths.core_log, effective.config_dir);
    rotatedLog = rotateFileIfNeeded(logPath, effective.config.proxy.max_core_log_bytes, 3);
  }

  const status = getProxyStatus(effective, core);
  if (!effective.config.proxy.enabled) {
    return { action: "disabled", decision: status.decision, rotated_log: rotatedLog, status };
  }

  if (status.decision === "repair") {
    const fixed = enableSystemProxy(effective, core, { fromGuard: true });
    return { action: "repaired", decision: status.decision, rotated_log: rotatedLog, status: fixed };
  }
  if (status.decision === "off") {
    disableSystemProxy(effective, { setPause: false });
    return { action: "disabled-owned-proxy", decision: status.decision, rotated_log: rotatedLog, status: getProxyStatus(effective, core) };
  }
  return { action: "noop", decision: status.decision, rotated_log: rotatedLog, status };
}
