import { computed, Scroll, signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import { ActionBtn, Pill } from "../components/Primitives";
import type { LogEntry } from "../types";

export interface LogsViewProps {
  source: () => "core" | "tun" | "watch";
  entries: () => LogEntry[];
  filePath: () => string;
  onChangeSource: (src: "core" | "tun" | "watch") => void;
  onRefresh: () => void;
  onClear: () => void;
}

export function LogsView(props: LogsViewProps) {
  const levelFilter = signal<"all" | "info" | "warn" | "error">("all");
  const search = signal("");

  const filtered = computed(() => {
    const q = search().trim().toLowerCase();
    const lv = levelFilter();
    return props
      .entries()
      .filter((e) => (lv === "all" || e.level === lv) && (!q || e.text.toLowerCase().includes(q)))
      .slice(-200);
  });

  return (
    <View class="flex-1">
      {/* Toolbar */}
      <View class="flex-row items-center justify-between border-b border-border bg-card/60 px-5 py-3 gap-2">
        <View class="flex-row items-center gap-1.5">
          <ActionBtn
            label="7890 核心流"
            variant={props.source() === "core" ? "primary" : "secondary"}
            onPress={() => props.onChangeSource("core")}
          />
          <ActionBtn
            label="TUN 日志"
            variant={props.source() === "tun" ? "primary" : "secondary"}
            onPress={() => props.onChangeSource("tun")}
          />
          <ActionBtn
            label="Watcher 日志"
            variant={props.source() === "watch" ? "primary" : "secondary"}
            onPress={() => props.onChangeSource("watch")}
          />
        </View>

        <View class="flex-row items-center gap-1.5">
          <Input
            value={search()}
            onChange={(e) => search.set(e.value)}
            placeholder="过滤日志关键词..."
            class="w-44 rounded-lg border border-border bg-background px-2.5 py-1 text-xs text-foreground"
          />
          <ActionBtn
            label={levelFilter() === "all" ? "全部级别" : levelFilter().toUpperCase()}
            variant="secondary"
            onPress={() => {
              const order: Array<"all" | "info" | "warn" | "error"> = ["all", "info", "warn", "error"];
              const idx = order.indexOf(levelFilter());
              levelFilter.set(order[(idx + 1) % order.length]);
            }}
          />
          <ActionBtn label="刷新" icon="refresh" variant="secondary" onPress={() => props.onRefresh()} />
          <ActionBtn label="清空" variant="ghost" onPress={() => props.onClear()} />
        </View>
      </View>

      <If when={props.filePath().length > 0}>
        <View class="border-b border-border/60 bg-muted/30 px-5 py-1.5">
          <Text class="text-[11px] font-mono text-muted-foreground truncate">
            {props.filePath()}
          </Text>
        </View>
      </If>

      {/* Log Stream */}
      <Scroll class="flex-1 px-5 py-3">
        <If
          when={filtered().length > 0}
          else={
            <View class="items-center justify-center py-16">
              <Text class="text-xs text-muted-foreground">暂无日志记录</Text>
            </View>
          }
        >
          <View class="gap-1">
            <Each of={filtered()} key={(e) => e.id}>
              {(entry) => {
                const tone = () =>
                  entry().level === "error"
                    ? "err"
                    : entry().level === "warn"
                      ? "warn"
                      : entry().level === "info"
                        ? "info"
                        : "neutral";
                return (
                  <View class="flex-row items-start gap-2 rounded-md px-2 py-1 hover:bg-muted/35">
                    <Pill text={entry().level.toUpperCase()} tone={tone()} />
                    <Text class="flex-1 text-[11px] font-mono text-foreground">{entry().text}</Text>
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
