import proc, { run } from "process";
import type {
  BlockedInfo,
  ClashConnectionsSnapshot,
  ClashProxiesResponse,
  ClashRuleItem,
  CoreApiInfo,
  DoctorReportView,
  StatusSnapshotView,
} from "./types";

const CLI_CANDIDATES = [
  "singbox-coexist",
  "/opt/homebrew/bin/singbox-coexist",
  "/usr/local/bin/singbox-coexist",
] as const;

let resolvedCmd: string | null = null;
let cachedApiInfo: CoreApiInfo | null = null;

function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

function configArgs(): string[] {
  const cfg = proc.env.COEXIST_CONFIG;
  return cfg ? ["--config", cfg] : [];
}

async function runCli(args: string[], timeoutMs = 20000): Promise<{ code: number; stdout: string; stderr: string }> {
  const fullArgs = [...args, ...configArgs()];
  const toTry = resolvedCmd ? [resolvedCmd] : CLI_CANDIDATES;
  let lastErr: unknown = null;

  for (const cmd of toTry) {
    try {
      const res = await run(cmd, fullArgs, { timeoutMs });
      resolvedCmd = cmd;
      return {
        code: res.code ?? 1,
        stdout: res.stdout ?? "",
        stderr: res.stderr ?? "",
      };
    } catch (err) {
      lastErr = err;
      const code = (err as { code?: string } | null)?.code;
      if (code !== "ENOENT") throw err;
    }
  }

  throw lastErr instanceof Error
    ? lastErr
    : new Error("未找到 singbox-coexist，请确认已链接到 PATH（如 ~/.local/bin/singbox-coexist）");
}

async function runPrivilegedCli(args: string[]): Promise<string> {
  const fullArgs = [...args, ...configArgs()].map(shellQuote).join(" ");
  const binExpr = resolvedCmd && resolvedCmd.startsWith("/") ? shellQuote(resolvedCmd) : "singbox-coexist";
  const shellCmd = `PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin" ${binExpr} ${fullArgs}`;
  const script = `do shell script ${JSON.stringify(shellCmd)} with administrator privileges`;
  const res = await run("/usr/bin/osascript", ["-e", script], { timeoutMs: 60000 });
  if ((res.code ?? 1) !== 0) {
    throw new Error((res.stderr || res.stdout || "管理员授权取消或执行失败").trim());
  }
  return (res.stdout || "执行成功").trim();
}

export async function getStatus(): Promise<StatusSnapshotView> {
  const res = await runCli(["status", "--json"], 15000);
  if (res.code !== 0) {
    throw new Error((res.stderr || res.stdout || "无法读取 singbox-coexist 状态").trim());
  }
  return JSON.parse(res.stdout) as StatusSnapshotView;
}

export async function getCoreApiInfo(forceRefresh = false): Promise<CoreApiInfo> {
  if (cachedApiInfo && !forceRefresh) return cachedApiInfo;
  const res = await runCli(["core", "api", "--json"], 10000);
  if (res.code !== 0) {
    throw new Error((res.stderr || "无法获取 Clash API 配置").trim());
  }
  const info = JSON.parse(res.stdout) as CoreApiInfo;
  cachedApiInfo = info;
  return info;
}

export async function runDoctor(): Promise<DoctorReportView> {
  const res = await runCli(["doctor", "--json"], 35000);
  const out = res.stdout.trim();
  if (!out) {
    throw new Error((res.stderr || "doctor 执行失败").trim());
  }
  return JSON.parse(out) as DoctorReportView;
}

export async function applyProfile(profile: string, privileged = true): Promise<string> {
  if (privileged) {
    return runPrivilegedCli(["apply", profile, "--force"]);
  }
  const res = await runCli(["apply", profile, "--force", "--no-restart"], 15000);
  if (res.code !== 0) {
    throw new Error((res.stderr || res.stdout || "切换 Profile 失败").trim());
  }
  return res.stdout.trim() || `已切换至 ${profile}`;
}

export async function toggleProxy(enable: boolean): Promise<string> {
  const res = await runCli(["proxy", enable ? "on" : "pause"], 15000);
  if (res.code !== 0) {
    throw new Error((res.stderr || res.stdout || "系统代理切换失败").trim());
  }
  return res.stdout.trim();
}

export async function toggleTun(start: boolean): Promise<string> {
  return runPrivilegedCli(["tun", start ? "up" : "down"]);
}

export async function switchCoreMode(mode: "auto" | "ipv6" | "ipv4"): Promise<string> {
  const res = await runCli(["core", "switch", mode], 15000);
  if (res.code !== 0) {
    throw new Error((res.stderr || res.stdout || "核心出口切换失败").trim());
  }
  return res.stdout.trim();
}

export async function reloadCore(): Promise<string> {
  const res = await runCli(["core", "reload"], 15000);
  if (res.code !== 0) {
    throw new Error((res.stderr || res.stdout || "核心重载失败").trim());
  }
  return res.stdout.trim();
}

export async function fetchCliLogs(source: "tun" | "core" | "watch", lines = 120): Promise<{ path: string; lines: string[] }> {
  const res = await runCli(["logs", source, "--lines", String(lines), "--json"], 10000);
  if (res.code !== 0) {
    throw new Error((res.stderr || "读取日志失败").trim());
  }
  const parsed = JSON.parse(res.stdout) as { path: string; lines: string[] };
  return parsed;
}

export async function fetchBlockedDomains(): Promise<BlockedInfo> {
  const res = await runCli(["blocked", "--json"], 10000);
  if (res.code !== 0) {
    throw new Error((res.stderr || "读取阻断域名失败").trim());
  }
  return JSON.parse(res.stdout) as BlockedInfo;
}

// --- Direct localhost Clash API (HTTP + WebSocket) ---

async function clashFetch(
  endpoint: string,
  init?: { method?: string; body?: string },
): Promise<Response> {
  const info = await getCoreApiInfo();
  const base = info.url.replace(/\/+$/, "");
  const headers: Record<string, string> = {};
  if (info.secret) headers.Authorization = `Bearer ${info.secret}`;
  if (init?.body) headers["Content-Type"] = "application/json";
  const resp = await fetch(`${base}${endpoint}`, {
    method: init?.method ?? "GET",
    headers,
    body: init?.body,
  });
  return resp;
}

export async function fetchClashProxies(): Promise<ClashProxiesResponse> {
  const resp = await clashFetch("/proxies");
  if (!resp.ok) throw new Error(`Clash API /proxies HTTP ${resp.status}`);
  return (await resp.json()) as ClashProxiesResponse;
}

export async function selectClashProxy(group: string, name: string): Promise<void> {
  const resp = await clashFetch(`/proxies/${encodeURIComponent(group)}`, {
    method: "PUT",
    body: JSON.stringify({ name }),
  });
  if (!resp.ok && resp.status !== 204) {
    throw new Error(`切换节点失败 (HTTP ${resp.status})`);
  }
}

export async function testProxyDelay(name: string, timeoutMs = 4500): Promise<number> {
  const url = encodeURIComponent("http://www.gstatic.com/generate_204");
  const resp = await clashFetch(`/proxies/${encodeURIComponent(name)}/delay?timeout=${timeoutMs}&url=${url}`);
  if (!resp.ok) return 0;
  const data = (await resp.json()) as { delay?: number };
  return typeof data.delay === "number" ? data.delay : 0;
}

export async function testGroupDelay(group: string, timeoutMs = 4500): Promise<Record<string, number>> {
  const url = encodeURIComponent("http://www.gstatic.com/generate_204");
  const resp = await clashFetch(`/group/${encodeURIComponent(group)}/delay?timeout=${timeoutMs}&url=${url}`);
  if (!resp.ok) return {};
  return (await resp.json()) as Record<string, number>;
}

export async function fetchClashConnections(): Promise<ClashConnectionsSnapshot> {
  const resp = await clashFetch("/connections");
  if (!resp.ok) throw new Error(`Clash API /connections HTTP ${resp.status}`);
  const data = (await resp.json()) as Partial<ClashConnectionsSnapshot>;
  return {
    downloadTotal: data.downloadTotal ?? 0,
    uploadTotal: data.uploadTotal ?? 0,
    connections: Array.isArray(data.connections) ? data.connections : [],
  };
}

export async function closeClashConnection(id: string): Promise<void> {
  await clashFetch(`/connections/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export async function closeAllClashConnections(): Promise<void> {
  await clashFetch("/connections", { method: "DELETE" });
}

export async function fetchClashRules(): Promise<ClashRuleItem[]> {
  const resp = await clashFetch("/rules");
  if (!resp.ok) throw new Error(`Clash API /rules HTTP ${resp.status}`);
  const data = (await resp.json()) as { rules?: ClashRuleItem[] };
  return Array.isArray(data.rules) ? data.rules : [];
}

export function buildClashWsUrl(apiInfo: CoreApiInfo, pathWithQuery: string): string {
  const wsBase = apiInfo.url.replace(/^http/, "ws").replace(/\/+$/, "");
  const sep = pathWithQuery.includes("?") ? "&" : "?";
  const tokenPart = apiInfo.secret ? `${sep}token=${encodeURIComponent(apiInfo.secret)}` : "";
  return `${wsBase}${pathWithQuery}${tokenPart}`;
}
