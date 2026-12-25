import { Image } from "nsh";
import appIconAsset from "../../assets/app-icon.png";
import trayIconAsset from "../../assets/tray-icon.svg";
import boltIcon from "../../assets/icons/bolt.svg";
import coexistenceIcon from "../../assets/icons/coexistence.svg";
import connectionsIcon from "../../assets/icons/connections.svg";
import layersIcon from "../../assets/icons/layers.svg";
import logsIcon from "../../assets/icons/logs.svg";
import monitorIcon from "../../assets/icons/monitor.svg";
import moonIcon from "../../assets/icons/moon.svg";
import overviewIcon from "../../assets/icons/overview.svg";
import proxiesIcon from "../../assets/icons/proxies.svg";
import refreshIcon from "../../assets/icons/refresh.svg";
import rulesIcon from "../../assets/icons/rules.svg";
import searchIcon from "../../assets/icons/search.svg";
import settingsIcon from "../../assets/icons/settings.svg";
import sunIcon from "../../assets/icons/sun.svg";

export const APP_ICON = appIconAsset;
export const TRAY_ICON = trayIconAsset;

const ICON_MAP = {
  overview: overviewIcon,
  proxies: proxiesIcon,
  connections: connectionsIcon,
  rules: rulesIcon,
  coexistence: coexistenceIcon,
  logs: logsIcon,
  settings: settingsIcon,
  bolt: boltIcon,
  refresh: refreshIcon,
  search: searchIcon,
  sun: sunIcon,
  moon: moonIcon,
  monitor: monitorIcon,
  layers: layersIcon,
} as const;

export type IconName = keyof typeof ICON_MAP;
export type IconTone = "default" | "muted" | "primary" | "inverse" | "ok" | "warn" | "err";

const TONE_CLASS: Record<IconTone, string> = {
  default: "tint-foreground",
  muted: "tint-muted-foreground",
  primary: "tint-primary",
  inverse: "tint-primary-foreground",
  ok: "tint-emerald-500",
  warn: "tint-amber-500",
  err: "tint-rose-500",
};

export function Icon(props: { name: IconName; size?: number; tone?: IconTone }) {
  const size = props.size ?? 15;
  const toneClass = () => TONE_CLASS[props.tone ?? "default"];
  return (
    <Image
      src={ICON_MAP[props.name]}
      style={{ width: size, height: size }}
      class={toneClass()}
    />
  );
}
