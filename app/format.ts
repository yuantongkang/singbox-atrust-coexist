export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  const fixed = val >= 100 || idx === 0 ? 0 : val >= 10 ? 1 : 2;
  return `${val.toFixed(fixed)} ${units[idx]}`;
}

export function formatRate(bytesPerSec: number): string {
  return `${formatBytes(bytesPerSec)}/s`;
}

export function formatRateCompact(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec < 1024) return "0K";
  if (bytesPerSec < 1024 * 1024) return `${Math.round(bytesPerSec / 1024)}K`;
  return `${(bytesPerSec / (1024 * 1024)).toFixed(1)}M`;
}

export function extractProcessName(processPath?: string): string {
  if (!processPath) return "系统";
  const cleaned = processPath.replace(/\s*\([^)]*\)\s*$/, "").trim();
  const parts = cleaned.split("/");
  return parts[parts.length - 1] || cleaned || "系统";
}

export function latestDelay(history?: Array<{ delay: number }>): number | null {
  if (!history || history.length === 0) return null;
  const last = history[history.length - 1];
  return typeof last?.delay === "number" ? last.delay : null;
}

export function delayToneClass(delay: number | null): string {
  if (delay === null) return "text-muted-foreground";
  if (delay <= 0) return "text-rose-500";
  if (delay < 150) return "text-emerald-500";
  if (delay < 400) return "text-amber-500";
  return "text-rose-500";
}

export function delayText(delay: number | null): string {
  if (delay === null) return "—";
  if (delay <= 0) return "超时";
  return `${delay} ms`;
}

export function formatAge(iso: string): string {
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 0) return "刚刚";
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  return `${hr}h`;
}

export function classifyLogLevel(line: string): "info" | "warn" | "error" | "debug" {
  const upper = line.toUpperCase();
  if (upper.includes("ERROR") || upper.includes("FATAL") || upper.includes("[FAIL]")) return "error";
  if (upper.includes("WARN")) return "warn";
  if (upper.includes("DEBUG")) return "debug";
  return "info";
}

export function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;]*m/g, "");
}
