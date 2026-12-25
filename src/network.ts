import {
  dedupeStrings,
  ipv4InCidr,
  isGlobalIPv6,
  isPublicIPv4,
  isValidIPv4,
  runAsNonRootUser,
  runCmd,
} from "./util.ts";
import type { NetworkContext } from "./types.ts";

export const TAILSCALE_BIN_CANDIDATES = [
  "/usr/local/bin/tailscale",
  "/opt/homebrew/bin/tailscale",
  "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
];

export function routeInterface(target: string): string {
  const res = runCmd("/sbin/route", ["-n", "get", target], { timeoutMs: 3000 });
  if (res.status !== 0) return "";
  const match = res.stdout.match(/^\s*interface:\s*(\S+)/m);
  return match ? match[1] : "";
}

export function routeGateway(target = "default"): string {
  const res = runCmd("/sbin/route", ["-n", "get", target], { timeoutMs: 3000 });
  if (res.status !== 0) return "";
  const match = res.stdout.match(/^\s*gateway:\s*(\S+)/m);
  return match ? match[1] : "";
}

export function routeInterfaceV6(target = "default"): string {
  const res = runCmd("/sbin/route", ["-n", "get", "-inet6", target], { timeoutMs: 3000 });
  if (res.status !== 0) return "";
  const match = res.stdout.match(/^\s*interface:\s*(\S+)/m);
  return match ? match[1] : "";
}

export function primaryInterface(): string {
  const res = runCmd("/usr/sbin/scutil", [], {
    input: "show State:/Network/Global/IPv4\n",
    timeoutMs: 3000,
  });
  if (res.status !== 0) return "";
  const match = res.stdout.match(/PrimaryInterface\s*:\s*(\S+)/);
  return match ? match[1] : "";
}

export function parseNetworkServiceOrder(output: string, iface: string): string {
  if (!iface) return "";
  let currentService = "";
  for (const line of output.split(/\r?\n/)) {
    const enabled = line.match(/^\(\d+\)\s+(.+)$/);
    if (enabled) {
      currentService = enabled[1].trim();
      continue;
    }
    if (line.startsWith("*") || line.startsWith("(*)")) {
      currentService = "";
      continue;
    }
    const dev = line.match(/Device:\s*(\S+?)\)/);
    if (dev && currentService && dev[1] === iface) {
      return currentService;
    }
  }
  return "";
}

export function listEnabledNetworkServices(): string[] {
  const res = runCmd("/usr/sbin/networksetup", ["-listnetworkserviceorder"], { timeoutMs: 4000 });
  if (res.status !== 0) return [];
  const services: string[] = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    const m = line.match(/^\(\d+\)\s+(.+)$/);
    if (m) services.push(m[1].trim());
  }
  return services;
}

export function serviceForInterface(iface: string): string {
  if (!iface) return "";
  const res = runCmd("/usr/sbin/networksetup", ["-listnetworkserviceorder"], { timeoutMs: 4000 });
  if (res.status !== 0) return "";
  return parseNetworkServiceOrder(res.stdout, iface);
}

export function interfaceExists(iface: string): boolean {
  if (!iface) return false;
  return runCmd("/sbin/ifconfig", [iface], { timeoutMs: 2000 }).status === 0;
}

export function parseIfconfigGlobalIPv6(output: string): string[] {
  const found: string[] = [];
  for (const match of output.matchAll(/^\s*inet6\s+([^\s%]+)/gm)) {
    const ip = match[1];
    if (isGlobalIPv6(ip)) found.push(ip);
  }
  return dedupeStrings(found);
}

export function parseIfconfigInterfaces(output: string): Map<string, { ipv4: string[]; ipv6: string[] }> {
  const map = new Map<string, { ipv4: string[]; ipv6: string[] }>();
  let cur = "";
  for (const line of output.split(/\r?\n/)) {
    const hdr = line.match(/^([A-Za-z0-9._-]+):\s+flags=/);
    if (hdr) {
      cur = hdr[1];
      if (!map.has(cur)) map.set(cur, { ipv4: [], ipv6: [] });
      continue;
    }
    if (!cur) continue;
    const entry = map.get(cur)!;
    const v4 = line.match(/^\s+inet\s+([0-9]+\.[0-9]+\.[0-9]+\.[0-9]+)\b/);
    if (v4) entry.ipv4.push(v4[1]);
    const v6 = line.match(/^\s+inet6\s+([^\s%]+)/);
    if (v6) entry.ipv6.push(v6[1]);
  }
  return map;
}

export function findTunInterfaceByIPv4(tunIpv4: string, ifconfigOutput?: string): string {
  const bare = tunIpv4.split("/")[0].trim();
  if (!bare) return "";
  const text = ifconfigOutput ?? runCmd("/sbin/ifconfig", [], { timeoutMs: 3000 }).stdout;
  const ifaces = parseIfconfigInterfaces(text);
  for (const [name, info] of ifaces.entries()) {
    if (info.ipv4.includes(bare)) return name;
  }
  return "";
}

export function findTailscaleInterface(ifconfigOutput?: string): string {
  const text = ifconfigOutput ?? runCmd("/sbin/ifconfig", [], { timeoutMs: 3000 }).stdout;
  const ifaces = parseIfconfigInterfaces(text);
  for (const [name, info] of ifaces.entries()) {
    if (!name.startsWith("utun")) continue;
    if (info.ipv4.some((ip) => ipv4InCidr(ip, "100.64.0.0/10"))) {
      return name;
    }
  }
  return "";
}

export function findZeroTierInterfaces(ifconfigOutput?: string): string[] {
  const text = ifconfigOutput ?? runCmd("/sbin/ifconfig", [], { timeoutMs: 3000 }).stdout;
  const ifaces = parseIfconfigInterfaces(text);
  const found: string[] = [];
  for (const [name, info] of ifaces.entries()) {
    if (name.startsWith("feth") && (info.ipv4.length > 0 || info.ipv6.length > 0)) {
      found.push(name);
    }
  }
  return found.sort();
}

export function parseScutilDns(output: string): string[] {
  const found: string[] = [];
  for (const match of output.matchAll(/nameserver\[\d+\]\s*:\s*([0-9]+\.[0-9]+\.[0-9]+\.[0-9]+)/g)) {
    const ip = match[1];
    if (!isValidIPv4(ip)) continue;
    if (ip === "100.100.100.100" || isPublicIPv4(ip)) {
      found.push(ip);
    }
  }
  return dedupeStrings(found);
}

export function detectSystemDns(): string[] {
  const res = runCmd("/usr/sbin/scutil", ["--dns"], { timeoutMs: 3000 });
  if (res.status !== 0) return [];
  return parseScutilDns(res.stdout);
}

export function findTailscaleBin(): string {
  for (const candidate of TAILSCALE_BIN_CANDIDATES) {
    const res = runCmd("/bin/test", ["-x", candidate], { timeoutMs: 1000 });
    if (res.status === 0) return candidate;
  }
  const which = runCmd("/usr/bin/which", ["tailscale"], { timeoutMs: 2000 });
  return which.status === 0 ? which.stdout.trim() : "";
}

export function parseTailscaleStatus(jsonText: string): {
  exit_state: "inactive" | "active" | "unknown";
  online_peers: string[];
} {
  try {
    const data = JSON.parse(jsonText) as Record<string, unknown>;
    const exitActive =
      Boolean(data.ExitNodeStatus) ||
      Boolean(data.ExitNodeIP) ||
      Boolean((data.Self as Record<string, unknown> | undefined)?.ExitNode);
    const peersObj = (data.Peer ?? {}) as Record<string, Record<string, unknown>>;
    const peers: string[] = [];
    for (const peer of Object.values(peersObj)) {
      if (peer && peer.Online === true && Array.isArray(peer.TailscaleIPs)) {
        const ipv4 = peer.TailscaleIPs.find((ip): ip is string => typeof ip === "string" && isValidIPv4(ip));
        if (ipv4) peers.push(ipv4);
      }
    }
    return {
      exit_state: exitActive ? "active" : "inactive",
      online_peers: dedupeStrings(peers).slice(0, 5),
    };
  } catch {
    return { exit_state: "unknown", online_peers: [] };
  }
}

export function detectAtrustInterface(probeIps: readonly string[], tailscaleIf: string): string {
  const targets = dedupeStrings(["2.0.0.1", "198.18.0.2", ...probeIps]);
  for (const target of targets) {
    const iface = routeInterface(target);
    if (iface.startsWith("utun") && iface !== tailscaleIf) {
      return iface;
    }
  }
  return "";
}

export function detectSsid(iface: string): string {
  if (!iface) return "";
  const res = runCmd("/usr/sbin/networksetup", ["-getairportnetwork", iface], { timeoutMs: 2500 });
  if (res.status !== 0) return "";
  const m = res.stdout.match(/Current Wi-Fi Network:\s*(.+)$/);
  if (!m) return "";
  const ssid = m[1].trim();
  if (!ssid || ssid.toLowerCase().includes("redacted")) return "";
  return ssid;
}

export function checkIpv6Reachable(targets: readonly string[]): boolean {
  for (const target of targets) {
    const res = runCmd("/sbin/ping6", ["-c", "1", "-W", "1500", "-o", target], { timeoutMs: 2500 });
    if (res.status === 0) return true;
  }
  return false;
}

export function detectNetworkContext(options?: {
  atrustProbeIps?: readonly string[];
  ipv6ProbeTargets?: readonly string[];
  probeIpv6Connectivity?: boolean;
  runUser?: string | null;
}): NetworkContext {
  const ifconfigText = runCmd("/sbin/ifconfig", [], { timeoutMs: 3000 }).stdout;
  const defIf = routeInterface("default");
  const priIf = primaryInterface();
  const gw = routeGateway("default");
  const priSvc = serviceForInterface(priIf || defIf);
  const tailscaleIf = findTailscaleInterface(ifconfigText);
  const zerotierIfs = findZeroTierInterfaces(ifconfigText);
  const atrustIf = detectAtrustInterface(options?.atrustProbeIps ?? [], tailscaleIf);
  const sysDns = detectSystemDns();

  let ipv6Available = false;
  if (defIf && /^en[0-9]+$/.test(defIf)) {
    const ifaceInfo = parseIfconfigInterfaces(ifconfigText).get(defIf);
    const hasGlobalV6 = Boolean(ifaceInfo && ifaceInfo.ipv6.some((ip) => isGlobalIPv6(ip)));
    const v6RouteIf = routeInterfaceV6("default");
    ipv6Available = hasGlobalV6 && v6RouteIf === defIf;
  }

  let ipv6Reachable = false;
  if (ipv6Available) {
    if (options?.probeIpv6Connectivity) {
      ipv6Reachable = checkIpv6Reachable(
        options.ipv6ProbeTargets && options.ipv6ProbeTargets.length > 0
          ? options.ipv6ProbeTargets
          : ["2606:4700:4700::1111", "2001:4860:4860::8888"],
      );
    } else {
      ipv6Reachable = true;
    }
  }

  let tailscaleExitState: NetworkContext["tailscale_exit_state"] = "absent";
  let tailscalePeers: string[] = [];
  const tsBin = findTailscaleBin();
  if (tsBin) {
    const tsRes = runAsNonRootUser(options?.runUser ?? null, tsBin, ["status", "--json"], {
      timeoutMs: 3000,
    });
    if (tsRes.status === 0 && tsRes.stdout.trim()) {
      const parsed = parseTailscaleStatus(tsRes.stdout);
      tailscaleExitState = parsed.exit_state;
      tailscalePeers = parsed.online_peers;
    } else if (tailscaleIf) {
      tailscaleExitState = "unknown";
    }
  } else if (tailscaleIf) {
    tailscaleExitState = "unknown";
  }

  const ssid = defIf ? detectSsid(defIf) : "";

  return {
    default_interface: defIf,
    primary_interface: priIf,
    primary_service: priSvc,
    gateway: gw,
    ipv6_available: ipv6Available,
    ipv6_reachable: ipv6Reachable,
    system_dns: sysDns,
    atrust_interface: atrustIf,
    atrust_online: atrustIf !== "",
    tailscale_interface: tailscaleIf,
    tailscale_online: tailscaleIf !== "",
    tailscale_exit_state: tailscaleExitState,
    tailscale_online_peers: tailscalePeers,
    zerotier_interfaces: zerotierIfs,
    ssid,
  };
}
