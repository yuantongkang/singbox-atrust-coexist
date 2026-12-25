import fs from "node:fs";
import path from "node:path";
import type {
  CoexistConfig,
  EffectiveConfig,
  GeoipCnMode,
  NetworkContext,
  OnlineMatch,
  ProfileConfig,
  ProfileMatchConfig,
  TriMatch,
} from "./types.ts";
import { dedupeStrings, expandPath, ipv4InCidr, isValidCidr, isValidIPv4, parseIPv4Cidr, parseIPv6Cidr } from "./util.ts";
import { parseYaml } from "./yaml.ts";

export const DEFAULT_TUN_IPV4 = "172.31.255.1/30";
export const DEFAULT_TUN_IPV6 = "fd42:7362:7475::1/126";

export const DEFAULT_BYPASS_DOMAINS = [
  "localhost",
  "127.0.0.1",
  "*.local",
  "169.254/16",
  "192.168.0.0/16",
  "10.0.0.0/8",
  "172.16.0.0/12",
  "100.64.0.0/10",
  "198.18.0.0/15",
];

const UPLINK_RE = /^en[0-9]+$/;
const DOMAIN_SUFFIX_RE =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function asRecord(val: unknown, label: string): Record<string, unknown> {
  if (val === undefined || val === null) return {};
  if (typeof val !== "object" || Array.isArray(val)) {
    throw new Error(`config.${label} must be a mapping`);
  }
  return val as Record<string, unknown>;
}

function asString(val: unknown, fallback: string, label: string): string {
  if (val === undefined || val === null) return fallback;
  if (typeof val !== "string") throw new Error(`config.${label} must be a string`);
  return val;
}

function asNumber(val: unknown, fallback: number, label: string): number {
  if (val === undefined || val === null) return fallback;
  if (typeof val !== "number" || !Number.isFinite(val)) {
    throw new Error(`config.${label} must be a number`);
  }
  return val;
}

function asBoolean(val: unknown, fallback: boolean, label: string): boolean {
  if (val === undefined || val === null) return fallback;
  if (typeof val !== "boolean") throw new Error(`config.${label} must be a boolean`);
  return val;
}

function asStringArray(val: unknown, fallback: string[], label: string): string[] {
  if (val === undefined || val === null) return [...fallback];
  if (typeof val === "string") {
    const trimmed = val.trim();
    return trimmed ? dedupeStrings(trimmed.split(/\s+/)) : [];
  }
  if (!Array.isArray(val)) throw new Error(`config.${label} must be a list of strings`);
  const out: string[] = [];
  for (const item of val) {
    if (typeof item !== "string") throw new Error(`config.${label} entries must be strings`);
    out.push(item);
  }
  return dedupeStrings(out);
}

function asGeoipMode(val: unknown, fallback: GeoipCnMode, label: string): GeoipCnMode {
  const s = asString(val, fallback, label).toLowerCase();
  if (s === "exclude" || s === "route" || s === "off") return s;
  throw new Error(`config.${label} must be one of exclude | route | off (got ${JSON.stringify(s)})`);
}

function asTriMatch(val: unknown, label: string): TriMatch {
  const s = asString(val, "any", label).toLowerCase();
  if (s === "any" || s === "yes" || s === "no") return s;
  throw new Error(`config.${label} must be one of any | yes | no`);
}

function asOnlineMatch(val: unknown, label: string): OnlineMatch {
  const s = asString(val, "any", label).toLowerCase();
  if (s === "any" || s === "online" || s === "offline") return s;
  throw new Error(`config.${label} must be one of any | online | offline`);
}

export function normalizeDomainSuffix(raw: string, label: string): string {
  const cleaned = raw.trim().replace(/^\.+/, "").toLowerCase();
  if (!DOMAIN_SUFFIX_RE.test(cleaned)) {
    throw new Error(`${label}: invalid domain suffix ${JSON.stringify(raw)}`);
  }
  return cleaned;
}

export function normalizeDomainList(items: readonly string[], label: string): string[] {
  return dedupeStrings(items.map((item) => normalizeDomainSuffix(item, label)));
}

function parseSystemDns(val: unknown, fallback: "auto" | string[], label: string): "auto" | string[] {
  if (val === undefined || val === null) return Array.isArray(fallback) ? [...fallback] : fallback;
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!trimmed || trimmed.toLowerCase() === "auto") return "auto";
    return dedupeStrings(trimmed.split(/\s+/));
  }
  return asStringArray(val, [], label);
}

export function parseCoexistConfig(raw: unknown): CoexistConfig {
  const root = asRecord(raw, "root");
  const version = asNumber(root.version, 2, "version");
  if (version !== 2) {
    throw new Error(`Unsupported coexist.yaml version=${version} (expected 2)`);
  }

  const singbox = asRecord(root.singbox, "singbox");
  const paths = asRecord(root.paths, "paths");
  const tun = asRecord(root.tun, "tun");
  const core = asRecord(root.core, "core");
  const proxy = asRecord(root.proxy, "proxy");
  const probes = asRecord(root.probes, "probes");
  const atrustDns = asRecord(probes.atrust_dns, "probes.atrust_dns");
  const watch = asRecord(root.watch, "watch");
  const hooks = asRecord(root.hooks, "hooks");
  const profile = asRecord(root.profile, "profile");

  const profilesRaw = root.profiles === undefined || root.profiles === null ? [] : root.profiles;
  if (!Array.isArray(profilesRaw)) {
    throw new Error("config.profiles must be a list");
  }

  const profiles: ProfileConfig[] = [];
  const seenNames = new Set<string>();
  for (let i = 0; i < profilesRaw.length; i++) {
    const item = asRecord(profilesRaw[i], `profiles[${i}]`);
    const name = asString(item.name, "", `profiles[${i}].name`).trim();
    if (!name || !/^[a-z0-9][a-z0-9_-]{0,31}$/i.test(name) || name === "auto" || name === "base") {
      throw new Error(`profiles[${i}].name is invalid or reserved: ${JSON.stringify(name)}`);
    }
    if (seenNames.has(name)) {
      throw new Error(`Duplicate profile name: ${name}`);
    }
    seenNames.add(name);

    const matchRaw = item.match ? asRecord(item.match, `profiles[${i}].match`) : undefined;
    const match: ProfileMatchConfig | undefined = matchRaw
      ? {
          gateway_cidrs:
            matchRaw.gateway_cidrs !== undefined
              ? asStringArray(matchRaw.gateway_cidrs, [], `profiles[${i}].match.gateway_cidrs`)
              : undefined,
          atrust:
            matchRaw.atrust !== undefined
              ? asOnlineMatch(matchRaw.atrust, `profiles[${i}].match.atrust`)
              : undefined,
          ipv6:
            matchRaw.ipv6 !== undefined
              ? asTriMatch(matchRaw.ipv6, `profiles[${i}].match.ipv6`)
              : undefined,
          default_interfaces:
            matchRaw.default_interfaces !== undefined
              ? asStringArray(matchRaw.default_interfaces, [], `profiles[${i}].match.default_interfaces`)
              : undefined,
          ssids:
            matchRaw.ssids !== undefined
              ? asStringArray(matchRaw.ssids, [], `profiles[${i}].match.ssids`)
              : undefined,
        }
      : undefined;

    if (match?.gateway_cidrs) {
      for (const cidr of match.gateway_cidrs) {
        if (!parseIPv4Cidr(cidr)) {
          throw new Error(`profiles[${i}].match.gateway_cidrs invalid IPv4 CIDR: ${cidr}`);
        }
      }
    }

    const tunOvRaw = item.tun ? asRecord(item.tun, `profiles[${i}].tun`) : undefined;
    const tunOv = tunOvRaw
      ? {
          uplink: tunOvRaw.uplink !== undefined ? asString(tunOvRaw.uplink, "auto", `profiles[${i}].tun.uplink`) : undefined,
          ipv4: tunOvRaw.ipv4 !== undefined ? asString(tunOvRaw.ipv4, DEFAULT_TUN_IPV4, `profiles[${i}].tun.ipv4`) : undefined,
          ipv6: tunOvRaw.ipv6 !== undefined ? asString(tunOvRaw.ipv6, "", `profiles[${i}].tun.ipv6`) : undefined,
          geoip_cn_mode:
            tunOvRaw.geoip_cn_mode !== undefined
              ? asGeoipMode(tunOvRaw.geoip_cn_mode, "exclude", `profiles[${i}].tun.geoip_cn_mode`)
              : undefined,
          system_dns:
            tunOvRaw.system_dns !== undefined
              ? parseSystemDns(tunOvRaw.system_dns, "auto", `profiles[${i}].tun.system_dns`)
              : undefined,
          corp_domains:
            tunOvRaw.corp_domains !== undefined
              ? asStringArray(tunOvRaw.corp_domains, [], `profiles[${i}].tun.corp_domains`)
              : undefined,
          corp_public_cidrs:
            tunOvRaw.corp_public_cidrs !== undefined
              ? asStringArray(tunOvRaw.corp_public_cidrs, [], `profiles[${i}].tun.corp_public_cidrs`)
              : undefined,
          extra_process_names:
            tunOvRaw.extra_process_names !== undefined
              ? asStringArray(tunOvRaw.extra_process_names, [], `profiles[${i}].tun.extra_process_names`)
              : undefined,
          tailscale_ipv6_excludes:
            tunOvRaw.tailscale_ipv6_excludes !== undefined
              ? asStringArray(tunOvRaw.tailscale_ipv6_excludes, [], `profiles[${i}].tun.tailscale_ipv6_excludes`)
              : undefined,
          blocked_domains:
            tunOvRaw.blocked_domains !== undefined
              ? asStringArray(tunOvRaw.blocked_domains, [], `profiles[${i}].tun.blocked_domains`)
              : undefined,
          core_blocked_outbound:
            tunOvRaw.core_blocked_outbound !== undefined
              ? asString(tunOvRaw.core_blocked_outbound, "proxy", `profiles[${i}].tun.core_blocked_outbound`)
              : undefined,
        }
      : undefined;

    const coreOvRaw = item.core ? asRecord(item.core, `profiles[${i}].core`) : undefined;
    const coreOv = coreOvRaw
      ? {
          selector_group:
            coreOvRaw.selector_group !== undefined
              ? asString(coreOvRaw.selector_group, "", `profiles[${i}].core.selector_group`)
              : undefined,
          ipv6_group:
            coreOvRaw.ipv6_group !== undefined
              ? asString(coreOvRaw.ipv6_group, "", `profiles[${i}].core.ipv6_group`)
              : undefined,
          ipv4_group:
            coreOvRaw.ipv4_group !== undefined
              ? asString(coreOvRaw.ipv4_group, "", `profiles[${i}].core.ipv4_group`)
              : undefined,
          target_group:
            coreOvRaw.target_group !== undefined
              ? asString(coreOvRaw.target_group, "", `profiles[${i}].core.target_group`)
              : undefined,
        }
      : undefined;

    const probesOvRaw = item.probes ? asRecord(item.probes, `profiles[${i}].probes`) : undefined;
    const probesOvDns = probesOvRaw?.atrust_dns
      ? asRecord(probesOvRaw.atrust_dns, `profiles[${i}].probes.atrust_dns`)
      : undefined;
    const probesOv = probesOvRaw
      ? {
          atrust_ips:
            probesOvRaw.atrust_ips !== undefined
              ? asStringArray(probesOvRaw.atrust_ips, [], `profiles[${i}].probes.atrust_ips`)
              : undefined,
          atrust_dns: probesOvDns
            ? {
                server:
                  probesOvDns.server !== undefined
                    ? asString(probesOvDns.server, "", `profiles[${i}].probes.atrust_dns.server`)
                    : undefined,
                domain:
                  probesOvDns.domain !== undefined
                    ? asString(probesOvDns.domain, "", `profiles[${i}].probes.atrust_dns.domain`)
                    : undefined,
                expected_ip:
                  probesOvDns.expected_ip !== undefined
                    ? asString(probesOvDns.expected_ip, "", `profiles[${i}].probes.atrust_dns.expected_ip`)
                    : undefined,
              }
            : undefined,
          corp_http_urls:
            probesOvRaw.corp_http_urls !== undefined
              ? asStringArray(probesOvRaw.corp_http_urls, [], `profiles[${i}].probes.corp_http_urls`)
              : undefined,
          blocked_http_urls:
            probesOvRaw.blocked_http_urls !== undefined
              ? asStringArray(probesOvRaw.blocked_http_urls, [], `profiles[${i}].probes.blocked_http_urls`)
              : undefined,
          zerotier_ips:
            probesOvRaw.zerotier_ips !== undefined
              ? asStringArray(probesOvRaw.zerotier_ips, [], `profiles[${i}].probes.zerotier_ips`)
              : undefined,
          tailscale_ips:
            probesOvRaw.tailscale_ips !== undefined
              ? asStringArray(probesOvRaw.tailscale_ips, [], `profiles[${i}].probes.tailscale_ips`)
              : undefined,
          tailscale_dns_name:
            probesOvRaw.tailscale_dns_name !== undefined
              ? asString(probesOvRaw.tailscale_dns_name, "", `profiles[${i}].probes.tailscale_dns_name`)
              : undefined,
          tailscale_dns_expected_ip:
            probesOvRaw.tailscale_dns_expected_ip !== undefined
              ? asString(probesOvRaw.tailscale_dns_expected_ip, "", `profiles[${i}].probes.tailscale_dns_expected_ip`)
              : undefined,
        }
      : undefined;

    profiles.push({
      name,
      description: item.description !== undefined ? asString(item.description, "", `profiles[${i}].description`) : undefined,
      match,
      tun: tunOv,
      core: coreOv,
      probes: probesOv,
    });
  }

  return {
    version,
    singbox: {
      tun_bin: asString(singbox.tun_bin, "/opt/homebrew/bin/sing-box", "singbox.tun_bin"),
      core_bin: asString(singbox.core_bin, "/opt/homebrew/bin/sing-box", "singbox.core_bin"),
      geoip_cn_path: asString(singbox.geoip_cn_path, "", "singbox.geoip_cn_path"),
    },
    paths: {
      tun_config: asString(paths.tun_config, "./configs/tun.json", "paths.tun_config"),
      canary_config: asString(paths.canary_config, "./configs/canary.json", "paths.canary_config"),
      state_file: asString(paths.state_file, "./state/runtime.json", "paths.state_file"),
      blocked_ruleset: asString(paths.blocked_ruleset, "./rulesets/blocked-domains.json", "paths.blocked_ruleset"),
      core_blocked_snippet: asString(
        paths.core_blocked_snippet,
        "./rulesets/core-blocked-snippet.json",
        "paths.core_blocked_snippet",
      ),
      core_egress_sidecar: asString(
        paths.core_egress_sidecar,
        "./configs/core-egress.json",
        "paths.core_egress_sidecar",
      ),
      core_config: asString(paths.core_config, "~/.config/sing-box/config.json", "paths.core_config"),
      core_log: asString(paths.core_log, "~/.config/sing-box/sing-box.log", "paths.core_log"),
      tun_state_dir: asString(paths.tun_state_dir, "/var/run/singbox-coexist", "paths.tun_state_dir"),
    },
    tun: {
      uplink: asString(tun.uplink, "auto", "tun.uplink"),
      ipv4: asString(tun.ipv4, DEFAULT_TUN_IPV4, "tun.ipv4"),
      ipv6: asString(tun.ipv6, "auto", "tun.ipv6"),
      geoip_cn_mode: asGeoipMode(tun.geoip_cn_mode, "exclude", "tun.geoip_cn_mode"),
      stack: asString(tun.stack, "gvisor", "tun.stack"),
      mtu: asNumber(tun.mtu, 9000, "tun.mtu"),
      udp_timeout: asString(tun.udp_timeout, "1m", "tun.udp_timeout"),
      udp_nat_max: asNumber(tun.udp_nat_max, 512, "tun.udp_nat_max"),
      system_dns: parseSystemDns(tun.system_dns, "auto", "tun.system_dns"),
      corp_domains: asStringArray(tun.corp_domains, [], "tun.corp_domains"),
      corp_public_cidrs: asStringArray(tun.corp_public_cidrs, [], "tun.corp_public_cidrs"),
      extra_process_names: asStringArray(tun.extra_process_names, [], "tun.extra_process_names"),
      tailscale_ipv6_excludes: asStringArray(tun.tailscale_ipv6_excludes, [], "tun.tailscale_ipv6_excludes"),
      blocked_domains: asStringArray(tun.blocked_domains, [], "tun.blocked_domains"),
      core_blocked_outbound: asString(tun.core_blocked_outbound, "proxy", "tun.core_blocked_outbound"),
    },
    core: {
      host: asString(core.host, "127.0.0.1", "core.host"),
      port: asNumber(core.port, 7890, "core.port"),
      clash_api_url: asString(core.clash_api_url, "http://127.0.0.1:9090", "core.clash_api_url"),
      clash_api_secret: asString(core.clash_api_secret, "", "core.clash_api_secret"),
      selector_group: asString(core.selector_group, "", "core.selector_group"),
      ipv6_group: asString(core.ipv6_group, "", "core.ipv6_group"),
      ipv4_group: asString(core.ipv4_group, "", "core.ipv4_group"),
      target_group: asString(core.target_group, "", "core.target_group"),
      auto_switch_group: asBoolean(core.auto_switch_group, false, "core.auto_switch_group"),
      launchd_label: asString(core.launchd_label, "com.singbox.core", "core.launchd_label"),
    },
    proxy: {
      enabled: asBoolean(proxy.enabled, true, "proxy.enabled"),
      service: asString(proxy.service, "auto", "proxy.service"),
      bypass: asStringArray(proxy.bypass, DEFAULT_BYPASS_DOMAINS, "proxy.bypass"),
      pause_file: asString(proxy.pause_file, "~/.config/sing-box/.proxy-paused", "proxy.pause_file"),
      service_state_file: asString(proxy.service_state_file, "~/.config/sing-box/.proxy-state", "proxy.service_state_file"),
      max_core_log_bytes: asNumber(proxy.max_core_log_bytes, 8 * 1024 * 1024, "proxy.max_core_log_bytes"),
    },
    probes: {
      atrust_ips: asStringArray(probes.atrust_ips, [], "probes.atrust_ips"),
      atrust_dns: {
        server: asString(atrustDns.server, "", "probes.atrust_dns.server"),
        domain: asString(atrustDns.domain, "", "probes.atrust_dns.domain"),
        expected_ip: asString(atrustDns.expected_ip, "", "probes.atrust_dns.expected_ip"),
      },
      corp_http_urls: asStringArray(probes.corp_http_urls, [], "probes.corp_http_urls"),
      blocked_http_urls: asStringArray(probes.blocked_http_urls, [], "probes.blocked_http_urls"),
      zerotier_ips: asStringArray(probes.zerotier_ips, [], "probes.zerotier_ips"),
      tailscale_ips: asStringArray(probes.tailscale_ips, [], "probes.tailscale_ips"),
      tailscale_dns_name: asString(probes.tailscale_dns_name, "", "probes.tailscale_dns_name"),
      tailscale_dns_expected_ip: asString(probes.tailscale_dns_expected_ip, "", "probes.tailscale_dns_expected_ip"),
      canary_host: asString(probes.canary_host, "www.gstatic.com", "probes.canary_host"),
      canary_ip: asString(probes.canary_ip, "142.251.154.120", "probes.canary_ip"),
      ipv6_probe_targets: asStringArray(
        probes.ipv6_probe_targets,
        ["2606:4700:4700::1111", "2001:4860:4860::8888"],
        "probes.ipv6_probe_targets",
      ),
    },
    watch: {
      interval_sec: Math.max(5, Math.floor(asNumber(watch.interval_sec, 15, "watch.interval_sec"))),
      stable_polls: Math.max(1, Math.floor(asNumber(watch.stable_polls, 2, "watch.stable_polls"))),
      proxy_guard: asBoolean(watch.proxy_guard, true, "watch.proxy_guard"),
      core_group_sync: asBoolean(watch.core_group_sync, true, "watch.core_group_sync"),
      rotate_core_log: asBoolean(watch.rotate_core_log, true, "watch.rotate_core_log"),
    },
    hooks: {
      on_uplink_change: asStringArray(hooks.on_uplink_change, [], "hooks.on_uplink_change"),
      on_profile_change: asStringArray(hooks.on_profile_change, [], "hooks.on_profile_change"),
    },
    profile: {
      mode: asString(profile.mode, "auto", "profile.mode"),
      require_match: asBoolean(profile.require_match, false, "profile.require_match"),
    },
    profiles,
  };
}

export function findConfigPath(explicitPath?: string, cwd = process.cwd()): string {
  if (explicitPath) {
    return expandPath(explicitPath, cwd);
  }
  if (process.env.COEXIST_CONFIG) {
    return expandPath(process.env.COEXIST_CONFIG, cwd);
  }
  const candidates = [
    path.resolve(cwd, "coexist.yaml"),
    path.resolve(cwd, "coexist.yml"),
    expandPath("~/singbox-atrust-coexist/coexist.yaml", cwd),
    expandPath("~/.config/singbox-coexist/coexist.yaml", cwd),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return candidates[0];
}

export function loadConfigFile(configPath: string): CoexistConfig {
  if (!fs.existsSync(configPath)) {
    throw new Error(`Config file not found: ${configPath} (run 'singbox-coexist init' to create one)`);
  }
  const raw = fs.readFileSync(configPath, "utf8");
  const parsed = parseYaml(raw);
  return parseCoexistConfig(parsed);
}

export function evaluateProfileMatch(
  profile: ProfileConfig,
  context: NetworkContext,
): { matched: boolean; specificity: number } {
  const m = profile.match;
  if (!m) return { matched: false, specificity: 0 };

  let specificity = 0;

  if (m.atrust && m.atrust !== "any") {
    specificity++;
    const actual = context.atrust_online ? "online" : "offline";
    if (actual !== m.atrust) return { matched: false, specificity: 0 };
  }

  if (m.ipv6 && m.ipv6 !== "any") {
    specificity++;
    const actual = context.ipv6_available ? "yes" : "no";
    if (actual !== m.ipv6) return { matched: false, specificity: 0 };
  }

  if (m.default_interfaces && m.default_interfaces.length > 0) {
    specificity++;
    if (!m.default_interfaces.includes(context.default_interface)) {
      return { matched: false, specificity: 0 };
    }
  }

  if (m.gateway_cidrs && m.gateway_cidrs.length > 0) {
    specificity++;
    if (!context.gateway || !m.gateway_cidrs.some((cidr) => ipv4InCidr(context.gateway, cidr))) {
      return { matched: false, specificity: 0 };
    }
  }

  if (m.ssids && m.ssids.length > 0) {
    specificity++;
    if (!context.ssid || !m.ssids.includes(context.ssid)) {
      return { matched: false, specificity: 0 };
    }
  }

  if (specificity === 0) return { matched: false, specificity: 0 };
  return { matched: true, specificity };
}

export function selectProfile(
  config: CoexistConfig,
  context: NetworkContext,
  overrideProfile?: string,
): {
  profile: string;
  source: "auto" | "explicit" | "fallback";
  matched: boolean;
  specificity: number;
  selected: ProfileConfig | null;
} {
  const requested = (overrideProfile ?? config.profile.mode ?? "auto").trim();
  if (requested === "base") {
    return { profile: "base", source: "explicit", matched: false, specificity: 0, selected: null };
  }
  if (requested !== "auto") {
    const found = config.profiles.find((p) => p.name === requested);
    if (!found) {
      throw new Error(`Unknown profile ${JSON.stringify(requested)}`);
    }
    return { profile: found.name, source: "explicit", matched: true, specificity: 0, selected: found };
  }

  const hits: Array<{ profile: ProfileConfig; specificity: number }> = [];
  for (const p of config.profiles) {
    const res = evaluateProfileMatch(p, context);
    if (res.matched) {
      hits.push({ profile: p, specificity: res.specificity });
    }
  }

  if (hits.length === 0) {
    if (config.profile.require_match) {
      throw new Error(
        `No profile matched current network (iface=${context.default_interface}, gw=${context.gateway}, aTrust=${context.atrust_online ? "online" : "offline"}, ipv6=${context.ipv6_available ? "yes" : "no"}) and profile.require_match=true`,
      );
    }
    return { profile: "base", source: "fallback", matched: false, specificity: 0, selected: null };
  }

  hits.sort((a, b) => b.specificity - a.specificity);
  const topSpec = hits[0].specificity;
  const tied = hits.filter((h) => h.specificity === topSpec);
  if (tied.length > 1) {
    throw new Error(
      `Ambiguous profile match (specificity=${topSpec}): ${tied.map((t) => t.profile.name).join(", ")}`,
    );
  }

  return {
    profile: tied[0].profile.name,
    source: "auto",
    matched: true,
    specificity: topSpec,
    selected: tied[0].profile,
  };
}

function mergeProfileConfig(base: CoexistConfig, selected: ProfileConfig | null): CoexistConfig {
  if (!selected) return base;
  return {
    ...base,
    tun: {
      ...base.tun,
      ...(selected.tun?.uplink !== undefined ? { uplink: selected.tun.uplink } : {}),
      ...(selected.tun?.ipv4 !== undefined ? { ipv4: selected.tun.ipv4 } : {}),
      ...(selected.tun?.ipv6 !== undefined ? { ipv6: selected.tun.ipv6 } : {}),
      ...(selected.tun?.geoip_cn_mode !== undefined ? { geoip_cn_mode: selected.tun.geoip_cn_mode } : {}),
      ...(selected.tun?.system_dns !== undefined ? { system_dns: selected.tun.system_dns } : {}),
      ...(selected.tun?.corp_domains !== undefined ? { corp_domains: selected.tun.corp_domains } : {}),
      ...(selected.tun?.corp_public_cidrs !== undefined ? { corp_public_cidrs: selected.tun.corp_public_cidrs } : {}),
      ...(selected.tun?.extra_process_names !== undefined
        ? { extra_process_names: selected.tun.extra_process_names }
        : {}),
      ...(selected.tun?.tailscale_ipv6_excludes !== undefined
        ? { tailscale_ipv6_excludes: selected.tun.tailscale_ipv6_excludes }
        : {}),
      ...(selected.tun?.blocked_domains !== undefined ? { blocked_domains: selected.tun.blocked_domains } : {}),
      ...(selected.tun?.core_blocked_outbound !== undefined
        ? { core_blocked_outbound: selected.tun.core_blocked_outbound }
        : {}),
    },
    core: {
      ...base.core,
      ...(selected.core?.selector_group !== undefined ? { selector_group: selected.core.selector_group } : {}),
      ...(selected.core?.ipv6_group !== undefined ? { ipv6_group: selected.core.ipv6_group } : {}),
      ...(selected.core?.ipv4_group !== undefined ? { ipv4_group: selected.core.ipv4_group } : {}),
      ...(selected.core?.target_group !== undefined ? { target_group: selected.core.target_group } : {}),
    },
    probes: {
      ...base.probes,
      ...(selected.probes?.atrust_ips !== undefined ? { atrust_ips: selected.probes.atrust_ips } : {}),
      ...(selected.probes?.atrust_dns !== undefined
        ? {
            atrust_dns: {
              server: selected.probes.atrust_dns.server ?? base.probes.atrust_dns.server,
              domain: selected.probes.atrust_dns.domain ?? base.probes.atrust_dns.domain,
              expected_ip: selected.probes.atrust_dns.expected_ip ?? base.probes.atrust_dns.expected_ip,
            },
          }
        : {}),
      ...(selected.probes?.corp_http_urls !== undefined ? { corp_http_urls: selected.probes.corp_http_urls } : {}),
      ...(selected.probes?.blocked_http_urls !== undefined
        ? { blocked_http_urls: selected.probes.blocked_http_urls }
        : {}),
      ...(selected.probes?.zerotier_ips !== undefined ? { zerotier_ips: selected.probes.zerotier_ips } : {}),
      ...(selected.probes?.tailscale_ips !== undefined ? { tailscale_ips: selected.probes.tailscale_ips } : {}),
      ...(selected.probes?.tailscale_dns_name !== undefined
        ? { tailscale_dns_name: selected.probes.tailscale_dns_name }
        : {}),
      ...(selected.probes?.tailscale_dns_expected_ip !== undefined
        ? { tailscale_dns_expected_ip: selected.probes.tailscale_dns_expected_ip }
        : {}),
    },
  };
}

export function resolveEffectiveConfig(
  baseConfig: CoexistConfig,
  configPath: string,
  context: NetworkContext,
  overrideProfile?: string,
): EffectiveConfig {
  const configDir = path.dirname(configPath);
  const selection = selectProfile(baseConfig, context, overrideProfile);
  const merged = mergeProfileConfig(baseConfig, selection.selected);

  let uplink = merged.tun.uplink.trim();
  if (!uplink || uplink === "auto") {
    uplink = context.default_interface;
  }
  if (!UPLINK_RE.test(uplink)) {
    throw new Error(
      `Uplink interface must be a physical en* NIC (got ${JSON.stringify(uplink || "none")}; check default route)`,
    );
  }

  if (!parseIPv4Cidr(merged.tun.ipv4)) {
    throw new Error(`Invalid tun.ipv4 CIDR: ${merged.tun.ipv4}`);
  }

  let tunIpv6 = merged.tun.ipv6.trim();
  if (tunIpv6 === "auto") {
    tunIpv6 = context.ipv6_available ? DEFAULT_TUN_IPV6 : "";
  }
  if (tunIpv6 && !parseIPv6Cidr(tunIpv6)) {
    throw new Error(`Invalid tun.ipv6 CIDR: ${tunIpv6}`);
  }

  const systemDns =
    merged.tun.system_dns === "auto"
      ? dedupeStrings(context.system_dns)
      : dedupeStrings(merged.tun.system_dns);
  for (const ip of systemDns) {
    if (!isValidIPv4(ip)) {
      throw new Error(`Invalid IPv4 in tun.system_dns: ${ip}`);
    }
  }

  for (const cidr of merged.tun.corp_public_cidrs) {
    if (!isValidCidr(cidr)) {
      throw new Error(`Invalid CIDR in tun.corp_public_cidrs: ${cidr}`);
    }
  }
  for (const cidr of merged.tun.tailscale_ipv6_excludes) {
    if (!parseIPv6Cidr(cidr)) {
      throw new Error(`Invalid IPv6 CIDR in tun.tailscale_ipv6_excludes: ${cidr}`);
    }
  }

  const blockedDomains = normalizeDomainList(merged.tun.blocked_domains, "tun.blocked_domains");
  const corpDomains = normalizeDomainList(merged.tun.corp_domains, "tun.corp_domains");
  merged.tun.corp_domains = corpDomains;
  merged.tun.blocked_domains = blockedDomains;

  if (blockedDomains.length > 0 && merged.tun.geoip_cn_mode === "exclude") {
    throw new Error(
      `tun.blocked_domains (${blockedDomains.length} entries) requires tun.geoip_cn_mode="route" or "off", not "exclude"`,
    );
  }

  if (merged.core.port < 1 || merged.core.port > 65535) {
    throw new Error(`Invalid core.port: ${merged.core.port}`);
  }

  let coreTargetGroup = merged.core.target_group.trim();
  if (!coreTargetGroup && merged.core.auto_switch_group) {
    coreTargetGroup = context.ipv6_reachable ? merged.core.ipv6_group : merged.core.ipv4_group;
  }

  return {
    profile: selection.profile,
    profile_source: selection.source,
    matched: selection.matched,
    specificity: selection.specificity,
    config_dir: configDir,
    config_path: configPath,
    context,
    resolved: {
      uplink_interface: uplink,
      tun_ipv4: merged.tun.ipv4,
      tun_ipv6: tunIpv6,
      system_dns: systemDns,
      geoip_cn_mode: merged.tun.geoip_cn_mode,
      blocked_domains: blockedDomains,
      core_target_group: coreTargetGroup,
    },
    config: merged,
  };
}

export function resolveConfiguredPath(raw: string, configDir: string): string {
  return expandPath(raw, configDir);
}
