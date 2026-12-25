import { cleanup, computed, effect, Image, keymap, mount, setColorScheme, signal, Text, View } from "nsh";
import { Application, isAvailable as desktopAvailable, Menu, Tray, Window } from "nsh/desktop";
import {
  applyProfile,
  buildClashWsUrl,
  closeAllClashConnections,
  closeClashConnection,
  fetchBlockedDomains,
  fetchClashConnections,
  fetchClashProxies,
  fetchClashRules,
  fetchCliLogs,
  getCoreApiInfo,
  getStatus,
  reloadCore,
  runDoctor,
  selectClashProxy,
  switchCoreMode,
  testGroupDelay,
  testProxyDelay,
  toggleProxy,
  toggleTun,
} from "./bridge";
import { APP_ICON, Icon, TRAY_ICON } from "./components/Icon";
import { Pill, StatusDot, TrafficSparkline } from "./components/Primitives";
import { classifyLogLevel, formatBytes, formatRate, formatRateCompact, stripAnsi } from "./format";
import type {
  BlockedInfo,
  ClashConnectionsSnapshot,
  ClashProxyItem,
  ClashRuleItem,
  CoreApiInfo,
  DoctorReportView,
  LogEntry,
  NavTab,
  StatusSnapshotView,
  TrafficSample,
} from "./types";
import { CoexistenceView } from "./views/CoexistenceView";
import { ConnectionsView } from "./views/ConnectionsView";
import { LogsView } from "./views/LogsView";
import { OverviewView } from "./views/OverviewView";
import { ProxiesView } from "./views/ProxiesView";
import { RulesView } from "./views/RulesView";
import { SettingsView } from "./views/SettingsView";

const MAX_TRAFFIC_POINTS = 60;

interface NavDef {
  id: NavTab;
  label: string;
  shortcut: string;
}

const NAV_ITEMS: NavDef[] = [
  { id: "overview", label: "总览", shortcut: "⌘1" },
  { id: "proxies", label: "代理节点", shortcut: "⌘2" },
  { id: "connections", label: "实时连接", shortcut: "⌘3" },
  { id: "rules", label: "规则与阻断", shortcut: "⌘4" },
  { id: "coexistence", label: "四栈共存", shortcut: "⌘5" },
  { id: "logs", label: "运行日志", shortcut: "⌘6" },
  { id: "settings", label: "偏好设置", shortcut: "⌘7" },
];

export function AppShell() {
  const activeTab = signal<NavTab>("overview");
  const status = signal<StatusSnapshotView | null>(null);
  const apiInfo = signal<CoreApiInfo | null>(null);
  const doctor = signal<DoctorReportView | null>(null);
  const proxies = signal<Record<string, ClashProxyItem>>({});
  const connections = signal<ClashConnectionsSnapshot>({ downloadTotal: 0, uploadTotal: 0, connections: [] });
  const connectionsPaused = signal(false);
  const rules = signal<ClashRuleItem[]>([]);
  const blocked = signal<BlockedInfo | null>(null);

  const traffic = signal<TrafficSample[]>(
    Array.from({ length: 24 }, () => ({ up: 0, down: 0 })),
  );
  const latestRate = signal<TrafficSample>({ up: 0, down: 0 });
  const memoryBytes = signal(0);

  const logSource = signal<"core" | "tun" | "watch">("core");
  const logEntries = signal<LogEntry[]>([]);
  const logFilePath = signal("");
  let nextLogId = 1;

  const busy = signal(false);
  const proxiesLoading = signal(false);
  const testingGroup = signal(false);
  const toast = signal("已连接控制面");
  const errorText = signal("");
  const themePref = signal<"system" | "light" | "dark">("system");

  const setNotice = (msg: string) => {
    errorText.set("");
    toast.set(msg);
  };

  const setErr = (err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    errorText.set(msg);
  };

  const refreshStatus = async () => {
    try {
      const snap = await getStatus();
      status.set(snap);
      errorText.set("");
    } catch (err) {
      setErr(err);
    }
  };

  const refreshProxies = async () => {
    proxiesLoading.set(true);
    try {
      const res = await fetchClashProxies();
      proxies.set(res.proxies ?? {});
    } catch (err) {
      setErr(err);
    } finally {
      proxiesLoading.set(false);
    }
  };

  const refreshConnections = async () => {
    if (connectionsPaused()) return;
    try {
      const snap = await fetchClashConnections();
      connections.set(snap);
    } catch {
      // ignore transient poll failures
    }
  };

  const refreshRulesAndBlocked = async () => {
    try {
      const [r, b] = await Promise.all([
        fetchClashRules().catch(() => [] as ClashRuleItem[]),
        fetchBlockedDomains().catch(() => null),
      ]);
      rules.set(r);
      blocked.set(b);
    } catch (err) {
      setErr(err);
    }
  };

  const refreshLogs = async (src: "core" | "tun" | "watch" = logSource()) => {
    try {
      const res = await fetchCliLogs(src, 140);
      logFilePath.set(res.path);
      const parsed: LogEntry[] = res.lines.map((raw) => {
        const clean = stripAnsi(raw);
        return {
          id: nextLogId++,
          level: classifyLogLevel(clean),
          text: clean,
          time: "",
        };
      });
      logEntries.set(parsed);
    } catch (err) {
      setErr(err);
    }
  };

  const handleRunDoctor = async () => {
    busy.set(true);
    setNotice("正在运行全链路共存体检...");
    try {
      const report = await runDoctor();
      doctor.set(report);
      activeTab.set("coexistence");
      setNotice(`体检完成：${report.summary.ok} 通过 · ${report.summary.warn} 警告 · ${report.summary.fail} 失败`);
    } catch (err) {
      setErr(err);
    } finally {
      busy.set(false);
    }
  };

  const handleToggleTun = async (next: boolean) => {
    busy.set(true);
    setNotice(next ? "正在请求管理员权限启动 TUN..." : "正在请求管理员权限停止 TUN...");
    try {
      const out = await toggleTun(next);
      setNotice(out || (next ? "TUN 已启动" : "TUN 已停止"));
      await refreshStatus();
    } catch (err) {
      setErr(err);
    } finally {
      busy.set(false);
    }
  };

  const handleToggleProxy = async (next: boolean) => {
    busy.set(true);
    try {
      const out = await toggleProxy(next);
      setNotice(out || (next ? "系统代理已开启" : "系统代理已暂停"));
      await refreshStatus();
    } catch (err) {
      setErr(err);
    } finally {
      busy.set(false);
    }
  };

  const handleApplyProfile = async (profile: string) => {
    busy.set(true);
    setNotice(`正在应用 Profile -> ${profile}...`);
    try {
      const out = await applyProfile(profile, Boolean(status()?.tun.running));
      setNotice(out || `已切换至 ${profile}`);
      await refreshStatus();
      await refreshRulesAndBlocked();
    } catch (err) {
      setErr(err);
    } finally {
      busy.set(false);
    }
  };

  const handleSelectProxy = async (group: string, node: string) => {
    try {
      await selectClashProxy(group, node);
      setNotice(`已切换 ${group} → ${node}`);
      await Promise.all([refreshProxies(), refreshStatus()]);
    } catch (err) {
      setErr(err);
    }
  };

  const handleTestGroup = async (group: string) => {
    testingGroup.set(true);
    setNotice(`正在测速 ${group}...`);
    try {
      const results = await testGroupDelay(group);
      const count = Object.keys(results).length;
      await refreshProxies();
      setNotice(`${group} 测速完成（${count} 个节点响应）`);
    } catch (err) {
      setErr(err);
    } finally {
      testingGroup.set(false);
    }
  };

  const handleTestNode = async (node: string) => {
    try {
      const ms = await testProxyDelay(node);
      await refreshProxies();
      setNotice(ms > 0 ? `${node}: ${ms} ms` : `${node}: 超时`);
    } catch (err) {
      setErr(err);
    }
  };

  const handleCloseConn = async (id: string) => {
    try {
      await closeClashConnection(id);
      await refreshConnections();
    } catch (err) {
      setErr(err);
    }
  };

  const handleCloseAllConns = async () => {
    try {
      await closeAllClashConnections();
      setNotice("已断开所有活跃连接");
      await refreshConnections();
    } catch (err) {
      setErr(err);
    }
  };

  const handleSwitchCoreMode = async (mode: "auto" | "ipv6" | "ipv4") => {
    busy.set(true);
    try {
      const out = await switchCoreMode(mode);
      setNotice(out || `已切换核心出口 (${mode})`);
      await Promise.all([refreshStatus(), refreshProxies()]);
    } catch (err) {
      setErr(err);
    } finally {
      busy.set(false);
    }
  };

  const handleReloadCore = async () => {
    busy.set(true);
    try {
      const out = await reloadCore();
      setNotice(out || "核心配置已重载");
      await Promise.all([refreshStatus(), refreshProxies(), refreshRulesAndBlocked()]);
    } catch (err) {
      setErr(err);
    } finally {
      busy.set(false);
    }
  };

  const handleChangeTheme = (pref: "system" | "light" | "dark") => {
    themePref.set(pref);
    try {
      setColorScheme(pref);
    } catch {
      // ignore on platforms without color scheme override
    }
  };

  const handleChangeLogSource = (src: "core" | "tun" | "watch") => {
    logSource.set(src);
    void refreshLogs(src);
  };

  // Bootstrap all initial data + live Clash WebSockets (/traffic, /memory, /logs)
  let trafficWs: WebSocket | null = null;
  let memoryWs: WebSocket | null = null;
  let logsWs: WebSocket | null = null;

  const connectLiveStreams = (info: CoreApiInfo) => {
    if (typeof WebSocket !== "function" || !info.healthy) return;

    try {
      trafficWs = new WebSocket(buildClashWsUrl(info, "/traffic"));
      trafficWs.addEventListener("message", (event) => {
        try {
          const raw = (event as { data?: unknown }).data;
          const data = JSON.parse(String(raw ?? "{}")) as { up?: number; down?: number };
          const sample: TrafficSample = { up: data.up ?? 0, down: data.down ?? 0 };
          latestRate.set(sample);
          traffic.update((prev) => [...prev.slice(-(MAX_TRAFFIC_POINTS - 1)), sample]);
        } catch {
          // ignore malformed frame
        }
      });
    } catch {
      // ignore if WS unavailable
    }

    try {
      memoryWs = new WebSocket(buildClashWsUrl(info, "/memory"));
      memoryWs.addEventListener("message", (event) => {
        try {
          const raw = (event as { data?: unknown }).data;
          const data = JSON.parse(String(raw ?? "{}")) as { inuse?: number };
          if (typeof data.inuse === "number") memoryBytes.set(data.inuse);
        } catch {
          // ignore
        }
      });
    } catch {
      // ignore
    }

    try {
      logsWs = new WebSocket(buildClashWsUrl(info, "/logs?level=info"));
      logsWs.addEventListener("message", (event) => {
        if (logSource() !== "core") return;
        try {
          const raw = (event as { data?: unknown }).data;
          const data = JSON.parse(String(raw ?? "{}")) as { type?: string; payload?: string };
          const text = stripAnsi(data.payload ?? "");
          if (!text) return;
          const level =
            data.type === "error"
              ? "error"
              : data.type === "warning"
                ? "warn"
                : data.type === "debug"
                  ? "debug"
                  : "info";
          logEntries.update((prev) => [
            ...prev.slice(-199),
            { id: nextLogId++, level, text, time: "" },
          ]);
        } catch {
          // ignore
        }
      });
    } catch {
      // ignore
    }
  };

  void (async () => {
    await refreshStatus();
    try {
      const info = await getCoreApiInfo();
      apiInfo.set(info);
      connectLiveStreams(info);
      await Promise.all([refreshProxies(), refreshConnections(), refreshRulesAndBlocked()]);
    } catch {
      // core offline or test stub without core api
    }
  })();

  const statusTimer = setInterval(() => {
    void refreshStatus();
  }, 10000);
  const connTimer = setInterval(() => {
    if (activeTab() === "connections" || activeTab() === "overview") {
      void refreshConnections();
    }
  }, 2500);

  cleanup(() => {
    clearInterval(statusTimer);
    clearInterval(connTimer);
    try {
      trafficWs?.close();
      memoryWs?.close();
      logsWs?.close();
    } catch {
      // ignore
    }
  });

  // Keyboard shortcuts (⌘1..⌘7, ⌘R)
  const unbindKeys = keymap.bind({
    "mod+1": () => activeTab.set("overview"),
    "mod+2": () => {
      activeTab.set("proxies");
      void refreshProxies();
    },
    "mod+3": () => {
      activeTab.set("connections");
      void refreshConnections();
    },
    "mod+4": () => {
      activeTab.set("rules");
      void refreshRulesAndBlocked();
    },
    "mod+5": () => activeTab.set("coexistence"),
    "mod+6": () => {
      activeTab.set("logs");
      void refreshLogs();
    },
    "mod+7": () => activeTab.set("settings"),
    "mod+r": () => {
      void refreshStatus();
      void refreshProxies();
      void refreshConnections();
    },
  });
  cleanup(() => unbindKeys());

  // Native macOS Application Menu + Menu Bar Tray
  effect(() => {
    if (!desktopAvailable) return;
    Menu.setApplicationMenu([
      {
        label: "SingBox Coexist",
        submenu: [
          { label: "偏好设置…", shortcut: "mod+,", onSelect: () => activeTab.set("settings") },
          { type: "separator" },
          { label: "退出 SingBox Coexist", role: "quit", shortcut: "mod+q" },
        ],
      },
      {
        label: "视图",
        submenu: [
          { label: "总览", shortcut: "mod+1", onSelect: () => activeTab.set("overview") },
          { label: "代理节点", shortcut: "mod+2", onSelect: () => activeTab.set("proxies") },
          { label: "实时连接", shortcut: "mod+3", onSelect: () => activeTab.set("connections") },
          { label: "规则与阻断", shortcut: "mod+4", onSelect: () => activeTab.set("rules") },
          { label: "四栈共存", shortcut: "mod+5", onSelect: () => activeTab.set("coexistence") },
          { label: "运行日志", shortcut: "mod+6", onSelect: () => activeTab.set("logs") },
          { type: "separator" },
          { label: "刷新", shortcut: "mod+r", onSelect: () => void refreshStatus() },
        ],
      },
      {
        label: "窗口",
        submenu: [
          { role: "minimize" },
          { role: "close" },
        ],
      },
    ]);
  });

  effect(() => {
    if (!desktopAvailable) return;
    const snap = status();
    const rate = latestRate();
    const healthy = Boolean(snap && snap.tun.running && snap.core.healthy);
    const dotColor = !snap ? "#a1a1aa" : healthy ? "#10b981" : "#f59e0b";
    const rateStr = rate.down >= 1024 ? ` ↓${formatRateCompact(rate.down)}` : "";
    const titleLabel = snap ? `${snap.profile.active}${rateStr}` : "Coexist";

    Tray.set({
      icon: TRAY_ICON,
      tooltip: snap
        ? `SingBox Coexist · ${snap.profile.active} · ${snap.core.current_outbound || "core"}`
        : "SingBox Coexist",
      title: [
        { text: "● ", color: dotColor },
        { text: titleLabel },
      ],
      onClick: () => Window.get("main")?.focus(),
      menu: [
        {
          label: snap
            ? `${snap.profile.active} · ${snap.core.current_outbound || "核心在线"}`
            : "正在连接...",
          disabled: true,
        },
        { type: "separator" },
        { label: "打开主窗口", onSelect: () => Window.get("main")?.focus() },
        {
          label: "选择代理节点…",
          onSelect: () => {
            activeTab.set("proxies");
            Window.get("main")?.focus();
          },
        },
        {
          label: "运行全链路体检",
          onSelect: () => {
            Window.get("main")?.focus();
            void handleRunDoctor();
          },
        },
        { type: "separator" },
        {
          label: snap?.proxy.paused ? "恢复系统代理" : "暂停系统代理",
          onSelect: () => void handleToggleProxy(Boolean(snap?.proxy.paused || !snap?.proxy.enabled)),
        },
        {
          label: "自动同步 Profile",
          onSelect: () => void handleApplyProfile("auto"),
        },
        { type: "separator" },
        { label: "退出", onSelect: () => Application.quit() },
      ],
    });
  });

  const totals = computed(() => ({
    up: connections().uploadTotal,
    down: connections().downloadTotal,
    count: connections().connections.length,
  }));

  const navBadge = (id: NavTab): string => {
    if (id === "connections") return String(connections().connections.length);
    if (id === "rules") return String(rules().length);
    if (id === "proxies") {
      const count = Object.keys(proxies()).length;
      return count > 0 ? String(count) : "";
    }
    if (id === "coexistence") {
      const s = status();
      if (!s) return "";
      return s.network.atrust_online ? "aTrust" : "";
    }
    return "";
  };

  const tabTitle = computed(() => NAV_ITEMS.find((i) => i.id === activeTab())?.label ?? "总览");

  return (
    <View class="flex-1 flex-row bg-background">
      {/* Left Sidebar (macOS native split-view style) */}
      <View class="w-[216px] border-r border-border bg-muted/25 justify-between">
        <View>
          {/* Draggable traffic-light safe header */}
          <View desktop={{ windowDrag: true }} class="h-[42px] px-4 justify-center" />

          {/* Brand & Active Profile Summary */}
          <View class="px-3 pb-3.5 flex-row items-center gap-2">
            <Image src={APP_ICON} style={{ width: 34, height: 34 }} />
            <View class="flex-1 gap-0.5">
              <View class="flex-row items-center justify-between">
                <Text class="text-[13px] font-semibold text-foreground">SingBox Coexist</Text>
                <StatusDot
                  tone={
                    !status()
                      ? "muted"
                      : status()!.tun.running && status()!.core.healthy
                        ? "ok"
                        : "warn"
                  }
                />
              </View>
              <Text class="text-[11px] text-muted-foreground truncate">
                {status()
                  ? `${status()!.profile.active} · ${status()!.tun.interface || "TUN off"} · ${status()!.network.default_interface || "-"}`
                  : "连接本机控制面..."}
              </Text>
            </View>
          </View>

          {/* Navigation List */}
          <View class="px-2.5 gap-0.5">
            <Each of={NAV_ITEMS} key={(n) => n.id}>
              {(item) => {
                const isSelected = () => activeTab() === item().id;
                const badge = () => navBadge(item().id);
                return (
                  <View
                    role="tab"
                    onPress={() => {
                      const next = item().id;
                      activeTab.set(next);
                      if (next === "proxies") void refreshProxies();
                      if (next === "connections") void refreshConnections();
                      if (next === "rules") void refreshRulesAndBlocked();
                      if (next === "logs") void refreshLogs();
                    }}
                    class={`flex-row items-center justify-between rounded-lg px-2.5 py-2 ${
                      isSelected() ? "bg-primary/12" : "hover:bg-muted/60"
                    }`}
                  >
                    <View class="flex-row items-center gap-2.5">
                      <Icon name={item().id} size={15} tone={isSelected() ? "primary" : "muted"} />
                      <Text
                        class={`text-xs font-medium ${
                          isSelected() ? "text-primary font-semibold" : "text-foreground"
                        }`}
                      >
                        {item().label}
                      </Text>
                    </View>
                    <If when={badge().length > 0}>
                      <Text class="text-[10px] font-mono text-muted-foreground">{badge()}</Text>
                    </If>
                  </View>
                );
              }}
            </Each>
          </View>
        </View>

        {/* Bottom Live Traffic Pod (Clash Verge Rev inspired) */}
        <View class="m-3 rounded-xl border border-border/80 bg-card/85 p-3 gap-2">
          <TrafficSparkline samples={traffic} height={42} />
          <View class="gap-1">
            <View class="flex-row items-center justify-between">
              <Text class="text-[11px] text-sky-600 dark:text-sky-400 font-mono">
                {`↓ ${formatRate(latestRate().down)}`}
              </Text>
              <Text class="text-[11px] text-emerald-600 dark:text-emerald-400 font-mono">
                {`↑ ${formatRate(latestRate().up)}`}
              </Text>
            </View>
            <View class="flex-row items-center justify-between border-t border-border/60 pt-1">
              <Text class="text-[10px] font-mono text-muted-foreground">
                {`RAM ${formatBytes(memoryBytes())}`}
              </Text>
              <Text class="text-[10px] font-mono text-muted-foreground">
                {`${totals().count} 连接`}
              </Text>
            </View>
          </View>
        </View>
      </View>

      {/* Main Content Area */}
      <View class="flex-1">
        {/* Unified Draggable Title Bar */}
        <View desktop={{ windowDrag: true }} class="h-[42px] flex-row items-center justify-between border-b border-border px-5">
          <View class="flex-row items-center gap-2.5">
            <Text class="text-sm font-semibold text-foreground">{tabTitle()}</Text>
            <If when={status() !== null}>
              <Pill
                text={status()!.core.current_outbound || status()!.profile.active}
                tone="neutral"
              />
            </If>
          </View>

          <View class="flex-row items-center gap-2">
            <If when={errorText().length > 0}>
              <Pill text={errorText()} tone="err" />
            </If>
            <If when={errorText().length === 0 && toast().length > 0}>
              <Text class="text-[11px] text-muted-foreground truncate">
                {toast()}
              </Text>
            </If>
          </View>
        </View>

        {/* Active View Workspace */}
        <If when={activeTab() === "overview"}>
          <OverviewView
            status={status}
            traffic={traffic}
            latestRate={latestRate}
            totals={totals}
            memoryBytes={memoryBytes}
            busy={busy}
            onToggleTun={(next) => void handleToggleTun(next)}
            onToggleProxy={(next) => void handleToggleProxy(next)}
            onApplyProfile={(p) => void handleApplyProfile(p)}
            onNavigate={(tab) => {
              activeTab.set(tab);
              if (tab === "proxies") void refreshProxies();
              if (tab === "connections") void refreshConnections();
              if (tab === "rules") void refreshRulesAndBlocked();
              if (tab === "logs") void refreshLogs();
            }}
            onRunDoctor={() => void handleRunDoctor()}
          />
        </If>

        <If when={activeTab() === "proxies"}>
          <ProxiesView
            proxies={proxies}
            defaultGroup={() => apiInfo()?.selector_group || status()?.core.selector_group || ""}
            loading={proxiesLoading}
            testingGroup={testingGroup}
            onRefresh={() => void refreshProxies()}
            onSelect={(g, n) => void handleSelectProxy(g, n)}
            onTestGroup={(g) => void handleTestGroup(g)}
            onTestNode={(n) => void handleTestNode(n)}
          />
        </If>

        <If when={activeTab() === "connections"}>
          <ConnectionsView
            snapshot={connections}
            paused={connectionsPaused}
            onTogglePause={() => connectionsPaused.update((v) => !v)}
            onCloseOne={(id) => void handleCloseConn(id)}
            onCloseAll={() => void handleCloseAllConns()}
          />
        </If>

        <If when={activeTab() === "rules"}>
          <RulesView
            rules={rules}
            blocked={blocked}
            onRefresh={() => void refreshRulesAndBlocked()}
          />
        </If>

        <If when={activeTab() === "coexistence"}>
          <CoexistenceView
            status={status}
            doctor={doctor}
            busy={busy}
            onRunDoctor={() => void handleRunDoctor()}
            onToggleProxy={(next) => void handleToggleProxy(next)}
          />
        </If>

        <If when={activeTab() === "logs"}>
          <LogsView
            source={logSource}
            entries={logEntries}
            filePath={logFilePath}
            onChangeSource={handleChangeLogSource}
            onRefresh={() => void refreshLogs()}
            onClear={() => logEntries.set([])}
          />
        </If>

        <If when={activeTab() === "settings"}>
          <SettingsView
            status={status}
            themePref={themePref}
            busy={busy}
            onChangeTheme={handleChangeTheme}
            onSwitchCoreMode={(m) => void handleSwitchCoreMode(m)}
            onReloadCore={() => void handleReloadCore()}
            onApplyProfile={(p) => void handleApplyProfile(p)}
          />
        </If>
      </View>
    </View>
  );
}

mount(() => (
  <Window
    id="main"
    title="SingBox Coexist"
    defaultSize={{ width: 1080, height: 740 }}
    minSize={{ width: 840, height: 560 }}
    titleBar={{ style: "hidden", height: 42 }}
  >
    <AppShell />
  </Window>
));
