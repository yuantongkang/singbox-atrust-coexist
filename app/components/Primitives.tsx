import { Canvas, Text, View } from "nsh";
import { Switch } from "nsh/base";
import type { TrafficSample } from "../types";
import { Icon, type IconName, type IconTone } from "./Icon";

export function StatusDot(props: { tone: "ok" | "warn" | "err" | "muted" }) {
  const cls = () => {
    if (props.tone === "ok") return "bg-emerald-500";
    if (props.tone === "warn") return "bg-amber-500";
    if (props.tone === "err") return "bg-rose-500";
    return "bg-muted-foreground/40";
  };
  return <View class={`h-2 w-2 rounded-full ${cls()}`} />;
}

export function Pill(props: {
  text: string;
  tone?: "ok" | "warn" | "err" | "info" | "neutral";
}) {
  const style = () => {
    switch (props.tone) {
      case "ok":
        return { box: "bg-emerald-500/12 border-emerald-500/30", txt: "text-emerald-600 dark:text-emerald-400" };
      case "warn":
        return { box: "bg-amber-500/12 border-amber-500/30", txt: "text-amber-600 dark:text-amber-400" };
      case "err":
        return { box: "bg-rose-500/12 border-rose-500/30", txt: "text-rose-600 dark:text-rose-400" };
      case "info":
        return { box: "bg-sky-500/12 border-sky-500/30", txt: "text-sky-600 dark:text-sky-400" };
      default:
        return { box: "bg-muted/70 border-border", txt: "text-muted-foreground" };
    }
  };
  return (
    <View class={`rounded-md border px-2 py-0.5 ${style().box}`}>
      <Text class={`text-[11px] font-medium ${style().txt}`}>{props.text}</Text>
    </View>
  );
}

export function ActionBtn(props: {
  label: string;
  onPress: () => void;
  variant?: "primary" | "secondary" | "ghost" | "danger";
  icon?: IconName;
  disabled?: boolean;
}) {
  const cls = () => {
    if (props.disabled) return { box: "bg-muted/60 opacity-50", txt: "text-muted-foreground", iconTone: "muted" as IconTone };
    if (props.variant === "primary") {
      return { box: "bg-primary active:bg-primary/85", txt: "text-primary-foreground", iconTone: "inverse" as IconTone };
    }
    if (props.variant === "danger") {
      return {
        box: "bg-rose-500/12 border border-rose-500/35 active:bg-rose-500/20",
        txt: "text-rose-600 dark:text-rose-400",
        iconTone: "err" as IconTone,
      };
    }
    if (props.variant === "ghost") {
      return { box: "bg-transparent hover:bg-muted/70 active:bg-muted", txt: "text-foreground", iconTone: "muted" as IconTone };
    }
    return {
      box: "bg-card border border-border hover:bg-muted/50 active:bg-muted",
      txt: "text-foreground",
      iconTone: "default" as IconTone,
    };
  };
  return (
    <View
      role="button"
      onPress={() => {
        if (!props.disabled) props.onPress();
      }}
      class={`flex-row items-center gap-1.5 rounded-lg px-3 py-1.5 ${cls().box}`}
    >
      <If when={props.icon !== undefined}>
        <Icon name={props.icon!} size={13} tone={cls().iconTone} />
      </If>
      <Text class={`text-xs font-medium ${cls().txt}`}>{props.label}</Text>
    </View>
  );
}

export function NativeToggle(props: {
  checked: boolean;
  disabled?: boolean;
  label: string;
  onChange: (next: boolean) => void;
}) {
  return (
    <Switch
      checked={props.checked}
      disabled={props.disabled}
      accessibilityLabel={props.label}
      onChange={(e) => props.onChange(e.checked)}
      class="flex-row items-center gap-2"
      trackClass="h-5 w-9 rounded-full bg-muted-foreground/30 p-0.5 checked:bg-emerald-500 disabled:opacity-50 transition-colors"
      thumbClass="h-4 w-4 rounded-full bg-white shadow-sm checked:translate-x-4 transition-transform"
    />
  );
}

export function SectionTitle(props: { title: string; subtitle?: string }) {
  return (
    <View class="gap-0.5">
      <Text class="text-[13px] font-semibold text-foreground">{props.title}</Text>
      <If when={Boolean(props.subtitle)}>
        <Text class="text-[11px] text-muted-foreground">{props.subtitle}</Text>
      </If>
    </View>
  );
}

export function TrafficSparkline(props: {
  samples: () => TrafficSample[];
  height?: number;
  showGrid?: boolean;
}) {
  const height = props.height ?? 116;
  return (
    <Canvas
      style={{ height, width: "100%" }}
      draw={(cx, size) => {
        const w = size.width;
        const h = size.height;
        if (w <= 4 || h <= 4) return;
        const list = props.samples();
        const padTop = 8;
        const padBottom = 4;
        const plotH = Math.max(10, h - padTop - padBottom);

        if (props.showGrid) {
          cx.strokeStyle = "rgba(128, 128, 140, 0.14)";
          cx.lineWidth = 1;
          for (let i = 1; i <= 3; i++) {
            const y = padTop + (plotH * i) / 4;
            cx.beginPath();
            cx.moveTo(0, y);
            cx.lineTo(w, y);
            cx.stroke();
          }
        }

        if (list.length < 2) return;

        let peak = 16 * 1024; // 16 KB/s floor so idle lines stay calm at bottom
        for (const s of list) {
          if (s.down > peak) peak = s.down;
          if (s.up > peak) peak = s.up;
        }
        peak *= 1.15;

        const drawSeries = (
          getter: (s: TrafficSample) => number,
          strokeColor: string,
          fillTop: string,
          fillBottom: string,
        ) => {
          const step = w / Math.max(1, list.length - 1);
          const grad = cx.createLinearGradient(0, padTop, 0, h);
          grad.addColorStop(0, fillTop);
          grad.addColorStop(1, fillBottom);

          cx.beginPath();
          for (let i = 0; i < list.length; i++) {
            const x = i * step;
            const ratio = Math.min(1, Math.max(0, getter(list[i]) / peak));
            const y = padTop + plotH * (1 - ratio);
            if (i === 0) cx.moveTo(x, y);
            else cx.lineTo(x, y);
          }
          cx.lineTo(w, h);
          cx.lineTo(0, h);
          cx.closePath();
          cx.fillStyle = grad;
          cx.fill();

          cx.beginPath();
          for (let i = 0; i < list.length; i++) {
            const x = i * step;
            const ratio = Math.min(1, Math.max(0, getter(list[i]) / peak));
            const y = padTop + plotH * (1 - ratio);
            if (i === 0) cx.moveTo(x, y);
            else cx.lineTo(x, y);
          }
          cx.strokeStyle = strokeColor;
          cx.lineWidth = 1.75;
          cx.stroke();
        };

        drawSeries((s) => s.down, "#0ea5e9", "rgba(14, 165, 233, 0.28)", "rgba(14, 165, 233, 0.0)");
        drawSeries((s) => s.up, "#10b981", "rgba(16, 185, 129, 0.20)", "rgba(16, 185, 129, 0.0)");
      }}
    />
  );
}
