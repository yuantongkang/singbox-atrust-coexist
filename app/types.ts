export type NavTab =
  | "overview"
  | "proxies"
  | "connections"
  | "rules"
  | "coexistence"
  | "logs"
  | "settings";

export interface NetworkContextView {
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

export interface TunStatusView {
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

export interface CoreStatusView {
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

export interface ProxyStatusView {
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
  decision: string;
}

export interface StatusSnapshotView {
  timestamp: string;
  config_path: string;
  profile: {
    active: string;
    detected: string;
    available: string[];
    source: string;
    freshness: TunStatusView["freshness"];
    geoip_cn_mode: "exclude" | "route" | "off";
    blocked_domains: number;
  };
  network: NetworkContextView;
  tun: TunStatusView;
  core: CoreStatusView;
  proxy: ProxyStatusView;
  watcher: {
    installed: boolean;
    running: boolean;
    pid: number | null;
    label: string;
  };
}

export interface CheckItemView {
  id: string;
  group: string;
  label: string;
  status: "ok" | "warn" | "fail" | "skip";
  detail: string;
}

export interface DoctorReportView {
  timestamp: string;
  summary: {
    ok: number;
    warn: number;
    fail: number;
    skip: number;
  };
  checks: CheckItemView[];
}

export interface CoreApiInfo {
  url: string;
  secret: string;
  selector_group: string;
  ipv6_group: string;
  ipv4_group: string;
  healthy: boolean;
}

export interface ClashProxyItem {
  name: string;
  type: string;
  now?: string;
  all?: string[];
  udp?: boolean;
  history?: Array<{ time: string; delay: number }>;
}

export interface ClashProxiesResponse {
  proxies: Record<string, ClashProxyItem>;
}

export interface ClashConnectionItem {
  id: string;
  upload: number;
  download: number;
  start: string;
  chains: string[];
  rule: string;
  rulePayload: string;
  metadata: {
    network: string;
    type?: string;
    sourceIP: string;
    sourcePort: string;
    destinationIP: string;
    destinationPort: string;
    host: string;
    dnsMode?: string;
    processPath?: string;
  };
}

export interface ClashConnectionsSnapshot {
  downloadTotal: number;
  uploadTotal: number;
  connections: ClashConnectionItem[];
}

export interface ClashRuleItem {
  type: string;
  payload: string;
  proxy: string;
}

export interface TrafficSample {
  up: number;
  down: number;
}

export interface LogEntry {
  id: number;
  level: "info" | "warn" | "error" | "debug";
  text: string;
  time: string;
}

export interface BlockedInfo {
  profile: string;
  geoip_cn_mode: string;
  domains: string[];
  probes: string[];
}
