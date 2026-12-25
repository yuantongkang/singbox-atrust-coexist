import { computed, Scroll, signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import { ActionBtn, Pill, StatusDot } from "../components/Primitives";
import { delayText, delayToneClass, latestDelay } from "../format";
import type { ClashProxyItem } from "../types";

export interface ProxiesViewProps {
  proxies: () => Record<string, ClashProxyItem>;
  defaultGroup: () => string;
  loading: () => boolean;
  testingGroup: () => boolean;
  onRefresh: () => void;
  onSelect: (group: string, node: string) => void;
  onTestGroup: (group: string) => void;
  onTestNode: (node: string) => void;
}

const GROUP_TYPES = new Set(["Selector", "URLTest", "Fallback", "LoadBalance"]);
const PINNED_ORDER = [
  "🚀 节点选择",
  "✈️ 手动切换",
  "♻️ 自动选择",
  "🇭🇰 香港节点",
  "🇯🇵 日本节点",
  "🇸🇬 狮城节点",
  "🇹🇼 台湾节点",
  "🇺🇲 美国节点",
  "🎬 抖音",
  "📺 哔哩哔哩",
];

export function ProxiesView(props: ProxiesViewProps) {
  const selectedGroup = signal<string>("");
  const search = signal("");
  const sortByDelay = signal(false);

  const groups = computed(() => {
    const map = props.proxies();
    const list = Object.values(map).filter(
      (item) => item && Array.isArray(item.all) && item.all.length > 0 && GROUP_TYPES.has(item.type) && item.name !== "GLOBAL",
    );
    list.sort((a, b) => {
      const ia = PINNED_ORDER.indexOf(a.name);
      const ib = PINNED_ORDER.indexOf(b.name);
      if (ia !== -1 && ib !== -1) return ia - ib;
      if (ia !== -1) return -1;
      if (ib !== -1) return 1;
      if (a.type === "Selector" && b.type !== "Selector") return -1;
      if (b.type === "Selector" && a.type !== "Selector") return 1;
      return a.name.localeCompare(b.name);
    });
    return list;
  });

  const activeGroupName = computed(() => {
    const chosen = selectedGroup();
    const list = groups();
    if (chosen && list.some((g) => g.name === chosen)) return chosen;
    const def = props.defaultGroup();
    if (def && list.some((g) => g.name === def)) return def;
    return list[0]?.name ?? "";
  });

  const activeGroup = computed(() => {
    const name = activeGroupName();
    return name ? props.proxies()[name] ?? null : null;
  });

  const memberRows = computed(() => {
    const grp = activeGroup();
    if (!grp || !grp.all) return [] as Array<{ name: string; type: string; delay: number | null; active: boolean }>;
    const map = props.proxies();
    const q = search().trim().toLowerCase();
    const items = grp.all
      .filter((name) => !q || name.toLowerCase().includes(q))
      .map((name) => {
        const info = map[name];
        return {
          name,
          type: info?.type ?? "Node",
          delay: latestDelay(info?.history),
          active: grp.now === name,
        };
      });

    if (sortByDelay()) {
      items.sort((a, b) => {
        const da = a.delay && a.delay > 0 ? a.delay : 999999;
        const db = b.delay && b.delay > 0 ? b.delay : 999999;
        return da - db;
      });
    }
    return items;
  });

  // Chunk into 3-column rows for dense macOS desktop grid
  const memberGridRows = computed(() => {
    const items = memberRows();
    const rows: Array<typeof items> = [];
    for (let i = 0; i < items.length; i += 3) {
      rows.push(items.slice(i, i + 3));
    }
    return rows;
  });

  return (
    <View class="flex-1">
      {/* Top Group Selector Strip */}
      <View class="border-b border-border bg-card/60 px-5 py-3 gap-2.5">
        <Scroll horizontal class="flex-row">
          <View class="flex-row items-center gap-1.5">
            <Each of={groups()} key={(g) => g.name}>
              {(grp) => {
                const isSelected = () => grp().name === activeGroupName();
                return (
                  <View
                    role="button"
                    onPress={() => selectedGroup.set(grp().name)}
                    class={`shrink-0 rounded-lg border px-3 py-1.5 ${
                      isSelected()
                        ? "border-primary bg-primary/12"
                        : "border-border/80 bg-card hover:bg-muted/60"
                    }`}
                  >
                    <Text
                      class={`text-xs font-medium ${
                        isSelected() ? "text-primary" : "text-foreground"
                      }`}
                    >
                      {grp().name}
                    </Text>
                  </View>
                );
              }}
            </Each>
          </View>
        </Scroll>

        {/* Active Group Toolbar */}
        <View class="flex-row items-center justify-between gap-3">
          <View class="flex-row items-center gap-2 flex-1">
            <Text class="text-sm font-semibold text-foreground">{activeGroupName() || "未发现策略组"}</Text>
            <If when={activeGroup() !== null}>
              <Pill text={activeGroup()!.type} tone={activeGroup()!.type === "Selector" ? "info" : "neutral"} />
              <Text class="text-xs text-muted-foreground truncate">
                {`当前：${activeGroup()!.now || "—"}`}
              </Text>
            </If>
          </View>

          <View class="flex-row items-center gap-2">
            <Input
              value={search()}
              onChange={(e) => search.set(e.value)}
              placeholder="搜索节点..."
              class="w-44 rounded-lg border border-border bg-background px-2.5 py-1 text-xs text-foreground"
            />
            <ActionBtn
              label={sortByDelay() ? "默认排序" : "按延迟排序"}
              variant={sortByDelay() ? "primary" : "secondary"}
              onPress={() => sortByDelay.update((v) => !v)}
            />
            <ActionBtn
              label={props.testingGroup() ? "测速中..." : "整组测速"}
              icon="bolt"
              variant="primary"
              disabled={props.testingGroup() || !activeGroupName()}
              onPress={() => {
                if (activeGroupName()) props.onTestGroup(activeGroupName());
              }}
            />
            <ActionBtn label="刷新" icon="refresh" variant="secondary" disabled={props.loading()} onPress={() => props.onRefresh()} />
          </View>
        </View>
      </View>

      {/* Node Grid */}
      <Scroll class="flex-1 px-5 py-4">
        <If
          when={memberRows().length > 0}
          else={
            <View class="items-center justify-center py-16 gap-2">
              <Text class="text-sm font-medium text-muted-foreground">
                {props.loading() ? "正在从 127.0.0.1:9090 加载节点..." : "没有匹配的节点（确认 7890 核心已运行）"}
              </Text>
            </View>
          }
        >
          <View class="gap-2.5">
            <Each of={memberGridRows()} key="index">
              {(row) => (
                <View class="flex-row gap-2.5">
                  <Each of={row()} key={(n) => n.name}>
                    {(node) => {
                      const canSelect = () => activeGroup()?.type === "Selector";
                      return (
                        <View
                          role="button"
                          onPress={() => {
                            if (canSelect() && activeGroupName()) {
                              props.onSelect(activeGroupName(), node().name);
                            } else {
                              props.onTestNode(node().name);
                            }
                          }}
                          class={`flex-1 rounded-xl border px-3.5 py-2.5 gap-1.5 ${
                            node().active
                              ? "border-primary bg-primary/8"
                              : "border-border bg-card hover:bg-muted/40"
                          }`}
                        >
                          <View class="flex-row items-center justify-between gap-2">
                            <View class="flex-row items-center gap-1.5 flex-1">
                              <If when={node().active}>
                                <StatusDot tone="ok" />
                              </If>
                              <Text
                                class={`text-xs font-medium flex-1 truncate ${
                                  node().active ? "text-primary" : "text-foreground"
                                }`}
                              >
                                {node().name}
                              </Text>
                            </View>
                          </View>

                          <View class="flex-row items-center justify-between">
                            <Text class="text-[11px] text-muted-foreground">{node().type}</Text>
                            <View
                              role="button"
                              onPress={() => props.onTestNode(node().name)}
                              class="rounded px-1.5 py-0.5 hover:bg-muted"
                            >
                              <Text class={`text-[11px] font-mono font-medium ${delayToneClass(node().delay)}`}>
                                {delayText(node().delay)}
                              </Text>
                            </View>
                          </View>
                        </View>
                      );
                    }}
                  </Each>
                  <If when={row().length === 1}>
                    <View class="flex-1" />
                    <View class="flex-1" />
                  </If>
                  <If when={row().length === 2}>
                    <View class="flex-1" />
                  </If>
                </View>
              )}
            </Each>
          </View>
        </If>
      </Scroll>
    </View>
  );
}
