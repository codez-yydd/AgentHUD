import type { IslandConfig, IslandEdge } from "./types";

const REQUIRED_CONFIG_KEYS = [
  "enabled",
  "transparency",
  "fontSize",
  "expandMode",
  "replaceLegacyBar",
  "weatherCity",
  "weatherLabel",
  "weatherLat",
  "weatherLon",
  "edge",
  "posFrac",
  "stocks",
  "stockIntervalSec",
  "stockAlertPct",
  "hotkeyToggle",
  "hideFullscreen",
  "hiddenTabs",
  "launcher",
] as const;

function isIslandEdge(value: unknown): value is IslandEdge {
  return value === "top" || value === "bottom" || value === "left" || value === "right";
}

/** 只接受完整配置广播；残缺事件不能提前盖过初始 island_state。 */
export function isCompleteIslandConfigSnapshot(value: unknown): value is IslandConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const config = value as Record<string, unknown>;
  if (!REQUIRED_CONFIG_KEYS.every((key) => key in config)) return false;
  return (
    typeof config.enabled === "boolean" &&
    (config.expandMode === "hover" ||
      config.expandMode === "always" ||
      config.expandMode === "never") &&
    isIslandEdge(config.edge) &&
    Array.isArray(config.stocks) &&
    Array.isArray(config.hiddenTabs) &&
    Array.isArray(config.launcher)
  );
}

export interface InitialIslandSnapshot {
  config: IslandConfig;
  enabled: boolean;
  expanded: boolean;
}

export interface InitialIslandEventFields {
  configEventSeen: boolean;
  configEventEnabled?: boolean;
  enabledEvent?: boolean;
  expandedIntent?: boolean;
}

export interface ResolvedInitialIslandSnapshot {
  /** null = 已有更新的完整配置事件，旧初始配置整份丢弃。 */
  config: IslandConfig | null;
  enabled: boolean;
  expanded: boolean;
  edge: IslandEdge | null;
}

/** 初始 island_state 只在对应字段尚未收到更新时补齐；false 也视为有效值。 */
export function resolveInitialIslandSnapshot(
  initial: InitialIslandSnapshot,
  events: InitialIslandEventFields,
  pending: Partial<IslandConfig>,
  previewEdge: IslandEdge | null = null
): ResolvedInitialIslandSnapshot {
  const config = events.configEventSeen
    ? null
    : { ...initial.config, ...pending };
  const enabled =
    typeof events.enabledEvent === "boolean"
      ? events.enabledEvent
      : events.configEventSeen && typeof events.configEventEnabled === "boolean"
      ? events.configEventEnabled
      : initial.enabled;
  const expanded =
    typeof events.expandedIntent === "boolean" ? events.expandedIntent : initial.expanded;
  const edge = previewEdge ?? (config ? config.edge ?? "top" : null);
  return { config, enabled, expanded, edge };
}
