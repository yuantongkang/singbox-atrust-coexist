import fs from "node:fs";
import path from "node:path";
import type { EffectiveConfig, RenderedArtifacts, RuntimeState } from "./types.ts";
import { resolveConfiguredPath } from "./config.ts";
import { atomicWriteFile, canonicalizeJson, dedupeStrings, sha256Hex } from "./util.ts";

export const REMOTE_GEOIP_CN_URL =
  "https://raw.githubusercontent.com/SagerNet/sing-geoip/rule-set/geoip-cn.srs";

export const MANDATORY_IPV4_EXCLUDES = [
  "0.0.0.0/8",
  "2.0.0.0/16",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "224.0.0.0/4",
  "240.0.0.0/4",
];

export const MANDATORY_IPV6_EXCLUDES = ["fc00::/7", "fe80::/10", "fd7a:115c:a1e0::/48"];

export const NATIVE_RULE_CIDRS = [
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "fc00::/7",
  "fe80::/10",
];

export const DEFAULT_BYPASS_PROCESSES = [
  "sing-box",
  "zerotier-one",
  "MacEthernetTapAgent",
  "aTrust",
  "aTrustAgent",
  "aTrustXtunnel",
  "aTrustHelper",
];

export const DEFAULT_BYPASS_PATH_REGEX = [".*/aTrust.*", ".*/ZeroTier/.*"];
export const DEFAULT_LOCAL_DOMAINS = ["local", "lan", "home.arpa"];

export function buildTunConfig(effective: EffectiveConfig, options?: { checkGeoipFile?: boolean }): Record<string, unknown> {
  const { config, resolved, config_dir } = effective;
  const tunBinBase = path.basename(resolveConfiguredPath(config.singbox.tun_bin, config_dir));
  const coreBinBase = path.basename(resolveConfiguredPath(config.singbox.core_bin, config_dir));

  const addresses = [resolved.tun_ipv4];
  const routeAddresses = ["0.0.0.0/0"];
  if (resolved.tun_ipv6) {
    addresses.push(resolved.tun_ipv6);
    routeAddresses.push("2000::/3");
  }

  const dnsExcludes = resolved.system_dns.map((ip) => `${ip}/32`);
  const excludeCidrs = dedupeStrings([
    ...MANDATORY_IPV4_EXCLUDES,
    ...(resolved.tun_ipv6 ? [...MANDATORY_IPV6_EXCLUDES, ...config.tun.tailscale_ipv6_excludes] : []),
    ...config.tun.corp_public_cidrs,
    ...dnsExcludes,
  ]);

  const inbound: Record<string, unknown> = {
    type: "tun",
    tag: "tun-in",
    address: addresses,
    mtu: config.tun.mtu,
    auto_route: true,
    strict_route: false,
    dns_mode: "disabled",
    stack: config.tun.stack,
    udp_timeout: config.tun.udp_timeout,
    udp_nat_max: config.tun.udp_nat_max,
    route_address: routeAddresses,
    route_exclude_address: excludeCidrs,
  };

  const ruleSet: Record<string, unknown>[] = [];
  if (resolved.geoip_cn_mode === "exclude" || resolved.geoip_cn_mode === "route") {
    const geoipRaw = config.singbox.geoip_cn_path.trim();
    if (geoipRaw) {
      const resolvedGeoip = resolveConfiguredPath(geoipRaw, config_dir);
      if (options?.checkGeoipFile !== false && !fs.existsSync(resolvedGeoip)) {
        throw new Error(`singbox.geoip_cn_path does not exist: ${resolvedGeoip}`);
      }
      ruleSet.push({
        type: "local",
        tag: "geoip-cn",
        format: "binary",
        path: resolvedGeoip,
      });
    } else {
      ruleSet.push({
        type: "remote",
        tag: "geoip-cn",
        format: "binary",
        url: REMOTE_GEOIP_CN_URL,
        download_detour: "existing-core",
      });
    }
    if (resolved.geoip_cn_mode === "exclude") {
      inbound.route_exclude_address_set = ["geoip-cn"];
    }
  }

  const processNames = dedupeStrings([
    ...DEFAULT_BYPASS_PROCESSES,
    tunBinBase,
    coreBinBase,
    ...config.tun.extra_process_names,
  ]);

  const rules: Record<string, unknown>[] = [
    { ip_cidr: NATIVE_RULE_CIDRS, outbound: "native" },
    { process_name: processNames, outbound: "uplink" },
    { process_path_regex: DEFAULT_BYPASS_PATH_REGEX, outbound: "uplink" },
    { port: [53], outbound: "uplink" },
    { action: "sniff", timeout: "300ms" },
  ];

  if (resolved.blocked_domains.length > 0) {
    rules.push({
      domain_suffix: resolved.blocked_domains,
      outbound: "existing-core",
    });
  }

  rules.push({
    domain_suffix: dedupeStrings([...config.tun.corp_domains, ...DEFAULT_LOCAL_DOMAINS]),
    outbound: "native",
  });

  if (resolved.geoip_cn_mode === "route") {
    rules.push({
      rule_set: ["geoip-cn"],
      outbound: "uplink",
    });
  }

  const route: Record<string, unknown> = {
    auto_detect_interface: false,
    rules,
    final: "existing-core",
  };
  if (ruleSet.length > 0) {
    route.rule_set = ruleSet;
  }

  return {
    log: {
      level: "warn",
      timestamp: true,
    },
    inbounds: [inbound],
    outbounds: [
      {
        type: "socks",
        tag: "existing-core",
        server: config.core.host,
        server_port: config.core.port,
      },
      {
        type: "direct",
        tag: "uplink",
        bind_interface: resolved.uplink_interface,
      },
      {
        type: "direct",
        tag: "native",
      },
    ],
    route,
  };
}

export function buildCanaryConfig(effective: EffectiveConfig): Record<string, unknown> {
  const { config, resolved } = effective;
  return {
    log: { level: "info", timestamp: true },
    inbounds: [
      {
        type: "tun",
        tag: "tun-canary",
        address: [resolved.tun_ipv4],
        mtu: config.tun.mtu,
        auto_route: true,
        strict_route: false,
        dns_mode: "disabled",
        stack: config.tun.stack,
        route_address: [`${config.probes.canary_ip}/32`],
      },
    ],
    outbounds: [
      {
        type: "socks",
        tag: "existing-core",
        server: config.core.host,
        server_port: config.core.port,
      },
    ],
    route: {
      auto_detect_interface: false,
      final: "existing-core",
    },
  };
}

export function validateTunConfig(cfg: Record<string, unknown>): string[] {
  const errors: string[] = [];
  const inbounds = Array.isArray(cfg.inbounds) ? (cfg.inbounds as Record<string, unknown>[]) : [];
  const tun = inbounds.find((i) => i && i.type === "tun");
  if (!tun) {
    errors.push("missing tun inbound");
    return errors;
  }

  if (tun.strict_route !== false) errors.push("tun.strict_route must be false");
  if (tun.auto_route !== true) errors.push("tun.auto_route must be true");
  if (tun.dns_mode !== "disabled") errors.push("tun.dns_mode must be 'disabled' to preserve aTrust PF split-DNS");

  const excludes = new Set(Array.isArray(tun.route_exclude_address) ? (tun.route_exclude_address as string[]) : []);
  for (const required of ["2.0.0.0/16", "198.18.0.0/15", "100.64.0.0/10"]) {
    if (!excludes.has(required)) {
      errors.push(`tun.route_exclude_address missing mandatory CIDR ${required}`);
    }
  }

  const routeAddresses = Array.isArray(tun.route_address) ? (tun.route_address as string[]) : [];
  const addresses = Array.isArray(tun.address) ? (tun.address as string[]) : [];
  const hasV6Route = routeAddresses.some((r) => r.includes(":"));
  const hasV6Addr = addresses.some((a) => a.includes(":"));
  if (hasV6Route && !hasV6Addr) {
    errors.push("IPv6 route_address configured without IPv6 tun.address");
  }
  if (hasV6Route) {
    for (const reqV6 of MANDATORY_IPV6_EXCLUDES) {
      if (!excludes.has(reqV6)) {
        errors.push(`IPv6 route enabled without excluding ${reqV6}`);
      }
    }
  }

  const outbounds = Array.isArray(cfg.outbounds) ? (cfg.outbounds as Record<string, unknown>[]) : [];
  const uplink = outbounds.find((o) => o && o.tag === "uplink");
  const native = outbounds.find((o) => o && o.tag === "native");
  const core = outbounds.find((o) => o && o.tag === "existing-core");
  if (!uplink || typeof uplink.bind_interface !== "string" || !/^en[0-9]+$/.test(uplink.bind_interface)) {
    errors.push("outbound 'uplink' must bind to a physical en* interface");
  }
  if (!native || native.bind_interface) {
    errors.push("outbound 'native' must exist without bind_interface");
  }
  if (!core || core.type !== "socks") {
    errors.push("outbound 'existing-core' must be a socks outbound");
  }

  const route = (cfg.route ?? {}) as Record<string, unknown>;
  if (route.auto_detect_interface !== false) {
    errors.push("route.auto_detect_interface must be false");
  }

  const rules = Array.isArray(route.rules) ? (route.rules as Record<string, unknown>[]) : [];
  const sniffIdx = rules.findIndex((r) => r && r.action === "sniff");
  const blockedIdx = rules.findIndex(
    (r) => r && Array.isArray(r.domain_suffix) && r.outbound === "existing-core",
  );
  const geoipRouteIdx = rules.findIndex(
    (r) => r && Array.isArray(r.rule_set) && (r.rule_set as string[]).includes("geoip-cn"),
  );
  const excludeSets = Array.isArray(tun.route_exclude_address_set)
    ? (tun.route_exclude_address_set as string[])
    : [];

  if (blockedIdx >= 0) {
    if (sniffIdx < 0 || blockedIdx < sniffIdx) {
      errors.push("blocked domain rule must come after action=sniff");
    }
    if (excludeSets.includes("geoip-cn")) {
      errors.push("blocked domain rules cannot be combined with route_exclude_address_set=['geoip-cn']");
    }
    if (geoipRouteIdx >= 0 && blockedIdx > geoipRouteIdx) {
      errors.push("blocked domain rule must appear before geoip-cn route rule");
    }
  }

  if (geoipRouteIdx >= 0) {
    const geoRule = rules[geoipRouteIdx];
    if (geoRule.outbound !== "uplink") {
      errors.push("geoip-cn route rule must use outbound 'uplink' (not 'native', which would loop)");
    }
  }

  const hasDnsRule = rules.some((r) => r && Array.isArray(r.port) && (r.port as number[]).includes(53) && r.outbound === "uplink");
  if (!hasDnsRule) {
    errors.push("missing port 53 -> uplink safety rule");
  }

  return errors;
}

export function renderArtifacts(
  effective: EffectiveConfig,
  options?: { checkGeoipFile?: boolean },
): RenderedArtifacts {
  const tunConfig = buildTunConfig(effective, options);
  const validationErrors = validateTunConfig(tunConfig);
  if (validationErrors.length > 0) {
    throw new Error(`TUN config invariant check failed:\n  - ${validationErrors.join("\n  - ")}`);
  }

  const canaryConfig = buildCanaryConfig(effective);
  const blockedDomains = effective.resolved.blocked_domains;
  const blockedRuleset: Record<string, unknown> = {
    version: 3,
    rules: blockedDomains.length > 0 ? [{ domain_suffix: blockedDomains }] : [],
  };

  const blockedRulesetPath = resolveConfiguredPath(
    effective.config.paths.blocked_ruleset,
    effective.config_dir,
  );
  const coreBlockedSnippet: Record<string, unknown> = {
    route: {
      rule_set: [
        {
          type: "local",
          tag: "blocked-domains",
          format: "source",
          path: blockedRulesetPath,
        },
      ],
      rules: [
        { action: "sniff", timeout: "300ms" },
        {
          rule_set: ["blocked-domains"],
          outbound: effective.config.tun.core_blocked_outbound || "proxy",
        },
      ],
    },
  };

  const coreEgressSidecar = {
    bind_interface: effective.resolved.uplink_interface,
  };

  // Config hash ONLY hashes effective rendered routing artifacts so that transient context shifts
  // (like aTrust connecting/disconnecting when tun.json is byte-identical) NEVER trigger a TUN restart.
  const configHash = sha256Hex(
    canonicalizeJson({
      tun_config: tunConfig,
      blocked_ruleset: blockedRuleset,
    }),
  );

  const contextHash = sha256Hex(
    canonicalizeJson({
      profile: effective.profile,
      default_interface: effective.context.default_interface,
      gateway: effective.context.gateway,
      ipv6_available: effective.context.ipv6_available,
      atrust_online: effective.context.atrust_online,
      tailscale_interface: effective.context.tailscale_interface,
      system_dns: effective.context.system_dns,
    }),
  );

  return {
    tun_config: tunConfig,
    canary_config: canaryConfig,
    blocked_ruleset: blockedRuleset,
    core_blocked_snippet: coreBlockedSnippet,
    core_egress_sidecar: coreEgressSidecar,
    config_hash: configHash,
    context_hash: contextHash,
  };
}

export function buildRuntimeState(effective: EffectiveConfig, artifacts: RenderedArtifacts): RuntimeState {
  return {
    schema_version: 2,
    updated_at: new Date().toISOString(),
    active_profile: effective.profile,
    profile_source: effective.profile_source,
    matched: effective.matched,
    config_hash: artifacts.config_hash,
    context_hash: artifacts.context_hash,
    uplink_interface: effective.resolved.uplink_interface,
    tun_ipv4: effective.resolved.tun_ipv4,
    tun_ipv6: effective.resolved.tun_ipv6,
    geoip_cn_mode: effective.resolved.geoip_cn_mode,
    blocked_domain_count: effective.resolved.blocked_domains.length,
    system_dns: effective.resolved.system_dns,
    context: effective.context,
  };
}

export function writeRenderedArtifacts(
  effective: EffectiveConfig,
  artifacts: RenderedArtifacts,
  options?: { writeCoreEgress?: boolean },
): {
  tun_config: string;
  canary_config: string;
  state_file: string;
  blocked_ruleset: string;
  core_blocked_snippet: string;
  core_egress_sidecar: string | null;
} {
  const dir = effective.config_dir;
  const tunPath = resolveConfiguredPath(effective.config.paths.tun_config, dir);
  const canaryPath = resolveConfiguredPath(effective.config.paths.canary_config, dir);
  const statePath = resolveConfiguredPath(effective.config.paths.state_file, dir);
  const blockedPath = resolveConfiguredPath(effective.config.paths.blocked_ruleset, dir);
  const snippetPath = resolveConfiguredPath(effective.config.paths.core_blocked_snippet, dir);
  const egressPath = resolveConfiguredPath(effective.config.paths.core_egress_sidecar, dir);

  atomicWriteFile(tunPath, JSON.stringify(artifacts.tun_config, null, 2) + "\n");
  atomicWriteFile(canaryPath, JSON.stringify(artifacts.canary_config, null, 2) + "\n");
  atomicWriteFile(blockedPath, JSON.stringify(artifacts.blocked_ruleset, null, 2) + "\n");
  atomicWriteFile(snippetPath, JSON.stringify(artifacts.core_blocked_snippet, null, 2) + "\n");

  const state = buildRuntimeState(effective, artifacts);
  atomicWriteFile(statePath, JSON.stringify(state, null, 2) + "\n");

  let wroteEgress: string | null = null;
  if (options?.writeCoreEgress !== false && effective.config.paths.core_egress_sidecar.trim()) {
    atomicWriteFile(egressPath, JSON.stringify(artifacts.core_egress_sidecar, null, 2) + "\n");
    wroteEgress = egressPath;
  }

  return {
    tun_config: tunPath,
    canary_config: canaryPath,
    state_file: statePath,
    blocked_ruleset: blockedPath,
    core_blocked_snippet: snippetPath,
    core_egress_sidecar: wroteEgress,
  };
}

export function readRuntimeState(statePath: string): RuntimeState | null {
  if (!fs.existsSync(statePath)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(statePath, "utf8")) as RuntimeState;
    if (typeof data.config_hash !== "string" || typeof data.active_profile !== "string") return null;
    return data;
  } catch {
    return null;
  }
}
