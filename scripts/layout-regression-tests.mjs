// Offline layout regression through the tracked desktop layout entry.
import assert from "node:assert/strict";
import { withDesktopModule } from "./desktop-ssr-loader.mjs";

await withDesktopModule("/src/uiLayout.ts", ({
  LAYOUT_VERSION,
  MAX_CARD_HEIGHT,
  MIN_CARD_HEIGHT,
  UI_LAYOUT_KEY,
  cardDefinitions,
  defaultPageLayout,
  normalizePageLayout,
  pageKey,
  readCardState,
  readPageLayout,
  writeCardState,
}) => {

  const data = new Map();
  const previousStorage = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: (key) => data.get(String(key)) ?? null,
    setItem: (key, value) => data.set(String(key), String(value)),
    removeItem: (key) => data.delete(String(key)),
    clear: () => data.clear(),
  };

  try {
    const panelPageKey = pageKey("panel", "summary");
    const defs = cardDefinitions("panel", "summary");
    const defaults = defaultPageLayout("panel", "summary", "classic");

    // Corrupt storage is safe and never throws.
    data.set(UI_LAYOUT_KEY, "{broken-json");
    assert.deepEqual(readPageLayout("panel", "summary"), defaults);
    data.set(
      UI_LAYOUT_KEY,
      JSON.stringify({
        v: 2,
        pages: { [panelPageKey]: { scheme: "bogus", order: {}, cards: [] } },
        custom: null,
      })
    );
    const malformed = readPageLayout("panel", "summary");
    assert.equal(malformed.scheme, "classic");
    assert.deepEqual(malformed.order, defs.map((definition) => definition.id));
    assert.deepEqual(malformed.cards, defaults.cards);

    // One v2 fixture: invalid/duplicate order, supported/unsupported fields,
    // unknown cards, missing new cards, then a real resize write upgrades it.
    data.set(
      UI_LAYOUT_KEY,
      JSON.stringify({
        v: 2,
        pages: {
          [panelPageKey]: {
            scheme: "custom",
            customized: true,
            order: [
              "summary.models",
              42,
              "summary.quota",
              "summary.models",
              "ghost.card",
              null,
              "summary.agents",
              "summary.agents",
            ],
            cards: {
              "summary.models": {
                height: 180.6,
                collapsed: true,
                listExpanded: true,
                hidden: false,
                detail: "full",
              },
              "summary.quota": {
                height: 320.4,
                collapsed: true,
                listExpanded: true,
                hidden: false,
                detail: "full",
              },
              "summary.agents": {
                height: 300,
                collapsed: true,
                listExpanded: true,
                hidden: false,
                detail: "full",
              },
              "ghost.card": { height: 999, hidden: false },
            },
          },
        },
        custom: {},
      })
    );
    const migrated = readPageLayout("panel", "summary");
    assert.equal(migrated.scheme, "custom");
    assert.equal(migrated.customized, true);
    assert.deepEqual(
      migrated.order,
      [
        "summary.models",
        "summary.quota",
        "summary.agents",
        ...defs
          .map((definition) => definition.id)
          .filter((id) => !["summary.models", "summary.quota", "summary.agents"].includes(id)),
      ],
      "unknown/duplicate/non-string order entries are dropped and new cards append"
    );
    assert.deepEqual(migrated.cards["summary.quota"], {
      height: 320,
      collapsed: true,
      listExpanded: false,
      hidden: false,
      detail: "primary",
    });
    assert.deepEqual(migrated.cards["summary.models"], {
      height: 181,
      collapsed: true,
      listExpanded: false,
      hidden: false,
      detail: "primary",
    });
    assert.deepEqual(migrated.cards["summary.agents"], {
      height: null,
      collapsed: false,
      listExpanded: false,
      hidden: false,
      detail: "primary",
    });
    assert.deepEqual(migrated.cards["summary.usage"], {
      height: null,
      collapsed: false,
      listExpanded: false,
      hidden: true,
      detail: "full",
    });
    assert.equal("ghost.card" in migrated.cards, false);

    writeCardState("panel", "summary", "summary.quota", { height: 260 });
    const persisted = JSON.parse(data.get(UI_LAYOUT_KEY));
    assert.equal(persisted.v, LAYOUT_VERSION);
    assert.deepEqual(persisted.pages[panelPageKey].order, migrated.order);
    assert.equal(readCardState("panel", "summary", "summary.quota").height, 260);

    // Report embeds the shared overview ModelTable under its own card id/page:
    // collapse/expand state is isolated from the Overview model table.
    const reportDefs = cardDefinitions("dashboard", "report");
    assert.deepEqual(reportDefs.map((def) => def.id), ["report.models"]);
    assert.ok(cardDefinitions("dashboard", "overview").some((def) => def.id === "overview.models"));
    writeCardState("dashboard", "overview", "overview.models", {
      collapsed: false,
      listExpanded: false,
    });
    writeCardState("dashboard", "report", "report.models", {
      collapsed: true,
      listExpanded: true,
    });
    const overviewCard = readCardState("dashboard", "overview", "overview.models");
    assert.deepEqual(
      [overviewCard.collapsed, overviewCard.listExpanded],
      [false, false],
      "report model-table preferences must not overwrite overview.models"
    );
    const reportCard = readCardState("dashboard", "report", "report.models");
    assert.deepEqual(
      [reportCard.collapsed, reportCard.listExpanded],
      [true, true]
    );

    // Height boundary table: only finite rounded integer px or null/auto survive.
    const heightCases = [
      [undefined, null],
      [null, null],
      ["300", null],
      [NaN, null],
      [Infinity, null],
      [-Infinity, null],
      [-10, null],
      [MIN_CARD_HEIGHT - 0.01, null],
      [MIN_CARD_HEIGHT, MIN_CARD_HEIGHT],
      [MIN_CARD_HEIGHT + 0.49, MIN_CARD_HEIGHT],
      [300.6, 301],
      [MAX_CARD_HEIGHT - 0.49, MAX_CARD_HEIGHT],
      [MAX_CARD_HEIGHT, MAX_CARD_HEIGHT],
      [MAX_CARD_HEIGHT + 1, MAX_CARD_HEIGHT],
      [1e9, MAX_CARD_HEIGHT],
    ];
    for (const [height, expected] of heightCases) {
      const layout = normalizePageLayout(
        { cards: { "summary.quota": { height } } },
        "panel",
        "summary"
      );
      assert.equal(
        layout.cards["summary.quota"].height,
        expected,
        `height ${String(height)} must normalize to ${String(expected)}`
      );
    }
    writeCardState("panel", "summary", "summary.quota", { height: 1e9 });
    assert.equal(
      readCardState("panel", "summary", "summary.quota").height,
      MAX_CARD_HEIGHT
    );

    console.log(
      `Layout desktop regression passed: legacy v2 fixture read/write, corrupt storage, capability cleanup, ${heightCases.length} height boundary cases.`
    );
  } finally {
    if (previousStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = previousStorage;
  }
});
