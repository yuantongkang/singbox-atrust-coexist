export type GeoipCnMode = "exclude" | "route" | "off";
export type TriMatch = "any" | "yes" | "no";
export type OnlineMatch = "any" | "online" | "offline";

export interface ProfileMatchConfig {
  gateway_cidrs?: string[];
  atrust?: OnlineMatch;
  ipv6?: TriMatch;
  default_interfaces?: string[];
  ssids?: string[];
}

export interface TunOverrideConfig {
  uplink?: string;
  ipv4?: string;
  ipv6?: string;
  geoip_cn_mode?: GeoipCnMode;
  system_dns?: "auto" | string[];
  corp_domains?: string[];
  corp_public_cidrs?: string[];
  extra_process_names?: string[];
  tailscale_ipv6_excludes?: string[];
  blocked_domains?: string[];
  core_blocked_outbound?: string;
}

export interface CoreOverrideConfig {
  selector_group?: string;
  ipv6_group?: string;
  ipv4_group?: string;
  target_group?: string;
}

export interface ProbesOverrideConfig {
  atrust_ips?: string[];
  atrust_dns?: {
    server?: string;
    domain?: string;
    expected_ip?: string;
  };
  corp_http_urls?: string[];
  blocked_http_urls?: string[];
  zerotier_ips?: string[];
  tailscale_ips?: string[];
  tailscale_dns_name?: string;
  tailscale_dns_expected_ip?: string;
}

export interface ProfileConfig {
  name: string;
  description?: string;
  match?: ProfileMatchConfig;
  tun?: TunOverrideConfig;
  core?: CoreOverrideConfig;
  probes?: ProbesOverrideConfig;
}

export interface CoexistConfig {
  version: number;
  singbox: {
    tun_bin: string;
    core_bin: string;
    geoip_cn_path: string;
  };
  paths: {
    tun_config: string;
    canary_config: string;
    state_file: string;
    blocked_ruleset: string;
    core_blocked_snippet: string;
    core_egress_sidecar: string;
    core_config: string;
    core_log: string;
    tun_state_dir: string;
  };
  tun: {
    uplink: string;
    ipv4: string;
    ipv6: string;
    geoip_cn_mode: GeoipCnMode;
    stack: string;
    mtu: number;
    udp_timeout: string;
    udp_nat_max: number;
    system_dns: "auto" | string[];
    corp_domains: string[];
    corp_public_cidrs: string[];
    extra_process_names: string[];
    tailscale_ipv6_excludes: string[];
    blocked_domains: string[];
    core_blocked_outbound: string;
  };
  core: {
    host: string;
    port: number;
    clash_api_url: string;
    clash_api_secret: string;
    selector_group: string;
    ipv6_group: string;
    ipv4_group: string;
    target_group: string;
    auto_switch_group: boolean;
    launchd_label: string;
  };
  proxy: {
    enabled: boolean;
    service: string;
    bypass: string[];
    pause_file: string;
    service_state_file: string;
    max_core_log_bytes: number;
  };
  probes: {
    atrust_ips: string[];
    atrust_dns: {
      server: string;
      domain: string;
      expected_ip: string;
    };
    corp_http_urls: string[];
    blocked_http_urls: string[];
    zerotier_ips: string[];
    tailscale_ips: string[];
    tailscale_dns_name: string;
    tailscale_dns_expected_ip: string;
    canary_host: string;
    canary_ip: string;
    ipv6_probe_targets: string[];
  };
  watch: {
    interval_sec: number;
    stable_polls: number;
    proxy_guard: boolean;
    core_group_sync: boolean;
    rotate_core_log: boolean;
  };
  hooks: {
    on_uplink_change: string[];
    on_profile_change: string[];
  };
  profile: {
    mode: string;
    require_match: boolean;
  };
  profiles: ProfileConfig[];
}

export interface NetworkContext {
  default_interface: string;
  primary_interface: string;
  primary_service: string;
  gateway: string;
  ipv6_available: boolean;
  ipv6_reachable: boolean;
  system_dns: string[];
  atrust_interface: string;
  atrust_online: boolean;
  tailscale_interface: string;
  tailscale_online: boolean;
  tailscale_exit_state: "inactive" | "active" | "unknown" | "absent";
  tailscale_online_peers: string[];
  zerotier_interfaces: string[];
  ssid: string;
}

export interface EffectiveConfig {
  profile: string;
  profile_source: "auto" | "explicit" | "fallback";
  matched: boolean;
  specificity: number;
  config_dir: string;
  config_path: string;
  context: NetworkContext;
  resolved: {
    uplink_interface: string;
    tun_ipv4: string;
    tun_ipv6: string;
    system_dns: string[];
    geoip_cn_mode: GeoipCnMode;
    blocked_domains: string[];
    core_target_group: string;
  };
  config: CoexistConfig;
}

export interface RenderedArtifacts {
  tun_config: Record<string, unknown>;
  canary_config: Record<string, unknown>;
  blocked_ruleset: Record<string, unknown>;
  core_blocked_snippet: Record<string, unknown>;
  core_egress_sidecar: { bind_interface: string };
  config_hash: string;
  context_hash: string;
}

export interface RuntimeState {
  schema_version: number;
  updated_at: string;
  active_profile: string;
  profile_source: string;
  matched: boolean;
  config_hash: string;
  context_hash: string;
  uplink_interface: string;
  tun_ipv4: string;
  tun_ipv6: string;
  geoip_cn_mode: GeoipCnMode;
  blocked_domain_count: number;
  system_dns: string[];
  context: NetworkContext;
}

export interface CoreStatus {
  healthy: boolean;
  pid: number | null;
  version: string;
  proxy_pids: number[];
  api_pids: number[];
  occupied: boolean;
  selector_group: string;
  current_outbound: string;
  expected_outbound: string;
  clash_api_url: string;
}

export interface ProxyStatus {
  ok: boolean;
  service: string;
  http_ok: boolean;
  https_ok: boolean;
  missing_bypass: string[];
  owned: boolean;
  enabled: boolean;
  pac_enabled: boolean;
  foreign_socks: boolean;
  paused: boolean;
  decision: "ok" | "repair" | "off" | "paused" | "inactive" | "foreign-proxy" | "unhealthy-or-foreign-core";
}

export interface TunStatus {
  running: boolean;
  mode: "trial" | "daemon" | "stopped";
  pid: number | null;
  interface: string;
  tun_ipv4: string;
  config_path: string;
  config_exists: boolean;
  freshness: "fresh" | "config-changed" | "context-changed" | "missing" | "error";
  recent_logs: string[];
}

export interface CheckItem {
  id: string;
  group: string;
  label: string;
  status: "ok" | "warn" | "fail" | "skip";
  detail: string;
}

export interface DoctorReport {
  timestamp: string;
  summary: {
    ok: number;
    warn: number;
    fail: number;
    skip: number;
  };
  profile: {
    active: string;
    detected: string;
    source: string;
    freshness: TunStatus["freshness"];
    geoip_cn_mode: GeoipCnMode;
    blocked_domains: number;
  };
  network: NetworkContext;
  tun: TunStatus;
  core: CoreStatus;
  proxy: ProxyStatus;
  checks: CheckItem[];
}

export interface StatusSnapshot {
  timestamp: string;
  config_path: string;
  profile: {
    active: string;
    detected: string;
    available: string[];
    source: string;
    freshness: TunStatus["freshness"];
    geoip_cn_mode: GeoipCnMode;
    blocked_domains: number;
  };
  network: NetworkContext;
  tun: TunStatus;
  core: CoreStatus;
  proxy: ProxyStatus;
  watcher: {
    installed: boolean;
    running: boolean;
    pid: number | null;
    label: string;
  };
}
