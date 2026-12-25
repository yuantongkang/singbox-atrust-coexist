import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { resolveConfiguredPath, resolveEffectiveConfig } from "./config.ts";
import {
  detectAtrustInterface,
  detectNetworkContext,
  findTailscaleInterface,
  findTunInterfaceByIPv4,
  interfaceExists,
  primaryInterface,
  routeInterface,
} from "./network.ts";
import {
  buildRuntimeState,
  readRuntimeState,
  renderArtifacts,
  validateTunConfig,
  writeRenderedArtifacts,
} from "./render.ts";
import type { CoexistConfig, EffectiveConfig, TunStatus } from "./types.ts";
import {
  atomicWriteFile,
  isRoot,
  ownerUsername,
  pidAlive,
  pidCommand,
  runAsNonRootUser,
  runCmd,
  sleepMs,
} from "./util.ts";

const LEGACY_TRIAL_PID = "/var/run/singbox-tun-trial/singbox-tun.pid";
const LEGACY_TRIAL_LOG = "/var/run/singbox-tun-trial/singbox-tun.log";

export function tunPaths(effective: EffectiveConfig): {
  stateDir: string;
  lockDir: string;
  pidFile: string;
  logFile: string;
  tunBin: string;
  tunConfig: string;
  stateFile: string;
} {
  const dir = effective.config_dir;
  const stateDir = resolveConfiguredPath(effective.config.paths.tun_state_dir, dir);
  return {
    stateDir,
    lockDir: path.join(stateDir, "operation.lock"),
    pidFile: path.join(stateDir, "singbox-tun.pid"),
    logFile: path.join(stateDir, "singbox-tun.log"),
    tunBin: resolveConfiguredPath(effective.config.singbox.tun_bin, dir),
    tunConfig: resolveConfiguredPath(effective.config.paths.tun_config, dir),
    stateFile: resolveConfiguredPath(effective.config.paths.state_file, dir),
  };
}

export function findRunningTunPid(tunBin: string, tunConfig: string): number | null {
  const res = runCmd("/bin/ps", ["-ww", "-axo", "pid=,command="], { timeoutMs: 3000 });
  if (res.status !== 0) return null;
  const expected = `${tunBin} run -c ${tunConfig}`;
  for (const line of res.stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const sp = trimmed.indexOf(" ");
    if (sp <= 0) continue;
    const pid = Number(trimmed.slice(0, sp).trim());
    const cmd = trimmed.slice(sp + 1).trim();
    if (Number.isInteger(pid) && pid > 0 && cmd === expected) {
      return pid;
    }
  }
  return null;
}

function readTailLines(filePath: string, count: number): string[] {
  if (!fs.existsSync(filePath)) return [];
  try {
    const lines = fs
      .readFileSync(filePath, "utf8")
      .split(/\r?\n/)
      .filter((l) => l.trim().length > 0);
    return lines.slice(-count);
  } catch {
    return [];
  }
}

export function computeFreshness(effective: EffectiveConfig): TunStatus["freshness"] {
  const statePath = resolveConfiguredPath(effective.config.paths.state_file, effective.config_dir);
  const saved = readRuntimeState(statePath);
  if (!saved) return "missing";
  try {
    const current = renderArtifacts(effective, { checkGeoipFile: false });
    if (saved.config_hash !== current.config_hash) return "config-changed";
    if (saved.context_hash !== current.context_hash) return "context-changed";
    return "fresh";
  } catch {
    return "error";
  }
}

export function getTunStatus(effective: EffectiveConfig): TunStatus {
  const paths = tunPaths(effective);
  const configExists = fs.existsSync(paths.tunConfig);

  let pid: number | null = null;
  let mode: TunStatus["mode"] = "stopped";

  // Check LaunchDaemon first
  const daemonCheck = runCmd("/bin/launchctl", ["print", "system/com.singbox.coexist.tun"], { timeoutMs: 2500 });
  if (daemonCheck.status === 0 && daemonCheck.stdout.includes("state = running")) {
    const m = daemonCheck.stdout.match(/\bpid\s*=\s*(\d+)/);
    if (m) {
      const p = Number(m[1]);
      if (pidAlive(p)) {
        pid = p;
        mode = "daemon";
      }
    }
  }

  // Check trial PID files (v2 and legacy v1)
  if (!pid) {
    for (const pf of [paths.pidFile, LEGACY_TRIAL_PID]) {
      if (!fs.existsSync(pf)) continue;
      const raw = Number(fs.readFileSync(pf, "utf8").trim());
      if (Number.isInteger(raw) && raw > 0 && pidAlive(raw)) {
        const cmd = pidCommand(raw);
        if (cmd.includes(paths.tunConfig) || cmd.includes(paths.tunBin)) {
          pid = raw;
          mode = "trial";
          break;
        }
      }
    }
  }

  // Fallback process scan
  if (!pid) {
    const found = findRunningTunPid(paths.tunBin, paths.tunConfig);
    if (found) {
      pid = found;
      mode = "trial";
    }
  }

  const tunIf = findTunInterfaceByIPv4(effective.resolved.tun_ipv4);
  const logFile = fs.existsSync(paths.logFile) ? paths.logFile : LEGACY_TRIAL_LOG;

  return {
    running: pid !== null && tunIf !== "",
    mode: pid !== null ? mode : "stopped",
    pid,
    interface: tunIf,
    tun_ipv4: effective.resolved.tun_ipv4,
    config_path: paths.tunConfig,
    config_exists: configExists,
    freshness: computeFreshness(effective),
    recent_logs: readTailLines(logFile, 8),
  };
}

function acquireLock(stateDir: string, lockDir: string): () => void {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o755 });
  const pidPath = path.join(lockDir, "pid");
  try {
    fs.mkdirSync(lockDir);
  } catch {
    const owner = fs.existsSync(pidPath) ? Number(fs.readFileSync(pidPath, "utf8").trim()) : 0;
    if (owner > 0 && pidAlive(owner)) {
      throw new Error(`Another TUN operation is already running (pid=${owner})`);
    }
    fs.rmSync(lockDir, { recursive: true, force: true });
    fs.mkdirSync(lockDir);
  }
  fs.writeFileSync(pidPath, `${process.pid}\n`, { encoding: "utf8", mode: 0o644 });
  return () => {
    fs.rmSync(lockDir, { recursive: true, force: true });
  };
}

function stopTunProcessUnlocked(tunBin: string, tunConfig: string, pidFile: string): void {
  let pid: number | null = null;
  for (const pf of [pidFile, LEGACY_TRIAL_PID]) {
    if (!fs.existsSync(pf)) continue;
    const raw = Number(fs.readFileSync(pf, "utf8").trim());
    if (Number.isInteger(raw) && raw > 0 && pidCommand(raw) === `${tunBin} run -c ${tunConfig}`) {
      pid = raw;
      break;
    }
  }
  if (!pid) {
    pid = findRunningTunPid(tunBin, tunConfig);
  }
  if (pid && pidAlive(pid)) {
    runCmd("/bin/kill", ["-TERM", String(pid)], { timeoutMs: 2000 });
    for (let i = 0; i < 30; i++) {
      if (!pidAlive(pid)) break;
      sleepMs(200);
    }
    if (pidAlive(pid)) {
      runCmd("/bin/kill", ["-KILL", String(pid)], { timeoutMs: 2000 });
      sleepMs(300);
    }
  }
  if (fs.existsSync(pidFile)) fs.rmSync(pidFile, { force: true });
  if (fs.existsSync(LEGACY_TRIAL_PID)) {
    const oldPid = Number(fs.readFileSync(LEGACY_TRIAL_PID, "utf8").trim());
    if (!oldPid || !pidAlive(oldPid)) fs.rmSync(LEGACY_TRIAL_PID, { force: true });
  }
}

function curlHttpCode(
  runUser: string | null,
  url: string,
  options?: { proxy?: string; ipv4Only?: boolean; maxTimeSec?: number },
): string {
  const args = ["-q", "-sS", "-o", "/dev/null", "-w", "%{http_code}", "--connect-timeout", "5"];
  args.push("--max-time", String(options?.maxTimeSec ?? 10));
  if (options?.ipv4Only) args.push("-4");
  if (options?.proxy) {
    args.push("--noproxy", "", "--proxy", options.proxy);
  } else {
    args.push("--noproxy", "*");
  }
  args.push(url);
  const res = runAsNonRootUser(runUser, "/usr/bin/curl", args, {
    timeoutMs: ((options?.maxTimeSec ?? 10) + 4) * 1000,
  });
  return res.stdout.trim() || "000";
}

function isHttp2xx3xx(code: string): boolean {
  return code.startsWith("2") || code.startsWith("3");
}

function digFirstA(runUser: string | null, server: string, domain: string): string {
  const res = runAsNonRootUser(
    runUser,
    "/usr/bin/dig",
    ["+noall", "+answer", "+time=3", "+tries=1", `@${server}`, domain, "A"],
    { timeoutMs: 5000 },
  );
  if (res.status !== 0) return "";
  for (const line of res.stdout.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length >= 5 && parts[3] === "A") return parts[4];
  }
  return "";
}

function dscacheutilFirstIp(runUser: string | null, domain: string): string {
  const res = runAsNonRootUser(runUser, "/usr/bin/dscacheutil", ["-q", "host", "-a", "name", domain], {
    timeoutMs: 4000,
  });
  if (res.status !== 0) return "";
  const m = res.stdout.match(/^ip_address:\s*(\S+)/m);
  return m ? m[1] : "";
}

export function startTun(effective: EffectiveConfig): {
  pid: number;
  interface: string;
  profile: string;
  gates: Record<string, string>;
} {
  if (!isRoot()) {
    throw new Error("Root privileges required to start TUN (run with sudo)");
  }

  const paths = tunPaths(effective);
  const release = acquireLock(paths.stateDir, paths.lockDir);
  let startedPid: number | null = null;
  let completed = false;

  const rollback = (reason: string): never => {
    if (startedPid && pidAlive(startedPid)) {
      stopTunProcessUnlocked(paths.tunBin, paths.tunConfig, paths.pidFile);
    }
    throw new Error(`TUN startup gate failed (rolled back): ${reason}`);
  };

  try {
    if (!fs.existsSync(paths.tunBin)) {
      throw new Error(`sing-box TUN binary not found: ${paths.tunBin}`);
    }
    if (!fs.existsSync(paths.tunConfig)) {
      throw new Error(`TUN config not found: ${paths.tunConfig} (run 'singbox-coexist render' first)`);
    }

    const parsedCfg = JSON.parse(fs.readFileSync(paths.tunConfig, "utf8")) as Record<string, unknown>;
    const invErrors = validateTunConfig(parsedCfg);
    if (invErrors.length > 0) {
      throw new Error(`TUN config invariant check failed: ${invErrors.join("; ")}`);
    }

    const checkRes = runCmd(paths.tunBin, ["check", "-c", paths.tunConfig], { timeoutMs: 10000 });
    if (checkRes.status !== 0) {
      throw new Error(`sing-box check failed: ${checkRes.stderr || checkRes.stdout}`);
    }

    const freshness = computeFreshness(effective);
    if (freshness === "config-changed" || freshness === "error") {
      throw new Error(
        `Rendered TUN config is stale (freshness=${freshness}); run 'singbox-coexist apply' first`,
      );
    }

    // Check upstream core listener
    const ncRes = runCmd("/usr/bin/nc", ["-z", "-G", "2", effective.config.core.host, String(effective.config.core.port)], {
      timeoutMs: 3000,
    });
    if (ncRes.status !== 0) {
      throw new Error(
        `Upstream core ${effective.config.core.host}:${effective.config.core.port} is not listening`,
      );
    }

    // Baseline network checks
    const defaultIf = routeInterface("default");
    if (!/^en[0-9]+$/.test(defaultIf)) {
      throw new Error(`Default route is not on a physical en* NIC (got ${defaultIf || "none"})`);
    }
    if (!interfaceExists(effective.resolved.uplink_interface)) {
      throw new Error(`Configured uplink interface does not exist: ${effective.resolved.uplink_interface}`);
    }

    const runUser = ownerUsername(effective.config_dir);
    const tailscaleIf = findTailscaleInterface();
    if (effective.context.tailscale_exit_state === "active") {
      throw new Error("Tailscale exit node is active; refusing to start global TUN (mutually exclusive)");
    }
    if (tailscaleIf && effective.context.tailscale_exit_state === "unknown") {
      throw new Error("Tailscale interface present but exit-node status could not be verified");
    }

    const existingIf = findTunInterfaceByIPv4(effective.resolved.tun_ipv4);
    const existingPid = findRunningTunPid(paths.tunBin, paths.tunConfig);
    if (existingPid && existingIf) {
      throw new Error(`TUN is already running (pid=${existingPid}, iface=${existingIf})`);
    }
    if (existingIf) {
      throw new Error(`Another interface (${existingIf}) already holds ${effective.resolved.tun_ipv4}`);
    }

    // Record baselines before launch
    const baselineAtrustIf = detectAtrustInterface(effective.config.probes.atrust_ips, tailscaleIf);
    const baselineZt = new Map<string, string>();
    for (const ip of effective.config.probes.zerotier_ips) {
      const iface = routeInterface(ip);
      if (iface.startsWith("feth")) baselineZt.set(ip, iface);
    }

    // Spawn sing-box TUN detached
    const logFd = fs.openSync(paths.logFile, "w", 0o644);
    const child = spawn(paths.tunBin, ["run", "-c", paths.tunConfig], {
      detached: true,
      stdio: ["ignore", logFd, logFd],
    });
    fs.closeSync(logFd);
    child.unref();

    if (!child.pid) {
      throw new Error("Failed to spawn sing-box TUN process");
    }
    startedPid = child.pid;
    atomicWriteFile(paths.pidFile, `${startedPid}\n`, 0o644);

    // Wait up to 8 seconds for TUN interface
    let tunIf = "";
    for (let i = 0; i < 40; i++) {
      if (!pidAlive(startedPid)) {
        const tail = readTailLines(paths.logFile, 5).join(" | ");
        rollback(`sing-box exited prematurely (${tail || "no log"})`);
      }
      tunIf = findTunInterfaceByIPv4(effective.resolved.tun_ipv4);
      if (tunIf) break;
      sleepMs(200);
    }
    if (!tunIf) {
      rollback(`TUN interface holding ${effective.resolved.tun_ipv4} did not appear within 8s`);
    }
    sleepMs(400);

    // Gate 1: default route and PrimaryInterface
    const curDef = routeInterface("default");
    const curPri = primaryInterface();
    if (curDef !== defaultIf) rollback(`default route changed from ${defaultIf} to ${curDef || "none"}`);
    if (curPri && curPri !== defaultIf) rollback(`PrimaryInterface changed from ${defaultIf} to ${curPri}`);

    // Gate 2: aTrust isolation + optional 3-way DNS check
    let dnsGateSummary = "skip";
    if (baselineAtrustIf) {
      if (tunIf === baselineAtrustIf) rollback(`TUN interface collided with aTrust (${tunIf})`);
      const atrustTargets = ["2.0.0.1", "198.18.0.2", ...effective.config.probes.atrust_ips];
      for (const target of atrustTargets) {
        const got = routeInterface(target);
        if (got !== baselineAtrustIf) {
          rollback(`aTrust target ${target} routed to ${got || "none"} instead of ${baselineAtrustIf}`);
        }
      }
      const adns = effective.config.probes.atrust_dns;
      if (adns.server && adns.domain && adns.expected_ip) {
        const directIp = digFirstA(runUser, adns.server, adns.domain);
        const sysIp = dscacheutilFirstIp(runUser, adns.domain);
        const pfServer = effective.resolved.system_dns[0] ?? "";
        const pfIp = pfServer ? digFirstA(runUser, pfServer, adns.domain) : directIp;
        if (directIp !== adns.expected_ip || pfIp !== adns.expected_ip || sysIp !== adns.expected_ip) {
          rollback(
            `aTrust split-DNS mismatch for ${adns.domain} (expected=${adns.expected_ip}, direct=${directIp}, pf@${pfServer}=${pfIp}, sys=${sysIp})`,
          );
        }
        dnsGateSummary = `ok(${adns.domain}=${sysIp})`;
      }
    }

    // Gate 3: system DNS bypass
    for (const dnsIp of effective.resolved.system_dns) {
      const dnsIf = routeInterface(dnsIp);
      if (dnsIf === tunIf) rollback(`system DNS ${dnsIp} was captured by TUN (${tunIf})`);
      if (dnsIp === "100.100.100.100" && tailscaleIf && dnsIf !== tailscaleIf) {
        rollback(`Tailscale MagicDNS 100.100.100.100 routed to ${dnsIf} instead of ${tailscaleIf}`);
      }
    }

    // Gate 4: ZeroTier routes
    for (const [ip, origIf] of baselineZt.entries()) {
      const got = routeInterface(ip);
      if (got !== origIf) rollback(`ZeroTier target ${ip} moved from ${origIf} to ${got || "none"}`);
    }

    // Gate 5: Tailscale routes
    if (tailscaleIf) {
      if (tunIf === tailscaleIf) rollback(`TUN collided with Tailscale (${tunIf})`);
      const tsTargets = ["100.100.100.100", ...effective.context.tailscale_online_peers.slice(0, 1), ...effective.config.probes.tailscale_ips];
      for (const ip of tsTargets) {
        const got = routeInterface(ip);
        if (got !== tailscaleIf) rollback(`Tailscale target ${ip} routed to ${got || "none"} instead of ${tailscaleIf}`);
      }
    }

    // Gate 6: Public traffic via TUN
    const pubIf = routeInterface("1.1.1.1");
    if (pubIf !== tunIf) rollback(`1.1.1.1 routed via ${pubIf || "none"} instead of TUN ${tunIf}`);
    const cfCode = curlHttpCode(runUser, "https://1.1.1.1/cdn-cgi/trace", { ipv4Only: true, maxTimeSec: 12 });
    if (cfCode !== "200") rollback(`transparent TUN probe https://1.1.1.1/cdn-cgi/trace returned HTTP ${cfCode}`);

    // Gate 7: Direct CN + corporate URLs
    const cnCode = curlHttpCode(runUser, "https://www.baidu.com/", { ipv4Only: true, maxTimeSec: 10 });
    if (!isHttp2xx3xx(cnCode)) rollback(`direct CN probe https://www.baidu.com/ returned HTTP ${cnCode}`);
    for (const corpUrl of effective.config.probes.corp_http_urls) {
      const code = curlHttpCode(runUser, corpUrl, { ipv4Only: true, maxTimeSec: 10 });
      if (!isHttp2xx3xx(code)) rollback(`corporate URL ${corpUrl} returned HTTP ${code}`);
    }

    // Gate 8: Blocked-domain proxy probes
    let blockedSummary = "skip";
    const proxyUrl = `http://${effective.config.core.host}:${effective.config.core.port}`;
    for (const bUrl of effective.config.probes.blocked_http_urls) {
      const code = curlHttpCode(runUser, bUrl, { proxy: proxyUrl, maxTimeSec: 12 });
      if (!isHttp2xx3xx(code)) {
        rollback(`blocked-domain proxy probe ${bUrl} via ${proxyUrl} returned HTTP ${code}`);
      }
      blockedSummary = `ok(${code})`;
    }

    completed = true;
    return {
      pid: startedPid,
      interface: tunIf,
      profile: effective.profile,
      gates: {
        default_if: curDef,
        primary_if: curPri || curDef,
        atrust: baselineAtrustIf || "offline",
        atrust_dns: dnsGateSummary,
        tailscale: tailscaleIf || "offline",
        zerotier: `${baselineZt.size} route(s)`,
        tun_1111: cfCode,
        cn_direct: cnCode,
        blocked_probe: blockedSummary,
      },
    };
  } finally {
    if (!completed && startedPid && pidAlive(startedPid)) {
      stopTunProcessUnlocked(paths.tunBin, paths.tunConfig, paths.pidFile);
    }
    release();
  }
}

export function stopTun(effective: EffectiveConfig): {
  stopped: boolean;
  default_if: string;
  route_1111: string;
  route_atrust: string;
} {
  if (!isRoot()) {
    throw new Error("Root privileges required to stop TUN (run with sudo)");
  }
  const paths = tunPaths(effective);
  const release = acquireLock(paths.stateDir, paths.lockDir);
  try {
    stopTunProcessUnlocked(paths.tunBin, paths.tunConfig, paths.pidFile);
    sleepMs(400);
    const left = findTunInterfaceByIPv4(effective.resolved.tun_ipv4);
    if (left) {
      throw new Error(`TUN interface ${left} still holds ${effective.resolved.tun_ipv4} after stop`);
    }
    return {
      stopped: true,
      default_if: routeInterface("default") || "none",
      route_1111: routeInterface("1.1.1.1") || "none",
      route_atrust: routeInterface("198.18.0.2") || "none",
    };
  } finally {
    release();
  }
}

export function runCanary(
  effective: EffectiveConfig,
  extraCorpUrl?: string,
  durationSec = 25,
): { ok: boolean; canary_if: string; canary_http: string; corp_http: string | null } {
  if (!isRoot()) {
    throw new Error("Root privileges required for canary run (run with sudo)");
  }
  const paths = tunPaths(effective);
  const canaryPath = resolveConfiguredPath(effective.config.paths.canary_config, effective.config_dir);
  const artifacts = renderArtifacts(effective, { checkGeoipFile: false });
  atomicWriteFile(canaryPath, JSON.stringify(artifacts.canary_config, null, 2) + "\n");

  const check = runCmd(paths.tunBin, ["check", "-c", canaryPath], { timeoutMs: 8000 });
  if (check.status !== 0) {
    throw new Error(`Canary config check failed: ${check.stderr || check.stdout}`);
  }

  const runUser = ownerUsername(effective.config_dir);
  const defaultBefore = routeInterface("default");
  const child = spawn(paths.tunBin, ["run", "-c", canaryPath], {
    stdio: "ignore",
  });
  let canaryIf = "";
  let canaryHttp = "000";
  let corpHttp: string | null = null;
  try {
    for (let i = 0; i < 30; i++) {
      canaryIf = findTunInterfaceByIPv4(effective.resolved.tun_ipv4);
      if (canaryIf) break;
      sleepMs(200);
    }
    if (!canaryIf) throw new Error("Canary TUN interface did not appear");
    const targetIf = routeInterface(effective.config.probes.canary_ip);
    if (targetIf !== canaryIf) {
      throw new Error(`Canary IP ${effective.config.probes.canary_ip} routed via ${targetIf} instead of ${canaryIf}`);
    }
    const curDef = routeInterface("default");
    if (curDef !== defaultBefore) {
      throw new Error(`Canary changed default route from ${defaultBefore} to ${curDef}`);
    }
    canaryHttp = curlHttpCode(runUser, `https://${effective.config.probes.canary_host}/generate_204`, {
      ipv4Only: true,
      maxTimeSec: Math.min(10, durationSec),
    });
    if (extraCorpUrl) {
      corpHttp = curlHttpCode(runUser, extraCorpUrl, { ipv4Only: true, maxTimeSec: 10 });
    }
  } finally {
    if (child.pid && pidAlive(child.pid)) {
      runCmd("/bin/kill", ["-TERM", String(child.pid)], { timeoutMs: 2000 });
      sleepMs(500);
    }
  }
  return {
    ok: canaryHttp === "204" || canaryHttp === "200",
    canary_if: canaryIf,
    canary_http: canaryHttp,
    corp_http: corpHttp,
  };
}

function runHooks(
  commands: readonly string[],
  env: Record<string, string>,
  cwd: string,
): Array<{ command: string; status: number; output: string }> {
  const results: Array<{ command: string; status: number; output: string }> = [];
  for (const cmd of commands) {
    if (!cmd.trim()) continue;
    const res = runCmd("/bin/sh", ["-c", cmd], { cwd, env, timeoutMs: 30000 });
    results.push({
      command: cmd,
      status: res.status,
      output: (res.stdout || res.stderr).trim().slice(0, 400),
    });
  }
  return results;
}

export function applyProfile(
  baseConfig: CoexistConfig,
  configPath: string,
  options?: {
    overrideProfile?: string;
    force?: boolean;
    noRestart?: boolean;
  },
): {
  profile: string;
  config_changed: boolean;
  context_changed: boolean;
  restarted: boolean;
  reason: string;
  config_hash: string;
  context_hash: string;
  hook_results: Array<{ command: string; status: number; output: string }>;
} {
  const runUser = ownerUsername(path.dirname(configPath));
  const context = detectNetworkContext({
    atrustProbeIps: baseConfig.probes.atrust_ips,
    ipv6ProbeTargets: baseConfig.probes.ipv6_probe_targets,
    probeIpv6Connectivity: baseConfig.core.auto_switch_group,
    runUser,
  });

  const effective = resolveEffectiveConfig(baseConfig, configPath, context, options?.overrideProfile);
  const artifacts = renderArtifacts(effective, { checkGeoipFile: true });

  const paths = tunPaths(effective);
  const prevState = readRuntimeState(paths.stateFile);
  const configChanged = !prevState || prevState.config_hash !== artifacts.config_hash || !fs.existsSync(paths.tunConfig);
  const contextChanged = !prevState || prevState.context_hash !== artifacts.context_hash;
  const uplinkChanged = Boolean(prevState && prevState.uplink_interface !== effective.resolved.uplink_interface);
  const profileChanged = Boolean(prevState && prevState.active_profile !== effective.profile);

  // Validate candidate config via `sing-box check` in temp file before touching live files
  const tmpCfg = path.join(os.tmpdir(), `singbox-coexist-check-${process.pid}-${Date.now()}.json`);
  try {
    fs.writeFileSync(tmpCfg, JSON.stringify(artifacts.tun_config, null, 2) + "\n", "utf8");
    const check = runCmd(paths.tunBin, ["check", "-c", tmpCfg], { timeoutMs: 10000 });
    if (check.status !== 0) {
      throw new Error(`sing-box check failed for candidate config: ${check.stderr || check.stdout}`);
    }
  } finally {
    fs.rmSync(tmpCfg, { force: true });
  }

  // Zero-disruption path: rendered config is byte-identical!
  if (!configChanged && !options?.force) {
    if (contextChanged) {
      const nextState = buildRuntimeState(effective, artifacts);
      atomicWriteFile(paths.stateFile, JSON.stringify(nextState, null, 2) + "\n");
    }
    return {
      profile: effective.profile,
      config_changed: false,
      context_changed: contextChanged,
      restarted: false,
      reason: contextChanged
        ? "context updated without restarting TUN (rendered config unchanged)"
        : "already up to date",
      config_hash: artifacts.config_hash,
      context_hash: artifacts.context_hash,
      hook_results: [],
    };
  }

  // Snapshot existing files for rollback if TUN restart fails
  const backupMap = new Map<string, string | null>();
  const targetFiles = [
    paths.tunConfig,
    paths.stateFile,
    resolveConfiguredPath(effective.config.paths.blocked_ruleset, effective.config_dir),
    resolveConfiguredPath(effective.config.paths.core_blocked_snippet, effective.config_dir),
    resolveConfiguredPath(effective.config.paths.canary_config, effective.config_dir),
    resolveConfiguredPath(effective.config.paths.core_egress_sidecar, effective.config_dir),
  ];
  for (const file of targetFiles) {
    backupMap.set(file, fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null);
  }

  const beforeTun = getTunStatus(effective);
  const wrote = writeRenderedArtifacts(effective, artifacts, { writeCoreEgress: true });

  let restarted = false;
  let reason = "rendered config (TUN not running)";

  if (beforeTun.running && !options?.noRestart) {
    if (!isRoot()) {
      reason = "rendered config (restart skipped: root required for running TUN)";
    } else {
      try {
        if (beforeTun.mode === "daemon") {
          const kick = runCmd("/bin/launchctl", ["kickstart", "-k", "system/com.singbox.coexist.tun"], {
            timeoutMs: 10000,
          });
          if (kick.status !== 0) {
            throw new Error(`launchctl kickstart failed: ${kick.stderr || kick.stdout}`);
          }
          sleepMs(1000);
          restarted = true;
          reason = `applied profile=${effective.profile} and restarted LaunchDaemon TUN`;
        } else {
          stopTun(effective);
          startTun(effective);
          restarted = true;
          reason = `applied profile=${effective.profile} and restarted TUN`;
        }
      } catch (err) {
        // Restore previous files and attempt rollback restart
        for (const [file, content] of backupMap.entries()) {
          if (content === null) {
            fs.rmSync(file, { force: true });
          } else {
            atomicWriteFile(file, content);
          }
        }
        try {
          if (beforeTun.mode === "daemon") {
            runCmd("/bin/launchctl", ["kickstart", "-k", "system/com.singbox.coexist.tun"], { timeoutMs: 8000 });
          } else {
            const prevEff = resolveEffectiveConfig(baseConfig, configPath, context, prevState?.active_profile);
            startTun(prevEff);
          }
        } catch {
          // best effort rollback
        }
        throw new Error(`Profile apply failed and rolled back: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  // Run optional uplink / profile hooks
  const hookEnv: Record<string, string> = {
    COEXIST_PROFILE: effective.profile,
    COEXIST_UPLINK: effective.resolved.uplink_interface,
    COEXIST_CORE_EGRESS_PATH: wrote.core_egress_sidecar ?? "",
    COEXIST_CONFIG_HASH: artifacts.config_hash,
  };
  const hookResults: Array<{ command: string; status: number; output: string }> = [];
  if (uplinkChanged && effective.config.hooks.on_uplink_change.length > 0) {
    hookResults.push(...runHooks(effective.config.hooks.on_uplink_change, hookEnv, effective.config_dir));
  }
  if (profileChanged && effective.config.hooks.on_profile_change.length > 0) {
    hookResults.push(...runHooks(effective.config.hooks.on_profile_change, hookEnv, effective.config_dir));
  }

  return {
    profile: effective.profile,
    config_changed: true,
    context_changed: contextChanged,
    restarted,
    reason,
    config_hash: artifacts.config_hash,
    context_hash: artifacts.context_hash,
    hook_results: hookResults,
  };
}
