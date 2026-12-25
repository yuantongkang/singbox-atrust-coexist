import { Scroll, Text, View } from "nsh";
import { ActionBtn, Pill } from "../components/Primitives";
import type { StatusSnapshotView } from "../types";

export interface SettingsViewProps {
  status: () => StatusSnapshotView | null;
  themePref: () => "system" | "light" | "dark";
  busy: () => boolean;
  onChangeTheme: (pref: "system" | "light" | "dark") => void;
  onSwitchCoreMode: (mode: "auto" | "ipv6" | "ipv4") => void;
  onReloadCore: () => void;
  onApplyProfile: (profile: string) => void;
}

function SettingRow(props: { title: string; subtitle: string; right: () => any }) {
  return (
    <View class="flex-row items-center justify-between border-b border-border/60 py-3.5 gap-4">
      <View class="flex-1 gap-0.5">
        <Text class="text-xs font-semibold text-foreground">{props.title}</Text>
        <Text class="text-[11px] text-muted-foreground">{props.subtitle}</Text>
      </View>
      <View class="flex-row items-center gap-2">{props.right()}</View>
    </View>
  );
}

export function SettingsView(props: SettingsViewProps) {
  return (
    <Scroll class="flex-1 px-6 py-5">
      <View class="gap-5">
        {/* Appearance */}
        <View class="rounded-2xl border border-border bg-card px-5 py-2">
          <SettingRow
            title="外观主题"
            subtitle="即时切换 macOS 窗口与组件的浅色 / 深色模式"
            right={() => (
              <View class="flex-row items-center gap-1.5">
                <ActionBtn
                  label="跟随系统"
                  icon="monitor"
                  variant={props.themePref() === "system" ? "primary" : "secondary"}
                  onPress={() => props.onChangeTheme("system")}
                />
                <ActionBtn
                  label="浅色"
                  icon="sun"
                  variant={props.themePref() === "light" ? "primary" : "secondary"}
                  onPress={() => props.onChangeTheme("light")}
                />
                <ActionBtn
                  label="深色"
                  icon="moon"
                  variant={props.themePref() === "dark" ? "primary" : "secondary"}
                  onPress={() => props.onChangeTheme("dark")}
                />
              </View>
            )}
          />

          <SettingRow
            title="7890 核心快速出口模式"
            subtitle={
              props.status()?.core.selector_group
                ? `策略组 ${props.status()!.core.selector_group}（当前：${props.status()!.core.current_outbound || "-"}）`
                : "未配置 core.selector_group"
            }
            right={() => (
              <View class="flex-row items-center gap-1.5">
                <ActionBtn
                  label="自动"
                  variant="secondary"
                  disabled={props.busy() || !props.status()?.core.selector_group}
                  onPress={() => props.onSwitchCoreMode("auto")}
                />
                <ActionBtn
                  label="IPv6 组"
                  variant="secondary"
                  disabled={props.busy() || !props.status()?.core.selector_group}
                  onPress={() => props.onSwitchCoreMode("ipv6")}
                />
                <ActionBtn
                  label="IPv4 组"
                  variant="secondary"
                  disabled={props.busy() || !props.status()?.core.selector_group}
                  onPress={() => props.onSwitchCoreMode("ipv4")}
                />
              </View>
            )}
          />

          <SettingRow
            title="热重载 7890 核心配置"
            subtitle="先执行 sing-box check 校验通过后再发送 SIGHUP 重载"
            right={() => (
              <ActionBtn
                label="校验并重载"
                variant="secondary"
                disabled={props.busy()}
                onPress={() => props.onReloadCore()}
              />
            )}
          />

          <SettingRow
            title="重新应用自动 Profile"
            subtitle="重新计算 config_hash；若配置未变则零断流刷新状态"
            right={() => (
              <ActionBtn
                label="立即同步 (auto)"
                variant="primary"
                disabled={props.busy()}
                onPress={() => props.onApplyProfile("auto")}
              />
            )}
          />
        </View>

        {/* Runtime Metadata */}
        <View class="rounded-2xl border border-border bg-card p-5 gap-2">
          <Text class="text-xs font-semibold text-foreground pb-1">运行环境信息</Text>
          <View class="flex-row items-center justify-between py-1">
            <Text class="text-xs text-muted-foreground">配置文件</Text>
            <Text class="text-xs font-mono text-foreground">{props.status()?.config_path || "-"}</Text>
          </View>
          <View class="flex-row items-center justify-between py-1">
            <Text class="text-xs text-muted-foreground">TUN 渲染产物</Text>
            <Text class="text-xs font-mono text-foreground">{props.status()?.tun.config_path || "-"}</Text>
          </View>
          <View class="flex-row items-center justify-between py-1">
            <Text class="text-xs text-muted-foreground">后台守护服务</Text>
            <Pill
              text={
                props.status()?.watcher.running
                  ? `${props.status()!.watcher.label} (PID ${props.status()!.watcher.pid})`
                  : "未运行"
              }
              tone={props.status()?.watcher.running ? "ok" : "warn"}
            />
          </View>
        </View>
      </View>
    </Scroll>
  );
}
