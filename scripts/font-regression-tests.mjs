// Offline font preference regression through the tracked desktop font entry.
import assert from "node:assert/strict";
import { withDesktopModule } from "./desktop-ssr-loader.mjs";

await withDesktopModule("/src/fontSettings.ts", ({
  DASHBOARD_FONT_KEY,
  DASHBOARD_FONT_LINK_KEY,
  DEFAULT_FONT_PX,
  FONT_LOCAL_EVENT,
  FONT_MAX_PX,
  FONT_MIN_PX,
  FONT_STEP_PX,
  PANEL_FONT_KEY,
  applyFontSettings,
  commitDashboardFontLink,
  commitDashboardFontPx,
  commitPanelFontPx,
  fontScaleOf,
  formatFontPx,
  isValidFontPx,
  loadDashboardFontLink,
  loadDashboardFontPx,
  loadPanelFontPx,
  previewFontPx,
  resetFontPx,
  resolveFontPx,
  revertFontPreview,
  sanitizeFontPx,
  stepFontPx,
}) => {

  const data = new Map();
  const storage = {
    getItem: (key) => data.get(String(key)) ?? null,
    setItem: (key, value) => data.set(String(key), String(value)),
    clear: () => data.clear(),
  };
  const style = new Map();
  const attributes = new Map();
  const localEvents = [];
  const fakeWindow = {
    dispatchEvent: (event) => {
      localEvents.push(event.type);
      return true;
    },
    __TAURI_INTERNALS__: { invoke: async () => null },
  };
  const fakeDocument = {
    documentElement: {
      style: { setProperty: (key, value) => style.set(key, String(value)) },
      setAttribute: (key, value) => attributes.set(key, String(value)),
    },
  };
  const fakeLocation = { pathname: "/index.html" };
  const previous = new Map(
    ["localStorage", "window", "document", "location"].map((name) => [
      name,
      Object.getOwnPropertyDescriptor(globalThis, name),
    ])
  );
  for (const [name, value] of [
    ["localStorage", storage],
    ["window", fakeWindow],
    ["document", fakeDocument],
    ["location", fakeLocation],
  ]) {
    Object.defineProperty(globalThis, name, {
      value,
      configurable: true,
      writable: true,
    });
  }

  try {
    assert.deepEqual(
      [FONT_MIN_PX, FONT_MAX_PX, DEFAULT_FONT_PX, FONT_STEP_PX],
      [10, 24, 13, 0.5]
    );
    assert.deepEqual(
      [10, 24].map(isValidFontPx),
      [true, true]
    );
    for (const invalid of [9.99, 24.01, NaN, Infinity, -Infinity]) {
      assert.equal(isValidFontPx(invalid), false, `invalid px ${String(invalid)}`);
    }
    for (const [input, fallback, expected] of [
      [9, 13, 10],
      [24.01, 13, 24],
      [NaN, 15, 15],
      [Infinity, 15, 15],
      [-Infinity, 15, 15],
      ["not-a-number", 15, 15],
      ["12.346", 13, 12.35],
      [12.344, 13, 12.34],
    ]) {
      assert.equal(sanitizeFontPx(input, fallback), expected);
    }
    assert.deepEqual(
      [formatFontPx(13), formatFontPx(14.3), formatFontPx(16.25)],
      ["13", "14.3", "16.25"]
    );
    assert.deepEqual(
      [
        stepFontPx(13, 1),
        stepFontPx(13, -1),
        stepFontPx(24, 1),
        stepFontPx(10, -1),
        stepFontPx(11.7, 1),
      ],
      [13.5, 12.5, 24, 10, 12]
    );

    // Legacy whole-UI scale migrates to panel px only; dashboard stays 13px.
    for (const [legacyScale, expectedPx] of [
      [0.9, 11.7],
      [1, 13],
      [1.1, 14.3],
      [1.25, 16.25],
    ]) {
      storage.clear();
      storage.setItem("zbar-ui-scale", String(legacyScale));
      assert.equal(loadPanelFontPx(), expectedPx);
      assert.equal(loadDashboardFontPx(), DEFAULT_FONT_PX);
      assert.equal(resolveFontPx("dashboard"), DEFAULT_FONT_PX);
      assert.equal(loadDashboardFontLink(), false);
    }

    storage.clear();
    storage.setItem("zbar-ui-scale", "1.25");
    storage.setItem(PANEL_FONT_KEY, "999");
    assert.equal(loadPanelFontPx(), 16.25);
    storage.setItem(PANEL_FONT_KEY, "14.5");
    assert.equal(loadPanelFontPx(), 14.5);
    storage.setItem(DASHBOARD_FONT_KEY, "25");
    assert.equal(loadDashboardFontPx(), DEFAULT_FONT_PX);
    storage.setItem(DASHBOARD_FONT_LINK_KEY, "1");
    assert.equal(loadDashboardFontLink(), true);
    assert.equal(resolveFontPx("dashboard"), 14.5);

    // Real apply/commit/preview entries exercise independent and linked prefs.
    storage.clear();
    fakeLocation.pathname = "/index.html";
    applyFontSettings();
    assert.deepEqual(
      [
        attributes.get("data-font-target"),
        attributes.get("data-font-px"),
        attributes.get("data-font-tier"),
        style.get("--ui-scale"),
      ],
      ["panel", "13", "sm", "1"]
    );
    fakeLocation.pathname = "/dashboard.html";
    applyFontSettings();
    assert.deepEqual(
      [attributes.get("data-font-target"), attributes.get("data-font-px")],
      ["dashboard", "13"]
    );

    commitDashboardFontPx(18);
    assert.deepEqual(
      [
        data.get(DASHBOARD_FONT_KEY),
        data.get(PANEL_FONT_KEY) ?? null,
        loadPanelFontPx(),
        attributes.get("data-font-px"),
        attributes.get("data-font-tier"),
        style.get("--ui-scale"),
      ],
      ["18", null, 13, "18", "lg", String(fontScaleOf(18))]
    );
    commitPanelFontPx(16);
    assert.deepEqual(
      [
        data.get(PANEL_FONT_KEY),
        resolveFontPx("dashboard"),
        attributes.get("data-font-px"),
      ],
      ["16", 18, "18"],
      "unlinked panel commit does not change dashboard"
    );

    commitDashboardFontLink(true);
    assert.deepEqual(
      [
        loadDashboardFontLink(),
        data.get(DASHBOARD_FONT_KEY),
        resolveFontPx("dashboard"),
        attributes.get("data-font-px"),
        style.get("--ui-scale"),
      ],
      [true, "18", 16, "16", String(fontScaleOf(16))]
    );
    commitPanelFontPx(21);
    assert.deepEqual(
      [
        data.get(DASHBOARD_FONT_KEY),
        loadDashboardFontPx(),
        resolveFontPx("dashboard"),
        attributes.get("data-font-px"),
        attributes.get("data-font-tier"),
      ],
      ["18", 18, 21, "21", "xl"],
      "linked panel commit updates dashboard without overwriting its own value"
    );

    commitDashboardFontPx(11);
    assert.deepEqual(
      [
        data.get(DASHBOARD_FONT_KEY),
        resolveFontPx("dashboard"),
        attributes.get("data-font-px"),
      ],
      ["11", 21, "21"],
      "dashboard commit while linked persists but does not override the link"
    );
    commitDashboardFontLink(false);
    assert.deepEqual(
      [
        loadDashboardFontLink(),
        resolveFontPx("dashboard"),
        attributes.get("data-font-px"),
        attributes.get("data-font-tier"),
        style.get("--ui-scale"),
      ],
      [false, 11, "11", "sm", String(fontScaleOf(11))]
    );

    previewFontPx("dashboard", 22.5);
    assert.deepEqual(
      [
        attributes.get("data-font-px"),
        attributes.get("data-font-tier"),
        style.get("--ui-scale"),
        data.get(DASHBOARD_FONT_KEY),
        loadDashboardFontPx(),
      ],
      ["22.5", "xl", String(fontScaleOf(22.5)), "11", 11]
    );
    revertFontPreview("dashboard");
    assert.deepEqual(
      [
        attributes.get("data-font-px"),
        attributes.get("data-font-tier"),
        loadDashboardFontPx(),
      ],
      ["11", "sm", 11]
    );

    assert.equal(commitDashboardFontPx(100), FONT_MAX_PX);
    assert.equal(data.get(DASHBOARD_FONT_KEY), "24");
    assert.equal(commitDashboardFontPx(-1), FONT_MIN_PX);
    assert.equal(data.get(DASHBOARD_FONT_KEY), "10");
    assert.equal(attributes.get("data-font-px"), "10");
    assert.equal(commitPanelFontPx(NaN), DEFAULT_FONT_PX);
    assert.equal(data.get(PANEL_FONT_KEY), "13");
    resetFontPx("dashboard");
    assert.deepEqual(
      [
        data.get(DASHBOARD_FONT_KEY),
        data.get(PANEL_FONT_KEY),
        attributes.get("data-font-px"),
        resolveFontPx("dashboard"),
      ],
      ["13", "13", "13", 13]
    );
    assert.ok(
      localEvents.includes(FONT_LOCAL_EVENT),
      "commits/reset broadcast the same-window font event"
    );

    console.log(
      "Font desktop regression passed: finite range, legacy scale migration, independent/linked preference, preview/revert."
    );
  } finally {
    for (const [name, descriptor] of previous) {
      if (descriptor === undefined) delete globalThis[name];
      else Object.defineProperty(globalThis, name, descriptor);
    }
  }
});
