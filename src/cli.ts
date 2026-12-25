import fs from "node:fs";
import path from "node:path";
import { findConfigPath, loadConfigFile, resolveConfiguredPath, resolveEffectiveConfig } from "./config.ts";
import { getCoreStatus, readClashApiSecret, reloadCore, switchCoreOutbound } from "./core.ts";
import { runDoctor } from "./doctor.ts";
import { detectNetworkContext } from "./network.ts";
import { disableSystemProxy, enableSystemProxy, getProxyStatus, runProxyGuard } from "./proxy.ts";
import { readRuntimeState, renderArtifacts, writeRenderedArtifacts } from "./render.ts";
import { getServiceStatus, getWatcherStatus, installServices, uninstallServices } from "./service.ts";
import { applyProfile, getTunStatus, runCanary, startTun, stopTun } from "./tun.ts";
import type { DoctorReport, EffectiveConfig, StatusSnapshot } from "./types.ts";
import { ownerUsername } from "./util.ts";
import { runWatchDaemon, runWatchOnce } from "./watch.ts";

interface ParsedArgs {
  positionals: string[];
  flags: Map<string, string | boolean>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();
  const valueFlags = new Set(["--config", "-c", "--profile", "-p", "--interval", "--stable", "--cli-bin", "--lines"]);

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith("--") && arg.includes("=")) {
      const idx = arg.indexOf("=");
      flags.set(arg.slice(0, idx), arg.slice(idx + 1));
      continue;
    }
    if (valueFlags.has(arg) && i + 1 < argv.length) {
      flags.set(arg, argv[++i]);
      continue;
    }
    if (arg.startsWith("-")) {
      flags.set(arg, true);
      continue;
    }
    positionals.push(arg);
  }
  return { positionals, flags };
}

function flagString(flags: Map<string, string | boolean>, ...names: string[]): string | undefined {
  for (const name of names) {
    const val = flags.get(name);
    if (typeof val === "string") return val;
  }
  return undefined;
}

function flagBool(flags: Map<string, string | boolean>, ...names: string[]): boolean {
  return names.some((n) => flags.get(n) === true);
}

function loadEffective(
  configPath: string,
  options?: { overrideProfile?: string; probeIpv6?: boolean },
): { baseConfig: ReturnType<typeof loadConfigFile>; effective: EffectiveConfig } {
  const baseConfig = loadConfigFile(configPath);
  const runUser = ownerUsername(path.dirname(configPath));
  const context = detectNetworkContext({
    atrustProbeIps: baseConfig.probes.atrust_ips,
    ipv6ProbeTargets: baseConfig.probes.ipv6_probe_targets,
    probeIpv6Connectivity: options?.probeIpv6 ?? false,
    runUser,
  });
  const effective = resolveEffectiveConfig(baseConfig, configPath, context, options?.overrideProfile);
  return { baseConfig, effective };
}

function printJson(data: unknown): void {
  process.stdout.write(JSON.stringify(data, null, 2) + "\n");
}

function formatDoctorText(report: DoctorReport): string {
  const lines: string[] = [];
  lines.push(`singbox-coexist doctor (${report.timestamp})`);
  lines.push(
    `Profile: active=${report.profile.active} detected=${report.profile.detected} (${report.profile.source}) freshness=${report.profile.freshness} geoip=${report.profile.geoip_cn_mode} blocked=${report.profile.blocked_domains}`,
  );
  lines.push(
    `Network: iface=${report.network.default_interface || "none"} gw=${report.network.gateway || "none"} ipv6=${report.network.ipv6_available ? "yes" : "no"} aTrust=${report.network.atrust_online ? report.network.atrust_interface : "offline"} tailscale=${report.network.tailscale_interface || "offline"}`,
  );
  lines.push("");

  let lastGroup = "";
  for (const item of report.checks) {
    if (item.group !== lastGroup) {
      lines.push(`== ${item.group} ==`);
      lastGroup = item.group;
    }
    const tag = item.status.toUpperCase().padEnd(4);
    lines.push(`  [${tag}] ${item.label}: ${item.detail}`);
  }
  lines.push("");
  lines.push(
    `Summary: ${report.summary.ok} ok, ${report.summary.warn} warn, ${report.summary.fail} fail, ${report.summary.skip} skip`,
  );
  return lines.join("\n") + "\n";
}

function formatStatusText(snap: StatusSnapshot): string {
  const lines = [
    `Profile : ${snap.profile.active} (detected=${snap.profile.detected}, freshness=${snap.profile.freshness}, geoip=${snap.profile.geoip_cn_mode}, blocked=${snap.profile.blocked_domains})`,
    `Network : ${snap.network.default_interface || "none"} gw=${snap.network.gateway || "none"} ipv6=${snap.network.ipv6_available ? "yes" : "no"} dns=${snap.network.system_dns.join(",") || "none"}`,
    `TUN     : ${snap.tun.running ? `running (${snap.tun.mode}, pid=${snap.tun.pid}, iface=${snap.tun.interface})` : "stopped"}`,
    `Core    : ${snap.core.healthy ? `healthy (${snap.core.version}, pid=${snap.core.pid}${snap.core.current_outbound ? `, out=${snap.core.current_outbound}` : ""})` : "unhealthy"}`,
    `Proxy   : ${snap.proxy.service} decision=${snap.proxy.decision} enabled=${snap.proxy.enabled ? "yes" : "no"} paused=${snap.proxy.paused ? "yes" : "no"}`,
    `VPNs    : aTrust=${snap.network.atrust_online ? snap.network.atrust_interface : "offline"} tailscale=${snap.network.tailscale_interface || "offline"}(exit=${snap.network.tailscale_exit_state}) zerotier=${snap.network.zerotier_interfaces.join(",") || "none"}`,
    `Watcher : ${snap.watcher.running ? `running (${snap.watcher.label}, pid=${snap.watcher.pid})` : "stopped"}`,
  ];
  return lines.join("\n") + "\n";
}

function printHelp(): void {
  process.stdout.write(`singbox-coexist v2 — Unified macOS sing-box TUN + Core + aTrust/Tailscale/ZeroTier control plane

Usage:
  singbox-coexist <command> [subcommand] [options]

Commands:
  status [--json]                         Quick unified status snapshot (TUN, core, proxy, VPNs, watcher)
  detect [--json]                         Detect network context, active profile, and config/context hashes
  render [--profile <name>] [--json]      Render tun.json, rulesets, canary.json, core-egress.json, runtime state
  apply [profile] [--force] [--no-restart]
                                          Config-diff apply; restarts TUN ONLY when rendered config changes
  doctor [--json]                         Full read-only coexistence health check across all 4 stacks
  tun <up|down|restart|status|canary>     Manage root sing-box TUN with 9 coexistence gates & auto-rollback
  core <status|switch <mode>|reload>      Manage 7890 core health, Clash API selector group, and reload
  proxy <status|on|off|pause|resume|guard>
                                          Manage macOS system HTTP/HTTPS proxy & corporate bypass guard
  watch [--once|--daemon] [--interval N] [--stable N]
                                          Run unified config-diff watcher + proxy guard + core group sync
  service <status|install|uninstall>      Manage macOS LaunchDaemons (com.singbox.coexist.watch / .tun)
  init                                    Copy coexist.yaml.example to coexist.yaml

Global options:
  -c, --config <path>                     Path to coexist.yaml (default: ./coexist.yaml or COEXIST_CONFIG)
  -p, --profile <name>                    Override profile (auto | base | <profile-name>)
  --json                                  Emit deterministic JSON output
  -h, --help                              Show this help
`);
}

function main(): number {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  if (flagBool(flags, "-h", "--help") || positionals.length === 0) {
    printHelp();
    return 0;
  }

  const cmd = positionals[0];
  const sub = positionals[1] ?? "";
  const asJson = flagBool(flags, "--json");
  const configPath = findConfigPath(flagString(flags, "-c", "--config"));
  const overrideProfile = flagString(flags, "-p", "--profile");

  if (cmd === "init") {
    const examplePath = path.resolve(path.dirname(configPath), "coexist.yaml.example");
    if (fs.existsSync(configPath) && !flagBool(flags, "--force")) {
      throw new Error(`${configPath} already exists (pass --force to overwrite)`);
    }
    if (!fs.existsSync(examplePath)) {
      throw new Error(`Template not found: ${examplePath}`);
    }
    fs.copyFileSync(examplePath, configPath);
    if (asJson) printJson({ ok: true, config_path: configPath });
    else process.stdout.write(`[OK] created ${configPath} from template\n`);
    return 0;
  }

  if (cmd === "detect") {
    const { effective } = loadEffective(configPath, { overrideProfile, probeIpv6: true });
    const artifacts = renderArtifacts(effective, { checkGeoipFile: false });
    const out = {
      profile: effective.profile,
      source: effective.profile_source,
      matched: effective.matched,
      specificity: effective.specificity,
      config_hash: artifacts.config_hash,
      context_hash: artifacts.context_hash,
      resolved: effective.resolved,
      network: effective.context,
    };
    if (asJson) printJson(out);
    else {
      process.stdout.write(
        `profile=${out.profile} source=${out.source} uplink=${out.resolved.uplink_interface} geoip=${out.resolved.geoip_cn_mode} blocked=${out.resolved.blocked_domains.length} config_hash=${out.config_hash.slice(0, 12)} context_hash=${out.context_hash.slice(0, 12)}\n`,
      );
    }
    return 0;
  }

  if (cmd === "render") {
    const { effective } = loadEffective(configPath, { overrideProfile, probeIpv6: false });
    const artifacts = renderArtifacts(effective, { checkGeoipFile: true });
    const wrote = writeRenderedArtifacts(effective, artifacts, { writeCoreEgress: true });
    const out = {
      ok: true,
      profile: effective.profile,
      config_hash: artifacts.config_hash,
      context_hash: artifacts.context_hash,
      files: wrote,
    };
    if (asJson) printJson(out);
    else {
      process.stdout.write(
        `[OK] rendered profile=${effective.profile} (geoip=${effective.resolved.geoip_cn_mode}, blocked=${effective.resolved.blocked_domains.length}, config_hash=${artifacts.config_hash.slice(0, 12)})\n`,
      );
      process.stdout.write(`     tun=${wrote.tun_config}\n`);
    }
    return 0;
  }

  if (cmd === "apply") {
    const baseConfig = loadConfigFile(configPath);
    const targetProfile = sub && !sub.startsWith("-") ? sub : overrideProfile;
    const res = applyProfile(baseConfig, configPath, {
      overrideProfile: targetProfile,
      force: flagBool(flags, "--force"),
      noRestart: flagBool(flags, "--no-restart"),
    });
    if (asJson) printJson(res);
    else process.stdout.write(`[OK] ${res.reason} (profile=${res.profile}, hash=${res.config_hash.slice(0, 12)})\n`);
    return 0;
  }

  if (cmd === "status") {
    const { baseConfig, effective } = loadEffective(configPath, { overrideProfile, probeIpv6: false });
    const statePath = resolveConfiguredPath(effective.config.paths.state_file, effective.config_dir);
    const saved = readRuntimeState(statePath);
    const tun = getTunStatus(effective);
    const core = getCoreStatus(effective);
    const proxy = getProxyStatus(effective, core);
    const watcher = getWatcherStatus();

    const snap: StatusSnapshot = {
      timestamp: new Date().toISOString(),
      config_path: configPath,
      profile: {
        active: saved?.active_profile ?? effective.profile,
        detected: effective.profile,
        available: ["auto", "base", ...baseConfig.profiles.map((p) => p.name)],
        source: effective.profile_source,
        freshness: tun.freshness,
        geoip_cn_mode: effective.resolved.geoip_cn_mode,
        blocked_domains: effective.resolved.blocked_domains.length,
      },
      network: effective.context,
      tun,
      core,
      proxy,
      watcher,
    };
    if (asJson) printJson(snap);
    else process.stdout.write(formatStatusText(snap));
    return 0;
  }

  if (cmd === "doctor") {
    const { effective } = loadEffective(configPath, { overrideProfile, probeIpv6: false });
    const report = runDoctor(effective);
    if (asJson) printJson(report);
    else process.stdout.write(formatDoctorText(report));
    return report.summary.fail === 0 ? 0 : 1;
  }

  if (cmd === "tun") {
    const { effective } = loadEffective(configPath, { overrideProfile, probeIpv6: false });
    if (sub === "up" || sub === "start") {
      const res = startTun(effective);
      if (asJson) printJson(res);
      else process.stdout.write(`[OK] TUN started (pid=${res.pid}, iface=${res.interface}, profile=${res.profile})\n`);
      return 0;
    }
    if (sub === "down" || sub === "stop") {
      const res = stopTun(effective);
      if (asJson) printJson(res);
      else process.stdout.write(`[STOPPED] TUN stopped (default=${res.default_if}, 1.1.1.1=${res.route_1111})\n`);
      return 0;
    }
    if (sub === "restart") {
      stopTun(effective);
      const res = startTun(effective);
      if (asJson) printJson(res);
      else process.stdout.write(`[OK] TUN restarted (pid=${res.pid}, iface=${res.interface}, profile=${res.profile})\n`);
      return 0;
    }
    if (sub === "canary") {
      const res = runCanary(effective, positionals[2]);
      if (asJson) printJson(res);
      else process.stdout.write(`[${res.ok ? "OK" : "FAIL"}] canary iface=${res.canary_if} http=${res.canary_http}\n`);
      return res.ok ? 0 : 1;
    }
    const st = getTunStatus(effective);
    if (asJson) printJson(st);
    else process.stdout.write(`running=${st.running} mode=${st.mode} pid=${st.pid ?? "none"} iface=${st.interface || "none"} freshness=${st.freshness}\n`);
    return 0;
  }

  if (cmd === "core") {
    const { effective } = loadEffective(configPath, { overrideProfile, probeIpv6: sub === "switch" });
    if (sub === "switch") {
      const target = positionals[2] ?? "auto";
      const res = switchCoreOutbound(effective, target);
      if (asJson) printJson(res);
      else process.stdout.write(`[OK] ${res.group}: ${res.previous || "none"} -> ${res.current}\n`);
      return 0;
    }
    if (sub === "reload") {
      const res = reloadCore(effective);
      if (asJson) printJson(res);
      else process.stdout.write(`[OK] ${res.detail}\n`);
      return 0;
    }
    if (sub === "api") {
      const st = getCoreStatus(effective);
      const out = {
        url: effective.config.core.clash_api_url,
        secret: readClashApiSecret(effective),
        selector_group: effective.config.core.selector_group,
        ipv6_group: effective.config.core.ipv6_group,
        ipv4_group: effective.config.core.ipv4_group,
        healthy: st.healthy,
      };
      printJson(out);
      return 0;
    }
    const st = getCoreStatus(effective);
    if (asJson) printJson(st);
    else process.stdout.write(`healthy=${st.healthy} version=${st.version || "none"} pid=${st.pid ?? "none"} group=${st.selector_group || "none"} current=${st.current_outbound || "none"}\n`);
    return st.healthy ? 0 : 1;
  }

  if (cmd === "logs") {
    const { effective } = loadEffective(configPath, { overrideProfile, probeIpv6: false });
    const source = sub || "tun";
    const linesCount = Math.max(10, Math.min(500, Number(flagString(flags, "--lines") ?? "120") || 120));
    const tunStateDir = resolveConfiguredPath(effective.config.paths.tun_state_dir, effective.config_dir);
    let logPath = path.join(tunStateDir, "singbox-tun.log");
    if (source === "tun" && !fs.existsSync(logPath) && fs.existsSync("/var/run/singbox-tun-trial/singbox-tun.log")) {
      logPath = "/var/run/singbox-tun-trial/singbox-tun.log";
    } else if (source === "core") {
      logPath = resolveConfiguredPath(effective.config.paths.core_log, effective.config_dir);
    } else if (source === "watch") {
      logPath = "/Library/Application Support/sing-box-coexist/watch.log";
      if (!fs.existsSync(logPath) && fs.existsSync("/Library/Application Support/sing-box-tun/watch-network.log")) {
        logPath = "/Library/Application Support/sing-box-tun/watch-network.log";
      }
    }
    let lines: string[] = [];
    if (fs.existsSync(logPath)) {
      const stat = fs.statSync(logPath);
      const maxRead = 256 * 1024;
      let text = "";
      if (stat.size > maxRead) {
        const fd = fs.openSync(logPath, "r");
        try {
          const buf = Buffer.alloc(maxRead);
          fs.readSync(fd, buf, 0, maxRead, stat.size - maxRead);
          text = buf.toString("utf8");
        } finally {
          fs.closeSync(fd);
        }
      } else {
        text = fs.readFileSync(logPath, "utf8");
      }
      lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0).slice(-linesCount);
    }
    if (asJson) printJson({ source, path: logPath, lines });
    else process.stdout.write(lines.join("\n") + (lines.length ? "\n" : ""));
    return 0;
  }

  if (cmd === "blocked") {
    const { effective } = loadEffective(configPath, { overrideProfile, probeIpv6: false });
    const out = {
      profile: effective.profile,
      geoip_cn_mode: effective.resolved.geoip_cn_mode,
      domains: effective.resolved.blocked_domains,
      probes: effective.config.probes.blocked_http_urls,
    };
    if (asJson) printJson(out);
    else process.stdout.write(out.domains.join("\n") + (out.domains.length ? "\n" : ""));
    return 0;
  }

  if (cmd === "proxy") {
    const { effective } = loadEffective(configPath, { overrideProfile, probeIpv6: false });
    const core = getCoreStatus(effective);
    if (sub === "on" || sub === "resume") {
      const st = enableSystemProxy(effective, core, { fromGuard: false });
      if (asJson) printJson(st);
      else process.stdout.write(`[OK] system proxy ON (${st.service} -> ${effective.config.core.host}:${effective.config.core.port})\n`);
      return 0;
    }
    if (sub === "off" || sub === "pause") {
      const res = disableSystemProxy(effective, { setPause: true });
      if (asJson) printJson(res);
      else process.stdout.write(`[OK] system proxy OFF (paused=true, services=${res.disabled_services.join(",") || "none"})\n`);
      return 0;
    }
    if (sub === "guard") {
      const res = runProxyGuard(effective, core);
      if (asJson) printJson(res);
      else process.stdout.write(`[OK] proxy guard action=${res.action} decision=${res.decision}\n`);
      return 0;
    }
    const st = getProxyStatus(effective, core);
    if (asJson) printJson(st);
    else process.stdout.write(`service=${st.service} ok=${st.ok} decision=${st.decision} enabled=${st.enabled} paused=${st.paused}\n`);
    return st.ok ? 0 : 1;
  }

  if (cmd === "watch") {
    const intervalRaw = flagString(flags, "--interval");
    const stableRaw = flagString(flags, "--stable");
    const allowTunRestart = !flagBool(flags, "--no-restart");
    if (flagBool(flags, "--daemon")) {
      runWatchDaemon(configPath, {
        intervalSec: intervalRaw ? Number(intervalRaw) : undefined,
        stablePolls: stableRaw ? Number(stableRaw) : undefined,
        allowTunRestart,
      });
    }
    const res = runWatchOnce(configPath, { allowTunRestart });
    if (asJson) printJson(res);
    else {
      process.stdout.write(
        `[OK] watch once: profile=${res.profile} tun=${res.tun_action} proxy=${res.proxy_action} core=${res.core_group_action}\n`,
      );
    }
    return 0;
  }

  if (cmd === "service") {
    if (sub === "install") {
      const { effective } = loadEffective(configPath, { overrideProfile, probeIpv6: false });
      const res = installServices(effective, {
        installTunDaemon: flagBool(flags, "--with-tun"),
        cliBinPath: flagString(flags, "--cli-bin"),
      });
      if (asJson) printJson(res);
      else process.stdout.write(`[OK] installed LaunchDaemons: ${res.installed.join(", ")} (logs: ${res.log_dir})\n`);
      return 0;
    }
    if (sub === "uninstall") {
      const res = uninstallServices();
      if (asJson) printJson(res);
      else process.stdout.write(`[OK] removed LaunchDaemons: ${res.removed.join(", ") || "none"}\n`);
      return 0;
    }
    const st = getServiceStatus();
    if (asJson) printJson(st);
    else {
      process.stdout.write(
        `tun_daemon: installed=${st.tun_daemon.installed} running=${st.tun_daemon.running} pid=${st.tun_daemon.pid ?? "none"}\n` +
          `watcher_daemon (${st.watcher_daemon.label}): installed=${st.watcher_daemon.installed} running=${st.watcher_daemon.running} pid=${st.watcher_daemon.pid ?? "none"}\n`,
      );
    }
    return 0;
  }

  throw new Error(`Unknown command: ${cmd} (run --help)`);
}

try {
  process.exitCode = main();
} catch (err) {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`[FAIL] ${msg}\n`);
  process.exitCode = 1;
}
