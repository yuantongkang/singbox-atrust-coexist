import proc, { run } from "process";
import type { CoexistBridge, DoctorReportView, StatusSnapshotView } from "./types";

const CLI_CANDIDATES = [
  "singbox-coexist",
  "/opt/homebrew/bin/singbox-coexist",
  "/usr/local/bin/singbox-coexist",
] as const;

let resolvedCmd: string | null = null;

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
      if (code !== "ENOENT") {
        throw err;
      }
    }
  }

  throw lastErr instanceof Error
    ? lastErr
    : new Error("未找到 singbox-coexist，请确认已将其链接到 PATH（如 ~/.local/bin/singbox-coexist）");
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
