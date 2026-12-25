import { cleanup, computed, effect, mount, signal, Scroll, Text, View } from "nsh";
import { Application, isAvailable as desktopAvailable, Tray, Window } from "nsh/desktop";
import { getBridge } from "./bridge";
import type { CheckItemView, DoctorReportView, StatusSnapshotView } from "./types";

function StatusBadge(props: { ok: boolean; warn?: boolean; text: string }) {
  const tone = () => {
    if (props.warn) return "bg-amber-500/15 border-amber-500/40";
    return props.ok ? "bg-emerald-500/15 border-emerald-500/40" : "bg-rose-500/15 border-rose-500/40";
  };
  const textTone = () => {
    if (props.warn) return "text-amber-500";
    return props.ok ? "text-emerald-500" : "text-rose-500";
  };
  return (
    <View class={`rounded-full border px-2.5 py-0.5 ${tone()}`}>
      <Text class={`text-xs font-medium ${textTone()}`}>{props.text}</Text>
    </View>
  );
}

function ActionButton(props: {
  label: string;
  onPress: () => void;
  variant?: "primary" | "secondary" | "danger";
  disabled?: boolean;
}) {
  const bg = () => {
    if (props.disabled) return "bg-muted opacity-50";
    if (props.variant === "primary") return "bg-primary active:bg-primary/85";
    if (props.variant === "danger") return "bg-rose-600 active:bg-rose-700";
    return "bg-secondary border border-border active:bg-secondary/80";
  };
  const fg = () => {
    if (props.variant === "primary") return "text-primary-foreground";
    if (props.variant === "danger") return "text-white";
    return "text-foreground";
  };
  return (
    <View
      role="button"
      onPress={() => {
        if (!props.disabled) props.onPress();
      }}
      class={`rounded-lg px-3 py-1.5 ${bg()}`}
    >
      <Text class={`text-xs font-medium ${fg()}`}>{props.label}</Text>
    </View>
  );
}

function MetricRow(props: { label: string; value: () => string }) {
  return (
    <View class="flex-row items-center justify-between py-1">
      <Text class="text-xs text-muted-foreground">{props.label}</Text>
      <Text class="text-xs font-medium text-foreground">{props.value()}</Text>
    </View>
  );
}

export function Dashboard() {
  const status = signal<StatusSnapshotView | null>(null);
  const doctor = signal<DoctorReportView | null>(null);
  const busy = signal(false);
  const message = signal("就绪");
  const errorText = signal("");

  const refreshStatus = async () => {
    busy.set(true);
    errorText.set("");
    try {
      const snap = await getBridge().getStatus();
      status.set(snap);
      message.set(`状态已刷新 (${snap.profile.active} · ${snap.network.default_interface || "无网卡"})`);
    } catch (err) {
      errorText.set(err instanceof Error ? err.message : String(err));
    } finally {
      busy.set(false);
    }
  };

  const runDoctor = async () => {
    busy.set(true);
    errorText.set("");
    message.set("正在执行全链路共存体检...");
    try {
      const report = await getBridge().runDoctor();
      doctor.set(report);
      message.set(
        `体检完成：${report.summary.ok} 通过 · ${report.summary.warn} 警告 · ${report.summary.fail} 失败`,
      );
    } catch (err) {
      errorText.set(err instanceof Error ? err.message : String(err));
    } finally {
      busy.set(false);
    }
  };

  const handleProfileSwitch = async (profile: string) => {
    busy.set(true);
    errorText.set("");
    message.set(`正在切换 Profile -> ${profile}...`);
    try {
      const out = await getBridge().applyProfile(profile, Boolean(status()?.tun.running));
      message.set(out || `已切换至 ${profile}`);
      await refreshStatus();
    } catch (err) {
      errorText.set(err instanceof Error ? err.message : String(err));
      busy.set(false);
    }
  };

  const handleProxyToggle = async () => {
    const snap = status();
    if (!snap) return;
    const targetEnable = snap.proxy.paused || !snap.proxy.enabled;
    busy.set(true);
    errorText.set("");
    try {
      const out = await getBridge().toggleProxy(targetEnable);
      message.set(out || (targetEnable ? "系统代理已开启" : "系统代理已暂停"));
      await refreshStatus();
    } catch (err) {
      errorText.set(err instanceof Error ? err.message : String(err));
      busy.set(false);
    }
  };

  const handleCoreSwitch = async (mode: "auto" | "ipv6" | "ipv4") => {
    busy.set(true);
    errorText.set("");
    try {
      const out = await getBridge().switchCoreGroup(mode);
      message.set(out || `已切换核心出口 (${mode})`);
      await refreshStatus();
    } catch (err) {
      errorText.set(err instanceof Error ? err.message : String(err));
      busy.set(false);
    }
  };

  const handleTunToggle = async () => {
    const snap = status();
    if (!snap) return;
    const start = !snap.tun.running;
    busy.set(true);
    errorText.set("");
    message.set(start ? "正在请求管理员权限启动 TUN..." : "正在请求管理员权限停止 TUN...");
    try {
      const out = await getBridge().toggleTun(start);
      message.set(out || (start ? "TUN 已启动" : "TUN 已停止"));
      await refreshStatus();
    } catch (err) {
      errorText.set(err instanceof Error ? err.message : String(err));
      busy.set(false);
    }
  };

  // Initial load + periodic background refresh every 15s
  void refreshStatus();
  const timer = setInterval(() => {
    if (!busy()) {
      void refreshStatus();
    }
  }, 15000);
  cleanup(() => clearInterval(timer));

  // Sync macOS menu bar tray dynamically when running on desktop
  effect(() => {
    if (!desktopAvailable) return;
    const snap = status();
    const healthy = Boolean(snap && snap.tun.running && snap.core.healthy);
    const label = snap ? `${snap.profile.active}` : "loading";
    const dotColor = !snap ? "#a1a1aa" : healthy ? "#10b981" : "#f59e0b";

    Tray.set({
      tooltip: snap
        ? `SingBox Coexist · ${snap.profile.active} · TUN=${snap.tun.interface || "off"}`
        : "SingBox Coexist",
      title: [
        { text: "● ", color: dotColor },
        { text: label },
      ],
      onClick: () => {
        Window.get("main")?.focus();
      },
      menu: [
        {
          label: "打开控制台",
          onSelect: () => Window.get("main")?.focus(),
        },
        {
          label: "立即刷新状态",
          onSelect: () => void refreshStatus(),
        },
        {
          label: "运行共存体检 (Doctor)",
          onSelect: () => {
            Window.get("main")?.focus();
            void runDoctor();
          },
        },
        { type: "separator" },
        {
          label: "切换 Profile：自动 (auto)",
          onSelect: () => void handleProfileSwitch("auto"),
        },
        {
          label: snap?.proxy.paused ? "恢复系统代理" : "暂停系统代理",
          onSelect: () => void handleProxyToggle(),
        },
        { type: "separator" },
        {
          label: "退出 SingBox Coexist",
          onSelect: () => Application.quit(),
        },
      ],
    });
  });

  const overallHealthy = computed(() => {
    const s = status();
    return Boolean(s && s.tun.running && s.core.healthy && (s.proxy.ok || s.proxy.paused));
  });

  const availableProfiles = computed(() => status()?.profile.available ?? ["auto", "base"]);
  const doctorChecks = computed<CheckItemView[]>(() => doctor()?.checks ?? []);

  return (
    <View class="flex-1 bg-background pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]">
      {/* Header Bar */}
      <View class="flex-row items-center justify-between border-b border-border px-5 py-3.5">
        <View class="gap-0.5">
          <View class="flex-row items-center gap-2.5">
            <Text class="text-lg font-semibold text-foreground">SingBox Coexist</Text>
            <StatusBadge
              ok={overallHealthy()}
              warn={!status()}
              text={
                !status()
                  ? "连接中"
                  : overallHealthy()
                    ? `运行正常 · ${status()!.profile.active}`
                    : `需关注 · ${status()!.profile.active}`
              }
            />
          </View>
          <Text class="text-xs text-muted-foreground">
            {status()
              ? `网卡 ${status()!.network.default_interface || "无"} · 网关 ${status()!.network.gateway || "无"} · IPv6 ${status()!.network.ipv6_available ? "可用" : "无"} · 阻断域名 ${status()!.profile.blocked_domains}`
              : "正在通过 singbox-coexist 读取本机共存状态..."}
          </Text>
        </View>

        <View class="flex-row items-center gap-2">
          <ActionButton label="刷新" onPress={() => void refreshStatus()} disabled={busy()} />
          <ActionButton label="全链路体检" variant="primary" onPress={() => void runDoctor()} disabled={busy()} />
        </View>
      </View>

      {/* Main Content */}
      <Scroll class="flex-1 px-5 py-4">
        <View class="gap-4">
          {/* Error Banner */}
          <If when={errorText().length > 0}>
            <View class="rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-3">
              <Text class="text-xs font-medium text-rose-500">{errorText()}</Text>
            </View>
          </If>

          {/* Profile Switcher Bar */}
          <View class="rounded-xl border border-border bg-card p-4 gap-2.5">
            <View class="flex-row items-center justify-between">
              <Text class="text-sm font-semibold text-foreground">网络 Profile 与切换</Text>
              <Text class="text-xs text-muted-foreground">
                {status()
                  ? `生效=${status()!.profile.active} · 探测=${status()!.profile.detected} · 模式=${status()!.profile.geoip_cn_mode} · 状态=${status()!.profile.freshness}`
                  : "-"}
              </Text>
            </View>
            <View class="flex-row flex-wrap items-center gap-2">
              <Each of={availableProfiles()}>
                {(prof) => (
                  <ActionButton
                    label={prof() === status()?.profile.active ? `${prof()} ✓` : prof()}
                    variant={prof() === status()?.profile.active ? "primary" : "secondary"}
                    onPress={() => void handleProfileSwitch(prof())}
                    disabled={busy()}
                  />
                )}
              </Each>
            </View>
          </View>

          {/* 4-Stack Status Cards Grid (2x2) */}
          <View class="gap-3 md:flex-row">
            {/* Card 1: TUN */}
            <View class="flex-1 rounded-xl border border-border bg-card p-4 gap-2">
              <View class="flex-row items-center justify-between">
                <Text class="text-sm font-semibold text-foreground">sing-box TUN 前端</Text>
                <StatusBadge
                  ok={Boolean(status()?.tun.running)}
                  text={status()?.tun.running ? `${status()!.tun.interface}` : "已停止"}
                />
              </View>
              <MetricRow label="运行模式 / PID" value={() => (status()?.tun.running ? `${status()!.tun.mode} · ${status()!.tun.pid}` : "未运行")} />
              <MetricRow label="TUN 地址" value={() => status()?.tun.tun_ipv4 ?? "-"} />
              <MetricRow label="GeoIP / 阻断规则" value={() => (status() ? `${status()!.profile.geoip_cn_mode} · ${status()!.profile.blocked_domains} 域` : "-")} />
              <MetricRow label="后台 Watcher" value={() => (status()?.watcher.running ? `运行中 (PID ${status()!.watcher.pid})` : "未运行")} />
              <View class="flex-row gap-2 pt-2">
                <ActionButton
                  label={status()?.tun.running ? "停止 TUN" : "启动 TUN"}
                  variant={status()?.tun.running ? "danger" : "primary"}
                  onPress={() => void handleTunToggle()}
                  disabled={busy() || !status()}
                />
              </View>
            </View>

            {/* Card 2: 7890 Core */}
            <View class="flex-1 rounded-xl border border-border bg-card p-4 gap-2">
              <View class="flex-row items-center justify-between">
                <Text class="text-sm font-semibold text-foreground">7890 代理核心</Text>
                <StatusBadge
                  ok={Boolean(status()?.core.healthy)}
                  text={status()?.core.healthy ? "健康" : "异常"}
                />
              </View>
              <MetricRow label="版本 / PID" value={() => (status()?.core.healthy ? `${status()!.core.version} · ${status()!.core.pid}` : "未就绪")} />
              <MetricRow label="策略组" value={() => status()?.core.selector_group || "未配置"} />
              <MetricRow label="当前出口" value={() => status()?.core.current_outbound || "-"} />
              <MetricRow label="控制面 API" value={() => status()?.core.clash_api_url ?? "-"} />
              <View class="flex-row gap-2 pt-2">
                <ActionButton label="自动出口" onPress={() => void handleCoreSwitch("auto")} disabled={busy() || !status()?.core.selector_group} />
                <ActionButton label="IPv6 出口" onPress={() => void handleCoreSwitch("ipv6")} disabled={busy() || !status()?.core.selector_group} />
                <ActionButton label="IPv4 出口" onPress={() => void handleCoreSwitch("ipv4")} disabled={busy() || !status()?.core.selector_group} />
              </View>
            </View>
          </View>

          <View class="gap-3 md:flex-row">
            {/* Card 3: System Proxy Guard */}
            <View class="flex-1 rounded-xl border border-border bg-card p-4 gap-2">
              <View class="flex-row items-center justify-between">
                <Text class="text-sm font-semibold text-foreground">macOS 系统代理守卫</Text>
                <StatusBadge
                  ok={Boolean(status()?.proxy.ok)}
                  warn={Boolean(status()?.proxy.paused)}
                  text={
                    status()?.proxy.paused
                      ? "已暂停"
                      : status()?.proxy.ok
                        ? "已对齐"
                        : status()?.proxy.decision ?? "未知"
                  }
                />
              </View>
              <MetricRow label="当前网络服务" value={() => status()?.proxy.service || "-"} />
              <MetricRow label="HTTP / HTTPS" value={() => (status() ? `${status()!.proxy.http_ok ? "ON" : "OFF"} / ${status()!.proxy.https_ok ? "ON" : "OFF"}` : "-")} />
              <MetricRow
                label="企业绕过列表"
                value={() =>
                  status()
                    ? status()!.proxy.missing_bypass.length === 0
                      ? "完整"
                      : `缺失 ${status()!.proxy.missing_bypass.length} 项`
                    : "-"
                }
              />
              <MetricRow label="守卫决策" value={() => status()?.proxy.decision ?? "-"} />
              <View class="flex-row gap-2 pt-2">
                <ActionButton
                  label={status()?.proxy.paused || !status()?.proxy.enabled ? "开启 / 恢复代理" : "暂停系统代理"}
                  variant={status()?.proxy.paused || !status()?.proxy.enabled ? "primary" : "secondary"}
                  onPress={() => void handleProxyToggle()}
                  disabled={busy() || !status()}
                />
              </View>
            </View>

            {/* Card 4: VPN Coexistence */}
            <View class="flex-1 rounded-xl border border-border bg-card p-4 gap-2">
              <View class="flex-row items-center justify-between">
                <Text class="text-sm font-semibold text-foreground">VPN 与 DNS 共存</Text>
                <StatusBadge
                  ok={Boolean(status()?.network.atrust_online)}
                  warn={!status()?.network.atrust_online}
                  text={status()?.network.atrust_online ? `aTrust ${status()!.network.atrust_interface}` : "aTrust 离线"}
                />
              </View>
              <MetricRow
                label="深信服 aTrust"
                value={() => (status()?.network.atrust_online ? `在线 (${status()!.network.atrust_interface})` : "离线")}
              />
              <MetricRow
                label="Tailscale"
                value={() =>
                  status()?.network.tailscale_online
                    ? `${status()!.network.tailscale_interface} · exit=${status()!.network.tailscale_exit_state}`
                    : "离线"
                }
              />
              <MetricRow
                label="ZeroTier"
                value={() =>
                  status()?.network.zerotier_interfaces.length
                    ? status()!.network.zerotier_interfaces.join(", ")
                    : "未检测到"
                }
              />
              <MetricRow
                label="系统 DNS"
                value={() => status()?.network.system_dns.join(", ") || "无"}
              />
            </View>
          </View>

          {/* Doctor Results Panel */}
          <If when={doctor() !== null}>
            <View class="rounded-xl border border-border bg-card p-4 gap-2">
              <View class="flex-row items-center justify-between">
                <Text class="text-sm font-semibold text-foreground">全链路体检结果</Text>
                <Text class="text-xs text-muted-foreground">
                  {doctor()
                    ? `${doctor()!.summary.ok} 通过 · ${doctor()!.summary.warn} 警告 · ${doctor()!.summary.fail} 失败`
                    : ""}
                </Text>
              </View>
              <View class="gap-1.5">
                <Each of={doctorChecks()} key={(item) => item.id}>
                  {(item) => (
                    <View class="flex-row items-center justify-between rounded-lg bg-muted/40 px-3 py-2">
                      <View class="flex-1 gap-0.5 pr-3">
                        <Text class="text-xs font-medium text-foreground">
                          {`${item().group} · ${item().label}`}
                        </Text>
                        <Text class="text-xs text-muted-foreground">{item().detail}</Text>
                      </View>
                      <StatusBadge
                        ok={item().status === "ok" || item().status === "skip"}
                        warn={item().status === "warn"}
                        text={item().status.toUpperCase()}
                      />
                    </View>
                  )}
                </Each>
              </View>
            </View>
          </If>
        </View>
      </Scroll>

      {/* Footer Status Bar */}
      <View class="flex-row items-center justify-between border-t border-border px-5 py-2.5">
        <Text class="text-xs text-muted-foreground">{message()}</Text>
        <Text class="text-xs text-muted-foreground">
          {busy() ? "执行中..." : status()?.timestamp ? `更新于 ${status()!.timestamp.slice(11, 19)} UTC` : ""}
        </Text>
      </View>
    </View>
  );
}

mount(() => (
  <Window id="main" title="SingBox Coexist" defaultSize={{ width: 960, height: 700 }}>
    <Dashboard />
  </Window>
));
