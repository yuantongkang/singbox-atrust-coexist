import fs from "node:fs";
import path from "node:path";
import { resolveConfiguredPath } from "./config.ts";
import type { EffectiveConfig } from "./types.ts";
import { atomicWriteFile, isRoot, runCmd } from "./util.ts";

export const WATCH_DAEMON_LABEL = "com.singbox.coexist.watch";
export const LEGACY_WATCH_LABEL = "com.singbox.tun.watch";
export const TUN_DAEMON_LABEL = "com.singbox.coexist.tun";
const SUPPORT_DIR = "/Library/Application Support/sing-box-coexist";

function inspectLaunchctl(domainTarget: string): { installed: boolean; running: boolean; pid: number | null } {
  const res = runCmd("/bin/launchctl", ["print", domainTarget], { timeoutMs: 2500 });
  if (res.status !== 0) {
    return { installed: false, running: false, pid: null };
  }
  const running = res.stdout.includes("state = running");
  const m = res.stdout.match(/\bpid\s*=\s*(\d+)/);
  const pid = m ? Number(m[1]) : null;
  return { installed: true, running, pid };
}

export function getWatcherStatus(): {
  installed: boolean;
  running: boolean;
  pid: number | null;
  label: string;
} {
  const v2 = inspectLaunchctl(`system/${WATCH_DAEMON_LABEL}`);
  if (v2.installed) return { ...v2, label: WATCH_DAEMON_LABEL };
  const legacy = inspectLaunchctl(`system/${LEGACY_WATCH_LABEL}`);
  if (legacy.installed) return { ...legacy, label: LEGACY_WATCH_LABEL };
  return { installed: false, running: false, pid: null, label: WATCH_DAEMON_LABEL };
}

export function getServiceStatus(): {
  tun_daemon: { installed: boolean; running: boolean; pid: number | null; label: string };
  watcher_daemon: { installed: boolean; running: boolean; pid: number | null; label: string };
} {
  return {
    tun_daemon: { ...inspectLaunchctl(`system/${TUN_DAEMON_LABEL}`), label: TUN_DAEMON_LABEL },
    watcher_daemon: getWatcherStatus(),
  };
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderPlist(label: string, programArgs: string[], logPath: string): string {
  const argsXml = programArgs.map((a) => `\t\t<string>${xmlEscape(a)}</string>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>Label</key>
\t<string>${xmlEscape(label)}</string>
\t<key>ProgramArguments</key>
\t<array>
${argsXml}
\t</array>
\t<key>RunAtLoad</key>
\t<true/>
\t<key>KeepAlive</key>
\t<true/>
\t<key>ThrottleInterval</key>
\t<integer>10</integer>
\t<key>StandardOutPath</key>
\t<string>${xmlEscape(logPath)}</string>
\t<key>StandardErrorPath</key>
\t<string>${xmlEscape(logPath)}</string>
\t<key>EnvironmentVariables</key>
\t<dict>
\t\t<key>PATH</key>
\t\t<string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
\t</dict>
</dict>
</plist>
`;
}

export function installServices(
  effective: EffectiveConfig,
  options?: { installTunDaemon?: boolean; cliBinPath?: string },
): { installed: string[]; log_dir: string } {
  if (!isRoot()) {
    throw new Error("Root privileges required to install LaunchDaemons (run with sudo)");
  }

  const cliBin = options?.cliBinPath ?? process.execPath;
  if (!fs.existsSync(cliBin)) {
    throw new Error(`CLI binary not found: ${cliBin}`);
  }

  fs.mkdirSync(SUPPORT_DIR, { recursive: true, mode: 0o755 });
  const installed: string[] = [];

  // Unload legacy watcher if present so we never run duplicate watchers
  runCmd("/bin/launchctl", ["bootout", `system/${LEGACY_WATCH_LABEL}`], { timeoutMs: 4000 });
  const legacyPlist = `/Library/LaunchDaemons/${LEGACY_WATCH_LABEL}.plist`;
  if (fs.existsSync(legacyPlist)) fs.rmSync(legacyPlist, { force: true });

  if (options?.installTunDaemon) {
    const tunBin = resolveConfiguredPath(effective.config.singbox.tun_bin, effective.config_dir);
    const tunCfg = resolveConfiguredPath(effective.config.paths.tun_config, effective.config_dir);
    const tunPlist = `/Library/LaunchDaemons/${TUN_DAEMON_LABEL}.plist`;
    atomicWriteFile(
      tunPlist,
      renderPlist(TUN_DAEMON_LABEL, [tunBin, "run", "-c", tunCfg], path.join(SUPPORT_DIR, "tun.log")),
      0o644,
    );
    runCmd("/usr/sbin/chown", ["root:wheel", tunPlist], { timeoutMs: 3000 });
    runCmd("/bin/launchctl", ["bootout", `system/${TUN_DAEMON_LABEL}`], { timeoutMs: 4000 });
    const boot = runCmd("/bin/launchctl", ["bootstrap", "system", tunPlist], { timeoutMs: 5000 });
    if (boot.status !== 0) {
      throw new Error(`Failed to bootstrap ${TUN_DAEMON_LABEL}: ${boot.stderr || boot.stdout}`);
    }
    installed.push(TUN_DAEMON_LABEL);
  }

  const watchPlist = `/Library/LaunchDaemons/${WATCH_DAEMON_LABEL}.plist`;
  atomicWriteFile(
    watchPlist,
    renderPlist(
      WATCH_DAEMON_LABEL,
      [cliBin, "watch", "--daemon", "--config", effective.config_path],
      path.join(SUPPORT_DIR, "watch.log"),
    ),
    0o644,
  );
  runCmd("/usr/sbin/chown", ["root:wheel", watchPlist], { timeoutMs: 3000 });
  runCmd("/bin/launchctl", ["bootout", `system/${WATCH_DAEMON_LABEL}`], { timeoutMs: 4000 });
  const bootWatch = runCmd("/bin/launchctl", ["bootstrap", "system", watchPlist], { timeoutMs: 5000 });
  if (bootWatch.status !== 0) {
    throw new Error(`Failed to bootstrap ${WATCH_DAEMON_LABEL}: ${bootWatch.stderr || bootWatch.stdout}`);
  }
  installed.push(WATCH_DAEMON_LABEL);

  return { installed, log_dir: SUPPORT_DIR };
}

export function uninstallServices(): { removed: string[] } {
  if (!isRoot()) {
    throw new Error("Root privileges required to uninstall LaunchDaemons (run with sudo)");
  }
  const removed: string[] = [];
  for (const label of [WATCH_DAEMON_LABEL, TUN_DAEMON_LABEL, LEGACY_WATCH_LABEL]) {
    runCmd("/bin/launchctl", ["bootout", `system/${label}`], { timeoutMs: 4000 });
    const plist = `/Library/LaunchDaemons/${label}.plist`;
    if (fs.existsSync(plist)) {
      fs.rmSync(plist, { force: true });
      removed.push(label);
    }
  }
  return { removed };
}
