import { Scroll, Text, View } from "nsh";
import { ActionBtn, NativeToggle, Pill, StatusDot, TrafficSparkline } from "../components/Primitives";
import { formatBytes, formatRate } from "../format";
import type { NavTab, StatusSnapshotView, TrafficSample } from "../types";

export interface OverviewViewProps {
  status: () => StatusSnapshotView | null;
  traffic: () => TrafficSample[];
  latestRate: () => TrafficSample;
  totals: () => { up: number; down: number; count: number };
  memoryBytes: () => number;
  busy: () => boolean;
  onToggleTun: (next: boolean) => void;
  onToggleProxy: (next: boolean) => void;
  onApplyProfile: (profile: string) => void;
  onNavigate: (tab: NavTab) => void;
  onRunDoctor: () => void;
}

function StackNode(props: {
  title: string;
  iface: () => string;
  detail: () => string;
  tone: () => "ok" | "warn" | "err" | "muted";
  onPress?: () => void;
}) {
  return (
    <View
      role={props.onPress ? "button" : undefined}
      onPress={props.onPress}
      class="flex-1 rounded-xl border border-border bg-card px-3.5 py-3 gap-1 hover:bg-muted/30"
    >
      <View class="flex-row items-center justify-between">
        <View class="flex-row items-center gap-1.5">
          <StatusDot tone={props.tone()} />
          <Text class="text-xs font-semibold text-foreground">{props.title}</Text>
        </View>
        <Text class="text-[11px] font-mono text-muted-foreground">{props.iface()}</Text>
      </View>
      <Text class="text-[11px] text-muted-foreground truncate">
        {props.detail()}
      </Text>
    </View>
  );
}

export function OverviewView(props: OverviewViewProps) {
  const profiles = () => props.status()?.profile.available ?? ["auto", "base"];

  return (
    <Scroll class="flex-1 px-6 py-5">
      <View class="gap-5">
        {/* Hero Control Strip: Mode + Two Primary Switches */}
        <View class="rounded-2xl border border-border bg-card p-4 gap-4">
          <View class="flex-row items-center justify-between">
            <View class="gap-1">
              <View class="flex-row items-center gap-2">
                <Text class="text-base font-semibold text-foreground">
                  {props.status() ? `当前场景 · ${props.status()!.profile.active}` : "正在读取网络状态..."}
                </Text>
                <If when={props.status() !== null}>
                  <Pill
                    text={
                      props.status()!.profile.geoip_cn_mode === "route"
                        ? `办公室绕行 (${props.status()!.profile.blocked_domains} 域)`
                        : props.status()!.profile.geoip_cn_mode === "exclude"
                          ? "家庭快路径 (exclude)"
                          : "直通模式"
                    }
                    tone={props.status()!.profile.geoip_cn_mode === "route" ? "info" : "ok"}
                  />
                </If>
              </View>
              <Text class="text-xs text-muted-foreground">
                {props.status()
                  ? `出口 ${props.status()!.core.current_outbound || "未配置"} · 网卡 ${props.status()!.network.default_interface || "无"} (${props.status()!.network.gateway || "无网关"}) · IPv6 ${props.status()!.network.ipv6_available ? "可用" : "无"}`
                  : "连接本机 singbox-coexist 控制面..."}
              </Text>
            </View>

            <View class="flex-row items-center gap-5">
              {/* TUN Switch */}
              <View class="flex-row items-center gap-2.5">
                <View class="items-end">
                  <Text class="text-xs font-medium text-foreground">TUN 透明接管</Text>
                  <Text class="text-[11px] text-muted-foreground">
                    {props.status()?.tun.running ? props.status()!.tun.interface : "已关闭"}
                  </Text>
                </View>
                <NativeToggle
                  label="TUN 透明接管"
                  checked={Boolean(props.status()?.tun.running)}
                  disabled={props.busy() || !props.status()}
                  onChange={(next) => props.onToggleTun(next)}
                />
              </View>

              <View class="h-7 w-px bg-border" />

              {/* System Proxy Switch */}
              <View class="flex-row items-center gap-2.5">
                <View class="items-end">
                  <Text class="text-xs font-medium text-foreground">系统代理</Text>
                  <Text class="text-[11px] text-muted-foreground">
                    {props.status()?.proxy.paused
                      ? "已暂停"
                      : props.status()?.proxy.ok
                        ? props.status()!.proxy.service
                        : "未启用"}
                  </Text>
                </View>
                <NativeToggle
                  label="macOS 系统代理"
                  checked={Boolean(props.status()?.proxy.enabled && !props.status()?.proxy.paused)}
                  disabled={props.busy() || !props.status()}
                  onChange={(next) => props.onToggleProxy(next)}
                />
              </View>
            </View>
          </View>

          {/* Profile Quick Switch Row */}
          <View class="flex-row items-center justify-between border-t border-border/70 pt-3">
            <View class="flex-row items-center gap-1.5">
              <Text class="text-[11px] text-muted-foreground pr-1">场景切换</Text>
              <Each of={profiles()}>
                {(prof) => (
                  <View
                    role="button"
                    onPress={() => {
                      if (!props.busy()) props.onApplyProfile(prof());
                    }}
                    class={`rounded-lg px-2.5 py-1 ${
                      prof() === props.status()?.profile.active
                        ? "bg-primary text-primary-foreground"
                        : "bg-muted/70 hover:bg-muted"
                    }`}
                  >
                    <Text
                      class={`text-[11px] font-medium ${
                        prof() === props.status()?.profile.active ? "text-primary-foreground" : "text-foreground"
                      }`}
                    >
                      {prof()}
                    </Text>
                  </View>
                )}
              </Each>
            </View>

            <View class="flex-row items-center gap-2">
              <ActionBtn label="选择节点" icon="proxies" variant="ghost" onPress={() => props.onNavigate("proxies")} />
              <ActionBtn label="全链路体检" icon="coexistence" variant="secondary" onPress={() => props.onRunDoctor()} disabled={props.busy()} />
            </View>
          </View>
        </View>

        {/* Live Throughput Chart Card */}
        <View class="rounded-2xl border border-border bg-card p-4 gap-3">
          <View class="flex-row items-center justify-between">
            <View class="flex-row items-center gap-6">
              <View class="gap-0.5">
                <View class="flex-row items-center gap-1.5">
                  <View class="h-2 w-2 rounded-full bg-sky-500" />
                  <Text class="text-[11px] text-muted-foreground">实时下载</Text>
                </View>
                <Text class="text-lg font-semibold font-mono text-foreground">{formatRate(props.latestRate().down)}</Text>
              </View>
              <View class="gap-0.5">
                <View class="flex-row items-center gap-1.5">
                  <View class="h-2 w-2 rounded-full bg-emerald-500" />
                  <Text class="text-[11px] text-muted-foreground">实时上传</Text>
                </View>
                <Text class="text-lg font-semibold font-mono text-foreground">{formatRate(props.latestRate().up)}</Text>
              </View>
            </View>

            <View class="flex-row items-center gap-5">
              <View class="items-end gap-0.5">
                <Text class="text-[11px] text-muted-foreground">累计流量</Text>
                <Text class="text-xs font-mono text-foreground">
                  {`↓ ${formatBytes(props.totals().down)}  ↑ ${formatBytes(props.totals().up)}`}
                </Text>
              </View>
              <View class="items-end gap-0.5">
                <Text class="text-[11px] text-muted-foreground">连接 / 内存</Text>
                <Text class="text-xs font-mono text-foreground">
                  {`${props.totals().count} 条 · ${formatBytes(props.memoryBytes())}`}
                </Text>
              </View>
            </View>
          </View>

          <View class="rounded-xl bg-muted/30 px-2 py-1">
            <TrafficSparkline samples={props.traffic} height={128} showGrid />
          </View>
        </View>

        {/* 4-Stack Network Topology Strip */}
        <View class="gap-2.5">
          <View class="flex-row items-center justify-between">
            <Text class="text-xs font-semibold text-muted-foreground">四栈网络拓扑与共存状态</Text>
            <ActionBtn label="查看详细共存诊断 →" variant="ghost" onPress={() => props.onNavigate("coexistence")} />
          </View>

          <View class="flex-row gap-2.5">
            <StackNode
              title="sing-box TUN"
              iface={() => props.status()?.tun.interface || "未启动"}
              detail={() =>
                props.status()?.tun.running
                  ? `${props.status()!.tun.mode} · PID ${props.status()!.tun.pid} · ${props.status()!.profile.freshness}`
                  : "点击右上开关启动"
              }
              tone={() => (props.status()?.tun.running ? "ok" : "err")}
              onPress={() => props.onNavigate("coexistence")}
            />
            <StackNode
              title="7890 核心"
              iface={() => (props.status()?.core.healthy ? `PID ${props.status()!.core.pid}` : "离线")}
              detail={() =>
                props.status()?.core.healthy
                  ? `${props.status()!.core.version} · ${props.status()!.core.current_outbound || "运行中"}`
                  : "Clash API 不可达"
              }
              tone={() => (props.status()?.core.healthy ? "ok" : "err")}
              onPress={() => props.onNavigate("proxies")}
            />
            <StackNode
              title="深信服 aTrust"
              iface={() => props.status()?.network.atrust_interface || "离线"}
              detail={() =>
                props.status()?.network.atrust_online
                  ? "路由与 PF split-DNS 已隔离保护"
                  : "当前未连接企业 VPN"
              }
              tone={() => (props.status()?.network.atrust_online ? "ok" : "warn")}
              onPress={() => props.onNavigate("coexistence")}
            />
          </View>

          <View class="flex-row gap-2.5">
            <StackNode
              title="Tailscale"
              iface={() => props.status()?.network.tailscale_interface || "离线"}
              detail={() =>
                props.status()?.network.tailscale_online
                  ? `exit=${props.status()!.network.tailscale_exit_state} · MagicDNS 保留`
                  : "未检测到 tailnet"
              }
              tone={() =>
                !props.status()?.network.tailscale_online
                  ? "muted"
                  : props.status()!.network.tailscale_exit_state === "inactive"
                    ? "ok"
                    : "err"
              }
              onPress={() => props.onNavigate("coexistence")}
            />
            <StackNode
              title="ZeroTier"
              iface={() => props.status()?.network.zerotier_interfaces.join(", ") || "无"}
              detail={() =>
                props.status()?.network.zerotier_interfaces.length
                  ? `${props.status()!.network.zerotier_interfaces.length} 个虚拟网卡已隔离`
                  : "未检测到 feth 接口"
              }
              tone={() => (props.status()?.network.zerotier_interfaces.length ? "ok" : "muted")}
              onPress={() => props.onNavigate("coexistence")}
            />
            <StackNode
              title="统一守护 Watcher"
              iface={() => (props.status()?.watcher.running ? `PID ${props.status()!.watcher.pid}` : "未运行")}
              detail={() =>
                props.status()?.watcher.running
                  ? `${props.status()!.watcher.label} · 差量零断流`
                  : "未安装 LaunchDaemon"
              }
              tone={() => (props.status()?.watcher.running ? "ok" : "warn")}
              onPress={() => props.onNavigate("logs")}
            />
          </View>
        </View>
      </View>
    </Scroll>
  );
}
