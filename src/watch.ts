import { loadConfigFile, resolveConfiguredPath, resolveEffectiveConfig } from "./config.ts";
import { getCoreStatus, switchCoreOutbound } from "./core.ts";
import { detectNetworkContext } from "./network.ts";
import { runProxyGuard } from "./proxy.ts";
import { readRuntimeState, renderArtifacts } from "./render.ts";
import { applyProfile } from "./tun.ts";
import { ownerUsername, sleepMs } from "./util.ts";

function logLine(msg: string): void {
  const ts = new Date().toISOString().replace("T", " ").slice(0, 19);
  process.stdout.write(`${ts} [singbox-coexist watch] ${msg}\n`);
}

export interface WatchTickResult {
  profile: string;
  config_hash: string;
  context_hash: string;
  tun_action: string;
  proxy_action: string;
  core_group_action: string;
}

export function runWatchOnce(
  configPath: string,
  options?: { allowTunRestart?: boolean },
): WatchTickResult {
  const baseConfig = loadConfigFile(configPath);
  const runUser = ownerUsername(configPath);
  const context = detectNetworkContext({
    atrustProbeIps: baseConfig.probes.atrust_ips,
    ipv6ProbeTargets: baseConfig.probes.ipv6_probe_targets,
    probeIpv6Connectivity: baseConfig.core.auto_switch_group,
    runUser,
  });

  const effective = resolveEffectiveConfig(baseConfig, configPath, context);
  const artifacts = renderArtifacts(effective, { checkGeoipFile: false });
  const statePath = resolveConfiguredPath(effective.config.paths.state_file, effective.config_dir);
  const saved = readRuntimeState(statePath);

  let tunAction = "unchanged";
  const cfgChanged = !saved || saved.config_hash !== artifacts.config_hash;
  const ctxChanged = !saved || saved.context_hash !== artifacts.context_hash;

  if (cfgChanged || ctxChanged) {
    const res = applyProfile(baseConfig, configPath, {
      noRestart: options?.allowTunRestart === false,
    });
    tunAction = res.reason;
  }

  let proxyAction = "skip";
  let coreGroupAction = "skip";
  const coreStatus = getCoreStatus(effective);

  if (effective.config.watch.proxy_guard && effective.config.proxy.enabled) {
    try {
      const guardRes = runProxyGuard(effective, coreStatus);
      proxyAction = `${guardRes.action}(${guardRes.decision})`;
    } catch (err) {
      proxyAction = `error(${err instanceof Error ? err.message : String(err)})`;
    }
  }

  if (
    effective.config.watch.core_group_sync &&
    effective.config.core.auto_switch_group &&
    effective.config.core.selector_group &&
    effective.resolved.core_target_group &&
    coreStatus.healthy
  ) {
    try {
      if (coreStatus.current_outbound !== effective.resolved.core_target_group) {
        const sw = switchCoreOutbound(effective, effective.resolved.core_target_group);
        coreGroupAction = sw.changed ? `switched(${sw.previous}->${sw.current})` : "unchanged";
      } else {
        coreGroupAction = "unchanged";
      }
    } catch (err) {
      coreGroupAction = `error(${err instanceof Error ? err.message : String(err)})`;
    }
  }

  return {
    profile: effective.profile,
    config_hash: artifacts.config_hash,
    context_hash: artifacts.context_hash,
    tun_action: tunAction,
    proxy_action: proxyAction,
    core_group_action: coreGroupAction,
  };
}

export function runWatchDaemon(
  configPath: string,
  options?: { intervalSec?: number; stablePolls?: number; allowTunRestart?: boolean },
): never {
  const initialCfg = loadConfigFile(configPath);
  const intervalSec = options?.intervalSec ?? initialCfg.watch.interval_sec;
  const stablePolls = options?.stablePolls ?? initialCfg.watch.stable_polls;

  logLine(`started (interval=${intervalSec}s, stable=${stablePolls}, config=${configPath})`);

  let pendingHash = "";
  let stableCount = 0;

  // eslint-disable-next-line no-constant-condition
  while (true) {
    try {
      const baseConfig = loadConfigFile(configPath);
      const runUser = ownerUsername(configPath);
      const context = detectNetworkContext({
        atrustProbeIps: baseConfig.probes.atrust_ips,
        ipv6ProbeTargets: baseConfig.probes.ipv6_probe_targets,
        probeIpv6Connectivity: baseConfig.core.auto_switch_group,
        runUser,
      });

      if (!/^en[0-9]+$/.test(context.default_interface)) {
        // Transient network down; do not flap.
        pendingHash = "";
        stableCount = 0;
        sleepMs(intervalSec * 1000);
        continue;
      }

      const effective = resolveEffectiveConfig(baseConfig, configPath, context);
      const artifacts = renderArtifacts(effective, { checkGeoipFile: false });
      const statePath = resolveConfiguredPath(effective.config.paths.state_file, effective.config_dir);
      const saved = readRuntimeState(statePath);

      const cfgChanged = !saved || saved.config_hash !== artifacts.config_hash;
      const ctxChanged = !saved || saved.context_hash !== artifacts.context_hash;

      if (cfgChanged) {
        if (artifacts.config_hash === pendingHash) {
          stableCount++;
        } else {
          pendingHash = artifacts.config_hash;
          stableCount = 1;
        }
        if (stableCount >= stablePolls) {
          logLine(
            `config change stabilized (${saved?.config_hash.slice(0, 12) ?? "none"} -> ${artifacts.config_hash.slice(0, 12)}, profile=${effective.profile}); applying`,
          );
          const res = applyProfile(baseConfig, configPath, {
            noRestart: options?.allowTunRestart === false,
          });
          logLine(`applied: ${res.reason}`);
          pendingHash = "";
          stableCount = 0;
        }
      } else {
        pendingHash = "";
        stableCount = 0;
        if (ctxChanged) {
          // Zero-disruption state refresh when e.g. aTrust connects/disconnects but tun.json is identical
          applyProfile(baseConfig, configPath, { noRestart: true });
          logLine(
            `context refreshed without TUN restart (profile=${effective.profile}, aTrust=${context.atrust_online ? "online" : "offline"})`,
          );
        }
      }

      // Proxy guard & Clash API group sync on every healthy tick
      const coreStatus = getCoreStatus(effective);
      if (effective.config.watch.proxy_guard && effective.config.proxy.enabled) {
        const g = runProxyGuard(effective, coreStatus);
        if (g.action !== "noop") {
          logLine(`proxy guard: ${g.action} (${g.decision})`);
        }
      }
      if (
        effective.config.watch.core_group_sync &&
        effective.config.core.auto_switch_group &&
        effective.config.core.selector_group &&
        effective.resolved.core_target_group &&
        coreStatus.healthy &&
        coreStatus.current_outbound !== effective.resolved.core_target_group
      ) {
        const sw = switchCoreOutbound(effective, effective.resolved.core_target_group);
        if (sw.changed) {
          logLine(`core group switched: ${sw.group} (${sw.previous} -> ${sw.current})`);
        }
      }
    } catch (err) {
      logLine(`tick error (ignored): ${err instanceof Error ? err.message : String(err)}`);
    }

    sleepMs(intervalSec * 1000);
  }
}
