import { computed, Scroll, Text, View } from "nsh";
import { ActionBtn, NativeToggle, Pill, StatusDot } from "../components/Primitives";
import type { CheckItemView, DoctorReportView, StatusSnapshotView } from "../types";

export interface CoexistenceViewProps {
  status: () => StatusSnapshotView | null;
  doctor: () => DoctorReportView | null;
  busy: () => boolean;
  onRunDoctor: () => void;
  onToggleProxy: (next: boolean) => void;
}

function InfoRow(props: { label: string; value: () => string }) {
  return (
    <View class="flex-row items-center justify-between py-1">
      <Text class="text-xs text-muted-foreground">{props.label}</Text>
      <Text class="text-xs font-mono text-foreground">{props.value()}</Text>
    </View>
  );
}

export function CoexistenceView(props: CoexistenceViewProps) {
  const checks = computed<CheckItemView[]>(() => props.doctor()?.checks ?? []);

  return (
    <Scroll class="flex-1 px-6 py-5">
      <View class="gap-5">
        {/* Top Action Bar */}
        <View class="rounded-2xl border border-border bg-card p-4 flex-row items-center justify-between">
          <View class="gap-1">
            <Text class="text-sm font-semibold text-foreground">四栈共存隔离与全链路体检</Text>
            <Text class="text-xs text-muted-foreground">
              {props.doctor()
                ? `最近体检：${props.doctor()!.summary.ok} 通过 · ${props.doctor()!.summary.warn} 警告 · ${props.doctor()!.summary.fail} 失败`
                : "验证 TUN、7890 核心、系统代理、aTrust 路由与三路 split-DNS、Tailscale、ZeroTier"}
            </Text>
          </View>
          <ActionBtn
            label={props.busy() ? "体检中..." : "运行全链路体检 (Doctor)"}
            icon="coexistence"
            variant="primary"
            disabled={props.busy()}
            onPress={() => props.onRunDoctor()}
          />
        </View>

        {/* VPN + DNS + Proxy Guard Matrix */}
        <View class="flex-row gap-4">
          <View class="flex-1 rounded-2xl border border-border bg-card p-4 gap-2">
            <View class="flex-row items-center justify-between pb-1">
              <View class="flex-row items-center gap-2">
                <StatusDot tone={props.status()?.network.atrust_online ? "ok" : "warn"} />
                <Text class="text-xs font-semibold text-foreground">深信服 aTrust & VPN 隔离</Text>
              </View>
              <Pill
                text={props.status()?.network.atrust_online ? props.status()!.network.atrust_interface : "aTrust 离线"}
                tone={props.status()?.network.atrust_online ? "ok" : "warn"}
              />
            </View>
            <InfoRow
              label="aTrust 状态"
              value={() => (props.status()?.network.atrust_online ? `在线 (${props.status()!.network.atrust_interface})` : "离线")}
            />
            <InfoRow
              label="Tailscale"
              value={() =>
                props.status()?.network.tailscale_online
                  ? `${props.status()!.network.tailscale_interface} · exit=${props.status()!.network.tailscale_exit_state}`
                  : "离线"
              }
            />
            <InfoRow
              label="ZeroTier"
              value={() => props.status()?.network.zerotier_interfaces.join(", ") || "无"}
            />
            <InfoRow
              label="系统 DNS 绕开"
              value={() => props.status()?.network.system_dns.join(", ") || "无"}
            />
          </View>

          <View class="flex-1 rounded-2xl border border-border bg-card p-4 gap-2">
            <View class="flex-row items-center justify-between pb-1">
              <View class="flex-row items-center gap-2">
                <StatusDot
                  tone={
                    props.status()?.proxy.paused
                      ? "warn"
                      : props.status()?.proxy.ok
                        ? "ok"
                        : "err"
                  }
                />
                <Text class="text-xs font-semibold text-foreground">macOS 系统代理守卫</Text>
              </View>
              <NativeToggle
                label="系统代理守卫"
                checked={Boolean(props.status()?.proxy.enabled && !props.status()?.proxy.paused)}
                disabled={props.busy() || !props.status()}
                onChange={(next) => props.onToggleProxy(next)}
              />
            </View>
            <InfoRow label="主网络服务" value={() => props.status()?.proxy.service || "-"} />
            <InfoRow
              label="HTTP / HTTPS"
              value={() =>
                props.status()
                  ? `${props.status()!.proxy.http_ok ? "ON" : "OFF"} / ${props.status()!.proxy.https_ok ? "ON" : "OFF"}`
                  : "-"
              }
            />
            <InfoRow
              label="企业 Bypass"
              value={() =>
                props.status()
                  ? props.status()!.proxy.missing_bypass.length === 0
                    ? "完整（含企业域与内网段）"
                    : `缺失 ${props.status()!.proxy.missing_bypass.length} 项`
                  : "-"
              }
            />
            <InfoRow label="守卫状态" value={() => props.status()?.proxy.decision ?? "-"} />
          </View>
        </View>

        {/* Doctor Check List */}
        <If
          when={checks().length > 0}
          else={
            <View class="rounded-2xl border border-dashed border-border bg-card/40 py-10 items-center gap-2">
              <Text class="text-xs text-muted-foreground">点击右上「运行全链路体检」以实时验证 24 项路由与 DNS 不变量</Text>
            </View>
          }
        >
          <View class="rounded-2xl border border-border bg-card">
            <Each of={checks()} key={(c) => c.id}>
              {(item) => (
                <View class="flex-row items-center justify-between border-b border-border/50 px-4 py-2.5 gap-3">
                  <View class="flex-row items-center gap-2.5 flex-1">
                    <StatusDot
                      tone={
                        item().status === "ok"
                          ? "ok"
                          : item().status === "warn"
                            ? "warn"
                            : item().status === "fail"
                              ? "err"
                              : "muted"
                      }
                    />
                    <View class="flex-1 gap-0.5">
                      <Text class="text-xs font-medium text-foreground">
                        {`${item().group} · ${item().label}`}
                      </Text>
                      <Text class="text-[11px] font-mono text-muted-foreground line-clamp-2">
                        {item().detail}
                      </Text>
                    </View>
                  </View>
                  <Pill
                    text={item().status.toUpperCase()}
                    tone={
                      item().status === "ok"
                        ? "ok"
                        : item().status === "warn"
                          ? "warn"
                          : item().status === "fail"
                            ? "err"
                            : "neutral"
                    }
                  />
                </View>
              )}
            </Each>
          </View>
        </If>
      </View>
    </Scroll>
  );
}
