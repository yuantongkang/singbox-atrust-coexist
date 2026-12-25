import fs from "node:fs";
import { resolveConfiguredPath } from "./config.ts";
import type { CoreStatus, EffectiveConfig } from "./types.ts";
import { pidCommand, runCmd } from "./util.ts";

function listeningPids(port: number): number[] {
  const res = runCmd("/usr/sbin/lsof", ["-nP", "-t", `-iTCP:${port}`, "-sTCP:LISTEN"], {
    timeoutMs: 3000,
  });
  if (res.status !== 0) return [];
  const pids = new Set<number>();
  for (const line of res.stdout.split(/\s+/)) {
    const n = Number(line.trim());
    if (Number.isInteger(n) && n > 0) pids.add(n);
  }
  return Array.from(pids).sort((a, b) => a - b);
}

function parsePortFromUrl(urlStr: string, fallback: number): number {
  try {
    const u = new URL(urlStr);
    if (u.port) return Number(u.port);
    return u.protocol === "https:" ? 443 : 80;
  } catch {
    return fallback;
  }
}

export function readClashApiSecret(effective: EffectiveConfig): string {
  if (effective.config.core.clash_api_secret.trim()) {
    return effective.config.core.clash_api_secret.trim();
  }
  const coreCfgPath = resolveConfiguredPath(effective.config.paths.core_config, effective.config_dir);
  if (!fs.existsSync(coreCfgPath)) return "";
  try {
    const cfg = JSON.parse(fs.readFileSync(coreCfgPath, "utf8")) as Record<string, unknown>;
    const exp = (cfg.experimental ?? {}) as Record<string, unknown>;
    const clashApi = (exp.clash_api ?? {}) as Record<string, unknown>;
    return typeof clashApi.secret === "string" ? clashApi.secret : "";
  } catch {
    return "";
  }
}

function clashRequest(
  baseUrl: string,
  secret: string,
  method: "GET" | "PUT",
  endpointPath: string,
  body?: Record<string, unknown>,
): { status: number; body: string } {
  const cleanBase = baseUrl.replace(/\/+$/, "");
  const url = `${cleanBase}${endpointPath}`;
  const args = [
    "-q",
    "--noproxy",
    "*",
    "-sS",
    "--max-time",
    "4",
    "-X",
    method,
    "-w",
    "\n%{http_code}",
  ];
  if (secret) {
    args.push("-H", `Authorization: Bearer ${secret}`);
  }
  if (body !== undefined) {
    args.push("-H", "Content-Type: application/json", "--data", JSON.stringify(body));
  }
  args.push(url);
  const res = runCmd("/usr/bin/curl", args, { timeoutMs: 5000 });
  if (res.status !== 0) {
    return { status: 0, body: res.stderr.trim() };
  }
  const lines = res.stdout.split("\n");
  const code = Number(lines.pop()?.trim() ?? "0");
  return { status: Number.isFinite(code) ? code : 0, body: lines.join("\n") };
}

export function getCoreStatus(effective: EffectiveConfig): CoreStatus {
  const { config, config_dir, resolved } = effective;
  const proxyPort = config.core.port;
  const apiUrl = config.core.clash_api_url;
  const apiPort = parsePortFromUrl(apiUrl, 9090);

  const proxyPids = listeningPids(proxyPort);
  const apiPids = listeningPids(apiPort);
  const coreBin = resolveConfiguredPath(config.singbox.core_bin, config_dir);
  const coreCfg = resolveConfiguredPath(config.paths.core_config, config_dir);
  const expectedExact = `${coreBin} run -c ${coreCfg}`;

  const common = proxyPids.filter((p) => apiPids.includes(p));
  const matchedPids: number[] = [];
  for (const pid of common) {
    const cmd = pidCommand(pid);
    if (cmd === expectedExact || (cmd.includes("sing-box") && cmd.includes(coreCfg))) {
      matchedPids.push(pid);
    }
  }

  const secret = readClashApiSecret(effective);
  let version = "";
  let currentOutbound = "";
  const selectorGroup = config.core.selector_group.trim();

  if (matchedPids.length === 1 && proxyPids.length === 1 && apiPids.length === 1) {
    const verResp = clashRequest(apiUrl, secret, "GET", "/version");
    if (verResp.status === 200) {
      try {
        const parsed = JSON.parse(verResp.body) as Record<string, unknown>;
        if (typeof parsed.version === "string") version = parsed.version;
      } catch {
        // ignore
      }
    }

    if (selectorGroup && version.startsWith("sing-box")) {
      const grpResp = clashRequest(apiUrl, secret, "GET", `/proxies/${encodeURIComponent(selectorGroup)}`);
      if (grpResp.status === 200) {
        try {
          const parsed = JSON.parse(grpResp.body) as Record<string, unknown>;
          if (typeof parsed.now === "string") currentOutbound = parsed.now;
        } catch {
          // ignore
        }
      }
    }
  }

  const healthy =
    matchedPids.length === 1 &&
    proxyPids.length === 1 &&
    apiPids.length === 1 &&
    version.startsWith("sing-box");

  return {
    healthy,
    pid: matchedPids.length === 1 ? matchedPids[0] : null,
    version,
    proxy_pids: proxyPids,
    api_pids: apiPids,
    occupied: proxyPids.length > 0 || apiPids.length > 0,
    selector_group: selectorGroup,
    current_outbound: currentOutbound,
    expected_outbound: resolved.core_target_group,
    clash_api_url: apiUrl,
  };
}

export function switchCoreOutbound(
  effective: EffectiveConfig,
  modeOrTarget: string,
): { changed: boolean; group: string; previous: string; current: string } {
  const { config, context } = effective;
  const group = config.core.selector_group.trim();
  if (!group) {
    throw new Error("core.selector_group is not configured in coexist.yaml");
  }

  let target = modeOrTarget.trim();
  if (target === "auto") {
    target = context.ipv6_reachable ? config.core.ipv6_group : config.core.ipv4_group;
  } else if (target === "ipv6") {
    target = config.core.ipv6_group;
  } else if (target === "ipv4") {
    target = config.core.ipv4_group;
  }
  if (!target) {
    throw new Error(`No target outbound configured for mode ${JSON.stringify(modeOrTarget)}`);
  }

  const status = getCoreStatus(effective);
  if (!status.healthy) {
    throw new Error("Core proxy is not healthy; cannot switch Clash API outbound group");
  }
  if (status.current_outbound === target) {
    return { changed: false, group, previous: status.current_outbound, current: target };
  }

  const secret = readClashApiSecret(effective);
  const putResp = clashRequest(config.core.clash_api_url, secret, "PUT", `/proxies/${encodeURIComponent(group)}`, {
    name: target,
  });
  if (putResp.status !== 200 && putResp.status !== 204) {
    throw new Error(`Clash API PUT /proxies/${group} failed (HTTP ${putResp.status}): ${putResp.body}`);
  }

  const verify = clashRequest(config.core.clash_api_url, secret, "GET", `/proxies/${encodeURIComponent(group)}`);
  if (verify.status !== 200) {
    throw new Error(`Clash API readback failed (HTTP ${verify.status})`);
  }
  const parsed = JSON.parse(verify.body) as Record<string, unknown>;
  const now = typeof parsed.now === "string" ? parsed.now : "";
  if (now !== target) {
    throw new Error(`Clash API selector '${group}' stayed on '${now}' instead of '${target}'`);
  }

  return { changed: true, group, previous: status.current_outbound, current: now };
}

export function reloadCore(effective: EffectiveConfig): { ok: boolean; detail: string } {
  const coreBin = resolveConfiguredPath(effective.config.singbox.core_bin, effective.config_dir);
  const coreCfg = resolveConfiguredPath(effective.config.paths.core_config, effective.config_dir);
  const check = runCmd(coreBin, ["check", "-c", coreCfg], { timeoutMs: 8000 });
  if (check.status !== 0) {
    throw new Error(`Core config check failed:\n${check.stderr || check.stdout}`);
  }

  const status = getCoreStatus(effective);
  if (status.pid) {
    const res = runCmd("/bin/kill", ["-HUP", String(status.pid)], { timeoutMs: 3000 });
    if (res.status === 0) {
      return { ok: true, detail: `sent SIGHUP to core pid ${status.pid}` };
    }
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : 501;
  const label = effective.config.core.launchd_label;
  const kick = runCmd("/bin/launchctl", ["kickstart", "-k", `gui/${uid}/${label}`], { timeoutMs: 5000 });
  if (kick.status !== 0) {
    throw new Error(`Failed to reload core (${label}): ${kick.stderr || kick.stdout}`);
  }
  return { ok: true, detail: `kickstarted gui/${uid}/${label}` };
}
