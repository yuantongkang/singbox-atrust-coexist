import { computed, Scroll, signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import { ActionBtn, Pill } from "../components/Primitives";
import { extractProcessName, formatAge, formatBytes } from "../format";
import type { ClashConnectionsSnapshot } from "../types";

export interface ConnectionsViewProps {
  snapshot: () => ClashConnectionsSnapshot;
  paused: () => boolean;
  onTogglePause: () => void;
  onCloseOne: (id: string) => void;
  onCloseAll: () => void;
}

export function ConnectionsView(props: ConnectionsViewProps) {
  const search = signal("");
  const sortMode = signal<"traffic" | "recent">("traffic");

  const filtered = computed(() => {
    const list = props.snapshot().connections;
    const q = search().trim().toLowerCase();
    const matched = q
      ? list.filter((c) => {
          const host = (c.metadata.host || c.metadata.destinationIP || "").toLowerCase();
          const procName = extractProcessName(c.metadata.processPath).toLowerCase();
          const chain = c.chains.join(" ").toLowerCase();
          const rule = `${c.rule} ${c.rulePayload}`.toLowerCase();
          return host.includes(q) || procName.includes(q) || chain.includes(q) || rule.includes(q);
        })
      : [...list];

    if (sortMode() === "traffic") {
      matched.sort((a, b) => b.download + b.upload - (a.download + a.upload));
    } else {
      matched.sort((a, b) => Date.parse(b.start) - Date.parse(a.start));
    }
    return matched.slice(0, 120);
  });

  return (
    <View class="flex-1">
      {/* Toolbar */}
      <View class="flex-row items-center justify-between border-b border-border bg-card/60 px-5 py-3 gap-3">
        <View class="flex-row items-center gap-3">
          <Pill text={`${props.snapshot().connections.length} 活跃`} tone="info" />
          <Text class="text-xs font-mono text-muted-foreground">
            {`↓ ${formatBytes(props.snapshot().downloadTotal)}  ↑ ${formatBytes(props.snapshot().uploadTotal)}`}
          </Text>
        </View>

        <View class="flex-row items-center gap-2">
          <Input
            value={search()}
            onChange={(e) => search.set(e.value)}
            placeholder="过滤域名 / 进程 / 节点 / 规则..."
            class="w-60 rounded-lg border border-border bg-background px-2.5 py-1 text-xs text-foreground"
          />
          <ActionBtn
            label={sortMode() === "traffic" ? "按流量" : "按最新"}
            variant="secondary"
            onPress={() => sortMode.update((m) => (m === "traffic" ? "recent" : "traffic"))}
          />
          <ActionBtn
            label={props.paused() ? "继续刷新" : "暂停"}
            variant={props.paused() ? "primary" : "secondary"}
            onPress={() => props.onTogglePause()}
          />
          <ActionBtn label="断开全部" variant="danger" onPress={() => props.onCloseAll()} />
        </View>
      </View>

      {/* Column Header */}
      <View class="flex-row items-center border-b border-border/80 bg-muted/35 px-5 py-2">
        <Text class="flex-[3] text-[11px] font-semibold text-muted-foreground">目标主机 / 端口</Text>
        <Text class="w-28 text-[11px] font-semibold text-muted-foreground">进程</Text>
        <Text class="flex-[2] text-[11px] font-semibold text-muted-foreground">代理链 / 命中规则</Text>
        <Text class="w-32 text-right text-[11px] font-semibold text-muted-foreground">流量 (↓ / ↑)</Text>
        <Text class="w-12 text-right text-[11px] font-semibold text-muted-foreground">操作</Text>
      </View>

      {/* Connection Rows */}
      <Scroll class="flex-1">
        <If
          when={filtered().length > 0}
          else={
            <View class="items-center justify-center py-16">
              <Text class="text-xs text-muted-foreground">当前没有匹配的活跃连接</Text>
            </View>
          }
        >
          <View>
            <Each of={filtered()} key={(c) => c.id}>
              {(conn) => {
                const target = () => {
                  const host = conn().metadata.host || conn().metadata.destinationIP || "-";
                  return `${host}:${conn().metadata.destinationPort}`;
                };
                const chainText = () => [...conn().chains].reverse().join(" → ") || "direct";
                const ruleText = () =>
                  conn().rulePayload ? `${conn().rule}(${conn().rulePayload})` : conn().rule || "match";
                return (
                  <View class="flex-row items-center border-b border-border/50 px-5 py-2.5 hover:bg-muted/35">
                    <View class="flex-[3] pr-3 gap-0.5">
                      <Text class="text-xs font-medium font-mono text-foreground truncate">
                        {target()}
                      </Text>
                      <Text class="text-[11px] text-muted-foreground">
                        {`${(conn().metadata.network || "tcp").toUpperCase()} · ${formatAge(conn().start)}`}
                      </Text>
                    </View>

                    <View class="w-28 pr-2">
                      <Text class="text-xs text-foreground truncate">
                        {extractProcessName(conn().metadata.processPath)}
                      </Text>
                    </View>

                    <View class="flex-[2] pr-3 gap-0.5">
                      <Text class="text-xs font-medium text-foreground truncate">
                        {chainText()}
                      </Text>
                      <Text class="text-[11px] text-muted-foreground truncate">
                        {ruleText()}
                      </Text>
                    </View>

                    <View class="w-32 items-end gap-0.5">
                      <Text class="text-[11px] font-mono text-sky-600 dark:text-sky-400">
                        {`↓ ${formatBytes(conn().download)}`}
                      </Text>
                      <Text class="text-[11px] font-mono text-emerald-600 dark:text-emerald-400">
                        {`↑ ${formatBytes(conn().upload)}`}
                      </Text>
                    </View>

                    <View class="w-12 items-end">
                      <View
                        role="button"
                        onPress={() => props.onCloseOne(conn().id)}
                        class="rounded-md px-2 py-1 hover:bg-rose-500/15"
                      >
                        <Text class="text-xs font-semibold text-muted-foreground">×</Text>
                      </View>
                    </View>
                  </View>
                );
              }}
            </Each>
          </View>
        </If>
      </Scroll>
    </View>
  );
}
