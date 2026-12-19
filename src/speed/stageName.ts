import type { SpeedCharacterPack } from "./types";
import type { VendorDef } from "./vendors";

/** 角色显示名（清单本地化名优先，其次厂商显示名）。与 speedModel 里的实现保持同一口径。 */
export function charDisplayName(
  pack: SpeedCharacterPack | null,
  vendor: VendorDef,
  locale: "zh" | "en"
): string {
  if (pack) {
    const n = pack.name;
    const v = locale === "en" ? n.en ?? n["zh-Hans"] : n["zh-Hans"] ?? n.en;
    if (v && v.trim()) return v.trim();
  }
  return locale === "en" ? vendor.en : vendor.zh;
}
