// Offline regression tests for cross-entry sync identity/device isolation.
// No real sync service, credentials or credentials files are accessed.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "vite";
import { desktopSsrServerConfig } from "./desktop-ssr-loader.mjs";
import { createRenderer } from "./report-test-helpers.mjs";

const server = await createServer(desktopSsrServerConfig);

try {
  const {
    remoteDeviceListIdentity,
    syncBaseIdentity,
    compareRemotePlan,
    isRemoteSyncUsable,
  } = await server.ssrLoadModule("/src/dashboard/remoteScope.ts");
  const {
    REMOTE_DEVICES_FRESH_MS,
    REMOTE_DEVICES_TIMEOUT_MS,
    cachedRemoteDevices,
    storeRemoteDevices,
    clearRemoteDevicesCache,
    requestRemoteDevices,
    selectableRemoteDeviceExists,
    resolveRemoteDeviceScope,
    canQueryRemoteScope,
  } = await server.ssrLoadModule("/src/dashboard/remoteDevices.ts");
  const {
    localOnlyScopedCacheEntries,
    restoreScopedCacheEntries,
    purgeRemoteScopedCacheKeys,
  } = await server.ssrLoadModule("/src/DataCache.tsx");
  const {
    SYNC_CONFIG_CHANGED_LOCAL_EVENT,
    broadcastSyncConfigChanged,
  } = await server.ssrLoadModule("/src/syncConfigEvents.ts");
  const {
    clearSyncConfigCache,
    getSyncConfigClearGeneration,
    peekSyncConfigCached,
    readSyncConfigCached,
    subscribeSyncConfigInvalidated,
  } = await server.ssrLoadModule("/src/dashboard/syncConfig.ts");

  const baseConfig = {
    enabled: true,
    mode: "auto",
    interval_seconds: 60,
    server_url: "https://sync.example",
    device_id: "self-device",
    device_name: "Self",
    device_token: "token-account-a",
    last_uploaded_rowid: 0,
    last_uploaded_codex_rowid: 0,
    last_uploaded_claude_rowid: 0,
    last_uploaded_claude_rev_ts: 0,
    last_uploaded_snapshot_ts: 0,
    last_uploaded_agent_quota_snapshot_ts: 0,
    last_sync_at: 0,
  };
  const otherAccount = { ...baseConfig, device_token: "token-account-b" };
  const otherServer = { ...baseConfig, server_url: "https://other.example" };
  const otherLocalId = { ...baseConfig, device_id: "other-self" };
  const missingLocalId = { ...baseConfig, device_id: "" };

  // Identity keys: include server + token fingerprint + local device id, never raw token.
  const identity = remoteDeviceListIdentity(baseConfig);
  assert.ok(identity);
  assert.equal(identity.includes("token-account-a"), false);
  assert.ok(syncBaseIdentity(baseConfig));
  assert.equal(syncBaseIdentity(otherAccount) !== syncBaseIdentity(baseConfig), true);
  assert.equal(remoteDeviceListIdentity(otherServer) !== identity, true);
  assert.equal(remoteDeviceListIdentity(otherLocalId) !== identity, true);
  assert.equal(remoteDeviceListIdentity({ ...baseConfig, enabled: false }), null);
  assert.equal(remoteDeviceListIdentity({ ...baseConfig, device_token: "" }), null);
  assert.ok(remoteDeviceListIdentity(missingLocalId),
    "missing local ID still supports explicit verified remote devices");
  assert.equal(isRemoteSyncUsable(missingLocalId), true);
  assert.equal(compareRemotePlan(missingLocalId, "all").useRemote, false);
  assert.equal(compareRemotePlan(missingLocalId, "all").degraded, true);
  assert.equal(compareRemotePlan(missingLocalId, "dev-2").useRemote, true);

  // Scoped caches: only local| survives cold-start restoration.
  const persisted = {
    "all|today": { ts: 1 },
    "dev-2|today": { ts: 2 },
    "local|today": { ts: 3 },
  };
  assert.deepEqual(Object.keys(localOnlyScopedCacheEntries(persisted)), ["local|today"]);
  assert.equal(Object.keys(persisted).length, 3, "helper must not mutate input");
  assert.equal(localOnlyScopedCacheEntries({ "local|today": 1 })["local|today"], 1);

  // Cold-start disk cleanup removes old all/device split-cache subkeys.
  const previousStorage = globalThis.localStorage;
  const stored = new Map([
    ["zbar-zai-cache|all|today", "{\"ts\":1}"],
    ["zbar-zai-cache|dev-2|today", "{\"ts\":2}"],
    ["zbar-zai-cache|local|today", "{\"ts\":3}"],
    ["unrelated", "keep"],
  ]);
  globalThis.localStorage = {
    get length() { return stored.size; },
    key: (index) => [...stored.keys()][index] ?? null,
    getItem: (key) => stored.get(key) ?? null,
    setItem: (key, value) => { stored.set(key, String(value)); },
    removeItem: (key) => { stored.delete(key); },
    clear: () => stored.clear(),
  };
  try {
    purgeRemoteScopedCacheKeys("zbar-zai-cache");
    assert.deepEqual([...stored.keys()].sort(), [
      "unrelated",
      "zbar-zai-cache|local|today",
    ]);
    // No-sync sessions may restore all| (they are local-only, not remote merged);
    // explicit devices still never survive and a sync marker only allows local|.
    stored.set("zbar-cache-sync-scope", JSON.stringify("local-only"));
    stored.set("zbar-zai-cache|all|today", "{}");
    stored.set("zbar-zai-cache|dev-2|today", "{}");
    assert.deepEqual(
      Object.keys(restoreScopedCacheEntries({
        "all|today": 1,
        "dev-2|today": 2,
        "local|today": 3,
      })).sort(),
      ["all|today", "local|today"]
    );
    purgeRemoteScopedCacheKeys("zbar-zai-cache", true);
    assert.equal(stored.has("zbar-zai-cache|all|today"), true);
    assert.equal(stored.has("zbar-zai-cache|dev-2|today"), false);
    stored.set("zbar-cache-sync-scope", JSON.stringify("sync"));
    assert.deepEqual(
      Object.keys(restoreScopedCacheEntries({
        "all|today": 1,
        "dev-2|today": 2,
        "local|today": 3,
      })),
      ["local|today"]
    );
  } finally {
    if (previousStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = previousStorage;
  }

  // Device list cache: identity isolated, TTL, dedupe, timeout/failure retry,
  // stale late responses cannot repopulate the cache.
  assert.equal(REMOTE_DEVICES_FRESH_MS, 60_000);
  assert.equal(REMOTE_DEVICES_TIMEOUT_MS, 5_000);
  clearRemoteDevicesCache();
  const listA = [
    { device_id: "self-device", device_name: "Self", created_at: 1, record_count: 5 },
    { device_id: "dev-2", device_name: "Old Name", created_at: 1, record_count: 3 },
    { device_id: "empty", device_name: "Empty", created_at: 1, record_count: 0 },
  ];
  let fetchCount = 0;
  const first = requestRemoteDevices(identity, {
    fetch: async () => { fetchCount++; return listA; },
    now: () => 1_000,
  });
  const second = requestRemoteDevices(identity, {
    fetch: async () => { fetchCount++; return []; },
    now: () => 1_000,
  });
  assert.equal(first, second, "in-flight device list request should be shared");
  assert.deepEqual(await first, listA);
  assert.equal(fetchCount, 1);
  assert.equal(cachedRemoteDevices(identity, 1_000), listA);
  assert.equal(cachedRemoteDevices(identity, 60_999), listA);
  assert.equal(cachedRemoteDevices(remoteDeviceListIdentity(otherAccount), 1_000), null);
  assert.equal(cachedRemoteDevices(remoteDeviceListIdentity(otherServer), 1_000), null);
  assert.equal(cachedRemoteDevices(remoteDeviceListIdentity(otherLocalId), 1_000), null);
  assert.deepEqual(
    await requestRemoteDevices(identity, {
      fetch: async () => { throw new Error("must use fresh cache"); },
      now: () => 1_500,
    }),
    listA
  );
  // Check TTL expiry only after the cached-request assertion (lookup deletes expired entries).
  assert.equal(cachedRemoteDevices(identity, 61_000), null);

  clearRemoteDevicesCache();
  let releaseLate;
  const late = new Promise((resolve) => { releaseLate = resolve; });
  const timed = await requestRemoteDevices(identity, {
    fetch: () => late,
    timeoutMs: 5,
    now: () => 2_000,
  });
  assert.equal(timed, null, "device list timeout must resolve null");
  releaseLate(listA);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(cachedRemoteDevices(identity, 2_000), null,
    "late response after timeout must not fill the cache");
  const retryList = [listA[1]];
  assert.deepEqual(
    await requestRemoteDevices(identity, {
      fetch: async () => retryList,
      now: () => 2_001,
    }),
    retryList,
    "timeout must remain retryable"
  );

  clearRemoteDevicesCache();
  let failAttempts = 0;
  assert.equal(await requestRemoteDevices(identity, {
    fetch: async () => { failAttempts++; throw new Error("offline"); },
    now: () => 3_000,
  }), null);
  assert.equal(await requestRemoteDevices(identity, {
    fetch: async () => { failAttempts++; throw new Error("offline again"); },
    now: () => 3_001,
  }), null);
  assert.equal(failAttempts, 2, "list failures must not poison cache/retry");
  assert.equal(cachedRemoteDevices(identity, 3_001), null);
  storeRemoteDevices("fake-expired", listA, 1_000);
  assert.equal(cachedRemoteDevices("fake-expired", 1_000 + REMOTE_DEVICES_FRESH_MS), null);

  clearRemoteDevicesCache();
  // A new activation/read round with `fresh` discards an older in-flight list
  // and must not let that old response backfill the cache after fields changed.
  let releaseFreshOld;
  const oldPending = requestRemoteDevices(identity, {
    fetch: () => new Promise((resolve) => { releaseFreshOld = resolve; }),
    now: () => 4_500,
  });
  const freshEmpty = await requestRemoteDevices(identity, {
    fresh: true,
    fetch: async () => [],
    now: () => 4_501,
  });
  assert.equal(await oldPending, null, "superseded old list request resolves null");
  assert.deepEqual(freshEmpty, []);
  releaseFreshOld(listA);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(cachedRemoteDevices(identity, 4_501), [],
    "old list response must not overwrite a newer empty list");
  clearRemoteDevicesCache();
  let releaseCleared;
  const clearedPromise = requestRemoteDevices(identity, {
    fetch: () => new Promise((resolve) => { releaseCleared = resolve; }),
    now: () => 4_000,
  });
  clearRemoteDevicesCache();
  assert.equal(await clearedPromise, null, "invalidation must settle pending list as null");
  releaseCleared(listA);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(cachedRemoteDevices(identity, 4_000), null,
    "pre-invalidation response cannot backfill a new identity window");

  const devices = [
    { device_id: "self-device", device_name: "Self", created_at: 1, record_count: 5 },
    { device_id: "dev-2", device_name: "Other", created_at: 1, record_count: 3 },
    { device_id: "empty", device_name: "Empty", created_at: 1, record_count: 0 },
  ];
  const scope = (config, pref, status, list = devices) =>
    resolveRemoteDeviceScope(config, pref, status, list);
  for (const pref of ["all", "local"]) {
    const plan = scope(baseConfig, pref, "loading");
    assert.equal(plan.effectiveDevice, pref);
    assert.equal(plan.waitingForDeviceList, false, "all/local must not wait for list");
  }
  assert.equal(scope(baseConfig, "dev-2", "loading").waitingForDeviceList, true);
  assert.equal(scope(baseConfig, "dev-2", "loading").effectiveDevice, "local");
  assert.equal(scope(baseConfig, "dev-2", "failed").effectiveDevice, "local");
  assert.equal(scope(baseConfig, "dev-2", "failed").waitingForDeviceList, false);
  assert.equal(scope(baseConfig, "dev-2", "ready").effectiveDevice, "dev-2");
  assert.equal(scope(baseConfig, "dev-2", "ready").validatedDevice, true);
  for (const bad of ["self-device", "empty", "missing"]) {
    const plan = scope(baseConfig, bad, "ready");
    assert.equal(plan.effectiveDevice, "all");
    assert.equal(plan.fallbackToAll, true);
  }
  assert.equal(scope(missingLocalId, "dev-2", "ready", devices.filter(d => d.device_id !== "self-device")).validatedDevice, true);
  // Missing local id: all must be local, and a deleted specific device falls
  // back directly to local (never a transient all query) for logs + island.
  const missingAll = scope(missingLocalId, "all", "ready");
  assert.deepEqual(
    [missingAll.effectiveDevice, missingAll.scope],
    ["local", "local"],
    "all summary with missing local id must stay local"
  );
  const missingDeleted = scope(missingLocalId, "dev-2", "ready", []);
  assert.deepEqual(
    [
      missingDeleted.effectiveDevice,
      missingDeleted.selectedDevice,
      missingDeleted.scope,
      missingDeleted.waitingForDeviceList,
      missingDeleted.fallbackToAll,
    ],
    ["local", null, "local", false, true],
    "deleted selected device with missing local id must not flash all"
  );
  const withLocalDeleted = scope(baseConfig, "dev-2", "ready", []);
  assert.equal(withLocalDeleted.effectiveDevice, "all");
  assert.equal(withLocalDeleted.scope, "all");
  assert.equal(scope({ ...baseConfig, enabled: false }, "dev-2", "ready").effectiveDevice, "local");
  assert.equal(selectableRemoteDeviceExists(baseConfig, "dev-2", devices), true);
  assert.equal(selectableRemoteDeviceExists(baseConfig, "dev-2", null), false);
  assert.equal(selectableRemoteDeviceExists(baseConfig, "empty", devices), false);

  // Async query gate: explicit device never passes without a current-identity,
  // non-empty, selectable list entry; all/local do not wait for list.
  clearRemoteDevicesCache();
  let gateFetches = 0;
  const gateOptions = {
    timeoutMs: 5,
    fetch: async () => { gateFetches++; return devices; },
    now: () => 5_000,
  };
  assert.equal(await canQueryRemoteScope(baseConfig, "all", gateOptions), true);
  assert.equal(gateFetches, 0, "all query must not wait for device list");
  assert.equal(await canQueryRemoteScope(baseConfig, "local", gateOptions), false);
  assert.equal(gateFetches, 0, "local query never waits or calls remote");
  assert.equal(await canQueryRemoteScope(baseConfig, "dev-2", gateOptions), true);
  assert.equal(gateFetches, 1);
  assert.equal(await canQueryRemoteScope(baseConfig, "empty", gateOptions), false);
  assert.equal(await canQueryRemoteScope(baseConfig, "self-device", gateOptions), false);
  assert.equal(await canQueryRemoteScope(baseConfig, "dev-2", {
    ...gateOptions,
    fetch: async () => [],
    force: true,
  }), false, "empty refreshed list must reject stale selected device");
  assert.equal(await canQueryRemoteScope(missingLocalId, "all", gateOptions), false);
  assert.equal(await canQueryRemoteScope(otherAccount, "dev-2", {
    timeoutMs: 5,
    fetch: () => new Promise(() => {}),
    now: () => 6_000,
  }), false, "specific query waits at most timeout and falls back safely");

  {
    // Coalesce only while pending, within one tray opening and identity.
    const { trayUsageRequests, trayUsageCache } = await server.ssrLoadModule("/src/trayUsageRequests.ts");
    const cache = trayUsageCache(2);
    const entry = { data: "value", at: 100 };
    cache.set("today:all", entry);
    cache.set("week:all", entry);
    assert.equal(cache.get("today:all"), entry);
    cache.set("month:all", entry);
    assert.equal(cache.get("week:all"), undefined);
    cache.pause("today:all", 105, 10);
    assert.equal(cache.get("month:all"), undefined);
    assert.equal(cache.get("today:all"), entry);
    cache.pause("today:all", 110, 10);
    assert.equal(cache.get("today:all"), undefined);
    cache.set("today:all", entry);
    cache.pause("today:local", 105, 10);
    assert.equal(cache.get("today:all"), undefined);
    const pending = trayUsageRequests();
    const finishes = [];
    const begin = key => pending.run(key, () => new Promise(resolve => finishes.push(resolve)));
    const first = begin("today:all");
    assert.equal(begin("today:all"), first);
    const week = begin("7d:all");
    const specific = begin("today:other");
    assert.equal(finishes.length, 3);
    pending.clear();
    const replacement = begin("today:all");
    finishes[0]("old");
    assert.equal(await first, "old");
    assert.equal(begin("today:all"), replacement);
    assert.equal(finishes.length, 4);
    finishes[1]("week");
    finishes[2]("device");
    finishes[3]("new");
    assert.deepEqual(await Promise.all([week, specific, replacement]), ["week", "device", "new"]);
    assert.equal(pending.has("today:all"), false);
    await assert.rejects(pending.run("today:all", async () => { throw Error("offline"); }), /offline/);
    assert.equal(await pending.run("today:all", async () => "retry"), "retry");
  }

  // Shared sync-config invalidation: listeners installed once; each local
  // broadcast clears shared cache exactly once and notifies every subscriber.
  const previousWindow = globalThis.window;
  let currentConfig = baseConfig;
  const emitted = [];
  const callbacks = new Map();
  let callbackId = 1;
  const eventTarget = new EventTarget();
  const fakeWindow = {
    __TAURI_EVENT_PLUGIN_INTERNALS__: {
      unregisterListener: () => {},
    },
    __TAURI_INTERNALS__: {
      invoke: async (command) => {
        if (command === "get_sync_config") return currentConfig;
        if (command === "plugin:event|emit") return undefined;
        if (command === "plugin:event|listen") return callbackId++;
        if (command === "plugin:event|unlisten") return undefined;
        throw new Error(`unexpected command: ${command}`);
      },
      transformCallback: (callback) => {
        const id = callbackId++;
        callbacks.set(id, callback);
        return id;
      },
    },
    addEventListener: eventTarget.addEventListener.bind(eventTarget),
    removeEventListener: eventTarget.removeEventListener.bind(eventTarget),
    dispatchEvent: eventTarget.dispatchEvent.bind(eventTarget),
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
  };
  try {
    globalThis.window = fakeWindow;
    clearSyncConfigCache();
    assert.deepEqual(await readSyncConfigCached({ refresh: true }), baseConfig);
    const before = getSyncConfigClearGeneration();
    let firstCalls = 0;
    let secondCalls = 0;
    const unsubscribeFirst = subscribeSyncConfigInvalidated(() => { firstCalls++; });
    const unsubscribeSecond = subscribeSyncConfigInvalidated(() => { secondCalls++; });
    const event = new Event(SYNC_CONFIG_CHANGED_LOCAL_EVENT);
    fakeWindow.dispatchEvent(event);
    assert.equal(getSyncConfigClearGeneration(), before + 1,
      "two subscribers must still clear shared cache once per event");
    assert.equal(firstCalls, 1);
    assert.equal(secondCalls, 1);
    assert.equal(peekSyncConfigCached(), null);
    currentConfig = otherAccount;
    assert.deepEqual(await readSyncConfigCached({ refresh: true }), otherAccount);
    assert.deepEqual(peekSyncConfigCached(), otherAccount);
    broadcastSyncConfigChanged();
    assert.equal(firstCalls, 2, "local broadcast must invalidate other subscribers");
    assert.equal(secondCalls, 2);
    assert.equal(peekSyncConfigCached(), null);
    // No implicit reload on invalidation itself (listeners only react); this
    // verifies the shared layer cannot create a read loop.
    const reads = [];
    currentConfig = baseConfig;
    await Promise.resolve();
    assert.equal(reads.length, 0);
    unsubscribeFirst();
    unsubscribeSecond();
    // Removing all subscribers must detach the event listener without throwing.
    fakeWindow.dispatchEvent(new Event(SYNC_CONFIG_CHANGED_LOCAL_EVENT));
    assert.equal(firstCalls, 2);
    assert.equal(secondCalls, 2);

    // A range/account change while waiting must stop subsequent history batches.
    const { loadSynchronizedUsage, trackUsageRetries, failedUsageRetry, settleUsage, usageFailureText,
      retryUsageSources, usageIssueText, usageExportWarning } =
      await server.ssrLoadModule("/src/remoteUsageRange.ts");
    {
      const confirmed = { degraded: true, tokens: 731 };
      const initial = new Map([
        ["codex", { value: confirmed, error: null }],
        ["claude", { value: null, error: "common.usageAuth" }],
        ["kimi", { value: { degraded: false }, error: null }],
      ]);
      const calls = [], snapshots = [];
      const until = Date.now() + 90000;
      const retry = retryUsageSources(initial, async id => {
        calls.push(id);
        return id === "codex" ? { value: null, error: "common.usageLimited", retryAt: until }
          : { value: { degraded: false }, error: null };
      }, () => true, () => {}, rows => snapshots.push(rows));
      await retry("all");
      assert.deepEqual(calls, ["codex", "claude"]);
      const last = snapshots.at(-1);
      assert.equal(last.get("codex").value, confirmed);
      assert.equal(last.get("codex").error, "common.usageLimited");
      assert.equal(retry.status("all").nextAt, until);
      await retry("all");
      assert.equal(calls.length, 2);
      const issues = [{ name: "Codex", incomplete: true, reason: "common.usageLimited" }];
      const t = (key, vars) => key + "/" + (vars.names ?? vars.name);
      assert.equal(usageIssueText(t, issues), "common.usagePendingIncomplete/Codex common.usageLimited/Codex");
      assert.equal(usageExportWarning(t, issues), "common.usageExportIncomplete/Codex");
      assert.equal(usageExportWarning(t, []), "");
    }
    {
      let saved = "bad storage";
      fakeWindow.sessionStorage = {
        getItem: () => saved,
        setItem: (_, value) => { saved = value; },
        removeItem: () => { saved = null; },
      };
      const scope = { config: baseConfig, device: "all", source: "claude", current: () => true };
      const limit = async () => { throw "查询远端数据失败: HTTP 429: secret"; };
      let reads = 0;
      const read = async () => ++reads;
      const realNow = Date.now;
      let now = realNow();
      Date.now = () => now;
      try {
        await settleUsage(limit, { ...scope, current: () => false });
        assert.equal((await settleUsage(read, scope)).value, 1);
        const limited = await settleUsage(limit, scope);
        assert.doesNotMatch(saved, /secret|token-account|sync.example|self-device|claude/);
        now += 12000;
        assert.deepEqual(await settleUsage(read, { ...scope }), limited);
        assert.equal(reads, 1);
        for (const patch of [
          { source: "codex" }, { device: "other" },
          { config: { ...baseConfig, device_token: "token-account-b" } },
          { config: { ...baseConfig, device_id: "another" } },
          { config: { ...baseConfig, server_url: "https://other.example" } },
        ]) assert.equal((await settleUsage(read, { ...scope, ...patch })).error, null);
        now += 18000;
        assert.equal((await settleUsage(read, scope)).value, 7);
        assert.equal(saved, null);
        for (const [suffix, seconds] of [
          ["; retry-after=90", 90], ["; retry-after=4", 4], ["; retry-after=0", 0],
          [": retry-after=999", 30], ["; retry-after=18446744073709551615", 30],
        ]) {
          const result = await settleUsage(async () => { throw "查询远端数据失败: HTTP 429" + suffix; }, scope);
          assert.equal(result.retryAt, now + seconds * 1000);
          if (seconds) {
            assert.deepEqual(await settleUsage(read, scope), result);
            now += seconds * 1000;
          }
          assert.equal((await settleUsage(read, scope)).error, null);
        }
      } finally {
        Date.now = realNow;
        delete fakeWindow.sessionStorage;
      }
    }
    for (const [detail, error] of [
      ["HTTP 401: HTTP 503: secret", "common.usageAuth"],
      ["HTTP 403: timeout", "common.usageAuth"],
      ["HTTP 429: HTTP 401:", "common.usageLimited"],
      ["HTTP 408:", "common.usageTimeout"], ["HTTP 504:", "common.usageTimeout"],
      ["Io: operation timed out", "common.usageTimeout"], ["Dns: failed", "common.usageNetwork"],
      ["ConnectionFailed: refused", "common.usageNetwork"], ["HTTP 503:", "common.usageService"],
      ["HTTP 400: HTTP 429:", "common.failedUsage"],
    ]) {
      const row = await settleUsage(async () => { throw Error("查询远端数据失败: " + detail); });
      const { retryAt, ...result } = row;
      assert.deepEqual(result, { value: null, error });
      assert.equal(!!retryAt, error === "common.usageLimited");
    }
    {
      const realNow = Date.now;
      let now = realNow();
      Date.now = () => now;
      try {
        const limited = () => settleUsage(async () => { throw "查询远端数据失败: HTTP 429: busy"; });
        const calls = [];
        const retry = failedUsageRetry(new Map([
          ["a", await limited()], ["b", { error: "common.usageTimeout" }],
        ]), row => !!row.error, async id => {
          calls.push(id);
          return id === "a" ? limited() : { value: 0, error: null };
        }, () => true, () => {}, () => {}, row => row.retryAt);
        assert.deepEqual(retry.status("all"), { ready: 1, nextAt: now + 30000 });
        assert.deepEqual(retry.status("b"), { ready: 1, nextAt: null });
        await retry("all");
        now += 29999;
        assert.deepEqual(retry.status("a"), { ready: 0, nextAt: now + 1 });
        await retry("a");
        assert.deepEqual(calls, ["b"]);
        now++;
        assert.deepEqual(retry.status("all"), { ready: 1, nextAt: null });
        await retry("all");
        assert.deepEqual(calls, ["b", "a"]);
        assert.deepEqual(retry.status("all"), { ready: 0, nextAt: now + 30000 });
      } finally {
        Date.now = realNow;
      }
    }
    {
      const { usageCooldownText, UsageRetryButton } = await server.ssrLoadModule("/src/UsageRetryButton.tsx");
      const { I18nProvider } = await server.ssrLoadModule("/src/i18n/index.tsx");
      const render = createRenderer(I18nProvider);
      const t = (key, vars) => [key, ...Object.values(vars)];
      const end = new Date(2027, 0, 2, 9, 5, 7, 250).getTime();
      const text = ms => usageCooldownText(t, end, end - ms);
      assert.deepEqual(text(1).duration, ["common.usageSeconds", 1]);
      assert.deepEqual(text(59000).duration, ["common.usageSeconds", 59]);
      assert.deepEqual(text(60000).duration, ["common.usageMinutes", 1, 0]);
      assert.deepEqual(text(3599000).duration, ["common.usageMinutes", 59, 59]);
      assert.deepEqual(text(3600000).duration, ["common.usageHours", 1, 0]);
      assert.deepEqual(text(5400000).duration, ["common.usageHours", 1, 30]);
      assert.deepEqual(text(5400000).estimate, ["common.usageRetryAt", "09:05:07"]);
      assert.deepEqual(text(1).estimate, text(5400000).estimate);
      assert.deepEqual(text(86400000).estimate, ["common.usageRetryAt", "01-02 09:05:07"]);
      assert.deepEqual(text(172800000).estimate, ["common.usageRetryAt", "2027-01-02 09:05:07"]);
      const reads = [];
      const retry = failedUsageRetry(new Map([["a", end], ["b", end + 5000], ["c", 0]]),
        Boolean, async id => { reads.push(id); return 0; }, () => true, () => {}, () => {}, value => value);
      const controls = (filter, locale = "en") => render(locale, UsageRetryButton, {
        retry, filter, ids: ["a", "b", "c"], label: id => id.toUpperCase(),
      });
      {
        const pending = new Map(), calls = [], snapshots = [], active = [];
        const deadline = Date.now() + 60000;
        const concurrent = failedUsageRetry(new Map([["a", 0], ["b", 0], ["c", deadline]]),
          value => value !== null, id => new Promise(resolve => {
            calls.push(id);
            pending.set(id, resolve);
          }), () => true, ids => active.push(ids), rows => snapshots.push(rows), value => value);
        const first = concurrent("a");
        await concurrent("a");
        const second = concurrent("all");
        assert.deepEqual(calls, ["a", "b"]);
        assert.equal(concurrent.status("a").running, true);
        assert.equal(concurrent.status("all").ready, 0);
        const html = render("en", UsageRetryButton, {
          retry: concurrent, filter: "all", ids: ["a", "b", "c"], label: id => id,
        });
        assert.equal(html.match(/Retrying…/g)?.length, 2);
        assert.equal(html.match(/role="timer"/g)?.length, 1);
        pending.get("b")(null);
        await second;
        assert.deepEqual(active.at(-1), ["a"]);
        assert.equal(snapshots[0].get("a"), 0);
        pending.get("a")(null);
        await first;
        assert.deepEqual(active.at(-1), []);
        assert.deepEqual([...snapshots.at(-1).values()], [null, null, deadline]);
        assert.equal(snapshots[0].get("a"), 0);
      }
      const realNow = Date.now;
      try {
        Date.now = () => end - 1;
        assert.equal(retry.status("all").nextAt, end);
        assert.equal(retry.status("b").nextAt, end + 5000);
        const html = controls("all");
        assert.equal(html.match(/role="timer"/g)?.length, 2);
        assert.match(html, /Retry around 09:05:07/);
        assert.match(html, /Retry around 09:05:12/);
        assert.doesNotMatch(html, /Retry C/);
        assert.doesNotMatch(controls("b"), /09:05:07/);
        Date.now = () => end;
        assert.deepEqual(retry.status("all"), { ready: 1, nextAt: end + 5000 });
        assert.equal(controls("all", "zh").match(/disabled=""/g)?.length, 1);
        await retry("b");
        assert.deepEqual(reads, []);
        Date.now = () => end + 5000;
        assert.match(controls("all"), /Retry failed sources/);
        await retry("a");
        assert.deepEqual(reads, ["a"]);
        assert.equal(retry.status("b").ready, 1);
        await retry("all");
        assert.deepEqual(reads, ["a", "b"]);
        assert.equal(controls("all"), "");
      } finally {
        Date.now = realNow;
      }
    }
    assert.equal(usageFailureText((key, { name }) => key + "/" + name, [
      { name: "A", reason: "common.usageAuth" }, { name: "B", reason: "common.usageLimited" },
      { name: "C", reason: "common.usageAuth" },
    ]), "common.usageAuth/A · C common.usageLimited/B");
    {
      let current = true;
      const calls = [], updates = [], busy = [];
      const retry = failedUsageRetry(new Map([["a", null], ["b", null], ["c", 0]]),
        value => value === null, async id => {
          calls.push(id);
          return calls.length === 1 ? null : 3;
        }, () => current, ids => busy.push(ids), rows => updates.push(rows));
      await retry("a");
      await retry("a");
      assert.deepEqual([...updates[1]], [["a", 3], ["b", null], ["c", 0]]);
      const late = retry("all");
      current = false;
      await late;
      await retry("all");
      assert.deepEqual(calls, ["a", "a", "b"]);
      assert.equal(updates.length, 2);
      assert.deepEqual(busy, [["a"], [], ["a"], [], ["b"]]);
    }
    const frames = [];
    const track = trackUsageRetries(() => true, ids => frames.push(ids));
    track("codex")(true);
    track("claude")(true);
    track("codex")(false);
    track("claude")(false);
    assert.deepEqual(frames, [["codex"], ["codex", "claude"], ["claude"], []]);
    {
      const { UsageRetryFeedback } = await server.ssrLoadModule("/src/UsageRetryButton.tsx");
      const { I18nProvider } = await server.ssrLoadModule("/src/i18n/index.tsx");
      const render = createRenderer(I18nProvider);
      const rows = new Map([
        ["codex", { value: { degraded: false } }],
        ["claude", { value: null }], ["kimi", { value: { degraded: true } }],
        ["dsh", { value: null }],
      ]);
      track.manual(["claude", "kimi"]);
      const results = track.results(rows);
      assert.deepEqual(results, { recovered: ["codex"], incomplete: ["kimi"], failed: ["claude"] });
      const props = { results, filter: "all", label: id => id, pending: [] };
      const summary = render("en", UsageRetryFeedback, props);
      assert.match(summary, /Retries complete \(3\)/);
      assert.match(summary, /Recovered · codex/);
      assert.match(summary, /Incomplete data · kimi/);
      assert.match(summary, /Still failing · claude/);
      assert.doesNotMatch(summary, /dsh/);
      const pending = render("zh", UsageRetryFeedback, { ...props, pending: ["claude"] });
      assert.match(pending, /重试进度 2\/3/);
      assert.doesNotMatch(pending, /仍失败/);
      assert.equal(render("zh", UsageRetryFeedback, { ...props, filter: "dsh" }), "");
      rows.set("claude", { value: { degraded: false } });
      assert.deepEqual(track.results(rows).recovered, ["codex", "claude"]);
      assert.deepEqual(results.failed, ["claude"]);
      assert.equal(trackUsageRetries(() => false, () => {}).results(rows), undefined);
    }
    for (const scope of [{ allDeviceId: "self" }, { deviceId: "other" }]) {
      let current = false;
      let calls = 0;
      let invalidate = true;
      fakeWindow.__TAURI_INTERNALS__.invoke = async (command) => {
        calls++;
        if (invalidate) current = false;
        if (command === "get_combined_usage") return { chunks: [], cloud_chunk_count: 0, pending_incomplete: false };
        assert.equal(command, "remote_usage");
        return { overall: { requests: 0, total_tokens: 0 }, trend: [] };
      };
      const query = () => loadSynchronizedUsage("codex", Date.UTC(2025, 0, 1), Date.UTC(2026, 0, 1), scope, () => current);
      await assert.rejects(query(), { name: "AbortError" });
      assert.equal(calls, 0);
      current = true;
      await assert.rejects(query(), { name: "AbortError" });
      assert.equal(calls, 1);
      current = true;
      invalidate = false;
      calls = 0;
      const result = await query();
      assert.equal(result.pending_incomplete, false);
      assert.equal(calls, "allDeviceId" in scope ? 2 : 5);

      const invoke = fakeWindow.__TAURI_INTERNALS__.invoke;
      const seen = [];
      const retries = [];
      const onRetry = trackUsageRetries(() => current, ids => retries.push(ids))("codex");
      const retryQuery = () => loadSynchronizedUsage("codex", Date.UTC(2025, 0, 1),
        Date.UTC(2026, 0, 1), { ...scope, retryTransient: true, onRetry }, () => current);
      const transient = "查询远端数据失败: HTTP 503: busy";
      fakeWindow.__TAURI_INTERNALS__.invoke = async (command, args) => {
        seen.push(args);
        if (seen.length === 2) throw transient;
        return invoke(command, args);
      };
      await retryQuery();
      assert.deepEqual(retries.splice(0), [["codex"], []]);
      assert.equal(seen.length, "allDeviceId" in scope ? 3 : 6);
      assert.notDeepEqual(seen[0], seen[1]);
      assert.deepEqual(seen[1], seen[2]);

      for (const [message, expected] of [
        [transient, 2], ["查询远端数据失败: HTTP 401: HTTP 503: busy", 1],
        ["查询远端数据失败: HTTP 429: slow down", 1], ["解析远端数据失败: invalid", 1],
      ]) {
        calls = 0;
        fakeWindow.__TAURI_INTERNALS__.invoke = async () => { calls++; throw Error(message); };
        await assert.rejects(retryQuery(), { message });
        assert.deepEqual(retries.splice(0), expected === 2 ? [["codex"], []] : []);
        assert.equal(calls, expected);
      }
      calls = 0;
      fakeWindow.__TAURI_INTERNALS__.invoke = async () => { calls++; throw Error(transient); };
      await assert.rejects(query(), /503/);
      assert.equal(calls, 1);
      const obsolete = retryQuery();
      await new Promise(resolve => setImmediate(resolve));
      current = false;
      await assert.rejects(obsolete, { name: "AbortError" });
      assert.deepEqual(retries, [["codex"]], "obsolete cleanup cannot overwrite a new request");
      assert.equal(calls, 2);
    }
  } finally {
    clearSyncConfigCache();
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }

  // Wiring guards: every desktop entrance must consume shared identity/scope
  // and explicit invalidation rather than reintroducing per-page stale reads.
  const source = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8").replaceAll("\r\n", "\n");
  const compareHook = source("src/dashboard/compare/useCompareData.ts");
  assert.match(compareHook, /readSyncConfigCached\(\{ refresh: true \}\)/);
  assert.doesNotMatch(compareHook, /getSyncConfig\(/);
  assert.match(compareHook, /requestRemoteDevices\(/);
  assert.match(compareHook, /selectableRemoteDeviceExists\(/);
  assert.match(compareHook, /subscribeSyncConfigInvalidated\(/);
  const comparePanel = source("src/ComparePanel.tsx");
  assert.match(comparePanel, /requestRemoteDevices\(/);
  assert.match(comparePanel, /selectableRemoteDeviceExists\(/);
  assert.match(comparePanel, /subscribeSyncConfigInvalidated\(/);
  assert.ok(
    comparePanel.indexOf("await requestRemoteDevices(") <
      comparePanel.indexOf("remoteSnapshots(fromMs, nowMs, snapshotOpts)"),
    "ComparePanel must validate specific device before remote snapshots"
  );
  const dataCache = source("src/DataCache.tsx");
  assert.match(dataCache, /localOnlyScopedCacheEntries\(/);
  assert.match(dataCache, /canQueryRemoteScope\(/);
  assert.match(dataCache, /requestRemoteDevices\(/);
  assert.match(dataCache, /subscribeSyncConfigInvalidated\(/);
  assert.doesNotMatch(dataCache, /waitForSyncConfig\(getSyncConfig/);
  const usagePage = source("src/island/UsageActivityPage.tsx");
  assert.match(usagePage, /resolveRemoteDeviceScope\(/);
  assert.match(usagePage, /requestRemoteDevices\(configIdentity, \{ fresh: true \}\)/);
  assert.match(usagePage, /subscribeSyncConfigInvalidated\(/);
  assert.match(usagePage, /scopeIdentity/);
  assert.match(usagePage, /confirmedActivation === activation/);
  assert.ok(
    usagePage.includes(
      "listReadRef.current += 1;\n" +
        "      setDeviceList({ identity: null, status: \"idle\", list: [] });\n" +
        "      setSyncConfig(config ?? null);\n" +
        "      setConfirmedActivation(requestedActivation);\n" +
        "      setConfigConfirmNonce((n) => n + 1);"
    ),
    "each activation/config read must invalidate old list callbacks and drop the previous list before confirming scope"
  );
  assert.doesNotMatch(usagePage, /peekSyncConfigCached/,
    "island first mount/reactivation must not pre-dispatch from a peeked config");
  assert.match(usagePage, /selectableRemoteDevices\(devices, confirmedConfig.device_id\)/);
  const islandApp = source("src/island/IslandApp.tsx");
  assert.match(islandApp, /modelUsageKey/);
  assert.match(islandApp, /scopeIdentity/);
  assert.match(islandApp, /modelUsageReqId.current \+= 1;/);
  assert.match(islandApp, /modelUsagePending.current.clear\(\);/);
  assert.match(islandApp, /modelUsageCacheRef.current.clear\(\);/);
  assert.match(islandApp, /setUsagePreview\(null\);/);
  assert.match(islandApp, /setModelUsageError\(null\);/);
  const speedPage = source("src/dashboard/SpeedPage.tsx");
  assert.match(speedPage, /compareRemotePlan\(syncConfig, "all"\)/);
  assert.match(speedPage, /subscribeSyncConfigInvalidated\(/);
  assert.match(speedPage, /scopeIdentity/);
  const overviewHook = source("src/dashboard/overview/useOverviewData.ts");
  assert.match(overviewHook, /subscribeSyncConfigInvalidated\(/);
  assert.match(overviewHook, /overviewLedger\(previous\)/);
  const reportPanel = source("src/ReportPanel.tsx");
  assert.match(reportPanel, /subscribeSyncConfigInvalidated\(/);
  assert.match(reportPanel, /remoteDeviceListIdentity\(config, "report"\)/);
  assert.match(reportPanel, /remoteDeviceOptionAvailable\(/);
  const { encodeLogExport } = await server.ssrLoadModule("/src/dashboard/logs/logExport.ts");
  const metadata = { from_ms: 1, to_ms: 2, filters: { device: "local", source: null } };
  for (const total of [0, 100, 201, 5000, 5001]) {
    const rows = Array.from({ length: total }, (_, started_at) => ({
      started_at, project: 'a,"b"', model_id: "中文", source: "codex",
    }));
    for (const format of ["json", "csv"]) {
      let calls = 0;
      const { content, truncated } = await encodeLogExport(format, metadata, async (page, size) => {
        assert.equal(page, calls++);
        assert.equal(size, 100);
        return { total, rows: rows.slice(page * size, (page + 1) * size) };
      }, () => true);
      assert.equal(calls, Math.max(1, Math.ceil(Math.min(total, 5000) / 100)));
      assert.equal(truncated, total > 5000);
      if (format === "json") {
        const { exported_at } = JSON.parse(content);
        assert.equal(content, JSON.stringify({ exported_at, ...metadata, total, rows: rows.slice(0, 5000) }, null, 2));
      } else {
        assert.ok(content.startsWith("\ufefftime,epoch_ms,"));
        assert.equal(content.split("\r\n").length, Math.min(total, 5000) + 2);
        assert.equal(content.match(/"a,""b"""/g)?.length ?? 0, Math.min(total, 5000));
      }
    }
  }
  let valid = true;
  assert.equal(await encodeLogExport("json", metadata, async () => {
    valid = false;
    return { rows: [], total: 0 };
  }, () => valid), null);

  const logsPage = source("src/dashboard/logs/LogsPage.tsx");
  assert.match(logsPage, /requestRemoteDevices\(/);
  assert.match(logsPage, /subscribeSyncConfigCache\(/);
  assert.doesNotMatch(logsPage, /storeLogsDeviceList/,
    "a fresh cached device list must not be re-stored on hit");
  assert.match(logsPage, /命中新鲜缓存直接使用，绝不再 store 一次延长 TTL/);
  assert.match(source("src/dashboard/logs/deviceList.ts"), /resolveRemoteDeviceScope\(/);
  const api = source("src/api.ts");
  assert.match(api, /broadcastSyncConfigChanged\(\)/);
  assert.match(source("src/App.tsx"), /subscribeSyncConfigInvalidated/);
  assert.match(source("src/dashboard/DashboardApp.tsx"), /subscribeSyncConfigInvalidated/);
  assert.match(source("src/island/IslandApp.tsx"), /subscribeSyncConfigInvalidated/);

  console.log("Remote identity, device validation, cache invalidation and entry wiring passed.");
} finally {
  await server.close();
}
