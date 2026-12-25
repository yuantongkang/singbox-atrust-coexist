import { computed, Scroll, signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import { ActionBtn, Pill } from "../components/Primitives";
import type { BlockedInfo, ClashRuleItem } from "../types";

export interface RulesViewProps {
  rules: () => ClashRuleItem[];
  blocked: () => BlockedInfo | null;
  onRefresh: () => void;
}

export function RulesView(props: RulesViewProps) {
  const mode = signal<"rules" | "blocked">("rules");
  const search = signal("");

  const filteredRules = computed(() => {
    const q = search().trim().toLowerCase();
    const list = props.rules();
    const out = q
      ? list.filter(
          (r) =>
            r.type.toLowerCase().includes(q) ||
            r.payload.toLowerCase().includes(q) ||
            r.proxy.toLowerCase().includes(q),
        )
      : list;
    return out.slice(0, 200);
  });

  const filteredDomains = computed(() => {
    const q = search().trim().toLowerCase();
    const list = props.blocked()?.domains ?? [];
    return q ? list.filter((d) => d.toLowerCase().includes(q)) : list;
  });

  return (
    <View class="flex-1">
      <View class="flex-row items-center justify-between border-b border-border bg-card/60 px-5 py-3 gap-3">
        <View class="flex-row items-center gap-1.5">
          <ActionBtn
            label={`核心路由规则 (${props.rules().length})`}
            variant={mode() === "rules" ? "primary" : "secondary"}
            onPress={() => mode.set("rules")}
          />
          <ActionBtn
            label={`办公室阻断域名 (${props.blocked()?.domains.length ?? 0})`}
            variant={mode() === "blocked" ? "primary" : "secondary"}
            onPress={() => mode.set("blocked")}
          />
        </View>

        <View class="flex-row items-center gap-2">
          <Input
            value={search()}
            onChange={(e) => search.set(e.value)}
            placeholder={mode() === "rules" ? "搜索规则 / 域名 / 出站..." : "搜索阻断域名..."}
            class="w-56 rounded-lg border border-border bg-background px-2.5 py-1 text-xs text-foreground"
          />
          <ActionBtn label="刷新" icon="refresh" variant="secondary" onPress={() => props.onRefresh()} />
        </View>
      </View>

      <Scroll class="flex-1 px-5 py-4">
        <If when={mode() === "rules"}>
          <View class="rounded-xl border border-border bg-card">
            <Each of={filteredRules()} key="index">
              {(rule, idx) => (
                <View class="flex-row items-center justify-between border-b border-border/50 px-4 py-2.5 gap-3">
                  <View class="flex-row items-center gap-2.5 flex-1">
                    <Text class="w-8 text-[11px] font-mono text-muted-foreground">{`#${idx() + 1}`}</Text>
                    <Pill text={rule().type} tone="neutral" />
                    <Text class="flex-1 text-xs font-mono text-foreground truncate">
                      {rule().payload || "(default)"}
                    </Text>
                  </View>
                  <Pill
                    text={rule().proxy}
                    tone={rule().proxy.includes("direct") || rule().proxy.includes("直连") ? "ok" : "info"}
                  />
                </View>
              )}
            </Each>
          </View>
        </If>

        <If when={mode() === "blocked"}>
          <View class="gap-4">
            <View class="rounded-xl border border-border bg-card p-4 flex-row items-center justify-between">
              <View class="gap-1">
                <Text class="text-xs font-semibold text-foreground">
                  {`当前 Profile：${props.blocked()?.profile ?? "-"} · GeoIP 模式：${props.blocked()?.geoip_cn_mode ?? "-"}`}
                </Text>
                <Text class="text-[11px] text-muted-foreground">
                  命中下列域名的 TLS SNI / HTTP Host 会先于 geoip-cn 送入 7890 核心绕开办公室拦截。
                </Text>
              </View>
              <Pill text={`${filteredDomains().length} 条匹配`} tone="info" />
            </View>

            <View class="flex-row flex-wrap gap-2">
              <Each of={filteredDomains()} key={(d) => d}>
                {(domain) => (
                  <View class="rounded-lg border border-border bg-card px-3 py-1.5">
                    <Text class="text-xs font-mono text-foreground">{domain()}</Text>
                  </View>
                )}
              </Each>
            </View>
          </View>
        </If>
      </Scroll>
    </View>
  );
}
