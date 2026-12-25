import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

export interface CmdResult {
  status: number;
  stdout: string;
  stderr: string;
}

export function runCmd(
  bin: string,
  args: string[],
  options?: { input?: string; timeoutMs?: number; cwd?: string; env?: Record<string, string | undefined> },
): CmdResult {
  const res = spawnSync(bin, args, {
    encoding: "utf8",
    input: options?.input,
    timeout: options?.timeoutMs ?? 10000,
    cwd: options?.cwd,
    env: options?.env ? { ...process.env, ...options.env } : process.env,
    maxBuffer: 8 * 1024 * 1024,
  });
  return {
    status: typeof res.status === "number" ? res.status : 1,
    stdout: typeof res.stdout === "string" ? res.stdout : "",
    stderr: typeof res.stderr === "string" ? res.stderr : "",
  };
}

export function runAsNonRootUser(
  runUser: string | null,
  bin: string,
  args: string[],
  options?: { timeoutMs?: number },
): CmdResult {
  const uid = typeof process.getuid === "function" ? process.getuid() : -1;
  if (uid === 0 && runUser && runUser !== "root") {
    return runCmd("/usr/bin/sudo", ["-u", runUser, "--", bin, ...args], options);
  }
  return runCmd(bin, args, options);
}

export function sha256Hex(content: string): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

export function dedupeStrings(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const item = raw.trim();
    if (item && !seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

export function expandPath(raw: string, baseDir: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed === "~") return os.homedir();
  if (trimmed.startsWith("~/")) {
    return path.resolve(path.join(os.homedir(), trimmed.slice(2)));
  }
  if (path.isAbsolute(trimmed)) {
    return path.resolve(trimmed);
  }
  return path.resolve(baseDir, trimmed);
}

export function atomicWriteFile(filePath: string, content: string, mode?: number): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.tmp.${process.pid}.${Date.now()}`);
  fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode });
  fs.renameSync(tmpPath, filePath);
}

export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const res = runCmd("/bin/ps", ["-p", String(pid), "-o", "pid="], { timeoutMs: 2000 });
  return res.status === 0 && res.stdout.trim() === String(pid);
}

export function pidCommand(pid: number): string {
  if (!Number.isInteger(pid) || pid <= 0) return "";
  const res = runCmd("/bin/ps", ["-ww", "-p", String(pid), "-o", "command="], { timeoutMs: 2000 });
  return res.status === 0 ? res.stdout.trim() : "";
}

export function sleepMs(ms: number): void {
  const end = Date.now() + ms;
  // Use /bin/sleep for non-busy wait across tsn and Node alike.
  const sec = Math.max(0.05, ms / 1000).toFixed(2);
  runCmd("/bin/sleep", [sec], { timeoutMs: Math.max(5000, ms + 2000) });
  while (Date.now() < end && ms <= 50) {
    // tiny sub-50ms floor
  }
}

export function isRoot(): boolean {
  return typeof process.getuid === "function" && process.getuid() === 0;
}

export function ownerUsername(targetPath: string): string | null {
  if (process.env.SUDO_USER && process.env.SUDO_USER !== "root") {
    return process.env.SUDO_USER;
  }
  const res = runCmd("/usr/bin/stat", ["-f", "%Su", targetPath], { timeoutMs: 2000 });
  const user = res.stdout.trim();
  if (res.status === 0 && user && user !== "root") return user;
  return null;
}

// --- Pure TypeScript IPv4 / IPv6 / CIDR helpers (zero external deps) ---

export function parseIPv4(ip: string): number | null {
  const parts = ip.trim().split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^(?:0|[1-9][0-9]{0,2})$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    value = (value * 256) + n;
  }
  return value >>> 0;
}

export function isValidIPv4(ip: string): boolean {
  return parseIPv4(ip) !== null;
}

export function parseIPv4Cidr(cidr: string): { network: number; prefix: number; mask: number } | null {
  const idx = cidr.indexOf("/");
  if (idx <= 0) return null;
  const ipStr = cidr.slice(0, idx).trim();
  const prefixStr = cidr.slice(idx + 1).trim();
  if (!/^(?:0|[1-9][0-9]?)$/.test(prefixStr)) return null;
  const prefix = Number(prefixStr);
  if (prefix < 0 || prefix > 32) return null;
  const ip = parseIPv4(ipStr);
  if (ip === null) return null;
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return { network: (ip & mask) >>> 0, prefix, mask };
}

export function ipv4InCidr(ip: string, cidr: string): boolean {
  const addr = parseIPv4(ip);
  const net = parseIPv4Cidr(cidr);
  if (addr === null || net === null) return false;
  return ((addr & net.mask) >>> 0) === net.network;
}

export function isPublicIPv4(ip: string): boolean {
  const addr = parseIPv4(ip);
  if (addr === null) return false;
  const blocked = [
    "0.0.0.0/8",
    "10.0.0.0/8",
    "100.64.0.0/10",
    "127.0.0.0/8",
    "169.254.0.0/16",
    "172.16.0.0/12",
    "192.0.0.0/24",
    "192.168.0.0/16",
    "198.18.0.0/15",
    "224.0.0.0/4",
    "240.0.0.0/4",
  ];
  return !blocked.some((c) => ipv4InCidr(ip, c));
}

export function parseIPv6(ip: string): bigint | null {
  const cleaned = ip.trim().split("%")[0];
  if (!cleaned || cleaned.includes(":::")) return null;
  const halves = cleaned.split("::");
  if (halves.length > 2) return null;

  const parseGroups = (seg: string): number[] | null => {
    if (!seg) return [];
    const parts = seg.split(":");
    const out: number[] = [];
    for (const part of parts) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(part)) return null;
      out.push(parseInt(part, 16));
    }
    return out;
  };

  const left = parseGroups(halves[0]);
  if (left === null) return null;
  let groups: number[];
  if (halves.length === 2) {
    const right = parseGroups(halves[1]);
    if (right === null) return null;
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    groups = [...left, ...new Array<number>(missing).fill(0), ...right];
  } else {
    if (left.length !== 8) return null;
    groups = left;
  }

  let value = 0n;
  for (const g of groups) {
    value = (value << 16n) | BigInt(g);
  }
  return value;
}

export function parseIPv6Cidr(cidr: string): { network: bigint; prefix: number } | null {
  const idx = cidr.indexOf("/");
  if (idx <= 0) return null;
  const ipStr = cidr.slice(0, idx).trim();
  const prefixStr = cidr.slice(idx + 1).trim();
  if (!/^(?:0|[1-9][0-9]{0,2})$/.test(prefixStr)) return null;
  const prefix = Number(prefixStr);
  if (prefix < 0 || prefix > 128) return null;
  const addr = parseIPv6(ipStr);
  if (addr === null) return null;
  const shift = BigInt(128 - prefix);
  const network = prefix === 0 ? 0n : (addr >> shift) << shift;
  return { network, prefix };
}

export function isValidCidr(cidr: string): boolean {
  return parseIPv4Cidr(cidr) !== null || parseIPv6Cidr(cidr) !== null;
}

export function isGlobalIPv6(ip: string): boolean {
  const addr = parseIPv6(ip);
  if (addr === null) return false;
  // Global unicast 2000::/3
  return (addr >> 125n) === 1n;
}

export function canonicalizeJson(value: unknown): string {
  if (Array.isArray(value)) {
    return "[" + value.map(canonicalizeJson).join(",") + "]";
  }
  if (value !== null && typeof value === "object") {
    const keys = Object.keys(value as Record<string, unknown>).sort();
    return (
      "{" +
      keys
        .map((k) => JSON.stringify(k) + ":" + canonicalizeJson((value as Record<string, unknown>)[k]))
        .join(",") +
      "}"
    );
  }
  return JSON.stringify(value);
}

export function rotateFileIfNeeded(filePath: string, maxBytes: number, keepArchives = 3): string | null {
  if (maxBytes <= 0 || !fs.existsSync(filePath)) return null;
  const stat = fs.statSync(filePath);
  if (stat.size <= maxBytes) return null;
  const now = new Date();
  const stamp = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, "0"),
    String(now.getDate()).padStart(2, "0"),
    "-",
    String(now.getHours()).padStart(2, "0"),
    String(now.getMinutes()).padStart(2, "0"),
  ].join("");
  const archivePath = `${filePath}.archive-${stamp}`;
  fs.copyFileSync(filePath, archivePath);
  fs.truncateSync(filePath, 0);

  const dir = path.dirname(filePath);
  const prefix = `${path.basename(filePath)}.archive-`;
  const archives = fs
    .readdirSync(dir)
    .filter((name) => name.startsWith(prefix))
    .map((name) => ({ name, mtime: fs.statSync(path.join(dir, name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  for (const old of archives.slice(keepArchives)) {
    try {
      fs.unlinkSync(path.join(dir, old.name));
    } catch {
      // ignore
    }
  }
  return archivePath;
}
