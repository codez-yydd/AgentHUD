import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import builtin from "../../src-tauri/src/speed_hud/catalog.json";
import { IS_TAURI, onPackChange } from "./api";
import type { SpeedCharacterPack } from "./types";
import { AGENT_VENDOR, VENDORS, type VendorDef } from "./vendors";

export type CatalogPack = (typeof builtin)[number] & {
  models?: string[];
  minAppVersion?: string;
  changelog?: Record<string, string[]>;
};
type Preferences = { autoCheck: boolean; autoUpdate: boolean };
type Catalog = {
  revision: number;
  packs: CatalogPack[];
  protected: string[];
  incompatible: string[];
  preferences: Preferences;
  status: { lastCheck: number; failures: number; failedUpdates: string[] };
};
const fallback: Catalog = {
  revision: 0,
  packs: builtin,
  protected: [],
  incompatible: [],
  preferences: { autoCheck: true, autoUpdate: true },
  status: { lastCheck: 0, failures: 0, failedUpdates: [] },
};

export function useCharacterCatalog(locale: "zh" | "en", details: boolean, local: SpeedCharacterPack[]) {
  const [catalog, setCatalog] = useState(fallback);
  const [ready, setReady] = useState(!IS_TAURI);
  const [checking, setChecking] = useState(false);
  const [failed, setFailed] = useState(false);
  const generation = useRef(0);
  const reload = useCallback(async () => {
    if (!IS_TAURI) return;
    const seq = ++generation.current;
    try {
      const result = await invoke<Catalog>("character_catalog", { details });
      if (seq === generation.current) setCatalog(result);
    } catch {
      if (seq === generation.current) setFailed(true);
    } finally {
      if (seq === generation.current) setReady(true);
    }
  }, [details]);
  const check = useCallback(
    async (force = true) => {
      if (!IS_TAURI) return;
      setChecking(true);
      setFailed(false);
      try {
        await invoke("refresh_character_catalog", { locale, force });
      } catch {
        setFailed(true);
      } finally {
        setChecking(false);
        await reload();
      }
    },
    [locale, reload],
  );
  useEffect(() => {
    if (!IS_TAURI) return;
    void invoke("set_character_preferences", { locale }).catch(() => setFailed(true));
    const stop = listen("zbar://character-catalog", () => {
      setFailed(false);
      void reload();
    });
    const packs = details ? onPackChange(() => void reload()) : null;
    void reload();
    if (details) void check(false);
    return () => {
      ++generation.current;
      void stop.then((fn) => fn());
      void packs?.then((fn) => fn());
    };
  }, [details, reload, check, locale]);
  const save = async (values: Partial<Preferences>) => {
    if (!IS_TAURI) return;
    try {
      await invoke("set_character_preferences", { locale, ...values });
      await reload();
    } catch {
      setFailed(true);
    }
  };
  const vendors = useMemo(() => {
    const available: VendorDef[] = [];
    for (const p of catalog.packs) {
      if (catalog.incompatible.includes(p.id) && !local.some((l) => l.id === p.id)) continue;
      const base = VENDORS.find((v) => v.packId === p.id);
      available.push({
        ...(base ?? { ...AGENT_VENDOR, id: p.id, packId: p.id, zh: p.name["zh-Hans"], en: p.name.en }),
        aliases: p.models ?? base?.aliases ?? [p.id],
      });
    }
    for (const v of VENDORS) {
      if (!available.some((a) => a.packId === v.packId) && local.some((l) => l.id === v.packId))
        available.push(v);
    }
    return available;
  }, [catalog, local]);
  return { catalog, vendors, checking, ready, failed, check, save, reload };
}
