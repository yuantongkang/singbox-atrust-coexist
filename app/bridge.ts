import { exists } from "fs/promises";
import { homedir } from "os";
import path from "path";
import proc, { run } from "process";
import type { CoexistBridge, DoctorReportView, StatusSnapshotView } from "./types";

let cachedBinPath: string | null = null;

async function resolveCliBinary(): Promise<string> {
  if (cachedBinPath) return cachedBinPath;
  const envBin = proc.env.SINGBOX_COEXIST_BIN;
  if (envBin && (await exists(envBin))) {
    cachedBinPath = envBin;
    return envBin;
  }

  let home = "";
  try {
    const h = homedir();
    home = typeof h === "string" ? h : (proc.env.HOME ?? "");
  } catch {
    home = proc.env.HOME ?? "";
  }

  const candidates = [
    ...(home
      ? [
          path.join(home, "singbox-atrust-coexist", "dist", "singbox-coexist"),
          path.join(home, ".local", "bin", "singbox-coexist"),
          path.join(home, ".agents", "bin", "singbox-coexist"),
        ]
      : []),
    "/usr/local/bin/singbox-coexist",
    "/opt/homebrew/bin/singbox-coexist",
  ];

  for (const candidate of candidates) {
    try {
      if (await exists(candidate)) {
        cachedBinPath = candidate;
        return candidate;
      }
    } catch {
      // ignore inaccessible candidate
    }
  }
  return "singbox-coexist";
}

function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

function configArgs(): string[] {
  const cfg = proc.env.COEXIST_CONFIG;
  return cfg ? ["--config", cfg] : [];
}

async function runCli(args: string[], timeoutMs = 20000): Promise<{ code: number; stdout: string; stderr: string }> {
  const bin = await resolveCliBinary();
  const fullArgs = [...args, ...configArgs()];
  const res = await run(bin, fullArgs, { timeoutMs });
  return {
    code: res.code ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

async function runPrivilegedCli(args: string[]): Promise<string> {
  const bin = await resolveCliBinary();
  const fullArgs = [bin, ...args, ...configArgs()];
  const cmd = fullArgs.map(shellQuote).join(" ");
  const script = `do shell script ${JSON.stringify(cmd)} with administrator privileges`;
  const res = await run("/usr/bin/osascript", ["-e", script], { timeoutMs: 60000 });
  if ((res.code ?? 1) !== 0) {
    throw new Error((res.stderr || res.stdout || "管理员授权取消或执行失败").trim());
  }
  return (res.stdout || "执行成功").trim();
}

const nativeBridge: CoexistBridge = {
  async getStatus(): Promise<StatusSnapshotView> {
    const res = await runCli(["status", "--json"], 15000);
    if (res.code !== 0) {
      throw new Error((res.stderr || res.stdout || "无法读取 singbox-coexist 状态").trim());
    }
    return JSON.parse(res.stdout) as StatusSnapshotView;
  },

  async runDoctor(): Promise<DoctorReportView> {
    const res = await runCli(["doctor", "--json"], 35000);
    const out = res.stdout.trim();
    if (!out) {
      throw new Error((res.stderr || "doctor 执行失败").trim());
    }
    return JSON.parse(out) as DoctorReportView;
  },

  async applyProfile(profile: string, privileged = true): Promise<string> {
    if (privileged) {
      return runPrivilegedCli(["apply", profile, "--force"]);
    }
    const res = await runCli(["apply", profile, "--force", "--no-restart"], 15000);
    if (res.code !== 0) {
      throw new Error((res.stderr || res.stdout || "切换 Profile 失败").trim());
    }
    return res.stdout.trim() || `已渲染 profile=${profile}`;
  },

  async toggleProxy(enable: boolean): Promise<string> {
    const res = await runCli(["proxy", enable ? "on" : "pause"], 15000);
    if (res.code !== 0) {
      throw new Error((res.stderr || res.stdout || "系统代理切换失败").trim());
    }
    return res.stdout.trim();
  },

  async switchCoreGroup(mode: "auto" | "ipv6" | "ipv4"): Promise<string> {
    const res = await runCli(["core", "switch", mode], 15000);
    if (res.code !== 0) {
      throw new Error((res.stderr || res.stdout || "核心出口切换失败").trim());
    }
    return res.stdout.trim();
  },

  async toggleTun(start: boolean): Promise<string> {
    return runPrivilegedCli(["tun", start ? "up" : "down"]);
  },
};

export function getBridge(): CoexistBridge {
  return nativeBridge;
}
