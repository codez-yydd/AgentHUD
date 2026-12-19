// Run the two entry points in separate profiles with no access to real Tauri data.
import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { emit } from "@tauri-apps/api/event";

const dashboard = TEST_SURFACE === "dashboard";
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const ranges = [];
const historyModes = [];
const scopedHistory = [];
let delayNextHistory = 0;
let failNextHistory = false;
let usageReads = 0;
let cursorReads = 0;
const cursorQueries = [];
const cliQueries = [];
const cliPeriods = {};
let updateChecks = 0;
let sourceProbes = 0;
let dashboardPresenceBatches = 0;
let forecastReads = 0;
let suspended = false;
let cursorPeriod = null;
let cursorHistoryMode = null;
let providerHistory = [];
let geminiRow = null;
let kimiUsed = 42;
let visible = false;
let loginStarts = 0;
const cancelledLogins = [];
const polls = [];
let signedIn = false;
let copilotPeriod = "first";
let copilotCalls = 0;
let copilotReads = 0;
let grokQuotaEntries = [];
let grokManualCredentials = [];
let grokQuotaCalls = 0;
let grokPresenceCalls = 0;
let grokPresent = false;
let failGrokQuota = false;
let deepseekQuotaEntries = [];
let deepseekQuotaCalls = 0;
let deepseekPresent = false;
let deepseekGrant = false;
let deepseekKeyProbes = 0;
let deepseekGrantProbes = 0;
let deepseekGrantProbeDelay = 0;
let failDeepseekKeyProbe = false;
let failDeepseekGrantProbe = false;
let failDeepseekQuota = false;
const recoveryProviders = ["minimax", "opencodego"];
const recoveryPresent = { minimax: false, opencodego: false };
const recoveryProbes = { minimax: 0, opencodego: 0 };
const recoveryQuotaEntries = { minimax: [], opencodego: [] };
const recoveryQuotaCalls = { minimax: 0, opencodego: 0 };
const recoveryProviderPeriods = {};
const copilotPlanByPeriod = { first: "enterprise", other: "proPlus", new: "max" };
const openedUrls = [];
let delayCopilotRead = false;
let error;
let cursorPanelSnapshot = {
  login_period: "cursor-panel-budget",
  logged_in: true,
  error: null,
  events_error: null,
  events_incomplete: false,
  account_email: "billed@example.invalid",
  account_name: "Billed User",
  membership_type: "pro",
  billing_cycle_start: "2026-12-01T00:00:00Z",
  billing_cycle_end: "2026-12-31T00:00:00Z",
  plan: {
    enabled: false,
    used_cents: null,
    limit_cents: null,
    remaining_cents: null,
    total_pct: null,
    auto_pct: null,
    api_pct: null,
  },
  on_demand: null,
  personal_budget: { used_cents: 1235, limit_cents: 8000, remaining_cents: 6765 },
  team_pool: { used_cents: 3420, limit_cents: 12500, remaining_cents: 9080 },
  events: null,
  today_quota: null,
  daily: [],
  by_model: [],
  by_model_daily: [],
  current_model: null,
};
window.isTauri = true;
window.addEventListener("error", event => { error = event.message; });
Object.defineProperties(document, {
  hidden: { get: () => !visible },
  visibilityState: { get: () => visible ? "visible" : "hidden" },
});
function show(value) {
  visible = value;
  document.dispatchEvent(new Event("visibilitychange"));
  if (value) window.dispatchEvent(new Event("focus"));
}
function assert(ok, message) {
  if (!ok || error) throw Error(error || message);
}
mockWindows(dashboard ? "main-window" : "panel");
mockIPC(async (cmd, args) => {
  if (cmd === "dashboard_presence") {
    dashboardPresenceBatches++;
    return Object.fromEntries(args.providers.map(provider => [provider,
      provider === "grok" ? grokPresent :
      provider === "deepseek" ? deepseekPresent || deepseekGrant :
      recoveryPresent[provider] ?? false]));
  }
  if (cmd === "remote_source_presence") {
    sourceProbes++;
    return [];
  }
  if (cmd === "check_update") {
    updateChecks++;
    return null;
  }
  if (cmd === "plugin:opener|open_url") {
    openedUrls.push(args.url);
    return;
  }
  if (cmd === "get_copilot_quota") {
    copilotCalls++;
    return {
      sampledAt: Date.now(), loginPeriod: copilotPeriod ?? undefined,
      plan: copilotPeriod ? copilotPlanByPeriod[copilotPeriod] : undefined,
      creditsUsed: 17.25, usageBased: true,
      meters: [{ key: "chat", unlimited: false, remainingPct: 37 }],
    };
  }
  if (cmd === "get_copilot_quota_period") {
    copilotReads++;
    const current = copilotPeriod;
    if (delayCopilotRead) await pause(400);
    return current;
  }
  if (cmd === "list_accounts") return { current: null, accounts: [] };
  if (cmd === "fetch_credential_overview") return [];
  if (cmd === "list_provider_credentials") {
    if (args.provider === "grok") return grokManualCredentials;
    return dashboard && args.provider === "kimi" && signedIn
      ? [{ id: "fixture", kind: "token", label: "Kimi test account", maskedSecret: "••••" }]
      : [];
  }
  if (cmd === "has_provider_credentials" && args.provider === "grok") {
    grokPresenceCalls++;
    return grokPresent;
  }
  if (cmd === "has_provider_credentials" && args.provider === "deepseek") {
    deepseekKeyProbes++;
    if (failDeepseekKeyProbe) throw Error("private DeepSeek API key probe failure");
    return deepseekPresent;
  }
  if (cmd === "has_provider_credentials" &&
      recoveryProviders.includes(args.provider)) {
    recoveryProbes[args.provider]++;
    return recoveryPresent[args.provider];
  }
  if (cmd === "has_dsh_platform_grant") {
    deepseekGrantProbes++;
    if (failDeepseekGrantProbe) throw Error("private DSH grant probe failure");
    const delayed = deepseekGrantProbeDelay;
    deepseekGrantProbeDelay = 0;
    const result = deepseekGrant;
    if (delayed > 0) await pause(delayed);
    return result;
  }
  if (cmd === "start_kimi_device_auth") {
    const sessionId = String(++loginStarts);
    if (sessionId === "1") await pause(500);
    return { sessionId, userCode: "DEMO-" + sessionId, verificationUri: "https://example.invalid", expiresIn: sessionId === "4" ? 1 : 120, interval: 2 };
  }
  if (cmd === "cancel_kimi_device_auth") {
    cancelledLogins.push(args.sessionId);
    return;
  }
  if (cmd === "poll_kimi_device_auth") {
    polls.push([args.sessionId, performance.now()]);
    if (args.sessionId === "2") {
      await pause(500);
      return { status: "success" };
    }
    const n = polls.filter(([id]) => id === args.sessionId).length;
    if (n === 1) return { status: "slow_down", retryAfter: 9 };
    if (n === 2) return { status: "pending" };
    if (n === 3) return { status: "slow_down" };
    signedIn = true;
    return { status: "success" };
  }
  if (cmd === "get_cursor_usage_period") return null;
  if (cmd.endsWith("_usage") || cmd === "get_compare_tokens_for_agent") usageReads++;
  if (dashboard && cmd === "get_compare_tokens_for_agent") {
    return args.periods.map(([reset_at, end_at]) => ({ reset_at, end_at, total_tokens: args.source === "kimi" ? 541 : 731, requests: 3 }));
  }
  if (dashboard && (cmd === "get_gemini_usage" || cmd === "get_kimi_usage")) {
    const today = new Date();
    const label = [today.getMonth() + 1, today.getDate()].map(n => String(n).padStart(2, "0")).join("-");
    return { trend: [{ label, total_tokens: cmd === "get_kimi_usage" ? 541 : 731, requests: 3, cost_usd: 1, cost_cny: 7 }] };
  }
  if (cmd === "get_codex_usage") ranges.push(args.req.to_ms - args.req.from_ms);
  if (/^get_(codex|claude|kimi)_usage$/.test(cmd)) cliQueries.push(cmd);
  if (cmd === "get_provider_quota" && args.provider === "gemini") {
    cliQueries.push(args.provider);
    return [];
  }
  if (cmd === "get_provider_quota" && args.provider === "grok") {
    grokQuotaCalls++;
    if (failGrokQuota) throw Error("Grok quota unavailable");
    return grokQuotaEntries;
  }
  if (cmd === "get_provider_quota" && args.provider === "deepseek") {
    deepseekQuotaCalls++;
    if (failDeepseekQuota) throw Error("private DeepSeek quota failure");
    return deepseekQuotaEntries;
  }
  if (cmd === "get_provider_quota" &&
      recoveryProviders.includes(args.provider)) {
    recoveryQuotaCalls[args.provider]++;
    return recoveryQuotaEntries[args.provider];
  }
  if (cmd === "refresh_cli_quota") {
    cliQueries.push(args.source);
    cliPeriods[args.source] = "current-" + args.source;
    return true;
  }
  if (cmd === "get_codex_quota_analysis") {
    forecastReads++;
    return null;
  }
  if (cmd === "get_agent_quota_history") {
    historyModes.push(args.req.latest_per_source);
    if (args.req.source) scopedHistory.push(args.req);
    if (failNextHistory) {
      failNextHistory = false;
      throw Error("history unavailable");
    }
    const cli = Object.entries(cliPeriods).map(([source, login_period]) => ({
      source, login_period, ts: Date.now() - 10, plan_type: "pro",
      windows: [{
        key: { codex: "codex_30d", claude: "opus_weekly", kimi: "monthly" }[source],
        used_pct: { codex: 22, claude: 32, kimi: kimiUsed }[source],
        reset_at: Date.now() + 86400000,
      }],
    }));
    if (geminiRow) cli.push(geminiRow);
    const delay = delayNextHistory;
    delayNextHistory = 0;
    if (delay) await pause(delay);
    if (args.req.source) return cli.filter(row => row.source === args.req.source);
    const now = Date.now();
    const weeklyReset = now + 3 * 86400000;
    const cursorWindows = cursorHistoryMode === "weekly"
      ? [
          { key: "weekly", used_pct: 30, reset_at: weeklyReset },
          { key: "cursor_auto", used_pct: 10, reset_at: now + 86400000 },
          { key: "cursor_total", used_pct: 5, reset_at: now + 86400000 },
        ]
      : cursorHistoryMode === "monthly"
        ? [
            { key: "cursor_auto", used_pct: 20, reset_at: now + 86400000 },
            { key: "cursor_total", used_pct: 5, reset_at: now + 86400000 },
          ]
        : cursorHistoryMode === "weekly-malformed"
          ? [
              { key: "weekly", used_pct: 101, reset_at: weeklyReset },
              { key: "cursor_auto", used_pct: 20, reset_at: now + 86400000 },
            ]
          : [{ key: "cursor_total", used_pct: 25, reset_at: now + 86400000 }];
    return cursorPeriod ? [{
      source: "cursor", ts: now - 10, login_period: cursorPeriod, plan_type: "pro",
      windows: cursorWindows,
    }, ...cli] : cli;
  }
  if (cmd === "get_provider_quota_history") return providerHistory;
  if (cmd === "get_agent_quota_periods") return {
    cursor: cursorPeriod, kimi: null, gemini: geminiRow?.login_period ?? null,
    ...cliPeriods, codex_forecast_suspended: suspended,
    providers: { ...recoveryProviderPeriods },
  };
  if (["refresh_cursor_quota", "get_cursor_usage", "get_cursor_usage_events"].includes(cmd)) {
    cursorQueries.push(cmd);
    if (cmd === "refresh_cursor_quota") {
      cursorPeriod = "current";
      return true;
    }
  }
  if (!dashboard && cmd === "get_cursor_usage") {
    cursorReads++;
    return cursorPanelSnapshot;
  }
  if (cmd === "plugin:window|is_visible") return visible;
  if (cmd === "take_pending_dashboard_page") return "settings";
  if (cmd === "get_sync_config") return { enabled: false, device_token: "" };
  if (cmd === "get_pricing") return { usd: {} };
  if (cmd === "load_fx_rate") return 7.2;
  if (cmd === "get_cursor_config") return { usd_cny_rate: 7.2 };
  if (cmd === "get_currency_setting") {
    return dashboard ? { mode: "follow", currency: "cny" } : { mode: "cny", currency: "cny" };
  }
  if (cmd === "get_hud_bar_state") return { enabled: false };
  if (cmd === "get_trend" || cmd.endsWith("_quota_history")) return [];
  if (cmd.startsWith("plugin:window|") || cmd.startsWith("set_")) return false;
  throw Error("No fixture for " + cmd);
}, { shouldMockEvents: true });

async function checkQuotaAnchors() {
  const { calculateAgentQuotaDeltas, latestQuotaAnchors } = await import("../src/agentQuota");
  const sample = (ts, key, used_pct, reset_at) => ({
    source: "codex", ts, plan_type: "pro", login_period: "current", windows: [{ key, used_pct, reset_at }],
  });
  const day = 10000;
  const past = [sample(9800, "weekly", 40, 3), sample(9900, "hour5", 10, 1),
    sample(9000, "weekly", 30, 3), sample(9990, "weekly", 101, 3)];
  const today = [sample(10000, "weekly", 41, 3), sample(10000, "hour5", 12, 1),
    sample(10300, "hour5", 8, 2), sample(10200, "hour5", 2, 2)];
  const anchors = [...latestQuotaAnchors(past, day).values()];
  assert(anchors.length === 2, "Expected one anchor per valid quota window");
  const previous = { ...sample(9999, "weekly", 1, 3), login_period: "previous" };
  const { codex } = calculateAgentQuotaDeltas([...anchors, previous, ...today], day, 10400);
  assert(codex.weekly.pct === 1 && codex.hour5.pct === 8 && codex.hour5.samples === 4,
    "Incorrect midnight or reset delta");
}

async function checkCursorWeeklyHelpers() {
  const quota = await import("../src/agentQuota");
  const cockpitModel = await import("../src/dashboard/quota/model");
  const compareModel = await import("../src/dashboard/compare/model");
  const overview = await import("../src/dashboard/overview/useOverviewData");
  const day = 86_400_000;
  const now = Date.now();
  const reset = now + 3 * day;
  const maxReset = now + 7 * day + 3_600_000;
  const firstAt = now - 3 * day;
  const secondAt = firstAt + 60_000;
  const thirdAt = secondAt + 60_000;
  const fourthAt = thirdAt + 60_000;
  const fifthAt = fourthAt + 60_000;
  const sixthAt = fifthAt + 60_000;
  const weeklyPlan = (weekly, enabled = true) => ({
    enabled, used_cents: null, limit_cents: null, remaining_cents: null,
    total_pct: 55, auto_pct: 33, api_pct: 44, weekly,
  });

  assert(quota.activeCursorWeek(weeklyPlan({ used_pct: 0, reset_at: reset }), now)?.used_pct === 0,
    "Zero-use Cursor week was rejected");
  assert(quota.activeCursorWeek(weeklyPlan({ used_pct: 100, reset_at: reset }), now)?.used_pct === 100,
    "Fully-used Cursor week was rejected");
  assert(quota.activeCursorWeek(weeklyPlan({ used_pct: 25, reset_at: maxReset }), now)?.reset_at === maxReset,
    "Allowed Cursor reset tolerance was rejected");
  for (const invalid of [
    weeklyPlan({ used_pct: 25, reset_at: now }),
    weeklyPlan({ used_pct: 25, reset_at: now - 1 }),
    weeklyPlan({ used_pct: 25, reset_at: maxReset + 1 }),
    weeklyPlan({ used_pct: 25, reset_at: now + 100.5 }),
    weeklyPlan({ used_pct: -0.1, reset_at: reset }),
    weeklyPlan({ used_pct: 100.1, reset_at: reset }),
    weeklyPlan({ used_pct: NaN, reset_at: reset }),
    weeklyPlan({ used_pct: Infinity, reset_at: reset }),
    weeklyPlan({ used_pct: 25, reset_at: reset }, false),
  ]) assert(quota.activeCursorWeek(invalid, now) === null, "Invalid Cursor week was accepted");
  assert(quota.activeCursorWeek(weeklyPlan({ used_pct: 25, reset_at: reset }), NaN) === null,
    "Invalid clock accepted Cursor week");
  assert(quota.activeCursorWeek(null, now) === null, "Missing plan accepted Cursor week");
  assert(quota.cursorTotalOnly(weeklyPlan({ used_pct: 25, reset_at: reset })) === null,
    "Legacy total leaked alongside Cursor week");
  assert(quota.cursorTotalOnly({
    enabled: true, used_cents: null, limit_cents: null, remaining_cents: null,
    total_pct: 55, auto_pct: null, api_pct: null, weekly: null,
  }) === 55, "Legacy total fallback was lost");

  const row = (login_period, ts, windows) => ({
    source: "cursor", ts, login_period, plan_type: "pro", windows,
  });
  const legacyRow = row("week-one", firstAt, [
    { key: "cursor_auto", used_pct: 5, reset_at: reset },
  ]);
  const weeklyOne = row("week-one", secondAt, [
    { key: "weekly", used_pct: 30, reset_at: reset },
    { key: "cursor_auto", used_pct: 80, reset_at: reset },
    { key: "cursor_total", used_pct: 90, reset_at: reset },
  ]);
  const weeklyTwo = row("week-one", thirdAt, [
    { key: "weekly", used_pct: 40, reset_at: reset },
  ]);
  const weeklyHistory = quota.mergeAgentQuotaSnapshots([legacyRow, weeklyOne, weeklyTwo]);
  assert(weeklyHistory.length === 3, "Cursor weekly history was rejected by the validator");
  assert(quota.currentQuotaKey([weeklyOne], "cursor_auto", now) === "weekly",
    "Latest Cursor weekly snapshot did not win");
  assert(quota.calculateAgentQuotaDeltas(weeklyHistory, firstAt - 1000, now).cursor.weekly.pct === 10,
    "Cursor weekly delta was not calculated");

  const weeklyOverview = overview.agentQuotasFrom(weeklyHistory, now).get("cursor");
  assert(weeklyOverview?.window === "weekly" && weeklyOverview?.remainingPct === 60 &&
    weeklyOverview?.resetAt === reset && weeklyOverview?.monthly === null,
  "Overview exposed Cursor weekly incorrectly");
  const weeklyTimelines = compareModel.buildQuotaTimelines([], weeklyHistory, ["cursor"], null);
  assert(weeklyTimelines.length === 1 && weeklyTimelines[0].windowKey === "weekly",
    "Compare did not select Cursor weekly");
  assert(weeklyTimelines[0].samples.map(sample => sample.usedPct).join() === "30,40",
    "Compare mixed Cursor windows");
  const weeklyMatrix = compareModel.buildQuotaMatrix(weeklyTimelines, false, now);
  assert(weeklyMatrix[0].cells[0].windowKind === "weekly" &&
    weeklyMatrix[0].cells[0].remainingPct === 60,
  "Compare did not expose current Cursor weekly");
  const weeklyCockpit = cockpitModel.buildCockpitSeries({
    zai: [], provider: [], agent: weeklyHistory, accounts: null,
  });
  assert(weeklyCockpit.length === 1 &&
    weeklyCockpit[0].windows.map(window => window.key).join() === "weekly" &&
    cockpitModel.primaryWindowOf(weeklyCockpit[0]) === "weekly" &&
    cockpitModel.remainingPointsOf(weeklyCockpit[0], "weekly").at(-1)?.remaining === 60 &&
    cockpitModel.currentRowsOf(weeklyCockpit[0], now)[0]?.remainingPct === 60 &&
    cockpitModel.currentRowsInOrderOf(weeklyCockpit[0], now)[0]?.remainingPct === 60,
  "Cockpit did not select Cursor weekly");

  const monthly = row("month-two", fourthAt, [
    { key: "cursor_auto", used_pct: 20, reset_at: reset },
    { key: "cursor_total", used_pct: 5, reset_at: reset },
  ]);
  const monthlyHistory = quota.mergeAgentQuotaSnapshots([...weeklyHistory, monthly]);
  assert(monthlyHistory.length === 1 && monthlyHistory[0].login_period === "month-two",
    "Mode switch mixed Cursor login periods");
  assert(overview.agentQuotasFrom(monthlyHistory, now).get("cursor").window === "billing" &&
    overview.agentQuotasFrom(monthlyHistory, now).get("cursor").remainingPct === 80,
  "Overview did not switch Cursor back to monthly");
  const monthlyTimelines = compareModel.buildQuotaTimelines([], monthlyHistory, ["cursor"], null);
  assert(monthlyTimelines[0].windowKey === "cursor_auto" &&
    monthlyTimelines[0].samples.map(sample => sample.usedPct).join() === "20",
  "Compare did not switch Cursor back to monthly");
  assert(cockpitModel.buildCockpitSeries({
    zai: [], provider: [], agent: monthlyHistory, accounts: null,
  })[0].windows.map(window => window.key).join() === "cursor_auto",
  "Cockpit did not switch Cursor back to monthly");

  const weeklyReturn = row("week-two", fifthAt, [
    { key: "weekly", used_pct: 10, reset_at: reset + day },
    { key: "cursor_auto", used_pct: 90, reset_at: reset },
  ]);
  const returnedHistory = quota.mergeAgentQuotaSnapshots([...weeklyHistory, monthly, weeklyReturn]);
  assert(returnedHistory.length === 1 && returnedHistory[0].login_period === "week-two",
    "Switching back to weekly mixed Cursor periods");
  assert(overview.agentQuotasFrom(returnedHistory, now).get("cursor").remainingPct === 90,
    "Overview did not restore Cursor weekly");
  assert(compareModel.buildQuotaTimelines([], returnedHistory, ["cursor"], null)[0]
    .samples.map(sample => sample.usedPct).join() === "10",
  "Compare restored stale Cursor weekly history");
  assert(cockpitModel.buildCockpitSeries({
    zai: [], provider: [], agent: returnedHistory, accounts: null,
  })[0].windows.map(window => window.key).join() === "weekly",
  "Cockpit did not restore Cursor weekly");

  const malformed = row("bad-week", sixthAt, [
    { key: "weekly", used_pct: 101, reset_at: reset },
    { key: "cursor_auto", used_pct: 25, reset_at: reset },
  ]);
  assert(quota.currentQuotaKey([malformed], "cursor_auto", now) === "cursor_auto",
    "Malformed Cursor weekly overrode monthly fallback");
  assert(overview.agentQuotasFrom([malformed], now).get("cursor").remainingPct === 75,
    "Overview accepted malformed Cursor weekly");
  const malformedTimelines = compareModel.buildQuotaTimelines([], [malformed], ["cursor"], null);
  assert(malformedTimelines[0].windowKey === "cursor_auto" &&
    compareModel.buildQuotaMatrix(malformedTimelines, false, now)[0].cells[0].remainingPct === 75,
    "Compare accepted malformed Cursor weekly");
  assert(cockpitModel.buildCockpitSeries({
    zai: [], provider: [], agent: [malformed], accounts: null,
  })[0].windows.map(window => window.key).join() === "cursor_auto",
  "Cockpit accepted malformed Cursor weekly");
  const malformedOnly = row("bad-week-only", sixthAt + 60_000, [
    { key: "weekly", used_pct: NaN, reset_at: reset },
  ]);
  assert(!overview.agentQuotasFrom([malformedOnly], now).has("cursor"),
    "Overview fabricated a quota from malformed weekly");
  assert(compareModel.buildQuotaTimelines([], [malformedOnly], ["cursor"], null).length === 0,
    "Compare fabricated a quota from malformed weekly");
  assert(cockpitModel.buildCockpitSeries({
    zai: [], provider: [], agent: [malformedOnly], accounts: null,
  }).length === 0, "Cockpit fabricated a quota from malformed weekly");

  const pastReset = now - 3_600_000;
  const expiredFirstAt = now - 2 * day;
  const expiredLatestAt = now - day;
  const expiredHistory = quota.mergeAgentQuotaSnapshots([
    row("expired-week", expiredFirstAt, [{ key: "weekly", used_pct: 10, reset_at: pastReset }]),
    row("expired-week", expiredLatestAt, [{ key: "weekly", used_pct: 20, reset_at: pastReset }]),
  ]);
  assert(expiredHistory.length === 2, "Valid historical Cursor weekly sample was dropped");
  assert(!overview.agentQuotasFrom(expiredHistory, now).has("cursor"),
    "Overview showed an expired Cursor weekly reading");
  const expiredTimelines = compareModel.buildQuotaTimelines([], expiredHistory, ["cursor"], null);
  assert(expiredTimelines[0].samples.map(sample => sample.usedPct).join() === "10,20" &&
    compareModel.buildQuotaMatrix(expiredTimelines, false, now).length === 0,
  "Compare lost historical Cursor weekly or exposed its expired current value");
  const expiredCockpit = cockpitModel.buildCockpitSeries({
    zai: [], provider: [], agent: expiredHistory, accounts: null,
  });
  assert(cockpitModel.remainingPointsOf(expiredCockpit[0], "weekly")
    .map(point => point.remaining).join() === "90,80" &&
    cockpitModel.currentRowsOf(expiredCockpit[0], now).length === 0 &&
    cockpitModel.currentRowsInOrderOf(expiredCockpit[0], now).length === 0,
  "Cockpit lost historical Cursor weekly or exposed its expired current value");

  const expiredChoice = row("expired-choice", expiredLatestAt, [
    { key: "weekly", used_pct: 30, reset_at: pastReset },
    { key: "cursor_auto", used_pct: 20, reset_at: reset },
  ]);
  assert(quota.currentQuotaKey([expiredChoice], "cursor_auto") === "weekly" &&
    quota.currentQuotaKey([expiredChoice], "cursor_auto", now) === "cursor_auto",
  "Current Cursor mode selection ignored weekly expiry");
  assert(overview.agentQuotasFrom([expiredChoice], now).get("cursor").window === "billing",
    "Overview did not select the current monthly fallback");
  assert(compareModel.buildQuotaTimelines([], [expiredChoice], ["cursor"], null)[0]
    .windowKey === "weekly", "Compare dropped historical Cursor weekly at sample time");

  const overCodex = {
    source: "codex", ts: now - 60_000, login_period: "codex-over", plan_type: "pro",
    windows: [{ key: "weekly", used_pct: 120, reset_at: reset }],
  };
  const overZai = {
    ts: now - 60_000, account: "zai-over", level: "max",
    weekly_pct: 120, weekly_reset: reset, hour5_pct: -5, mcp_pct: 0,
  };
  assert(overview.agentQuotasFrom([overCodex], now).get("codex").remainingPct === 0,
    "Overview stopped clamping finite overages on other providers");
  const overTimelines = compareModel.buildQuotaTimelines([overZai], [overCodex], ["zai", "codex"], null);
  assert(overTimelines.length === 2 &&
    overTimelines.every(timeline => timeline.samples.at(-1)?.usedPct === 100) &&
    compareModel.buildQuotaMatrix(overTimelines, false, now).every(
      row => row.cells[0].remainingPct === 0
    ),
  "Compare stopped clamping finite overages on other providers");
  const overCockpit = cockpitModel.buildCockpitSeries({
    zai: [overZai], provider: [], agent: [overCodex], accounts: null,
  });
  assert(overCockpit.length === 2 &&
    overCockpit.every(series =>
      cockpitModel.remainingPointsOf(series, "weekly").at(-1)?.remaining === 0
    ),
  "Cockpit stopped clamping finite overages on other providers");

  const grokRow = (login_period, label, used_pct, reset_at, key = "weekly", ts = thirdAt) => ({
    source: "grok", ts, login_period, plan_type: null, label,
    plan_name: null, balance: null, message: null,
    windows: [{ key, used_pct, reset_at }],
  });
  const grok = grokRow("grok-week", "Grok test", 55, reset + day);
  const pair = (cursorLoginPeriod, grokSeriesId) => ({
    cursorLoginPeriod,
    weeklyPairing: { cursorLoginPeriod, grokSeriesId },
  });
  const summary = (agent, provider, options = {}) => cockpitModel.summarizeCockpit(
    cockpitModel.buildCockpitSeries({ zai: [], agent, provider, accounts: null }),
    now, options
  );
  const shared = cockpitModel.buildCockpitSeries({
    zai: [], provider: [grok], agent: [weeklyTwo], accounts: null,
  });
  const sharedDefault = cockpitModel.summarizeCockpit(shared, now, {
    cursorLoginPeriod: "week-one",
  });
  const sharedPaired = cockpitModel.summarizeCockpit(shared, now, pair("week-one", "grok:grok-week"));
  assert(shared.length === 2 &&
    shared.every(series => series.windows.some(window => window.key === "weekly")) &&
    sharedDefault.seriesCount === 2 && sharedDefault.sourceCount === 2 &&
    sharedDefault.windowCount === 2 && sharedDefault.averageWindowCount === 2 &&
    sharedDefault.weeklyPairing.choices?.grokSeries.length === 1 &&
    sharedDefault.weeklyPairing.active === null &&
    sharedDefault.rows[0].series.source === "grok" &&
    sharedDefault.averageRemaining === 52.5 &&
    sharedDefault.riskCounts.healthy === 1 && sharedDefault.riskCounts.warning === 1 &&
    sharedDefault.resets.map(item => item.series.source).sort().join() === "cursor,grok",
  "Cockpit did not count Cursor and Grok separately by default");
  assert(sharedPaired.windowCount === 2 && sharedPaired.averageWindowCount === 1 &&
    sharedPaired.averageRemaining === 45 && sharedPaired.resets.length === 2 &&
    sharedPaired.riskCounts.healthy === 1 && sharedPaired.riskCounts.warning === 1 &&
    sharedPaired.worstRow?.series.source === "grok" &&
    sharedPaired.weeklyPairing.active?.grokSeriesId === "grok:grok-week",
  "Explicit shared weekly pairing changed more than the average");
  const stalePairing = cockpitModel.summarizeCockpit(shared, now, {
    cursorLoginPeriod: "week-two", weeklyPairing: sharedPaired.weeklyPairing.active,
  });
  assert(stalePairing.weeklyPairing.active === null &&
    stalePairing.averageWindowCount === 2 && stalePairing.averageRemaining === 52.5,
    "Stale Cursor login pairing still changed the average");

  const criticalCursor = row("critical-week", sixthAt, [
    { key: "weekly", used_pct: 90, reset_at: reset },
  ]);
  const critical = summary([criticalCursor], [grok], pair("critical-week", "grok:grok-week"));
  const criticalMismatch = summary([criticalCursor], [grok], {
    cursorLoginPeriod: "critical-week",
    weeklyPairing: { cursorLoginPeriod: "week-one", grokSeriesId: "grok:grok-week" },
  });
  assert(critical.riskCounts.critical === 1 && critical.worstRow?.series.source === "cursor" &&
    critical.windowCount === 2 && critical.averageWindowCount === 1 &&
    critical.resets.length === 2 && critical.averageRemaining === 45 &&
    criticalMismatch.weeklyPairing.active === null &&
    criticalMismatch.averageWindowCount === 2 && criticalMismatch.averageRemaining === 27.5,
  "Shared weekly pairing suppressed Cursor alerts or accepted a login mismatch");

  const sameWeek = { key: "weekly", used_pct: 40, reset_at: reset + day };
  const matching = summary(
    [row("same-login", sixthAt, [sameWeek])],
    [{ ...grokRow("same-login", "Same label", 40, reset + day), plan_name: "Same plan" }],
    { cursorLoginPeriod: "same-login" }
  );
  assert(matching.windowCount === 2 && matching.averageWindowCount === 2 &&
    matching.averageRemaining === 60 && matching.riskCounts.healthy === 2 &&
    matching.weeklyPairing.active === null,
  "Matching quota readings, labels, plans or login strings implied shared quota");

  const inactive = summary(
    [weeklyTwo],
    [{ ...grokRow("grok-old", "Old", 55, pastReset), ts: expiredLatestAt }],
    pair("week-one", "grok:grok-old")
  );
  const credits = summary(
    [weeklyTwo],
    [grokRow("grok-credits", "Credits", 20, reset, "credits")],
    pair("week-one", "grok:grok-week")
  );
  assert(inactive.weeklyPairing.choices === null &&
    inactive.weeklyPairing.active === null &&
    inactive.windowCount === 1 && inactive.averageWindowCount === 1 &&
    inactive.averageRemaining === 60 &&
    inactive.rows.length === 1 && inactive.rows[0].series.source === "cursor" &&
    inactive.seriesCount === 2 && inactive.sourceCount === 2 &&
    inactive.resets.length === 1 &&
    credits.weeklyPairing.choices === null &&
    credits.weeklyPairing.active === null &&
    credits.windowCount === 2 && credits.averageWindowCount === 2 &&
    credits.averageRemaining === 70,
  "Expired Grok quota contributed to current readings or credits became pairable");

  const mixedProviders = [
    grokRow("grok-a", "Same", 55, reset + day),
    grokRow("grok-b", "Same", 75, reset + day),
    grokRow("grok-expired", "Expired", 20, pastReset),
    grokRow("grok-missing", "Missing", 30, null),
    grokRow("grok-bad", "Invalid", NaN, reset),
    grokRow("grok-credits", "Credits", 10, reset, "credits"),
  ];
  const mixedSeries = cockpitModel.buildCockpitSeries({
    zai: [], provider: mixedProviders, agent: [weeklyTwo], accounts: null,
  });
  const mixedDefault = cockpitModel.summarizeCockpit(mixedSeries, now, {
    cursorLoginPeriod: "week-one",
  });
  const mixedPaired = cockpitModel.summarizeCockpit(mixedSeries, now, pair("week-one", "grok:grok-b"));
  const mixedChoices = mixedDefault.weeklyPairing.choices;
  assert(mixedChoices?.grokSeries.map(item => item.id).join() === "grok:grok-a,grok:grok-b" &&
    mixedChoices.grokSeries.map(item => item.label).join() === "Grok·Same (1),Grok·Same (2)" &&
    mixedSeries.length === 6 &&
    cockpitModel.currentRowsOf(
      mixedSeries.find(item => item.id === "grok:grok-missing"), now
    ).length === 1 &&
    mixedDefault.windowCount === 5 && mixedDefault.averageWindowCount === 5 &&
    mixedDefault.averageRemaining === 58 &&
    mixedDefault.riskCounts.healthy === 3 && mixedDefault.riskCounts.warning === 2 &&
    mixedDefault.riskCounts.critical === 0 &&
    mixedDefault.resets.length === 4 &&
    mixedPaired.windowCount === 5 && mixedPaired.averageWindowCount === 4 &&
    mixedPaired.averageRemaining === 57.5 &&
    mixedPaired.weeklyPairing.active?.grokSeriesId === "grok:grok-b" &&
    JSON.stringify(mixedPaired.riskCounts) === JSON.stringify(mixedDefault.riskCounts) &&
    mixedPaired.resets.length === mixedDefault.resets.length &&
    mixedDefault.seriesCount === 6 && mixedDefault.sourceCount === 2,
  "Multiple Grok accounts changed eligibility, denominator or non-average summary");
  const renamed = summary(
    [weeklyTwo],
    mixedProviders.map(item => item.login_period === "grok-b" ? { ...item, label: "Renamed" } : item),
    pair("week-one", "grok:grok-b")
  );
  assert(renamed.weeklyPairing.active?.grokSeriesId === "grok:grok-b" &&
    renamed.weeklyPairing.choices?.grokSeries.some(item => item.label === "Grok·Renamed"),
  "Renaming a Grok account cleared its exact-ID pairing");
  const expiringSeries = cockpitModel.buildCockpitSeries({
    zai: [], accounts: null,
    agent: [row("week-one", now - 1000, [
      { key: "weekly", used_pct: 30, reset_at: now + 86400000 },
    ])],
    provider: [grokRow("grok-soon", "Soon", 55, now + 60000)],
  });
  const expiringNow = cockpitModel.summarizeCockpit(expiringSeries, now, {
    cursorLoginPeriod: "week-one",
  });
  const expiringLater = cockpitModel.summarizeCockpit(
    expiringSeries, now + 60000, pair("week-one", "grok:grok-soon")
  );
  assert(expiringNow.weeklyPairing.choices?.grokSeries[0]?.id === "grok:grok-soon" &&
    expiringNow.windowCount === 2 && expiringNow.averageWindowCount === 2 &&
    expiringNow.averageRemaining === 57.5 &&
    expiringLater.weeklyPairing.active === null &&
    expiringLater.weeklyPairing.choices === null &&
    expiringLater.windowCount === 1 && expiringLater.averageWindowCount === 1 &&
    expiringLater.averageRemaining === 70 &&
    expiringLater.rows[0]?.series.source === "cursor" &&
    expiringLater.seriesCount === 2 && expiringLater.sourceCount === 2 &&
    expiringLater.resets.length === 1,
  "Expired Grok weekly stayed current or eligible for pairing");

  const clock = 1_800_000_000_000;
  const cursorRow = {
    source: "cursor", ts: clock - 1000, login_period: "cursor-clock", plan_type: "pro",
    windows: [{ key: "weekly", used_pct: 40, reset_at: clock + day }],
  };
  const clockSeries = cockpitModel.buildCockpitSeries({
    zai: [], agent: [cursorRow], accounts: null,
    provider: [
      grokRow("grok-active-a", "Active A", 20, clock + 2 * day, "weekly", clock - 6000),
      grokRow("grok-active-b", "Active B", 60, clock + 3 * day, "weekly", clock - 5000),
      grokRow("grok-expired-week", "Expired week", 10, clock, "weekly", clock - 4000),
      grokRow("grok-month-undated", "Month undated", 50, null, "monthly", clock - 4000),
      grokRow("grok-month-expired", "Month expired", 30, clock - 1, "monthly", clock - 4000),
      grokRow("grok-credits-dated", "Credits dated", 70, clock + day, "credits", clock - 3000),
      grokRow("grok-credits-expired", "Credits expired", 80, clock, "credits", clock - 2000),
      grokRow("grok-credits-undated", "Credits undated", 25, null, "credits", clock - 1000),
    ],
  });
  const clockSummary = cockpitModel.summarizeCockpit(clockSeries, clock, {
    cursorLoginPeriod: "cursor-clock",
  });
  const clockPaired = cockpitModel.summarizeCockpit(clockSeries, clock, {
    cursorLoginPeriod: "cursor-clock",
    weeklyPairing: { cursorLoginPeriod: "cursor-clock", grokSeriesId: "grok:grok-active-b" },
  });
  const clockOldPair = cockpitModel.summarizeCockpit(clockSeries, clock, {
    cursorLoginPeriod: "cursor-clock",
    weeklyPairing: { cursorLoginPeriod: "cursor-clock", grokSeriesId: "grok:grok-expired-week" },
  });
  const clockSeriesById = id => clockSeries.find(item => item.id === id);
  assert(clockSeries.length === 9 &&
    cockpitModel.currentRowsOf(
      clockSeriesById("grok:grok-expired-week"), clock
    ).length === 0 &&
    cockpitModel.currentRowsOf(
      clockSeriesById("grok:grok-month-expired"), clock
    ).length === 0 &&
    cockpitModel.currentRowsOf(
      clockSeriesById("grok:grok-credits-expired"), clock
    ).length === 0 &&
    cockpitModel.currentRowsOf(
      clockSeriesById("grok:grok-month-undated"), clock
    ).length === 1 &&
    cockpitModel.currentRowsOf(
      clockSeriesById("grok:grok-credits-undated"), clock
    ).length === 1 &&
    cockpitModel.currentRowForKeyOf(
      clockSeriesById("grok:grok-credits-dated"), "credits", clock
    )?.remainingPct === 30 &&
    cockpitModel.remainingPointsOf(
      clockSeriesById("grok:grok-expired-week"), "weekly"
    ).map(point => point.remaining).join() === "90",
  "Grok dropped historical series or mishandled dated and undated windows");
  assert(
    clockSummary.windowCount === 6 && clockSummary.averageWindowCount === 6 &&
    Math.abs(clockSummary.averageRemaining - 335 / 6) < 1e-9 &&
    clockSummary.seriesCount === 9 && clockSummary.sourceCount === 2,
  "Cockpit counts or average included a timed out Grok window");
  assert(
    clockSummary.earliestSampleAt === clock - 6000 &&
    clockSummary.latestSampleAt === clock - 1000 &&
    JSON.stringify(clockSummary.riskCounts) === JSON.stringify({
      critical: 0, warning: 3, healthy: 3,
    }) &&
    clockSummary.resets.length === 4,
  "Cockpit time, risk or reset summary included a timed out Grok window");
  assert(
    clockSummary.weeklyPairing.choices?.grokSeries
      .map(item => item.id).join() === "grok:grok-active-a,grok:grok-active-b" &&
    clockPaired.windowCount === 6 && clockPaired.averageWindowCount === 5 &&
    clockPaired.averageRemaining === 55 &&
    clockOldPair.weeklyPairing.active === null &&
    clockOldPair.windowCount === 6 && clockOldPair.averageWindowCount === 6 &&
    clockOldPair.rows.some(row => row.series.source === "cursor") &&
    clockOldPair.weeklyPairing.choices?.grokSeries.length === 2,
  "Timed out Grok pairing changed Cursor pairing or average selection");

  const boundaryAt = clock + 60000;
  const boundarySeries = cockpitModel.buildCockpitSeries({
    zai: [], agent: [], accounts: null,
    provider: [
      grokRow("grok-boundary", "Boundary", 55, boundaryAt, "weekly", clock),
      grokRow("grok-no-fallback", "No fallback", 30, boundaryAt, "weekly", clock - 120000),
      grokRow("grok-no-fallback", "No fallback", 70, clock - 1, "weekly", clock - 60000),
    ],
  });
  const boundaryGrok = boundarySeries.find(item => item.id === "grok:grok-boundary");
  const noFallbackGrok = boundarySeries.find(item => item.id === "grok:grok-no-fallback");
  assert(
    cockpitModel.currentRowsOf(boundaryGrok, boundaryAt - 1).length === 1 &&
    cockpitModel.currentRowsOf(boundaryGrok, boundaryAt).length === 0 &&
    cockpitModel.remainingPointsOf(boundaryGrok, "weekly")[0]?.remaining === 45 &&
    cockpitModel.currentRowsOf(noFallbackGrok, clock).length === 0 &&
    cockpitModel.remainingPointsOf(noFallbackGrok, "weekly").length === 2,
  "Grok did not expire at the exact reset boundary or fell back to an older sample");
}

async function checkCursorWeeklyDashboard(shell) {
  const { loadAgentVisibility, saveAgentVisibility, AGENT_VISIBILITY_EVENT, CREDENTIALS_CHANGED_EVENT } =
    await import("../src/agentVisibility");
  const setVisible = async (...ids) => {
    saveAgentVisibility(Object.fromEntries(
      Object.keys(loadAgentVisibility()).map(id => [id, ids.includes(id)])
    ));
    window.dispatchEvent(new Event(AGENT_VISIBILITY_EVENT));
    await pause(250);
  };
  const now = Date.now();
  const grokRow = (login_period, label, used_pct, reset_at, key = "weekly", ts = now - 20) => ({
    source: "grok", login_period, ts, plan_type: null, label,
    plan_name: null, balance: null, message: null,
    windows: [{ key, used_pct, reset_at }],
  });
  providerHistory = [grokRow("grok-week-dashboard", "Grok test", 55, now + 2 * 86400000)];
  cursorHistoryMode = "weekly";
  cursorPeriod = "cursor-week-dashboard";
  await setVisible("cursor", "grok");
  await emit("zbar://dashboard-navigate", "quota");
  await pause(600);

  const ringValue = () => shell.querySelector(".db-qc-ring__value")?.textContent.trim();
  const averageSub = () => shell.querySelector(".db-qc-hero__sub")?.textContent.trim() ?? "";
  const pairingTrigger = () => shell.querySelector(".db-qc-pairing [aria-haspopup=listbox]");
  const fleetCount = () =>
    shell.querySelector(".db-qc-fleet .db-qc-section-meta.num")?.textContent.trim() ?? "";
  const riskCounts = () => [...shell.querySelectorAll(".db-qc-legend__item b.num")]
    .map(node => node.textContent.trim()).join(",");
  const separateText = /分别计算|Count separately/;
  const sharedText = /共用|Shared with/;
  const averageIs = (pct, count) =>
    ringValue() === `${pct}%` && averageSub().replace(/\D/g, "") === String(count);
  const isSeparate = () => separateText.test(pairingTrigger()?.textContent ?? "");
  const choosePairing = async predicate => {
    const trigger = pairingTrigger();
    assert(trigger, "Missing weekly pairing selector");
    trigger.click();
    await pause(20);
    const option = [...document.querySelectorAll('[role="option"]')]
      .find(node => predicate(node.textContent.trim()));
    assert(option, "Missing weekly pairing option");
    assert(option.title === option.textContent.trim(),
      "Weekly pairing option title did not preserve the full account label");
    option.click();
    await pause(40);
  };
  const reloadCursor = async () => {
    window.dispatchEvent(new CustomEvent(CREDENTIALS_CHANGED_EVENT, { detail: { provider: "cursor" } }));
    await pause(80);
  };
  const cardFor = (label) => [...shell.querySelectorAll(".db-qc-instrument")].find(
    card => card.querySelector(".db-qc-instrument__title")?.textContent === label
  );
  const cursorCard = cardFor("Cursor");
  const grokCard = cardFor("Grok·Grok test");
  assert(cursorCard && grokCard && shell.querySelectorAll(".db-qc-instrument").length === 2,
    "Cockpit suppressed individual Cursor/Grok cards");
  assert(cursorCard.textContent.includes("70%") &&
    /周额度|Weekly quota/.test(cursorCard.textContent),
  "Cockpit did not show Cursor weekly: " + cursorCard.textContent.slice(0, 220));
  assert(!/\bAuto\b|\bAPI\b|Plan total|套餐总额度|账单周期/.test(cursorCard.textContent),
    "Cockpit duplicated Cursor monthly pools in weekly mode");
  assert(averageIs(58, 2),
    "Cockpit did not average separate Cursor/Grok weeks by default");
  assert(/Cursor 周额度|Cursor weekly quota/.test(pairingTrigger()?.textContent ?? "") &&
    separateText.test(pairingTrigger()?.textContent ?? "") &&
    /仅影响整体平均余量|Affects only the overall average/.test(
      shell.querySelector(".db-qc-pairing__hint")?.textContent ?? ""
    ) &&
    /页面内|page visit/.test(shell.querySelector(".db-qc-pairing__hint")?.textContent ?? "") &&
    !shell.querySelector(".db-qc-pairing")?.textContent.includes("grok-week-dashboard"),
  "Missing accessible localized weekly pairing control");
  assert(/^2(?!\d)/.test(fleetCount()) && riskCounts() === "1,1,0",
    "Cockpit suppressed separate Cursor/Grok windows or risk counts");
  const resetLabels = [...shell.querySelectorAll(".db-qc-timeline .db-qc-reset__label")]
    .map(node => node.textContent.trim());
  assert(resetLabels.length === 2 &&
    resetLabels.some(label => label.includes("Grok")) &&
    resetLabels.some(label => label.includes("Cursor")),
  "Cockpit suppressed a separate shared weekly reset reminder: " + resetLabels.join(","));
  await choosePairing(text => sharedText.test(text));
  assert(averageIs(45, 1) &&
    shell.querySelectorAll(".db-qc-instrument").length === 2 &&
    /^2(?!\d)/.test(fleetCount()) && riskCounts() === "1,1,0" &&
    shell.querySelectorAll(".db-qc-timeline .db-qc-reset__label").length === 2 &&
    pairingTrigger()?.title.includes("Grok·Grok test"),
  "Explicit weekly pairing changed cards, counts, risk or resets");
  await choosePairing(text => separateText.test(text));
  assert(averageIs(58, 2),
    "Switching back to separate did not restore the average denominator");

  let triggers = [...shell.querySelectorAll(".db-qc-trend-toolbar [aria-haspopup=listbox]")];
  assert(triggers.length === 2, "Missing Cursor trend selectors");
  triggers[0].click();
  await pause(50);
  const cursorOption = [...document.querySelectorAll('[role="option"]')]
    .find(node => node.textContent.trim() === "Cursor");
  assert(cursorOption, "Missing Cursor trend option");
  cursorOption.click();
  await pause(80);
  triggers = [...shell.querySelectorAll(".db-qc-trend-toolbar [aria-haspopup=listbox]")];
  assert(triggers[0].textContent.includes("Cursor") &&
    /周额度|Weekly quota/.test(triggers[1].textContent),
  "Selecting Cursor did not pick its weekly series");
  assert(shell.querySelector(".db-qc-trend-stats")?.textContent.includes("70%"),
    "Cursor weekly trend did not show remaining percentage");

  const multiple = [
    grokRow("grok-week-dashboard", "Grok test", 55, now + 2 * 86400000),
    grokRow("grok-week-second", "Grok test", 80, now + 2 * 86400000),
  ];
  const reloadProviders = async () => {
    await emit("zbar://provider-history-updated", { provider: "grok" });
    await pause(180);
  };
  providerHistory = multiple;
  await reloadProviders();
  assert(shell.querySelectorAll(".db-qc-instrument").length === 3 && averageIs(45, 3),
  "Multiple Grok accounts did not preserve the separate default");
  await choosePairing(text => sharedText.test(text) && text.includes("(2)"));
  assert(averageIs(33, 2) && /^3(?!\d)/.test(fleetCount()) &&
    !shell.querySelector(".db-qc-pairing")?.textContent.includes("grok-week") &&
    pairingTrigger()?.title.includes("Grok·Grok test (2)"),
  "Explicit pairing did not omit only Cursor or rendered a raw Grok ID");
  providerHistory = [
    multiple[0],
    grokRow("grok-week-second", "Renamed Grok", 80, now + 2 * 86400000),
  ];
  await reloadProviders();
  assert(averageIs(33, 2) && /Renamed Grok/.test(pairingTrigger()?.textContent ?? "") &&
    pairingTrigger()?.title.includes("Grok·Renamed Grok"),
  "Renaming the selected Grok account cleared its pairing");
  await reloadCursor();
  assert(averageIs(33, 2) && /Renamed Grok/.test(pairingTrigger()?.textContent ?? ""),
    "Same-login refresh cleared the weekly pairing");
  cursorPeriod = "cursor-week-dashboard-next";
  await reloadCursor();
  assert(averageIs(45, 3) && isSeparate(),
  "Cursor login change kept a stale weekly pairing");
  await choosePairing(text => sharedText.test(text) && text.includes("Renamed Grok"));
  providerHistory = [
    multiple[0],
    grokRow("grok-week-replacement", "Renamed Grok", 80, now + 2 * 86400000),
  ];
  await reloadProviders();
  assert(averageIs(45, 3) && isSeparate(),
  "Replacement Grok with the same label inherited an old pairing");
  cursorPeriod = "cursor-week-dashboard";
  await reloadCursor();
  assert(averageIs(45, 3) && isSeparate(),
  "Old Grok match reappeared after changing the Cursor login back");
  cursorPeriod = "cursor-week-dashboard-next";
  await reloadCursor();
  await choosePairing(text => sharedText.test(text) && text.includes("Renamed Grok"));
  cursorHistoryMode = "monthly";
  await reloadCursor();
  assert(!shell.querySelector(".db-qc-pairing"),
    "Weekly pairing stayed visible after switching away from weekly");
  cursorHistoryMode = "weekly";
  await reloadCursor();
  assert(averageIs(45, 3) && isSeparate(),
  "Switching away from weekly did not forget the pairing");
  providerHistory = [grokRow("grok-week-dashboard", "Grok test", 55, now + 2 * 86400000)];
  cursorHistoryMode = "weekly";
  cursorPeriod = "cursor-week-dashboard";

  const historyOnly = grokRow(
    "grok-week-history", "Grok history", 55, now - 60000, "weekly", now - 120000
  );
  providerHistory = [historyOnly];
  await setVisible("grok");
  await reloadProviders();
  const historyCard = cardFor("Grok·Grok history");
  const noCurrent = /暂无当前额度|No current quota/;
  const firstTrendLabel = () =>
    shell.querySelector(".db-qc-trend-stat__label")?.textContent.trim() ?? "";
  assert(historyCard && shell.querySelectorAll(".db-qc-instrument").length === 1 &&
    noCurrent.test(historyCard.textContent) &&
    !historyCard.querySelector(".db-qc-dial") &&
    !historyCard.querySelector(".db-qc-risk") &&
    noCurrent.test(shell.querySelector(".db-qc-hero__status")?.textContent ?? "") &&
    !shell.querySelector(".db-qc-hero__sub") &&
    ringValue() === "—" && /^0(?!\d)/.test(fleetCount()),
  "History-only Grok showed empty gauges, a healthy headline or a current average");
  triggers = [...shell.querySelectorAll(".db-qc-trend-toolbar [aria-haspopup=listbox]")];
  assert(triggers.length === 2 &&
    /周额度|Weekly quota/.test(triggers[1].textContent ?? "") &&
    /^(上次采样|Last reading)$/.test(firstTrendLabel()) &&
    shell.querySelector(".db-qc-trend-stats")?.textContent.includes("45%") &&
    shell.querySelector(".db-qc-linechart .db-linechart__svg"),
  "History-only Grok trend was not selectable or was mislabeled as current: " +
    JSON.stringify({
      triggers: triggers.length,
      window: triggers[1]?.textContent,
      label: firstTrendLabel(),
      stats: shell.querySelector(".db-qc-trend-stats")?.textContent,
      chart: !!shell.querySelector(".db-qc-linechart .db-linechart__svg"),
    }));
  providerHistory = [
    historyOnly,
    grokRow("grok-week-history", "Grok history", 25, now + 2 * 86400000, "weekly", now - 1000),
  ];
  await reloadProviders();
  const freshCard = cardFor("Grok·Grok history");
  assert(freshCard?.querySelector(".db-qc-dial") &&
    freshCard.textContent.includes("75%") &&
    !noCurrent.test(shell.querySelector(".db-qc-hero__status")?.textContent ?? "") &&
    averageIs(75, 1) && /^1(?!\d)/.test(fleetCount()) &&
    /^(当前剩余|Current)$/.test(firstTrendLabel()) &&
    shell.querySelector(".db-qc-trend-stats")?.textContent.includes("75%"),
  "Fresh Grok data did not restore the current card, status and trend");

  const mixed = {
    ...grokRow("grok-week-mixed", "Grok mixed", 55, now - 60000, "weekly", now - 30000),
    windows: [
      { key: "weekly", used_pct: 55, reset_at: now - 60000 },
      { key: "credits", used_pct: 20, reset_at: now + 86400000 },
    ],
  };
  providerHistory = [mixed];
  await reloadProviders();
  triggers = [...shell.querySelectorAll(".db-qc-trend-toolbar [aria-haspopup=listbox]")];
  assert(triggers.length === 2 &&
    /^(上次采样|Last reading)$/.test(firstTrendLabel()) &&
    shell.querySelector(".db-qc-trend-stats")?.textContent.includes("45%"),
  "Expired window on a mixed Grok series was mislabeled as current");
  triggers[1].click();
  await pause(50);
  const creditsOption = [...document.querySelectorAll('[role="option"]')]
    .find(node => /额度点数|Credits/.test(node.textContent ?? ""));
  assert(creditsOption, "Missing active credits option on a mixed Grok series");
  creditsOption.click();
  await pause(80);
  assert(/^(当前剩余|Current)$/.test(firstTrendLabel()) &&
    shell.querySelector(".db-qc-trend-stats")?.textContent.includes("80%"),
  "Current window on a mixed Grok series was mislabeled as historical");

  await setVisible("cursor");
  await emit("zbar://dashboard-navigate", "overview");
  await pause(600);
  const overviewRow = () => [...shell.querySelectorAll(".db-table tbody tr")].find(
    row => row.querySelector(".db-agent__name")?.textContent === "Cursor"
  );
  let cursorRow = overviewRow();
  assert(cursorRow?.querySelector(".db-quota__pct")?.textContent.trim() === "70%" &&
    /^(周|Wk)$/.test(cursorRow.querySelector(".db-quota__label")?.textContent.trim() ?? ""),
  "Overview did not show Cursor weekly remaining: " + cursorRow?.textContent);
  assert(!cursorRow.querySelector(".db-quota__monthly") &&
    !cursorRow.textContent.includes("80%") && !cursorRow.textContent.includes("95%"),
  "Overview duplicated Cursor monthly pools");

  cursorHistoryMode = "monthly";
  cursorPeriod = "cursor-month-dashboard";
  window.dispatchEvent(new Event("focus"));
  await pause(550);
  cursorRow = overviewRow();
  assert(cursorRow?.querySelector(".db-quota__pct")?.textContent.trim() === "80%" &&
    /账单周期|billing cycle/i.test(cursorRow.querySelector(".db-quota__label")?.textContent.trim() ?? ""),
  "Overview did not switch Cursor back to monthly: " + cursorRow?.textContent);

  await emit("zbar://dashboard-navigate", "compare");
  await pause(650);
  const compareCell = () => shell.querySelector(".db-qcell");
  let cell = compareCell();
  assert(cell?.querySelector(".db-qcell__label")?.textContent === "Cursor" &&
    cell.querySelector(".db-qcell__pct")?.textContent.trim() === "80%" &&
    /账单周期|billing cycle/i.test(cell.querySelector(".db-qcell__kind")?.textContent ?? ""),
  "Compare did not show Cursor monthly after mode switch");

  cursorHistoryMode = "weekly";
  cursorPeriod = "cursor-week-dashboard-return";
  window.dispatchEvent(new Event("focus"));
  await pause(550);
  cell = compareCell();
  assert(cell?.querySelector(".db-qcell__pct")?.textContent.trim() === "70%" &&
    /^(周|Wk)$/.test(cell.querySelector(".db-qcell__kind")?.textContent.trim() ?? ""),
  "Compare did not restore Cursor weekly after switching back");

  cursorHistoryMode = "weekly-malformed";
  cursorPeriod = "cursor-malformed-dashboard";
  window.dispatchEvent(new Event("focus"));
  await pause(550);
  cell = compareCell();
  assert(cell?.querySelector(".db-qcell__pct")?.textContent.trim() === "80%" &&
    /账单周期|billing cycle/i.test(cell.querySelector(".db-qcell__kind")?.textContent ?? "") &&
    !cell.textContent.includes("101%"),
  "Compare accepted malformed Cursor weekly instead of monthly fallback");

  providerHistory = [];
  cursorHistoryMode = null;
  cursorPeriod = null;
  window.dispatchEvent(new Event("focus"));
  await pause(150);
}

async function checkDashboardGrokDiscovery(shell) {
  const {
    loadAgentVisibility, saveAgentVisibility, AGENT_VISIBILITY_EVENT,
    CREDENTIALS_CHANGED_EVENT, markAgentManuallyDisabled,
    clearAgentManuallyDisabled, isAgentManuallyDisabled,
  } = await import("../src/agentVisibility");
  const originalVisibility = loadAgentVisibility();
  const originalHistory = providerHistory;
  const originalPresent = grokPresent;
  const originalDisabled = isAgentManuallyDisabled("grok");
  const originalFailGrokQuota = failGrokQuota;
  const originalGrokQuotaEntries = grokQuotaEntries;
  const originalCursorPeriod = cursorPeriod;
  const originalCursorHistoryMode = cursorHistoryMode;
  const now = Date.now();
  const grokRow = (login_period, label, used_pct) => ({
    source: "grok", login_period, ts: now - 20, plan_type: null, label,
    plan_name: null, balance: null, message: null,
    windows: [{ key: "weekly", used_pct, reset_at: now + 86400000 }],
  });
  const grokAmountRow = (login_period, label, used, reset_at, extras = {}) => ({
    source: "grok", login_period, ts: now - 20, plan_type: null, label,
    plan_name: null, balance: null, message: "本次未取得额度百分比", windows: [],
    ...(used == null ? {} : {
      grok_monthly: {
        used_usd: used, ...(reset_at === undefined ? {} : { reset_at }),
      },
    }),
    ...extras,
  });
  const liveGrokAmount = (label, used, resetsAt) => ({
    credentialId: "local", label, status: "ok", updatedAt: Date.now(),
    windows: [{ key: "monthly", title: "Monthly", used, unit: "$", resetsAt }],
  });
  const setVisible = async sources => {
    const enabled = new Set(sources);
    saveAgentVisibility(Object.fromEntries(
      Object.keys(loadAgentVisibility()).map(id => [id, enabled.has(id)])
    ));
    window.dispatchEvent(new Event(AGENT_VISIBILITY_EVENT));
    await pause(150);
  };
  const setGrokVisible = visible => setVisible(visible ? ["grok"] : []);
  const cardFor = label => [...shell.querySelectorAll(".db-qc-instrument")].find(
    node => node.querySelector(".db-qc-instrument__title")?.textContent === label
  );
  const liveReads = () =>
    grokQuotaCalls + usageReads + ranges.length + cliQueries.length +
    cursorQueries.length + forecastReads;
  const notifyGrokCredentials = () =>
    window.dispatchEvent(new CustomEvent(CREDENTIALS_CHANGED_EVENT, {
      detail: { provider: "grok" },
    }));
  const zh = document.documentElement.lang.toLowerCase().startsWith("zh");
  const copy = {
    grokHint: zh
      ? "点击「刷新」查询 Grok 额度。首次使用请运行 grok login 或添加 Token。"
      : "Choose Refresh to check Grok quota. First time? Run grok login or add a Token.",
    genericHint: zh
      ? "点击「刷新」可更新支持历史记录的来源。"
      : "Choose Refresh to update sources that support history.",
    retry: zh
      ? "有额度未能更新，请稍后点击「刷新」重试。"
      : "did not update. Choose Refresh to try again later.",
    noCard: /账号卡片|account card/i,
    amount: zh ? "本月已用 $3.25" : "Used this month $3.25",
    noCurrent: /暂无当前额度|No current quota/,
  };

  try {
    clearAgentManuallyDisabled("grok");
    providerHistory = [];
    grokPresent = false;
    await setGrokVisible(false);
    notifyGrokCredentials();
    await emit("zbar://dashboard-navigate", "quota");
    await pause(250);
    assert(!loadAgentVisibility().grok && !isAgentManuallyDisabled("grok"),
      "Grok discovery started from a non-default visibility state");

    // 隐藏期间外部首次登录：show(true) 连续发 visibilitychange/focus，
    // 只补查一次并自动开启 Grok，读数来自本地历史而非实时查询。
    show(false);
    await pause(80);
    grokPresent = true;
    providerHistory = [grokRow("grok-hidden", "Grok local", 37)];
    const hiddenReads = liveReads();
    const hiddenProbes = grokPresenceCalls;
    show(true);
    await pause(300);
    assert(grokPresenceCalls === hiddenProbes + 1 &&
      loadAgentVisibility().grok &&
      cardFor("Grok·Grok local")?.textContent.includes("63%"),
      "Hidden Grok login was not discovered once or not read from local history");
    assert(liveReads() === hiddenReads,
      "Grok discovery issued a live query");

    // 主窗保持可见、仅恢复焦点也要发现外部登录。
    grokPresent = false;
    providerHistory = [];
    notifyGrokCredentials();
    await setGrokVisible(false);
    grokPresent = true;
    providerHistory = [grokRow("grok-focus", "Grok focus", 37)];
    const focusReads = liveReads();
    const focusProbes = grokPresenceCalls;
    window.dispatchEvent(new Event("focus"));
    await pause(300);
    assert(grokPresenceCalls === focusProbes + 1 &&
      loadAgentVisibility().grok &&
      cardFor("Grok·Grok focus")?.textContent.includes("63%"),
      "Focus-only Grok login was not discovered once or not read from local history");
    assert(liveReads() === focusReads,
      "Focus-only Grok discovery issued a live query");

    // 用户显式关闭后，再次出现外部登录也只探测、不重开。
    markAgentManuallyDisabled("grok");
    grokPresent = false;
    providerHistory = [];
    notifyGrokCredentials();
    await setGrokVisible(false);
    grokPresent = true;
    providerHistory = [grokRow("grok-closed", "Grok closed", 37)];
    const closedReads = liveReads();
    const closedProbes = grokPresenceCalls;
    window.dispatchEvent(new Event("focus"));
    await pause(300);
    assert(grokPresenceCalls === closedProbes + 1 &&
      !loadAgentVisibility().grok &&
      isAgentManuallyDisabled("grok") &&
      !cardFor("Grok·Grok closed"),
      "Manually closed Grok was reopened or its hidden history resurrected it");
    assert(liveReads() === closedReads,
      "Manually closed Grok discovery issued a live query");

    // 只开启 Grok 且本地空历史：首次给出登录或 Token 引导，不自动查询。
    clearAgentManuallyDisabled("grok");
    providerHistory = [];
    grokPresent = true;
    const emptyReads = liveReads();
    await setGrokVisible(true);
    const emptyText = shell.textContent ?? "";
    assert(emptyText.includes(copy.grokHint) &&
      emptyText.includes(zh ? "暂无 Grok 额度历史" : "No Grok quota history yet") &&
      !emptyText.includes(copy.genericHint),
      "Only-Grok empty history missed its login-or-Token guide");
    assert(liveReads() === emptyReads,
      "Grok empty guide issued a live query");

    // 混合来源仍使用通用空态，不把 Grok 引导套给其他来源。
    cursorPeriod = null;
    cursorHistoryMode = null;
    await setVisible(["grok", "cursor"]);
    const mixedText = shell.textContent ?? "";
    assert(mixedText.includes(copy.genericHint) &&
      !mixedText.includes(copy.grokHint),
      "Mixed-source empty history lost the generic guide");
    await setGrokVisible(true);

    // Grok 旧月账单只有美元已用金额：刷新成功、卡片与空态都不能把它当成失败或无数据。
    providerHistory = [grokAmountRow("grok-amount", "Grok amount", 3.25, now + 86400000)];
    grokQuotaEntries = [liveGrokAmount("Grok amount", 3.25, now + 86400000)];
    failGrokQuota = false;
    const amountCalls = grokQuotaCalls;
    shell.querySelector(".db-qc-header .db-btn")?.click();
    await pause(400);
    const amountCard = cardFor("Grok·Grok amount");
    const amountText = shell.textContent ?? "";
    assert(grokQuotaCalls === amountCalls + 1 &&
      amountCard &&
      amountCard.textContent.includes(copy.amount) &&
      !copy.noCurrent.test(amountCard.textContent) &&
      !amountCard.querySelector(".db-empty") &&
      amountCard.querySelector(".db-qc-grok-monthly") &&
      !amountCard.querySelector(".db-qc-instrument__foot") &&
      amountCard.querySelector(".db-qc-instrument__meta")?.getAttribute("title") &&
      amountCard.querySelector(".db-qc-instrument__meta")?.textContent
        .match(zh ? /更新/ : /Updated/) &&
      !shell.querySelector(".db-qc-trend") &&
      !shell.querySelector(".db-qc-console") &&
      !shell.querySelector(".db-qc-rail") &&
      !shell.querySelector(".db-qc-timeline") &&
      !copy.noCurrent.test(amountText) &&
      !amountText.includes(copy.grokHint) &&
      !amountText.includes(copy.retry),
      "Grok monthly amount was missing, empty, falsely failed or entered the trend");

    // 混合来源：Cursor 的百分比卡片与趋势照旧，Grok 仍按金额展示且不被标成无数据。
    cursorPeriod = "cursor-grok-amount";
    cursorHistoryMode = "weekly";
    providerHistory = [grokAmountRow("grok-amount", "Grok amount", 3.25, now + 86400000)];
    await setVisible(["grok", "cursor"]);
    await pause(200);
    const mixedAmountCard = cardFor("Grok·Grok amount");
    const mixedAmountCursor = cardFor("Cursor");
    const mixedAmountText = shell.textContent ?? "";
    assert(mixedAmountCard?.textContent.includes(copy.amount) &&
      mixedAmountCursor?.textContent.includes("70%") &&
      !mixedAmountText.includes(copy.grokHint) &&
      !mixedAmountText.includes(copy.genericHint) &&
      !(shell.querySelector(".db-qc-empty-sources")?.textContent ?? "").includes("Grok") &&
      shell.querySelector(".db-qc-trend"),
      "Mixed-source Grok monthly amount hid other data or was marked missing");
    const amountTrendTrigger = shell.querySelector(
      ".db-qc-trend-toolbar [aria-haspopup=listbox]"
    );
    amountTrendTrigger?.click();
    await pause(50);
    const amountTrendOptions = [...document.querySelectorAll('[role="option"]')]
      .map(node => node.textContent ?? "");
    assert(amountTrendOptions.some(text => text.includes("Cursor")) &&
      !amountTrendOptions.some(text => text.includes("Grok amount")),
      "Grok monthly amount entered the percentage trend selector");
    amountTrendTrigger?.click();
    await pause(50);

    // 到重置边界的最新金额不可用，也不能回退到同一账号更早的有效金额。
    providerHistory = [
      grokAmountRow("grok-amount", "Grok amount", 9.99, now + 86400000, { ts: now - 20000 }),
      grokAmountRow("grok-amount", "Grok amount", 3.25, now - 1000, { ts: now - 10 }),
    ];
    await setGrokVisible(true);
    await pause(250);
    const expiredAmountCard = cardFor("Grok·Grok amount");
    const expiredAmountText = shell.textContent ?? "";
    assert(expiredAmountCard &&
      !expiredAmountCard.querySelector(".db-qc-grok-monthly") &&
      !expiredAmountText.includes("$9.99") &&
      !expiredAmountText.includes("$3.25") &&
      !shell.querySelector(".db-qc-trend") &&
      !expiredAmountText.includes(copy.grokHint),
      "Expired Grok monthly amount fell back to an older amount or became a guide");

    // 最新采样换成百分比后，旧金额不能继续残留在卡上。
    providerHistory = [
      grokAmountRow("grok-amount", "Grok amount", 9.99, now + 86400000, { ts: now - 20000 }),
      grokRow("grok-amount", "Grok amount", 40),
    ];
    await emit("zbar://provider-history-updated", { provider: "grok" });
    await pause(200);
    const replacedAmountCard = cardFor("Grok·Grok amount");
    assert(replacedAmountCard?.querySelector(".db-qc-gauge") &&
      replacedAmountCard.textContent.includes("60%") &&
      !replacedAmountCard.querySelector(".db-qc-grok-monthly") &&
      !replacedAmountCard.textContent.includes("$9.99") &&
      shell.querySelector(".db-qc-trend") &&
      !copy.noCurrent.test(replacedAmountCard.textContent) &&
      !(shell.textContent ?? "").includes(copy.grokHint),
      "Newer percentage reading resurrected an older Grok amount");

    // 最新采样失败时整个账号系列退出当前读数，不能拿旧金额兜底。
    providerHistory = [
      grokAmountRow("grok-amount", "Grok amount", 9.99, now + 86400000, { ts: now - 20000 }),
      grokAmountRow("grok-amount", "Grok amount", null, undefined, {
        ts: now - 10, message: "Grok quota unavailable",
      }),
    ];
    await emit("zbar://provider-history-updated", { provider: "grok" });
    await pause(200);
    assert(!cardFor("Grok·Grok amount") &&
      !(shell.textContent ?? "").includes("$9.99") &&
      !(shell.textContent ?? "").includes(copy.amount),
      "Failed latest Grok sample fell back to an older amount");
    providerHistory = [];
    await emit("zbar://provider-history-updated", { provider: "grok" });
    await pause(200);

    // 手动刷新失败：提示按来源重试，不引导查看不存在的卡片，也不泄露原始错误。
    failGrokQuota = true;
    const failureCalls = grokQuotaCalls;
    shell.querySelector(".db-qc-header .db-btn")?.click();
    await pause(350);
    const failureText = shell.textContent ?? "";
    assert(grokQuotaCalls === failureCalls + 1 &&
      failureText.includes(copy.retry) &&
      !copy.noCard.test(failureText) &&
      !failureText.includes("Grok quota unavailable") &&
      !shell.querySelector(".db-qc-instrument"),
      "Failed Grok refresh guided to a missing card or leaked its error");

    // 成功重试：读取有效本地历史，保留采样时间并清除失败提示。
    failGrokQuota = false;
    grokQuotaEntries = [{
      credentialId: "local", label: "Grok refresh", status: "ok",
      updatedAt: Date.now(),
      windows: [{ key: "weekly", title: "Weekly", usedPercent: 37, resetsAt: now + 86400000 }],
    }];
    providerHistory = [grokRow("grok-refresh", "Grok refresh", 37)];
    const successCalls = grokQuotaCalls;
    shell.querySelector(".db-qc-header .db-btn")?.click();
    await pause(400);
    const refreshed = cardFor("Grok·Grok refresh");
    assert(grokQuotaCalls === successCalls + 1 &&
      refreshed?.textContent.includes("63%") &&
      refreshed.querySelector(".db-qc-instrument__meta")?.getAttribute("title") &&
      Boolean(shell.querySelector(".db-qc-live__time")?.textContent.trim()) &&
      !(shell.textContent ?? "").includes(copy.retry),
      "Successful Grok retry lost local history/time or left the failure banner");

    // 模拟页面已打开一段时间：刷新重读一份真实已过期的快照，挂载时钟不能
    // 再把它当作当前窗口；失败告警与历史趋势仍保留。
    await pause(1100);
    const expiredAt = Date.now() - 1000;
    grokQuotaEntries = [{
      credentialId: "local", label: "Grok refresh", status: "ok",
      updatedAt: Date.now(),
      windows: [{ key: "weekly", title: "Weekly", usedPercent: 5, resetsAt: expiredAt }],
    }];
    providerHistory = [
      ...providerHistory,
      {
        source: "grok", login_period: "grok-refresh", ts: Date.now(),
        plan_type: null, label: "Grok refresh", plan_name: null, balance: null, message: null,
        windows: [{ key: "weekly", used_pct: 5, reset_at: expiredAt }],
      },
    ];
    const expiredCalls = grokQuotaCalls;
    shell.querySelector(".db-qc-header .db-btn")?.click();
    await pause(450);
    const retained = cardFor("Grok·Grok refresh");
    assert(grokQuotaCalls === expiredCalls + 1 &&
      retained &&
      !retained.querySelector(".db-qc-gauge") &&
      !retained.textContent.includes("95%") &&
      retained.querySelector(".db-qc-instrument__meta")?.getAttribute("title") &&
      retained.querySelector("svg.db-qc-spark") &&
      shell.querySelector(".db-qc-trend .db-linechart") &&
      (shell.textContent ?? "").includes(copy.retry) &&
      !copy.noCard.test(shell.textContent ?? ""),
      "An expired Grok snapshot stayed current after local history reload");

    // 有其他来源卡片但失败源没有卡片时，仍只显示可重试的通用提示。
    providerHistory = [];
    failGrokQuota = true;
    cursorPeriod = "cursor-grok-fail";
    cursorHistoryMode = "weekly";
    await setVisible(["grok", "cursor"]);
    const cursorCard = cardFor("Cursor");
    assert(cursorCard && ![...shell.querySelectorAll(".db-qc-instrument")].some(
      node => node.querySelector(".db-qc-instrument__title")?.textContent?.startsWith("Grok")
    ), "Other-source setup left a missing Grok card");
    const otherCalls = grokQuotaCalls;
    shell.querySelector(".db-qc-header .db-btn")?.click();
    await pause(450);
    const otherText = shell.textContent ?? "";
    assert(grokQuotaCalls === otherCalls + 1 &&
      cardFor("Cursor")?.querySelector(".db-qc-instrument__meta")?.getAttribute("title") &&
      otherText.includes(copy.retry) &&
      !otherText.includes("Grok quota unavailable") &&
      !copy.noCard.test(otherText) &&
      ![...shell.querySelectorAll(".db-qc-instrument")].some(
        node => node.querySelector(".db-qc-instrument__title")?.textContent?.startsWith("Grok")
      ),
      "Failed Grok refresh was not generic when only other source cards existed");
  } finally {
    if (originalDisabled) markAgentManuallyDisabled("grok");
    else clearAgentManuallyDisabled("grok");
    failGrokQuota = originalFailGrokQuota;
    grokQuotaEntries = originalGrokQuotaEntries;
    cursorPeriod = originalCursorPeriod;
    cursorHistoryMode = originalCursorHistoryMode;
    providerHistory = originalHistory;
    grokPresent = originalPresent;
    saveAgentVisibility(originalVisibility);
    window.dispatchEvent(new Event(AGENT_VISIBILITY_EVENT));
    notifyGrokCredentials();
  }
}

async function checkDashboardDeepSeekBalance(shell) {
  const {
    loadAgentVisibility, saveAgentVisibility, AGENT_VISIBILITY_EVENT,
  } = await import("../src/agentVisibility");
  const originalVisibility = loadAgentVisibility();
  const originalHistory = providerHistory;
  const originalCursorPeriod = cursorPeriod;
  const originalCursorHistoryMode = cursorHistoryMode;
  const original = {
    entries: deepseekQuotaEntries,
    present: deepseekPresent,
    grant: deepseekGrant,
    failKey: failDeepseekKeyProbe,
    failGrant: failDeepseekGrantProbe,
    failQuota: failDeepseekQuota,
  };
  const now = Date.now();
  const zh = document.documentElement.lang.toLowerCase().startsWith("zh");
  const copy = {
    platform: zh ? "平台余额" : "Platform balance",
    refreshFailed: zh
      ? "有额度未能更新，请稍后点击「刷新」重试。"
      : "did not update. Choose Refresh to try again later.",
    grokFootnote: zh
      ? "Grok 未提供月额度上限，仅显示本月已用金额。"
      : "This Grok bill has no monthly limit listed, so only spending is shown.",
    grokAmount: zh ? "本月已用 $3.25" : "Used this month $3.25",
    balanceUnavailable: zh
      ? "余额暂不可用于 API 调用"
      : "Balance is not currently available for API calls.",
  };
  const deepseekRow = (login_period, label, amount, currency, extras = {}) => ({
    source: "deepseek", ts: now - 20, login_period, plan_type: null, label,
    plan_name: null, message: null, windows: [],
    balance: amount == null ? null : { amount, currency },
    ...extras,
  });
  const grokAmountRow = (login_period, label, used, resetsAt) => ({
    source: "grok", ts: now - 20, login_period, plan_type: null, label,
    plan_name: null, balance: null, message: "本次未取得额度百分比", windows: [],
    grok_monthly: { used_usd: used, reset_at: resetsAt },
  });
  const liveDeepseek = (credentialId, label, amount, currency, extras = {}) => ({
    credentialId, label, status: "ok", updatedAt: Date.now(), windows: [],
    ...(amount == null ? {} : { balance: { amount, currency } }),
    ...extras,
  });
  const setVisible = async sources => {
    const enabled = new Set(sources);
    saveAgentVisibility(Object.fromEntries(
      Object.keys(loadAgentVisibility()).map(id => [id, enabled.has(id)])
    ));
    window.dispatchEvent(new Event(AGENT_VISIBILITY_EVENT));
    await pause(150);
  };
  const cardFor = label => [...shell.querySelectorAll(".db-qc-instrument")].find(
    node => node.querySelector(".db-qc-instrument__title")?.textContent === label
  );

  try {
    deepseekQuotaEntries = [];
    deepseekPresent = false;
    deepseekGrant = false;
    failDeepseekKeyProbe = false;
    failDeepseekGrantProbe = false;
    failDeepseekQuota = false;
    providerHistory = [deepseekRow("ds-local", "DSH 登录", 13.75, "CNY")];

    const hiddenCalls = deepseekQuotaCalls;
    await setVisible(["deepseek"]);
    await pause(250);
    assert(!cardFor("DeepSeek·DSH 登录") && deepseekQuotaCalls === hiddenCalls,
      "Old DeepSeek switch showed a balance or queried without DSH");

    const switchCalls = deepseekQuotaCalls;
    await setVisible(["dsh"]);
    await pause(200);
    const reopenCalls = deepseekQuotaCalls;
    await emit("zbar://dashboard-navigate", "overview");
    await pause(300);
    await emit("zbar://dashboard-navigate", "quota");
    await pause(350);
    const localCard = cardFor("DeepSeek·DSH 登录");
    const localMeta = localCard?.querySelector(".db-qc-instrument__meta");
    assert(deepseekQuotaCalls === switchCalls &&
      deepseekQuotaCalls === reopenCalls &&
      localCard &&
      localCard.textContent.includes(copy.platform) &&
      localCard.textContent.includes("13.75 CNY") &&
      localCard.querySelector(".db-qc-platform-balance") &&
      localCard.querySelector(".db-qc-instrument__title")?.textContent === "DeepSeek·DSH 登录" &&
      localMeta?.getAttribute("title") &&
      (zh ? /更新/.test(localMeta?.textContent ?? "") : /Updated/.test(localMeta?.textContent ?? "")) &&
      !localCard.querySelector(".db-qc-gauge, .db-qc-risk, .db-qc-instrument__foot, .db-empty") &&
      !shell.querySelector(".db-qc-console") &&
      !shell.querySelector(".db-qc-trend") &&
      !shell.querySelector(".db-qc-rail") &&
      !shell.querySelector(".db-page__footnote") &&
      !(shell.querySelector(".db-qc-empty-sources")?.textContent ?? "").includes("DeepSeek"),
      "DSH visibility did not show the DeepSeek balance card without an automatic query");

    const historyCalls = deepseekQuotaCalls;
    providerHistory = [deepseekRow("ds-local", "DSH 登录", 14.25, "CNY", { ts: now - 10 })];
    await emit("zbar://provider-history-updated", { provider: "deepseek" });
    await pause(180);
    assert(deepseekQuotaCalls === historyCalls &&
      cardFor("DeepSeek·DSH 登录")?.textContent.includes("14.25 CNY"),
      "Provider history update queried DeepSeek or failed to refresh its balance");

    deepseekGrant = true;
    deepseekQuotaEntries = [liveDeepseek("local", "DSH 登录", 13.75, "CNY")];
    providerHistory = [deepseekRow("ds-local", "DSH 登录", 13.75, "CNY")];
    const localRefreshCalls = deepseekQuotaCalls;
    shell.querySelector(".db-qc-header .db-btn")?.click();
    await pause(450);
    assert(deepseekQuotaCalls === localRefreshCalls + 1 &&
      cardFor("DeepSeek·DSH 登录")?.textContent.includes("13.75 CNY") &&
      !(shell.textContent ?? "").includes(copy.refreshFailed),
      "DSH grant did not authorize exactly one DeepSeek refresh");

    failDeepseekQuota = true;
    const rawFailureCalls = deepseekQuotaCalls;
    shell.querySelector(".db-qc-header .db-btn")?.click();
    await pause(450);
    const rawFailureText = shell.textContent ?? "";
    assert(deepseekQuotaCalls === rawFailureCalls + 1 &&
      rawFailureText.includes(copy.refreshFailed) &&
      rawFailureText.includes("DeepSeek") &&
      !rawFailureText.includes("private DeepSeek quota failure") &&
      cardFor("DeepSeek·DSH 登录")?.textContent.includes("13.75 CNY"),
      "DeepSeek query failure leaked the raw error or dropped the local balance");
    failDeepseekQuota = false;

    failDeepseekKeyProbe = true;
    const probeFailureCalls = deepseekQuotaCalls;
    shell.querySelector(".db-qc-header .db-btn")?.click();
    await pause(450);
    assert(deepseekQuotaCalls === probeFailureCalls + 1 &&
      cardFor("DeepSeek·DSH 登录") &&
      !(shell.textContent ?? "").includes(copy.refreshFailed) &&
      !(shell.textContent ?? "").includes("private DeepSeek API key probe failure"),
      "A failed API key probe blocked the working DSH grant");
    failDeepseekKeyProbe = false;

    failDeepseekGrantProbe = true;
    deepseekPresent = true;
    deepseekGrant = false;
    providerHistory = [
      deepseekRow("ds-key-a", "Key A", 0, "USD", {
        ts: now - 30,
        balance: {
          amount: 0, currency: "USD", granted: 99, toppedUp: 88, totalCost: 77,
        },
      }),
      deepseekRow("ds-key-b", "Key B", -2.5, "CNY", { ts: now - 10 }),
    ];
    deepseekQuotaEntries = [
      liveDeepseek("key-a", "Key A", 0, "USD", {
        balance: {
          amount: 0, currency: "USD", granted: 99, toppedUp: 88, totalCost: 77,
        },
      }),
      liveDeepseek("key-b", "Key B", -2.5, "CNY"),
    ];
    const manualCalls = deepseekQuotaCalls;
    shell.querySelector(".db-qc-header .db-btn")?.click();
    await pause(450);
    const keyACard = cardFor("DeepSeek·Key A");
    const keyBCard = cardFor("DeepSeek·Key B");
    assert(deepseekQuotaCalls === manualCalls + 1 &&
      keyACard?.textContent.includes("0 USD") &&
      keyBCard?.textContent.includes("-2.5 CNY") &&
      !keyACard?.textContent.includes("99") &&
      !keyACard?.textContent.includes("88") &&
      !keyACard?.textContent.includes("77") &&
      !cardFor("DeepSeek·DSH 登录") &&
      !(shell.textContent ?? "").includes(copy.refreshFailed) &&
      !(shell.textContent ?? "").includes("private DSH grant probe failure"),
      "DeepSeek keys did not render zero/negative balances or accept the failed grant probe");
    failDeepseekGrantProbe = false;

    deepseekQuotaEntries = [
      liveDeepseek("key-a", "Key A", 0, "USD"),
      liveDeepseek("key-b", "Key B", -2.5, "CNY"),
    ];
    deepseekPresent = false;
    deepseekGrant = false;
    const noAuthCalls = deepseekQuotaCalls;
    shell.querySelector(".db-qc-header .db-btn")?.click();
    await pause(450);
    assert(deepseekQuotaCalls === noAuthCalls &&
      cardFor("DeepSeek·Key A") &&
      cardFor("DeepSeek·Key B") &&
      !(shell.textContent ?? "").includes(copy.refreshFailed),
      "Old DeepSeek history authorized a query without a key or DSH grant");

    deepseekGrant = true;
    providerHistory = [
      deepseekRow("ds-local", "DSH 登录", 13.75, "CNY", { ts: now - 1000 }),
      deepseekRow("ds-local", "DSH 登录", null, "CNY", {
        ts: now - 10, message: "DSH 登录已过期",
      }),
    ];
    deepseekQuotaEntries = [
      liveDeepseek("local", "DSH 登录", null, "CNY", {
        status: "expired", message: "DSH 登录已过期",
      }),
    ];
    const expiredCalls = deepseekQuotaCalls;
    shell.querySelector(".db-qc-header .db-btn")?.click();
    await pause(450);
    const expiredText = shell.textContent ?? "";
    assert(deepseekQuotaCalls === expiredCalls + 1 &&
      !cardFor("DeepSeek·DSH 登录") &&
      !expiredText.includes("13.75") &&
      !expiredText.includes("CNY") &&
      expiredText.includes(copy.refreshFailed) &&
      expiredText.includes("DeepSeek") &&
      !expiredText.includes("DSH 登录已过期"),
      "Expired DeepSeek reading fell back to the old balance or leaked its message");

    providerHistory = [deepseekRow("ds-local", "DSH 登录", 13.75, "CNY")];
    deepseekQuotaEntries = [liveDeepseek("local", "DSH 登录", 13.75, "CNY")];
    const retryCalls = deepseekQuotaCalls;
    shell.querySelector(".db-qc-header .db-btn")?.click();
    await pause(450);
    assert(deepseekQuotaCalls === retryCalls + 1 &&
      cardFor("DeepSeek·DSH 登录")?.textContent.includes("13.75 CNY") &&
      !(shell.textContent ?? "").includes(copy.refreshFailed),
      "DeepSeek retry did not recover the balance or clear the failure banner");

    providerHistory = [
      deepseekRow("ds-local", "DSH 登录", 13.75, "CNY"),
      grokAmountRow("grok-ds", "Grok amount", 3.25, now + 86400000),
    ];
    cursorPeriod = "cursor-deepseek";
    cursorHistoryMode = "weekly";
    await setVisible(["dsh", "cursor", "grok"]);
    await pause(300);
    const mixedText = shell.textContent ?? "";
    assert(cardFor("DeepSeek·DSH 登录")?.textContent.includes("13.75 CNY") &&
      cardFor("Grok·Grok amount")?.textContent.includes(copy.grokAmount) &&
      cardFor("Cursor")?.textContent.includes("70%") &&
      shell.querySelector(".db-qc-trend") &&
      shell.querySelector(".db-qc-console") &&
      shell.querySelector(".db-qc-rail") &&
      shell.querySelector(".db-page__footnote") &&
      !mixedText.includes(copy.grokFootnote) &&
      !(shell.querySelector(".db-qc-empty-sources")?.textContent ?? "").includes("DeepSeek"),
      "DeepSeek balance broke mixed Grok/Cursor cards or showed the Grok-only footnote");

    await setVisible(["dsh", "grok"]);
    await pause(250);
    const amountOnlyText = shell.textContent ?? "";
    assert(cardFor("DeepSeek·DSH 登录")?.textContent.includes("13.75 CNY") &&
      cardFor("Grok·Grok amount")?.textContent.includes(copy.grokAmount) &&
      !shell.querySelector(".db-qc-trend") &&
      !shell.querySelector(".db-qc-console") &&
      !shell.querySelector(".db-page__footnote") &&
      !amountOnlyText.includes(copy.grokFootnote),
      "DeepSeek plus Grok amount-only showed the Grok-specific footnote");

    providerHistory = [
      deepseekRow("ds-warn", "Warn", 13.75, "CNY", {
        ts: now - 20,
        balance: { amount: 13.75, currency: "CNY", apiUnavailable: true },
      }),
      deepseekRow("ds-zero", "Zero", 0, "USD"),
      deepseekRow("ds-long", "Long", 1234.3654366, "CNY"),
    ];
    await setVisible(["dsh"]);
    await pause(250);
    const warningCard = cardFor("DeepSeek·Warn");
    const zeroCard = cardFor("DeepSeek·Zero");
    const longCard = cardFor("DeepSeek·Long");
    const longBox = longCard?.querySelector(".db-qc-platform-balance");
    const longAmount = longCard?.querySelector(".db-qc-grok-monthly__used");
    assert(warningCard?.textContent.includes(copy.balanceUnavailable) &&
      warningCard.querySelector(".db-qc-platform-balance__warning") &&
      warningCard.textContent.includes("13.75 CNY") &&
      zeroCard?.textContent.includes("0 USD") &&
      !zeroCard?.textContent.includes(copy.balanceUnavailable) &&
      longCard?.textContent.includes("1234.3654366 CNY") &&
      longBox && longAmount &&
      longBox.scrollWidth <= longBox.clientWidth + 1 &&
      longAmount.scrollWidth <= longAmount.clientWidth + 1,
      "DeepSeek warning isolation, zero balance, or long-balance wrapping regressed");

    providerHistory = [
      deepseekRow("ds-warn", "Warn", 13.75, "CNY", {
        ts: now - 20,
        balance: { amount: 13.75, currency: "CNY", apiUnavailable: true },
      }),
      deepseekRow("ds-warn", "Warn", 13.75, "CNY", { ts: now - 10 }),
    ];
    await emit("zbar://provider-history-updated", { provider: "deepseek" });
    await pause(250);
    const recoveredCard = cardFor("DeepSeek·Warn");
    assert(recoveredCard?.textContent.includes("13.75 CNY") &&
      !recoveredCard.textContent.includes(copy.balanceUnavailable) &&
      !cardFor("DeepSeek·Zero") && !cardFor("DeepSeek·Long"),
      "DeepSeek warning survived recovery or fell back to an older reading");
  } finally {
    deepseekQuotaEntries = original.entries;
    deepseekPresent = original.present;
    deepseekGrant = original.grant;
    failDeepseekKeyProbe = original.failKey;
    failDeepseekGrantProbe = original.failGrant;
    failDeepseekQuota = original.failQuota;
    cursorPeriod = originalCursorPeriod;
    cursorHistoryMode = originalCursorHistoryMode;
    providerHistory = originalHistory;
    saveAgentVisibility(originalVisibility);
    window.dispatchEvent(new Event(AGENT_VISIBILITY_EVENT));
  }
}

async function checkDashboardDeepSeekDiscovery(shell) {
  const {
    loadAgentVisibility, saveAgentVisibility, AGENT_VISIBILITY_EVENT,
    CREDENTIALS_CHANGED_EVENT, markAgentManuallyDisabled,
    clearAgentManuallyDisabled, isAgentManuallyDisabled,
  } = await import("../src/agentVisibility");
  const originalVisibility = loadAgentVisibility();
  const originalHistory = providerHistory;
  const original = {
    present: deepseekPresent,
    grant: deepseekGrant,
    keyProbes: deepseekKeyProbes,
    grantProbes: deepseekGrantProbes,
    delay: deepseekGrantProbeDelay,
    failKey: failDeepseekKeyProbe,
    failGrant: failDeepseekGrantProbe,
    disabled: isAgentManuallyDisabled("dsh"),
  };
  const setVisible = async sources => {
    const enabled = new Set(sources);
    saveAgentVisibility(Object.fromEntries(
      Object.keys(loadAgentVisibility()).map(id => [id, enabled.has(id)])
    ));
    window.dispatchEvent(new Event(AGENT_VISIBILITY_EVENT));
    await pause(150);
  };
  const notifyCredentials = () =>
    window.dispatchEvent(new CustomEvent(CREDENTIALS_CHANGED_EVENT, {
      detail: { provider: "deepseek" },
    }));
  try {
    deepseekPresent = false;
    deepseekGrant = false;
    deepseekGrantProbeDelay = 0;
    failDeepseekKeyProbe = false;
    failDeepseekGrantProbe = false;
    providerHistory = [];
    clearAgentManuallyDisabled("dsh");
    await setVisible([]);
    notifyCredentials();
    await pause(150);

    const recovery = {
      keys: deepseekKeyProbes,
      grants: deepseekGrantProbes,
      quota: deepseekQuotaCalls,
    };
    show(false);
    await pause(80);
    deepseekGrant = true;
    show(true);
    await pause(320);
    assert(loadAgentVisibility().dsh &&
      deepseekGrantProbes === recovery.grants + 1 &&
      deepseekKeyProbes === recovery.keys + 1 &&
      deepseekQuotaCalls === recovery.quota,
      "Merged resume did not discover the DSH grant once or queried live");

    const settled = {
      keys: deepseekKeyProbes,
      grants: deepseekGrantProbes,
    };
    window.dispatchEvent(new Event("focus"));
    await pause(200);
    assert(deepseekGrantProbes === settled.grants &&
      deepseekKeyProbes === settled.keys &&
      deepseekQuotaCalls === recovery.quota,
      "Already discovered DeepSeek was probed again or queried live");

    deepseekPresent = false;
    deepseekGrant = false;
    notifyCredentials();
    await pause(150);
    clearAgentManuallyDisabled("dsh");
    await setVisible([]);
    deepseekPresent = true;
    const focus = {
      keys: deepseekKeyProbes,
      grants: deepseekGrantProbes,
      quota: deepseekQuotaCalls,
    };
    window.dispatchEvent(new Event("focus"));
    await pause(320);
    assert(loadAgentVisibility().dsh &&
      deepseekGrantProbes === focus.grants + 1 &&
      deepseekKeyProbes === focus.keys + 1 &&
      deepseekQuotaCalls === focus.quota,
      "Focus-only API key discovery did not open DSH once or queried live");

    markAgentManuallyDisabled("dsh");
    await setVisible([]);
    deepseekPresent = false;
    deepseekGrant = false;
    notifyCredentials();
    await pause(150);
    deepseekGrant = true;
    const closed = {
      keys: deepseekKeyProbes,
      grants: deepseekGrantProbes,
      quota: deepseekQuotaCalls,
    };
    window.dispatchEvent(new Event("focus"));
    await pause(320);
    assert(deepseekGrantProbes === closed.grants + 1 &&
      !loadAgentVisibility().dsh &&
      isAgentManuallyDisabled("dsh") &&
      deepseekQuotaCalls === closed.quota,
      "Manually closed DSH was reopened by discovery or queried live");

    clearAgentManuallyDisabled("dsh");
    await setVisible([]);
    deepseekPresent = false;
    deepseekGrant = false;
    notifyCredentials();
    await pause(150);
    const stale = {
      keys: deepseekKeyProbes,
      grants: deepseekGrantProbes,
      quota: deepseekQuotaCalls,
    };
    deepseekGrantProbeDelay = 600;
    window.dispatchEvent(new Event("focus"));
    await pause(200);
    assert(deepseekGrantProbes === stale.grants + 1,
      "Delayed resume probe did not start");
    deepseekGrant = true;
    notifyCredentials();
    await pause(160);
    assert(deepseekGrantProbes === stale.grants + 2 &&
      loadAgentVisibility().dsh &&
      deepseekQuotaCalls === stale.quota,
      "Newer DeepSeek grant did not win over the delayed probe");
    await pause(500);
    const recovered = {
      keys: deepseekKeyProbes,
      grants: deepseekGrantProbes,
    };
    window.dispatchEvent(new Event("focus"));
    await pause(200);
    assert(deepseekGrantProbes === recovered.grants &&
      deepseekKeyProbes === recovered.keys &&
      deepseekQuotaCalls === stale.quota &&
      loadAgentVisibility().dsh,
      "Delayed old DeepSeek probe overwrote newer presence or queried live");
  } finally {
    deepseekPresent = original.present;
    deepseekGrant = original.grant;
    deepseekKeyProbes = original.keyProbes;
    deepseekGrantProbes = original.grantProbes;
    deepseekGrantProbeDelay = original.delay;
    failDeepseekKeyProbe = original.failKey;
    failDeepseekGrantProbe = original.failGrant;
    providerHistory = originalHistory;
    if (original.disabled) markAgentManuallyDisabled("dsh");
    else clearAgentManuallyDisabled("dsh");
    saveAgentVisibility(originalVisibility);
    window.dispatchEvent(new Event(AGENT_VISIBILITY_EVENT));
  }
}

async function checkDashboardResumeProviders(shell) {
  const {
    loadAgentVisibility, saveAgentVisibility, AGENT_VISIBILITY_EVENT,
    CREDENTIALS_CHANGED_EVENT, markAgentManuallyDisabled,
    clearAgentManuallyDisabled, isAgentManuallyDisabled,
  } = await import("../src/agentVisibility");
  const providers = recoveryProviders;
  const tabLabel = { minimax: "MiniMax Code", opencodego: "OpenCode" };
  const original = {
    visibility: loadAgentVisibility(),
    history: providerHistory,
    periods: { ...recoveryProviderPeriods },
    present: { ...recoveryPresent },
    entries: { ...recoveryQuotaEntries },
    probes: { ...recoveryProbes },
    quotaCalls: { ...recoveryQuotaCalls },
    disabled: Object.fromEntries(
      providers.map((provider) => [provider, isAgentManuallyDisabled(provider)])
    ),
  };
  const notify = (provider) =>
    window.dispatchEvent(new CustomEvent(CREDENTIALS_CHANGED_EVENT, {
      detail: { provider },
    }));
  const setVisible = async (sources) => {
    const enabled = new Set(sources);
    saveAgentVisibility(Object.fromEntries(
      Object.keys(loadAgentVisibility()).map((id) => [id, enabled.has(id)])
    ));
    window.dispatchEvent(new Event(AGENT_VISIBILITY_EVENT));
    await pause(150);
  };
  const setPresence = async (present) => {
    for (const provider of providers) {
      recoveryPresent[provider] = present;
      notify(provider);
    }
    await pause(160);
  };
  const cardFor = (label) => [...shell.querySelectorAll(".db-qc-instrument")].find(
    (node) => node.querySelector(".db-qc-instrument__title")?.textContent === label
  );
  const cardTitle = (provider, label) => `${tabLabel[provider]}·${label}`;
  const row = (provider, period, label, used) => ({
    source: provider, ts: Date.now() - 10, login_period: period, plan_type: null,
    label, plan_name: null, message: null, balance: null,
    windows: [{
      key: provider === "minimax" ? "interval" : "hour5",
      used_pct: used, reset_at: Date.now() + 3600000,
    }],
  });
  try {
    await emit("zbar://dashboard-navigate", "quota");
    await pause(250);
    for (const provider of providers) {
      clearAgentManuallyDisabled(provider);
      recoveryProviderPeriods[provider] = "resume-old";
    }
    providerHistory = [
      row("minimax", "resume-old", "Minimax old", 37),
      row("opencodego", "resume-old", "OpenCode old", 42),
    ];
    await setVisible([]);
    await setPresence(false);
    show(false);
    await pause(60);
    for (const provider of providers) recoveryPresent[provider] = true;
    const discovered = {
      probes: { ...recoveryProbes },
      quotaCalls: { ...recoveryQuotaCalls },
    };
    show(true);
    await pause(360);
    assert(providers.every((provider) => loadAgentVisibility()[provider] &&
      recoveryProbes[provider] === discovered.probes[provider] + 1 &&
      recoveryQuotaCalls[provider] === discovered.quotaCalls[provider]),
      "Main window resume did not discover MiniMax/OpenCode once or queried live");
    assert(cardFor(cardTitle("minimax", "Minimax old")) &&
      cardFor(cardTitle("opencodego", "OpenCode old")),
      "Main window resume did not render existing MiniMax/OpenCode history");

    const settled = {
      probes: { ...recoveryProbes },
      quotaCalls: { ...recoveryQuotaCalls },
    };
    window.dispatchEvent(new Event("focus"));
    await pause(180);
    assert(providers.every((provider) =>
      recoveryProbes[provider] === settled.probes[provider] &&
      recoveryQuotaCalls[provider] === settled.quotaCalls[provider]),
      "Main window re-probed a discovered provider or queried live");

    for (const provider of providers) markAgentManuallyDisabled(provider);
    await setVisible([]);
    await setPresence(false);
    for (const provider of providers) recoveryPresent[provider] = true;
    const closed = {
      probes: { ...recoveryProbes },
      quotaCalls: { ...recoveryQuotaCalls },
    };
    window.dispatchEvent(new Event("focus"));
    await pause(360);
    assert(providers.every((provider) => !loadAgentVisibility()[provider] &&
      isAgentManuallyDisabled(provider) &&
      recoveryProbes[provider] === closed.probes[provider] + 1 &&
      recoveryQuotaCalls[provider] === closed.quotaCalls[provider]) &&
      !cardFor(cardTitle("minimax", "Minimax old")) &&
      !cardFor(cardTitle("opencodego", "OpenCode old")),
      "Main window reopened a manually closed MiniMax/OpenCode or queried live");

    for (const provider of providers) clearAgentManuallyDisabled(provider);
    await setVisible(providers);
    await pause(120);
    for (const provider of providers) recoveryProviderPeriods[provider] = "resume-new";
    providerHistory = [
      row("minimax", "resume-new", "Minimax new", 51),
      row("opencodego", "resume-new", "OpenCode new", 58),
    ];
    const switched = {
      quotaCalls: { ...recoveryQuotaCalls },
    };
    window.dispatchEvent(new Event("focus"));
    await pause(360);
    assert(!cardFor(cardTitle("minimax", "Minimax old")) &&
      !cardFor(cardTitle("opencodego", "OpenCode old")) &&
      cardFor(cardTitle("minimax", "Minimax new")) &&
      cardFor(cardTitle("opencodego", "OpenCode new")) &&
      providers.every((provider) =>
        recoveryQuotaCalls[provider] === switched.quotaCalls[provider]),
      "Main window did not replace MiniMax/OpenCode history on account switch");

    for (const provider of providers) recoveryProviderPeriods[provider] = null;
    providerHistory = [];
    window.dispatchEvent(new Event("focus"));
    await pause(360);
    assert(providers.every((provider) =>
      recoveryQuotaCalls[provider] === switched.quotaCalls[provider]) &&
      !cardFor(cardTitle("minimax", "Minimax new")) &&
      !cardFor(cardTitle("opencodego", "OpenCode new")),
      "Main window did not clear MiniMax/OpenCode history after logout");
  } finally {
    providerHistory = original.history;
    for (const key of Object.keys(recoveryProviderPeriods)) {
      delete recoveryProviderPeriods[key];
    }
    Object.assign(recoveryProviderPeriods, original.periods);
    for (const provider of providers) {
      recoveryPresent[provider] = original.present[provider];
      recoveryQuotaEntries[provider] = original.entries[provider];
      recoveryProbes[provider] = original.probes[provider];
      recoveryQuotaCalls[provider] = original.quotaCalls[provider];
      if (original.disabled[provider]) markAgentManuallyDisabled(provider);
      else clearAgentManuallyDisabled(provider);
    }
    saveAgentVisibility(original.visibility);
    window.dispatchEvent(new Event(AGENT_VISIBILITY_EVENT));
  }
}

async function checkCursorRefresh(shell) {
  cursorQueries.length = 0;
  await emit("zbar://dashboard-navigate", "quota");
  await pause(500);
  const { loadAgentVisibility, saveAgentVisibility, AGENT_VISIBILITY_EVENT } = await import("../src/agentVisibility");
  saveAgentVisibility(Object.fromEntries(Object.keys(loadAgentVisibility()).map(id => [id, id === "cursor"])));
  window.dispatchEvent(new Event(AGENT_VISIBILITY_EVENT));
  await pause(300);
  assert(!cursorQueries.length, "Opening the cockpit queried Cursor");
  shell.querySelector(".db-qc-header .db-btn").click();
  await pause(500);
  assert(cursorQueries.join() === "refresh_cursor_quota", "Cockpit should refresh only the plan");
  assert(shell.textContent.includes("75%"), "Missing Cursor quota");
  cursorPeriod = null;
  window.dispatchEvent(new Event("focus"));
  await pause(500);
  assert(!shell.textContent.includes("75%") && cursorQueries.length === 1, "Stale quota after logout");
}

async function checkCliRefresh(shell) {
  const { loadAgentVisibility, saveAgentVisibility, AGENT_VISIBILITY_EVENT } = await import("../src/agentVisibility");
  const enable = async (...ids) => {
    saveAgentVisibility(Object.fromEntries(Object.keys(loadAgentVisibility()).map(id => [id, ids.includes(id)])));
    window.dispatchEvent(new Event(AGENT_VISIBILITY_EVENT));
    await pause(300);
  };
  cliQueries.length = 0;
  await enable("codex", "claude", "kimi");
  assert(!cliQueries.length, "Visibility changes must not query CLI subscriptions");
  const before = forecastReads;
  assert(before === 0, "Forecast requested without an eligible reading");
  shell.querySelector(".db-qc-header .db-btn").click();
  await pause(500);
  assert(cliQueries.sort().join() === "claude,codex,kimi", "Expected only quota requests, got " + cliQueries);
  assert(forecastReads === before + 1, "Missing or repeated Codex analysis");
  const cards = () => shell.querySelector(".db-qc-fleet-grid")?.textContent ?? "";
  assert(["78%", "68%", "58%"].every(pct => cards().includes(pct)), "Missing CLI windows");
  // Recovery can happen within the same Codex login. Repeated focus while
  // offline must not schedule more analysis or any live subscription query.
  for (const [outage, count] of [[true, 2], [true, 2], [false, 3]]) {
    suspended = outage;
    window.dispatchEvent(new Event("focus"));
    await pause(300);
    assert(forecastReads === before + count && cards().includes("78%"), "Forecast transition lost");
    assert(cliQueries.length === 3, "Focus triggered an online query");
  }
  delete cliPeriods.claude;
  window.dispatchEvent(new Event("focus"));
  await pause(400);
  assert(!cards().includes("68%") && cards().includes("58%") && cards().includes("78%"),
    "Unexpected gauges after logout: " + cards());
  cliQueries.length = 0;
  await enable("kimi");
  const hidden = forecastReads;
  shell.querySelector(".db-qc-header .db-btn").click();
  await pause(500);
  assert(cliQueries.join() === "kimi" && forecastReads === hidden, "Hidden CLI requested");
  assert(cursorQueries.length === 1, "Hidden Cursor requested");

  cliQueries.length = 0;
  const updateGemini = async (login_period, key, used_pct) => {
    geminiRow = {
      source: "gemini", login_period, ts: Date.now() - 10, plan_type: "pro",
      windows: [{ key, used_pct, reset_at: Date.now() + 86400000 }],
    };
    await emit("zbar://provider-history-updated", { provider: "gemini" });
    await pause(400);
  };
  const reads = historyModes.length;
  await updateGemini("hidden", "flash", 65);
  assert(historyModes.length === reads, "Hidden Gemini event reloaded the dashboard");
  geminiRow = null;
  await enable("gemini");
  await updateGemini("project-a", "flash_lite", 15);
  assert(cards().includes("85%"), "Missing Gemini Flash Lite after panel refresh: " + cards());
  await updateGemini("project-b", "pro", 38);
  assert(!cards().includes("85%") && cards().includes("62%"), "Stale Gemini project: " + cards());
  geminiRow = null;
  window.dispatchEvent(new Event("focus"));
  await pause(400);
  assert(!cards().includes("62%"), "Stale Gemini quota after logout");
  assert(!cliQueries.length, "Gemini focus or history event triggered live queries");
}

async function checkGeminiReports(shell, page) {
  const overview = page === "overview";
  const gauge = () => shell.querySelector(overview ? ".db-quota__pct" : ".db-qcell__pct")?.textContent;
  const update = (login_period, used_pct) => {
    geminiRow = {
      source: "gemini", ts: Date.now() - 10, login_period, plan_type: "Workspace",
      windows: [{ key: "flash", used_pct, reset_at: null }],
    };
    return emit("zbar://provider-history-updated", { provider: "gemini" });
  };
  await emit("zbar://dashboard-navigate", page);
  await pause(1000);
  const usage = usageReads;
  const live = cliQueries.length;
  const start = historyModes.length;
  const scoped = scopedHistory.length;
  await update("a", 23);
  await pause(400);
  assert(gauge() === "77%", page + " missed Gemini panel update: " + shell.textContent.slice(-260));
  await update("a", 24);
  await pause(400);
  assert(gauge() === "76%", page + " missed same-login reading");
  delayNextHistory = 850;
  await update("old", 70);
  await pause(250);
  await update("new", 16);
  await pause(1050);
  assert(gauge() === "84%", page + " accepted stale response");
  // The focus probe last observed null before any panel updates.
  geminiRow = null;
  delayNextHistory = 500;
  window.dispatchEvent(new Event("focus"));
  await pause(200);
  assert(!gauge(), page + " displayed the prior account while rechecking after sign-out");
  await pause(400);
  assert(!gauge(), page + " missed external sign-out");
  await update("back", 33);
  await pause(400);
  assert(gauge() === "67%", page + " failed to restore");
  failNextHistory = true;
  await update("changed", 70);
  await pause(400);
  assert(!gauge(), page + " kept a stale reading after failed local read");
  assert(usageReads === usage && cliQueries.length === live, page + " queried usage or live quotas");
  const reads = scopedHistory.slice(scoped);
  assert(reads.length === 7 && historyModes.length === start + 7 &&
    reads.every(req => req.source === "gemini" && req.latest_per_source === overview),
    page + " did not limit history reads to Gemini");
  const tokens = overview ? ".db-main" : ".db-tokencmp";
  assert(document.querySelector(tokens)?.textContent.includes("731"), page + " lost token totals");
  const { loadAgentVisibility, saveAgentVisibility, AGENT_VISIBILITY_EVENT } = await import("../src/agentVisibility");
  const toggle = async gemini => {
    saveAgentVisibility({ ...loadAgentVisibility(), gemini });
    window.dispatchEvent(new Event(AGENT_VISIBILITY_EVENT));
    await pause(350);
  };
  delayNextHistory = 850;
  await update("before-hide", 11);
  await pause(150);
  await toggle(false);
  const hidden = historyModes.length;
  await update("while-hidden", 12);
  await pause(450);
  assert(!gauge() && historyModes.length === hidden, page + " accepted hidden update");
  await toggle(true);
  assert(gauge() === "88%", page + " did not recheck on enable");
  await emit("zbar://provider-history-updated", { provider: "minimax" });
  window.dispatchEvent(new Event("focus"));
  await pause(300);
  assert(gauge() === "88%" && cliQueries.length === live, page + " unrelated event changed Gemini");
  // Kimi has a separate month total and a login/region independent of Gemini.
  cliPeriods.kimi = "cn";
  kimiUsed = 42;
  const showKimi = async kimi => {
    saveAgentVisibility({ ...loadAgentVisibility(), kimi });
    window.dispatchEvent(new Event(AGENT_VISIBILITY_EVENT));
    await pause(450);
  };
  await showKimi(true);
  const gauges = () => Array.from(shell.querySelectorAll(overview ? ".db-quota__pct" : ".db-qcell__pct"),
    el => el.textContent).sort().join();
  assert(gauges() === "58%,88%", page + " lost a login: " + gauges());
  const usageBeforeSwitch = usageReads;
  const readsBeforeSwitch = scopedHistory.length;
  const notifyKimi = () => emit("zbar://provider-history-updated", { provider: "kimi" });
  delayNextHistory = 550;
  kimiUsed = 72;
  await notifyKimi();
  await pause(100);
  await update("gemini-b", 37);
  await pause(550);
  assert(gauges() === "28%,63%", page + " overlapping updates canceled each other: " + gauges());
  cliPeriods.kimi = "global";
  kimiUsed = 100;
  window.dispatchEvent(new Event("focus"));
  await pause(300);
  assert(gauges() === "0%,63%", page + " missed Kimi region change: " + gauges());
  delayNextHistory = 600;
  kimiUsed = 7;
  await notifyKimi();
  await pause(100);
  delete cliPeriods.kimi;
  window.dispatchEvent(new Event("focus"));
  await pause(750);
  assert(gauges() === "63%", page + " restored Kimi after logout");
  assert(usageReads === usageBeforeSwitch, page + " reloaded usage on Kimi change");
  const scopedReads = scopedHistory.slice(readsBeforeSwitch);
  assert(scopedReads.map(req => req.source).join() === "kimi,gemini,kimi,kimi,kimi" &&
    scopedReads.every(req => req.latest_per_source === overview), page + " wrong subscription query");
  const totals = document.querySelector(tokens)?.textContent;
  assert(totals.includes("541") && totals.includes("731"), page + " lost independent usage");
  await showKimi(false);
  const beforeHidden = historyModes.length;
  await notifyKimi();
  await pause(200);
  assert(historyModes.length === beforeHidden && gauges() === "63%", page + " queried hidden Kimi");
  geminiRow = null;
}

async function checkDeviceLogin(shell) {
  await emit("zbar://dashboard-navigate", "accounts");
  await pause(500);
  const button = selector => {
    const node = shell.querySelector(selector);
    assert(node, "Missing " + selector);
    node.click();
  };
  const add = ".db-manual-credentials .db-btn--primary";
  const start = ".db-cred__oauth button";
  button(add);
  await pause(100);
  const bounds = shell.querySelector(".db-confirm--form").getBoundingClientRect();
  assert(bounds.top >= 0 && bounds.bottom <= innerHeight, "Credential form exceeds the window");
  button(start);
  await pause(100);
  button(".db-cred__acts .db-btn");
  await pause(100);
  button(start);
  await pause(2150);
  assert(shell.querySelector(".db-cred__codetext")?.textContent === "DEMO-2", "Late start replaced the new session");
  assert(polls.length === 1 && polls[0][0] === "2", "Unexpected poll before closing");
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  await pause(100);
  button(add);
  await pause(100);
  button(start);
  await pause(600);
  assert(cancelledLogins.join(",") === "1,2", "Missing session cancellation");
  assert(shell.querySelector(".db-cred__codetext")?.textContent === "DEMO-3", "Late success closed the new form");
  assert(!shell.querySelector(".db-confirm__actions"), "Manual save still enabled during OAuth");
  await pause(30300);
  const times = polls.filter(([id]) => id === "3").map(([, time]) => time);
  // Use monotonic elapsed time and allow for browser clock quantization.
  const gaps = times.slice(1).map((time, index) => time - times[index]);
  assert(times.length === 4 && [9000, 7000, 12000].every((ms, i) => gaps[i] >= ms - 1),
    "Backoff did not persist across polls, observed gaps (ms) " + gaps.join(", "));
  assert(!shell.querySelector(".db-cred") && shell.textContent.includes("Kimi test account"),
    "Successful login did not refresh saved accounts");
  assert(cancelledLogins.join(",") === "1,2", "Completed login was cancelled");

  // With Kimi already saved the next dialog defaults to a different service.
  button(add);
  await pause(100);
  assert(!shell.querySelector(start), "Web login leaked into a different service");
  const choose = async name => {
    button(".db-cred__service button");
    await pause(100);
    const option = [...shell.querySelectorAll(".db-cred__service [role=option]")]
      .find(node => node.textContent.toLowerCase().includes(name));
    assert(option, "Missing service " + name);
    option.click();
    await pause(100);
  };
  await choose("kimi");
  button(start);
  await pause(1250);
  assert(cancelledLogins.includes("4") && !polls.some(([id]) => id === "4"), "Polled an expired code");
  button(".db-cred__acts .db-btn--primary");
  await pause(100);
  await choose("grok");
  assert(cancelledLogins.includes("5") && !shell.querySelector(start), "Service switch left the old login active");
}

async function checkCopilotLogin(shell) {
  const { loadAgentVisibility, saveAgentVisibility, AGENT_VISIBILITY_EVENT } = await import("../src/agentVisibility");
  saveAgentVisibility({ ...loadAgentVisibility(), copilot: true });
  window.dispatchEvent(new Event(AGENT_VISIBILITY_EVENT));
  await pause(250);
  if (dashboard) {
    await emit("zbar://dashboard-navigate", "quota");
  } else {
    const tab = [...shell.querySelectorAll(".p-tab")].find(node => node.textContent.includes("Copilot"));
    assert(tab, "No Copilot panel tab");
    tab.click();
  }
  await pause(500);
  const content = () => (dashboard ? shell.querySelector(".db-copilot-quota") : shell)?.textContent ?? "";
  const button = () => dashboard ? shell.querySelector(".db-copilot-quota .db-btn") :
    [...shell.querySelectorAll(".p-mini-btn")].find(b => /查询额度|刷新额度|Check quota|Refresh quota/.test(b.textContent));
  const planLabels = ["Enterprise", "Pro+", "Max"];
  const noPlanLabels = () => planLabels.every(label => !content().includes(label));
  const query = async (plan) => {
    assert(button(), "No Copilot query button");
    button().click();
    await pause(100);
    assert(content().includes("37%") && content().includes("17.25"),
      "Missing Copilot quota " + copilotCalls + " " + content().slice(0, 190));
    if (plan) {
      assert(content().includes(plan), "Missing Copilot plan " + plan + ": " + content().slice(0, 190));
      assert(planLabels.every(label => label === plan || !content().includes(label)),
        "Stale Copilot plan remained alongside " + plan);
    } else {
      assert(noPlanLabels(), "Unverified Copilot reading showed a plan label");
    }
  };
  const focus = () => window.dispatchEvent(new Event("focus"));
  focus();
  await pause(100);
  assert(!copilotCalls && !copilotReads, "Unopened Copilot account was probed");
  await query("Enterprise");
  focus();
  await pause(150);
  assert(copilotReads && content().includes("37%") && content().includes("Enterprise"),
    "Lost unchanged Copilot account");
  copilotPeriod = "other";
  show(false);
  await pause(100);
  show(true);
  await pause(150);
  assert(!content().includes("37%") && !content().includes("17.25") && noPlanLabels(),
    "Old account or plan survived return");
  await query("Pro+");
  delayCopilotRead = true;
  copilotPeriod = null;
  focus();
  await pause(80);
  assert(!content().includes("37%") && !content().includes("Pro+"),
    "Stale quota or plan visible during verification");
  copilotPeriod = "new";
  await query("Max");
  await pause(400);
  assert(content().includes("37%") && content().includes("Max") && !content().includes("Pro+"),
    "Late check discarded a newer query or plan");
  delayCopilotRead = false;
  copilotPeriod = null;
  focus();
  await pause(150);
  assert(!content().includes("37%") && noPlanLabels(), "Old quota or plan survived sign-out");
  await query();
  focus();
  await pause(100);
  assert(!content().includes("37%") && noPlanLabels(), "Unverifiable reading or plan survived focus");
  assert(copilotCalls === 4, "Local rechecks launched the Copilot CLI");
  assert(!openedUrls.length, "Opened a URL without a click");
  const link = [...shell.querySelectorAll("button")].find(b => b.textContent.includes("GitHub.com"));
  assert(link, "Missing usage link after a CLI lookup without credits");
  link.click();
  await pause(100);
  assert(openedUrls.join() === "https://github.com/settings/copilot", "Unexpected Copilot link");
}

async function checkCursorBudgets(shell) {
  const tab = [...shell.querySelectorAll(".p-tabs .p-tab")]
    .find(node => node.textContent.trim() === "Cursor");
  assert(tab, "Missing Cursor panel tab");
  const cursorRequests = cursorQueries.length;
  tab.click();
  await pause(100);
  assert(tab.getAttribute("aria-pressed") === "true", "Cursor tab was not selected");
  assert(cursorQueries.length === cursorRequests, "Selecting Cursor triggered a fetch");

  const content = shell.querySelector(".panel-body");
  assert(content, "Missing Cursor panel content");
  const zh = document.documentElement.lang.toLowerCase().startsWith("zh");
  const copy = zh ? {
    planTitle: "套餐额度",
    planDisabled: "个人套餐额度已停用",
    budgetTitle: "消费预算与共享额度",
    personal: "个人消费限额",
    team: "团队共享额度",
    personalAmounts: "已用 ¥88.92 · 上限 ¥576.00 · 剩余 ¥487.08",
    teamAmounts: "已用 ¥246.24 · 上限 ¥900.00 · 剩余 ¥653.76",
    teamNote: "团队共享额度由团队成员共同使用",
  } : {
    planTitle: "Plan quotas",
    planDisabled: "Personal plan quota is disabled",
    budgetTitle: "Spending budgets and shared pools",
    personal: "Personal spending cap",
    team: "Shared team pool",
    personalAmounts: "Used ¥88.92 · Limit ¥576.00 · Remaining ¥487.08",
    teamAmounts: "Used ¥246.24 · Limit ¥900.00 · Remaining ¥653.76",
    teamNote: "used across your team",
  };
  const cards = [...content.querySelectorAll(".p-qcard")];
  const titled = title => cards.find(
    card => card.querySelector(".p-qcard__titletext")?.textContent === title
  );
  const planCard = titled(copy.planTitle);
  assert(planCard, "Missing disabled Cursor plan card");
  assert(planCard.textContent.includes(copy.planDisabled), "Missing disabled Cursor plan notice");
  assert(!planCard.textContent.includes("%") &&
    !planCard.querySelector(".p-qrow__pct, .p-qcard__ring, .p-qbar"),
  "Disabled Cursor plan fabricated a percentage");

  const budgetCard = titled(copy.budgetTitle);
  assert(budgetCard, "Missing Cursor budget card");
  const rows = [...budgetCard.querySelectorAll(".p-qrow")];
  assert(rows.length === 2, "Cursor budgets must stay as two separate rows");
  const row = label => rows.find(
    node => node.querySelector(".p-qrow__lab")?.textContent === label
  );
  const personal = row(copy.personal);
  const team = row(copy.team);
  assert(personal, "Missing personal spending cap");
  assert(team, "Missing shared team pool");
  assert(personal.querySelector(".p-qrow__grp--b")?.textContent === copy.personalAmounts,
    "Wrong personal spending cap amounts: " + personal.textContent);
  assert(team.querySelector(".p-qrow__grp--b")?.textContent === copy.teamAmounts,
    "Wrong shared team pool amounts: " + team.textContent);
  assert(budgetCard.textContent.includes(copy.teamNote), "Missing shared team pool ownership");
  assert(!budgetCard.textContent.includes("%") &&
    !budgetCard.querySelector(".p-qrow__pct, .p-qcard__ring, .p-qbar"),
  "Cursor budgets fabricated a percentage");
}

async function checkCursorWeeklyPanel(shell) {
  const original = cursorPanelSnapshot;
  const zh = document.documentElement.lang.toLowerCase().startsWith("zh");
  const copy = zh ? {
    planTitle: "套餐额度",
    budgetTitle: "消费预算与共享额度",
    weekly: "共享周额度",
    sharedWithGrok: "与 Grok 共用",
    unavailable: /已过期或暂不可用/,
    auto: "Auto",
    api: "API",
    total: "套餐总额度",
  } : {
    planTitle: "Plan quotas",
    budgetTitle: "Spending budgets and shared pools",
    weekly: "Shared weekly",
    sharedWithGrok: "with Grok",
    unavailable: /expired or is unavailable/i,
    auto: "Auto",
    api: "API",
    total: "Plan total",
  };
  const refreshCursor = async (snapshot) => {
    cursorPanelSnapshot = snapshot;
    const refresh = shell.querySelector(".panel-foot__refresh");
    assert(refresh && !refresh.disabled, "Panel refresh unavailable for Cursor weekly test");
    refresh.click();
    await pause(350);
  };
  const view = () => {
    const content = shell.querySelector(".panel-body");
    assert(content, "Missing Cursor panel content for weekly test");
    const cards = [...content.querySelectorAll(".p-qcard")];
    const card = (title) => cards.find(
      node => node.querySelector(".p-qcard__titletext")?.textContent === title
    );
    return { plan: card(copy.planTitle), budget: card(copy.budgetTitle) };
  };
  const legacyStart = "2001-01-01";
  const legacyEnd = "2001-02-01";
  const weeklyAt = (login_period, weekly) => ({
    ...original,
    login_period,
    billing_cycle_start: legacyStart,
    billing_cycle_end: legacyEnd,
    plan: {
      enabled: true,
      used_cents: 100,
      limit_cents: 1000,
      remaining_cents: 900,
      total_pct: 55,
      auto_pct: 33,
      api_pct: 44,
      weekly,
    },
  });
  const hasLegacyPlan = (text) =>
    text.includes(copy.auto) || text.includes(copy.api) || text.includes(copy.total);

  await refreshCursor(weeklyAt(
    "cursor-panel-weekly",
    { used_pct: 25, reset_at: Date.now() + 3 * 86400000 }
  ));
  let { plan, budget } = view();
  assert(plan, "Missing Cursor shared weekly plan card");
  assert(plan.textContent.includes(copy.weekly) &&
    plan.textContent.includes(copy.sharedWithGrok),
  "Cursor panel omitted shared weekly explanation");
  assert(plan.querySelector(".p-qcard__ringnum")?.textContent.trim() === "75%",
    "Cursor panel used monthly percentage instead of weekly remaining");
  assert(!hasLegacyPlan(plan.textContent), "Cursor panel kept monthly pools in weekly mode");
  assert(!plan.textContent.includes(legacyStart) && !plan.textContent.includes(legacyEnd),
    "Cursor panel kept billing-cycle dates in weekly mode");
  assert(budget && budget.querySelectorAll(".p-qrow").length === 2,
    "Cursor weekly mode removed independent budgets");

  await refreshCursor({
    ...weeklyAt("cursor-panel-monthly", null),
    plan: {
      enabled: true, used_cents: 100, limit_cents: 1000, remaining_cents: 900,
      total_pct: 55, auto_pct: 20, api_pct: 40, weekly: null,
    },
  });
  ({ plan, budget } = view());
  assert(plan?.textContent.includes("80%") && plan?.textContent.includes("60%") &&
    plan.textContent.includes(copy.auto) && plan.textContent.includes(copy.api),
  "Cursor panel did not switch back to monthly pools");
  assert(!plan.textContent.includes(copy.weekly), "Weekly copy survived monthly restore");
  assert(plan.textContent.includes(legacyEnd), "Billing reset date missing in monthly mode");

  await refreshCursor(weeklyAt(
    "cursor-panel-weekly-return",
    { used_pct: 40, reset_at: Date.now() + 4 * 86400000 }
  ));
  ({ plan } = view());
  assert(plan?.querySelector(".p-qcard__ringnum")?.textContent.trim() === "60%" &&
    plan.textContent.includes(copy.weekly) && !hasLegacyPlan(plan.textContent),
  "Cursor panel did not restore weekly after switching back");

  await refreshCursor(weeklyAt(
    "cursor-panel-expired",
    { used_pct: 0, reset_at: Date.now() - 60000 }
  ));
  ({ plan, budget } = view());
  assert(plan && copy.unavailable.test(plan.textContent),
    "Expired cached Cursor weekly was shown as fresh");
  assert(!plan.textContent.includes("100%"),
    "Expired cached Cursor weekly fabricated 100%");
  assert(!hasLegacyPlan(plan.textContent) &&
    !plan.textContent.includes(legacyStart) && !plan.textContent.includes(legacyEnd),
  "Expired weekly leaked legacy monthly plan or cycle dates");
  assert(!plan.querySelector(".p-qcard__ringnum, .p-qbar"),
    "Expired cached Cursor weekly rendered a quota bar");
  assert(budget && budget.querySelectorAll(".p-qrow").length === 2,
    "Expired Cursor weekly removed independent budgets");

  await refreshCursor(weeklyAt(
    "cursor-panel-malformed",
    { used_pct: 101, reset_at: Date.now() + 3 * 86400000 }
  ));
  ({ plan } = view());
  assert(plan && copy.unavailable.test(plan.textContent) &&
    !plan.textContent.includes("101%") && !hasLegacyPlan(plan.textContent),
  "Malformed Cursor weekly was accepted or fell back to monthly");

  cursorPanelSnapshot = original;
  const refresh = shell.querySelector(".panel-foot__refresh");
  if (refresh && !refresh.disabled) refresh.click();
  await pause(150);
}

async function checkDshQuotaPanel(shell) {
  const {
    loadAgentVisibility, saveAgentVisibility, AGENT_VISIBILITY_EVENT,
    CREDENTIALS_CHANGED_EVENT, markAgentManuallyDisabled,
    clearAgentManuallyDisabled, isAgentManuallyDisabled,
  } = await import("../src/agentVisibility");
  const originalVisibility = loadAgentVisibility();
  const original = {
    entries: deepseekQuotaEntries,
    calls: deepseekQuotaCalls,
    present: deepseekPresent,
    grant: deepseekGrant,
    grokPresent,
    disabled: isAgentManuallyDisabled("dsh"),
  };
  const notify = provider =>
    window.dispatchEvent(new CustomEvent(CREDENTIALS_CHANGED_EVENT, {
      detail: { provider },
    }));
  const findTab = () => [...shell.querySelectorAll(".p-tabs .p-tab")]
    .find(node => node.textContent.includes("DeepSeek Harness"));
  const zh = document.documentElement.lang.toLowerCase().startsWith("zh");
  const quotaTitle = zh ? "DeepSeek 平台余额" : "DeepSeek platform balance";
  const warning = zh
    ? "余额暂不可用于 API 调用"
    : "Balance is not currently available for API calls.";
  const balanceEntry = label => ({
    credentialId: "local", label, status: "ok", updatedAt: Date.now(),
    windows: [], balance: { amount: 13.75, currency: "CNY" },
  });
  const panelBody = () => shell.querySelector(".panel-body");
  const quotaHead = () => [...(panelBody()?.querySelectorAll(".p-pagehead") ?? [])].find(
    node => node.querySelector(".p-pagehead__title")?.textContent === quotaTitle
  );
  const refresh = () => quotaHead()?.querySelector(".p-pagehead__end .toolbar-btn");
  const card = label => [...(panelBody()?.querySelectorAll(".p-qcard") ?? [])].find(
    node => node.querySelector(".p-qcard__titletext")?.textContent === label
  );
  const openDsh = async () => {
    const tab = findTab();
    assert(tab, "Missing DSH panel tab");
    tab.click();
    await pause(220);
    assert(panelBody(), "Missing DSH panel content");
  };
  try {
    deepseekPresent = false;
    deepseekGrant = false;
    clearAgentManuallyDisabled("dsh");
    saveAgentVisibility({ ...loadAgentVisibility(), dsh: false });
    window.dispatchEvent(new Event(AGENT_VISIBILITY_EVENT));
    await pause(150);
    assert(!findTab(), "DSH tab was already visible before login");

    // 未登录隐藏期间外部完成 DSH 登录：恢复可见后首次发现并查询一次余额。
    const discoveryCalls = deepseekQuotaCalls;
    deepseekQuotaEntries = [balanceEntry("DSH local")];
    show(false);
    await pause(80);
    deepseekGrant = true;
    show(true);
    await pause(700);
    assert(loadAgentVisibility().dsh &&
      deepseekQuotaCalls === discoveryCalls + 1,
      "Tray resume did not discover DSH once or did not load its balance");
    await openDsh();
    assert(card("DSH local")?.querySelector(".p-qbal__num")?.textContent.trim() === "CNY13.75",
      "Tray DSH first discovery did not show the local balance");
    const afterDiscovery = deepseekQuotaCalls;
    window.dispatchEvent(new Event("focus"));
    await pause(220);
    assert(deepseekQuotaCalls === afterDiscovery,
      "Focus issued an extra DeepSeek query");

    // 已有缓存但为空：隐藏期间登录后再恢复，仍要补查一次。
    deepseekQuotaEntries = [];
    const emptyCalls = deepseekQuotaCalls;
    assert(refresh(), "Missing DSH quota refresh button before empty query");
    refresh().click();
    await pause(350);
    assert(deepseekQuotaCalls === emptyCalls + 1,
      "Manual DSH refresh did not cache the empty result");
    deepseekPresent = false;
    deepseekGrant = false;
    notify("deepseek");
    await pause(300);
    const restoreCalls = deepseekQuotaCalls;
    deepseekQuotaEntries = [balanceEntry("DSH local")];
    show(false);
    await pause(80);
    deepseekGrant = true;
    show(true);
    await pause(700);
    assert(deepseekQuotaCalls === restoreCalls + 1 &&
      loadAgentVisibility().dsh,
      "Tray resume did not refill the cached empty DeepSeek result once");
    await openDsh();
    assert(card("DSH local")?.querySelector(".p-qbal__num")?.textContent.trim() === "CNY13.75",
      "Refilled DeepSeek result did not render");

    // 其他 provider 的 presence 变化不能重复查询 DeepSeek。
    const stableCalls = deepseekQuotaCalls;
    grokPresent = false;
    notify("grok");
    await pause(180);
    grokPresent = true;
    notify("grok");
    await pause(300);
    assert(deepseekQuotaCalls === stableCalls &&
      card("DSH local"),
      "Unrelated Grok presence change requeried DeepSeek");

    const now = Date.now();
    deepseekQuotaEntries = [
      {
        credentialId: "warn", label: "Warn key", status: "ok", updatedAt: now,
        windows: [], balance: { amount: 13.75, currency: "CNY", apiUnavailable: true },
      },
      {
        credentialId: "normal", label: "Normal key", status: "ok", updatedAt: now,
        windows: [], balance: { amount: 0, currency: "USD" },
      },
    ];
    assert(refresh(), "Missing DSH quota refresh button");
    refresh().click();
    await pause(350);
    const warned = card("Warn key");
    const normal = card("Normal key");
    assert(warned?.textContent.includes(warning) &&
      warned.querySelector(".p-qcard__notice--neutral") &&
      normal?.querySelector(".p-qbal__num")?.textContent.trim() === "USD0.00" &&
      !normal.textContent.includes(warning),
      "DSH DeepSeek warning was missing, leaked, or hid the zero balance");

    deepseekQuotaEntries = [{
      credentialId: "warn", label: "Warn key", status: "ok", updatedAt: Date.now(),
      windows: [], balance: { amount: 13.75, currency: "CNY" },
    }];
    refresh().click();
    await pause(350);
    const recovered = card("Warn key");
    assert(recovered && !recovered.textContent.includes(warning) &&
      !card("Normal key"),
      "DSH DeepSeek warning did not clear after recovery");
  } finally {
    deepseekQuotaEntries = original.entries;
    deepseekQuotaCalls = original.calls;
    deepseekPresent = original.present;
    deepseekGrant = original.grant;
    grokPresent = original.grokPresent;
    if (original.disabled) markAgentManuallyDisabled("dsh");
    else clearAgentManuallyDisabled("dsh");
    saveAgentVisibility(originalVisibility);
    window.dispatchEvent(new Event(AGENT_VISIBILITY_EVENT));
  }
}

async function checkPanelResumeProviders(shell) {
  const {
    loadAgentVisibility, saveAgentVisibility, AGENT_VISIBILITY_EVENT,
    CREDENTIALS_CHANGED_EVENT, markAgentManuallyDisabled,
    clearAgentManuallyDisabled, isAgentManuallyDisabled, OPENCODE_GO_BRAND,
  } = await import("../src/agentVisibility");
  const providers = recoveryProviders;
  const tabLabel = { minimax: "MiniMax Code", opencodego: "OpenCode" };
  const zh = document.documentElement.lang.toLowerCase().startsWith("zh");
  const localEstimate = zh ? "本地估算" : "Local estimate";
  const titleFor = (provider, state) =>
    provider === "opencodego" ? OPENCODE_GO_BRAND : `${tabLabel[provider]} ${state}`;
  const original = {
    visibility: loadAgentVisibility(),
    present: { ...recoveryPresent },
    entries: { ...recoveryQuotaEntries },
    probes: { ...recoveryProbes },
    quotaCalls: { ...recoveryQuotaCalls },
    disabled: Object.fromEntries(
      providers.map((provider) => [provider, isAgentManuallyDisabled(provider)])
    ),
  };
  const notify = (provider) =>
    window.dispatchEvent(new CustomEvent(CREDENTIALS_CHANGED_EVENT, {
      detail: { provider },
    }));
  const setVisible = async (sources) => {
    const enabled = new Set(sources);
    saveAgentVisibility(Object.fromEntries(
      Object.keys(loadAgentVisibility()).map((id) => [id, enabled.has(id)])
    ));
    window.dispatchEvent(new Event(AGENT_VISIBILITY_EVENT));
    await pause(150);
  };
  const findTab = (provider) => [...shell.querySelectorAll(".p-tabs .p-tab")]
    .find((node) => node.textContent.includes(tabLabel[provider]));
  const panelBody = () => shell.querySelector(".panel-body");
  const cards = (label) => [...(panelBody()?.querySelectorAll(".p-qcard") ?? [])]
    .filter((node) => node.querySelector(".p-qcard__titletext")?.textContent === label);
  const card = (label) => cards(label)[0];
  const ring = (node) => node?.querySelector(".p-qcard__ringnum")?.textContent.trim();
  const localSource = (node) =>
    node?.querySelector('[data-quota-source="local"]')?.textContent.trim();
  const clickTab = async (provider) => {
    const tab = findTab(provider);
    assert(tab, "Missing " + provider + " panel tab");
    tab.click();
    await pause(140);
  };
  const refreshQuota = async () => {
    const button = shell.querySelector(
      ".panel-body .p-pagehead__end .toolbar-btn"
    );
    assert(button && !button.disabled, "Missing provider quota refresh button");
    button.click();
    await pause(220);
  };
  // The quota card displays remaining quota. OpenCode's visible readings are
  // asserted as 37% -> 51%; only its synthetic used percent is inverted so the
  // existing MiniMax fixtures below keep their original values.
  const entry = (provider, label, used) => ({
    credentialId: "local", label, status: "ok", updatedAt: Date.now(),
    windows: [{
      key: provider === "minimax" ? "interval" : "hour5",
      title: provider === "minimax" ? "Current" : "5h",
      usedPercent: provider === "opencodego" ? 100 - used : used,
      resetsAt: Date.now() + 3600000,
    }],
  });
  try {
    for (const provider of providers) clearAgentManuallyDisabled(provider);
    await setVisible([]);
    for (const provider of providers) recoveryQuotaEntries[provider] = [];
    const discovered = {
      probes: { ...recoveryProbes },
      quotaCalls: { ...recoveryQuotaCalls },
    };
    show(false);
    await pause(60);
    for (const provider of providers) recoveryPresent[provider] = true;
    show(true);
    await pause(320);
    assert(providers.every((provider) => loadAgentVisibility()[provider] &&
      recoveryProbes[provider] === discovered.probes[provider] + 1 &&
      recoveryQuotaCalls[provider] === discovered.quotaCalls[provider] + 1) &&
      findTab("minimax") && findTab("opencodego"),
      "Tray resume did not discover MiniMax/OpenCode once or refill their quota");

    const settled = { probes: { ...recoveryProbes } };
    window.dispatchEvent(new Event("focus"));
    await pause(100);
    assert(providers.every((provider) =>
      recoveryProbes[provider] === settled.probes[provider]),
      "Tray focus re-probed a discovered provider");

    for (const provider of providers) {
      await clickTab(provider);
      assert(!panelBody()?.querySelector(".p-qcard"),
        "Tray presence-only source fabricated a quota account");
    }
    assert(findTab("opencodego")?.getAttribute("aria-pressed") === "true",
      "Tray did not select OpenCode before the manual-close check");

    for (const provider of providers) markAgentManuallyDisabled(provider);
    await setVisible([]);
    const selectedTab = [...shell.querySelectorAll(".p-tabs .p-tab")]
      .find((node) => node.getAttribute("aria-pressed") === "true");
    assert(!findTab("minimax") && !findTab("opencodego") &&
      !!selectedTab &&
      !selectedTab.textContent.includes("MiniMax Code") &&
      !selectedTab.textContent.includes("OpenCode"),
      "Manually closed tabs stayed visible or kept the selected old panel");
    for (const provider of providers) {
      recoveryPresent[provider] = false;
      notify(provider);
    }
    await pause(160);
    for (const provider of providers) {
      recoveryQuotaEntries[provider] = [
        entry(provider, tabLabel[provider] + " cached", 37),
      ];
    }
    const refilled = {
      probes: { ...recoveryProbes },
      quotaCalls: { ...recoveryQuotaCalls },
    };
    show(false);
    await pause(60);
    for (const provider of providers) recoveryPresent[provider] = true;
    show(true);
    await pause(320);
    assert(providers.every((provider) => !loadAgentVisibility()[provider] &&
      isAgentManuallyDisabled(provider) &&
      recoveryProbes[provider] === refilled.probes[provider] + 1 &&
      recoveryQuotaCalls[provider] === refilled.quotaCalls[provider] + 1) &&
      !findTab("minimax") && !findTab("opencodego"),
      "Tray reopened a manually closed source or did not refill its empty cache");

    for (const provider of providers) clearAgentManuallyDisabled(provider);
    await setVisible(providers);
    await pause(100);
    for (const provider of providers) {
      await clickTab(provider);
      const refreshed = card(titleFor(provider, "cached"));
      if (provider === "opencodego") {
        assert(cards(OPENCODE_GO_BRAND).length === 1 &&
          ring(refreshed) === "37%" &&
          localSource(refreshed) === localEstimate,
        "Tray cached-empty refill did not render OpenCode Go local 37% after reopening");
      } else {
        assert(refreshed,
          "Tray cached-empty refill did not render after reopening");
      }
    }

    for (const provider of providers) {
      recoveryQuotaEntries[provider] = [
        entry(provider, tabLabel[provider] + " new", 51),
      ];
    }
    for (const provider of providers) {
      await clickTab(provider);
      await refreshQuota();
      if (provider === "opencodego") {
        const switched = card(OPENCODE_GO_BRAND);
        assert(switched && cards(OPENCODE_GO_BRAND).length === 1 &&
          ring(switched) === "51%" &&
          localSource(switched) === localEstimate &&
          !switched.textContent.includes("37%"),
        "Tray did not replace OpenCode Go local quota with 51%");
      } else {
        assert(card(titleFor(provider, "new")) &&
          !card(titleFor(provider, "cached")),
          "Tray did not replace MiniMax/OpenCode quota on account switch");
      }
    }
    // Leave the active tab and re-enter both panels while the new entries are
    // live; neither may resurrect the previous card/reading.
    await clickTab("minimax");
    assert(card(titleFor("minimax", "new")) &&
      !card(titleFor("minimax", "cached")),
      "Tray re-entry restored the old MiniMax quota card");
    await clickTab("opencodego");
    const reentered = card(OPENCODE_GO_BRAND);
    assert(reentered && cards(OPENCODE_GO_BRAND).length === 1 &&
      ring(reentered) === "51%" &&
      localSource(reentered) === localEstimate &&
      !reentered.textContent.includes("37%"),
      "Tray re-entry restored the old OpenCode quota card");

    for (const provider of providers) {
      recoveryQuotaEntries[provider] = [];
      recoveryPresent[provider] = false;
      notify(provider);
    }
    await pause(260);
    assert(cards(OPENCODE_GO_BRAND).length === 0,
      "Tray logout left the OpenCode quota account");
    await clickTab("minimax");
    assert(!card(titleFor("minimax", "new")) &&
      !card(titleFor("minimax", "cached")),
      "Tray logout left the MiniMax quota account");
    await clickTab("opencodego");
    assert(cards(OPENCODE_GO_BRAND).length === 0,
      "Tray logout restored the OpenCode quota account");
  } finally {
    for (const provider of providers) {
      recoveryPresent[provider] = original.present[provider];
      recoveryQuotaEntries[provider] = original.entries[provider];
      recoveryProbes[provider] = original.probes[provider];
      recoveryQuotaCalls[provider] = original.quotaCalls[provider];
      if (original.disabled[provider]) markAgentManuallyDisabled(provider);
      else clearAgentManuallyDisabled(provider);
    }
    saveAgentVisibility(original.visibility);
    window.dispatchEvent(new Event(AGENT_VISIBILITY_EVENT));
  }
}

async function checkGrokQuotaPanel(shell) {
  const { loadAgentVisibility, saveAgentVisibility, AGENT_VISIBILITY_EVENT } =
    await import("../src/agentVisibility");
  saveAgentVisibility({ ...loadAgentVisibility(), grok: true });
  window.dispatchEvent(new Event(AGENT_VISIBILITY_EVENT));
  await pause(100);
  const tab = [...shell.querySelectorAll(".p-tabs .p-tab")]
    .find(node => node.textContent.includes("Grok"));
  assert(tab, "Missing Grok panel tab");

  const zh = document.documentElement.lang.toLowerCase().startsWith("zh");
  const copy = zh
    ? {
        weekly: "本周", monthly: "本月", credits: "积分",
        sourceLocal: "本地登录", sourceManual: "手动 Token",
        loginExpired: "登录已过期", loginInvalid: "登录失效",
        queryFailed: "查询失败", pending: "待接入",
        localEmptyTitle: "使用本地登录或手动 Token",
        oldEmptyTitle: "还没有添加凭证",
        addCredential: "添加凭证",
        noAccount: "未检测到 Grok 本地登录",
        quotaReset: /额度周期已重置/,
      }
    : {
        weekly: "Weekly", monthly: "Monthly", credits: "Credits",
        sourceLocal: "Local login", sourceManual: "Manual Token",
        loginExpired: "Login expired", loginInvalid: "Login invalid",
        queryFailed: "Query failed", pending: "Pending",
        localEmptyTitle: "Use local login or a manual Token",
        oldEmptyTitle: "No credentials yet",
        addCredential: "Add credential",
        noAccount: "No Grok local login",
        quotaReset: /Quota period reset/,
      };
  const localLabel = "Grok CLI 账号";
  const manualCredential = (id, label) => ({
    id, label, kind: "token", maskedSecret: `${id}***`,
    region: null, createdAt: 1, updatedAt: 1, lastCheck: null,
  });
  const monthlyAmount = (used, resetsAt) => ({
    key: "monthly", title: "本月额度", used, unit: "$", resetsAt,
  });
  const now = Date.now();
  const futureReset = now + 86_400_000;
  const expiredReset = now - 1_000;
  const boundaryReset = now + 1_000;
  grokManualCredentials = [
    manualCredential("manual", "Grok manual"),
    manualCredential("empty", "Grok empty"),
    manualCredential("error", "Grok error"),
  ];
  grokQuotaEntries = [
    {
      credentialId: "local", label: localLabel, status: "ok", planName: "SuperGrok",
      message: "Local note", updatedAt: now,
      balance: { amount: 12.5, currency: "$", granted: 2.5, toppedUp: 10 },
      windows: [
        { key: "weekly", title: "周额度", usedPercent: 20, resetsAt: futureReset },
        monthlyAmount(3.25, futureReset),
        { key: "credits", title: "积分", usedPercent: 80, resetsAt: expiredReset },
        monthlyAmount(4.5, expiredReset),
        { key: "credits", title: "积分", usedPercent: 35 },
      ],
    },
    {
      credentialId: "manual", label: "Grok manual", status: "ok", planName: "Manual plan",
      message: "Manual note", updatedAt: now,
      balance: { amount: 8.25, currency: "$" },
      windows: [monthlyAmount(30, boundaryReset)],
    },
    {
      credentialId: "empty", label: "Grok empty", status: "ok",
      message: "Empty note", updatedAt: now, windows: [],
    },
    {
      credentialId: "error", label: "Grok error", status: "error",
      message: "Grok request failed", updatedAt: now,
      windows: [
        { key: "credits", title: "积分", usedPercent: 60, resetsAt: expiredReset },
        { key: "weekly", title: "周额度", usedPercent: 25, resetsAt: futureReset },
      ],
    },
  ];
  const quotaSnapshot = JSON.stringify(grokQuotaEntries);
  const credentialsSnapshot = JSON.stringify(grokManualCredentials);
  grokQuotaCalls = 0;
  tab.click();
  await pause(220);

  const content = () => {
    const root = shell.querySelector(".panel-body");
    assert(root, "Missing Grok panel content");
    return root;
  };
  const refreshGrok = async () => {
    const button = shell.querySelector(".panel-body .p-pagehead__end .toolbar-btn");
    assert(button && !button.disabled, "Missing Grok panel refresh button");
    button.click();
    await pause(320);
  };
  const card = label => [...content().querySelectorAll(".p-qcard")].find(
    node => node.querySelector(".p-qcard__titletext")?.textContent === label
  );
  const row = (node, label) => [...node.querySelectorAll(".p-qrow")].find(
    item => item.querySelector(".p-qrow__lab")?.textContent === label
  );
  const rowPct = (node, label) =>
    row(node, label)?.querySelector(".p-qrow__pct")?.textContent.trim();
  const balance = node => node.querySelector(".p-qbal__num")?.textContent.trim();
  assert(tab.getAttribute("aria-pressed") === "true" && grokQuotaCalls === 1,
    "Opening Grok did not load quota once");

  let cli = card(localLabel);
  let manual = card("Grok manual");
  const empty = card("Grok empty");
  const failure = card("Grok error");
  assert(cli && manual && empty && failure, "Missing Grok quota cards");
  assert(rowPct(cli, copy.weekly) === "80%" &&
    row(cli, copy.monthly)?.textContent.includes("3.25 $") &&
    cli.querySelectorAll(".p-qrow").length === 2 &&
    cli.querySelector('[data-quota-source="local"]')?.textContent === copy.sourceLocal &&
    cli.querySelector(".p-qcard__ringnum")?.textContent.trim() === "65%" &&
    cli.querySelector(".p-qcard__leftname")?.textContent.includes(copy.credits) &&
    !cli.textContent.includes("20%") && !cli.textContent.includes("4.5 $"),
  "Valid or undated Grok windows were dropped or expired windows remained");
  assert(cli.textContent.includes("SuperGrok") && cli.textContent.includes("Local note") &&
    balance(cli) === "$12.50" &&
    !cli.querySelector(".p-chip--warn, .p-chip--danger") && !copy.quotaReset.test(cli.textContent),
  "Expired Grok windows damaged card metadata or notice");
  assert(row(manual, copy.monthly)?.textContent.includes("30 $") &&
    !manual.querySelector(".p-qcard__ringnum") && manual.textContent.includes("Manual plan") &&
    manual.textContent.includes("Manual note") &&
    manual.querySelector('[data-quota-source="manual"]')?.textContent === copy.sourceManual &&
    balance(manual) === "$8.25" &&
    !manual.querySelector(".p-chip--warn, .p-chip--danger") && !copy.quotaReset.test(manual.textContent),
  "Manual Grok window or metadata was lost");
  assert(empty.textContent.includes("Empty note") && !copy.quotaReset.test(empty.textContent) &&
    !empty.querySelector(".p-qrow, .p-qcard__ring"),
  "Windowless Grok entry showed a refresh hint");
  assert(failure.querySelector(".p-chip--danger") &&
    failure.querySelector(".p-qcard__notice--danger")?.textContent.includes("Grok request failed") &&
    failure.querySelector(".p-qcard__ringnum")?.textContent.trim() === "75%" &&
    failure.querySelector(".p-qcard__leftname")?.textContent.includes(copy.weekly) &&
    !failure.textContent.includes("40%") && !copy.quotaReset.test(failure.textContent),
  "Grok error status, message or active window changed");

  await pause(2200);
  cli = card(localLabel);
  manual = card("Grok manual");
  assert(grokQuotaCalls === 1 && JSON.stringify(grokQuotaEntries) === quotaSnapshot &&
    JSON.stringify(grokManualCredentials) === credentialsSnapshot,
  "Expiry tick mutated Grok cache or issued a request");
  assert(cli && row(cli, copy.weekly) && row(cli, copy.monthly) &&
    cli.querySelector(".p-qcard__ringnum")?.textContent.trim() === "65%",
  "Clock advance hid a current Grok window");
  const manualNotice = manual?.querySelector(".p-qcard__notice--neutral")?.textContent ?? "";
  assert(manual && !manual.querySelector(".p-qrow, .p-qcard__ring") &&
    !manual.querySelector(".p-chip--warn, .p-chip--danger") &&
    manualNotice.includes("Manual note") && copy.quotaReset.test(manualNotice) &&
    manual.textContent.includes("Manual plan") &&
    balance(manual) === "$8.25",
  "All-expired Grok card lost its neutral refresh hint or metadata");
  const emptyLater = card("Grok empty");
  const errorLater = card("Grok error");
  assert(emptyLater && errorLater && !copy.quotaReset.test(emptyLater.textContent) &&
    !copy.quotaReset.test(errorLater.textContent) &&
    errorLater.querySelector(".p-qcard__ringnum")?.textContent.trim() === "75%" &&
    errorLater.querySelector(".p-qcard__leftname")?.textContent.includes(copy.weekly) &&
    errorLater.querySelector(".p-chip--danger") &&
    !errorLater.textContent.includes("40%"),
  "Expired Grok windows changed another entry");

  [...shell.querySelectorAll(".p-tabs .p-tab")][0].click();
  await pause(80);
  const reopenedTab = [...shell.querySelectorAll(".p-tabs .p-tab")]
    .find(node => node.textContent.includes("Grok"));
  assert(reopenedTab, "Missing Grok tab after reopening");
  reopenedTab.click();
  await pause(180);
  manual = card("Grok manual");
  assert(manual && !manual.querySelector(".p-qrow") && copy.quotaReset.test(manual.textContent) &&
    grokQuotaCalls === 1,
  "Reopening Grok restored expired cached windows or refetched");

  const freshReset = Date.now() + 86_400_000;
  grokQuotaEntries = grokQuotaEntries.map(entry =>
    entry.credentialId === "manual"
      ? { ...entry, windows: [monthlyAmount(12.25, freshReset)] }
      : entry
  );
  const refresh = shell.querySelector(".panel-body .p-pagehead__end .toolbar-btn");
  assert(refresh && !refresh.disabled, "Missing Grok panel refresh button");
  refresh.click();
  await pause(250);
  manual = card("Grok manual");
  assert(grokQuotaCalls === 2 && card(localLabel) &&
    manual && row(manual, copy.monthly)?.textContent.includes("12.25 $") &&
    !copy.quotaReset.test(manual.textContent) && manual.textContent.includes("Manual note") &&
    manual.textContent.includes("Manual plan") &&
    balance(manual) === "$8.25" &&
    !manual.querySelector(".p-chip--warn, .p-chip--danger"),
  "Fresh Grok data did not restore the window or preserve metadata");

  // Local-only account: the credential card must not claim there are no
  // credentials or ask for a Token again; the local quota card and the add
  // entry stay visible.
  const localOnly = grokQuotaEntries.find(entry => entry.credentialId === "local");
  grokManualCredentials = [];
  grokQuotaEntries = [localOnly];
  await refreshGrok();
  let credentialsEmpty = content().querySelector(".p-credempty");
  assert(credentialsEmpty &&
    credentialsEmpty.textContent.includes(copy.localEmptyTitle) &&
    !credentialsEmpty.textContent.includes(copy.oldEmptyTitle) &&
    credentialsEmpty.textContent.includes("grok login") &&
    credentialsEmpty.querySelector(".p-credempty__add")?.textContent === copy.addCredential &&
    card(localLabel)?.querySelector('[data-quota-source="local"]')?.textContent === copy.sourceLocal &&
    !content().querySelector(".p-credrow"),
  "Local-only Grok was shown as having no account");

  // Login invalid: pending is specific to a broken local login for Grok; it
  // must read as an invalid login, not as a not-yet-integrated provider.
  grokQuotaEntries = [{
    credentialId: "local", label: localLabel, status: "pending",
    updatedAt: Date.now(), windows: [],
    message: "Grok 登录态不可用，请在终端重新运行 grok login",
  }];
  await refreshGrok();
  let localCard = card(localLabel);
  assert(localCard && localCard.textContent.includes(copy.loginInvalid) &&
    !localCard.textContent.includes(copy.pending) &&
    localCard.textContent.includes("grok login") &&
    localCard.querySelector('[data-quota-source="local"]') &&
    !copy.quotaReset.test(localCard.textContent),
  "Invalid Grok login was confused with pending integration");

  // Login expired is distinct from a quota period reset.
  grokQuotaEntries = [{
    credentialId: "local", label: localLabel, status: "expired",
    updatedAt: Date.now(), windows: [],
    message: "Token 已过期，请重新运行 grok login",
  }];
  await refreshGrok();
  localCard = card(localLabel);
  assert(localCard && localCard.querySelector(".p-chip--warn")?.textContent === copy.loginExpired &&
    !localCard.textContent.includes(copy.loginInvalid) &&
    !copy.quotaReset.test(localCard.textContent),
  "Expired Grok login was confused with another state");

  // Network/query failure is an error card, not a login failure.
  grokQuotaEntries = [{
    credentialId: "local", label: localLabel, status: "error",
    updatedAt: Date.now(), windows: [],
    message: "Grok 额度网络错误",
  }];
  await refreshGrok();
  localCard = card(localLabel);
  assert(localCard && localCard.querySelector(".p-chip--danger")?.textContent === copy.queryFailed &&
    localCard.textContent.includes("Grok 额度网络错误") &&
    !localCard.textContent.includes(copy.loginExpired) &&
    !localCard.textContent.includes(copy.loginInvalid) &&
    !copy.quotaReset.test(localCard.textContent),
  "Grok network failure was confused with login or quota reset");

  // Switching the CLI login must replace the old local card.
  const switchedLabel = `${localLabel}（new@example.invalid）`;
  grokQuotaEntries = [{
    credentialId: "local", label: switchedLabel, status: "ok",
    updatedAt: Date.now(), windows: [monthlyAmount(1, Date.now() + 86400000)],
  }];
  await refreshGrok();
  assert(card(switchedLabel) && !card(localLabel),
    "Switched Grok login left the old local account on screen");

  // A failed command must drop the unverifiable local account (saved manual
  // credentials would remain); with no manual credentials the panel becomes
  // an error banner, not a stale account card.
  failGrokQuota = true;
  await refreshGrok();
  const failureBanner = content().querySelector(".p-quotaerr");
  assert(!card(switchedLabel) && failureBanner &&
    failureBanner.textContent.includes("Grok quota unavailable"),
  "Failed Grok refresh kept a stale local account");
  failGrokQuota = false;
  grokQuotaEntries = [{
    credentialId: "local", label: switchedLabel, status: "ok",
    updatedAt: Date.now(), windows: [monthlyAmount(1, Date.now() + 86400000)],
  }];
  await refreshGrok();
  assert(card(switchedLabel) && !content().querySelector(".p-quotaerr"),
    "Recovered Grok query did not restore the local card");

  // No local login and no manual Token: explicit onboarding remains.
  grokQuotaEntries = [];
  grokManualCredentials = [];
  await refreshGrok();
  credentialsEmpty = content().querySelector(".p-credempty");
  const noAccountNote = [...content().querySelectorAll(".p-crednote")]
    .find(node => node.textContent.includes(copy.noAccount));
  assert(credentialsEmpty &&
    credentialsEmpty.textContent.includes(copy.localEmptyTitle) &&
    !credentialsEmpty.textContent.includes(copy.oldEmptyTitle) &&
    credentialsEmpty.querySelector(".p-credempty__add") &&
    noAccountNote && !content().querySelectorAll(".p-qcard").length &&
    !content().querySelector(".p-quotaerr"),
  "Grok without any account lost its onboarding");

  // Hiding/showing with still no account re-probes Grok once but must not
  // issue another quota request.
  const absentCalls = grokQuotaCalls;
  const absentProbes = grokPresenceCalls;
  show(false);
  await pause(80);
  show(true);
  await pause(320);
  assert(grokPresenceCalls === absentProbes + 1 && grokQuotaCalls === absentCalls &&
    !content().querySelectorAll(".p-qcard").length,
  "Visibility re-probe queried Grok or lost its empty state");

  // Local login completed while hidden after an earlier empty quota cache.
  // The presence transition must refill that cache exactly once.
  show(false);
  await pause(80);
  grokPresent = true;
  grokQuotaEntries = [{
    credentialId: "local", label: localLabel, status: "ok", updatedAt: Date.now(),
    windows: [{ key: "weekly", title: "周额度", usedPercent: 37, resetsAt: futureReset }],
  }];
  show(true);
  await pause(320);
  const discoveredCalls = grokQuotaCalls;
  assert(discoveredCalls === absentCalls + 1 &&
    card(localLabel)?.querySelector(".p-qcard__ringnum")?.textContent.trim() === "63%" &&
    !content().querySelector(".p-quotaerr"),
  "Hidden Grok login did not refresh the empty cache once");

  // Existing accounts continue through DataCache's normal visibility refresh
  // without being double-queried by the presence re-probe.
  show(false);
  await pause(80);
  grokQuotaEntries = [{
    credentialId: "local", label: localLabel, status: "ok", updatedAt: Date.now(),
    windows: [{ key: "weekly", title: "周额度", usedPercent: 55, resetsAt: futureReset }],
  }];
  show(true);
  await pause(320);
  assert(grokQuotaCalls === discoveredCalls + 1 &&
    card(localLabel)?.querySelector(".p-qcard__ringnum")?.textContent.trim() === "45%",
  "Restoring an existing Grok account duplicated or skipped its quota refresh");
}

async function checkPanelIdleRelease(shell) {
  const { PANEL_IDLE_RELEASE_MS } = await import("../src/usePanelContent");
  const previousUsage = ranges.length;
  const previousCursor = cursorReads;
  show(false);
  await pause(PANEL_IDLE_RELEASE_MS - 1000);
  assert(shell.firstElementChild, "Short hide unmounted the panel");
  // A duplicate hidden event must not postpone the original deadline.
  show(false);
  await pause(1500);
  assert(!shell.firstElementChild && ranges.length === previousUsage && cursorReads === previousCursor,
    "Idle panel retained its UI or kept querying usage");
  // First login with an empty response can settle before the presence probe.
  const changed = () => window.dispatchEvent(new CustomEvent("zbar-credentials-changed", { detail: { provider: "grok" } }));
  grokPresent = false;
  grokQuotaEntries = [];
  changed();
  await pause(250);
  grokPresent = true;
  const checks = updateChecks;
  const quotas = grokQuotaCalls;
  await emit("zbar://remote-update-command", "check");
  changed();
  await pause(250);
  assert(grokQuotaCalls === quotas + 1, "Duplicate first-login quota reads: " + (grokQuotaCalls - quotas));
  assert(updateChecks === checks + 1, "Idle eviction stopped the update bridge");
  show(true);
  await pause(200);
  assert(shell.firstElementChild && ranges.length === previousUsage + 1 && cursorReads === previousCursor + 1,
    "Reopen delayed the current range");
  show(true);
  await pause(850);
  assert(ranges.length === previousUsage + 1 && cursorReads === previousCursor + 1,
    "Duplicate show repeated the current range");
  await pause(3200);
  assert(ranges.length === previousUsage + 4 && cursorReads === previousCursor + 4,
    "Reopen skipped or duplicated preset prefetch");

  // A subsequent external login has no credential event to fetch its quota.
  show(false);
  grokPresent = false;
  changed();
  await pause(250);
  const external = grokQuotaCalls;
  grokPresent = true;
  show(true);
  await pause(320);
  assert(grokQuotaCalls === external + 1, "Previous credential event suppressed external login");
}

async function checkVisibleInterval() {
  const { visibleInterval } = await import("../src/visibleInterval");
  const schedule = window.setInterval;
  const cancel = window.clearInterval;
  const active = new Set();
  window.setInterval = (...args) => {
    const id = schedule(...args);
    active.add(id);
    return id;
  };
  window.clearInterval = id => {
    active.delete(id);
    cancel(id);
  };
  let ticks = 0;
  let resumes = 0;
  const start = () => visibleInterval(() => ticks++, 1000, () => resumes++, {
    delayMs: 50, run: () => ticks++,
  });
  let stop;
  try {
    stop = start();
    assert(!active.size, "Hidden mount scheduled a poll");
    show(true);
    show(true);
    assert(active.size === 1 && resumes === 1, "Duplicate resume");
    stop();
    stop = start();
    show(false);
    assert(!active.size, "Hidden page retained an interval");
    show(true);
    await pause(100);
    assert(!ticks && resumes === 2 && active.size === 1, "Startup timer survived a hide");
    stop();
    show(false);
    show(true);
    assert(!active.size && resumes === 2, "Disposed poll restarted");
  } finally {
    stop?.();
    show(false);
    window.setInterval = schedule;
    window.clearInterval = cancel;
  }
}

async function run() {
  await checkVisibleInterval();
  if (dashboard) await import("../src/dashboard-main");
  else await import("../src/main");
  await pause(2600);
  const shell = document.querySelector(dashboard ? ".db-main" : ".panel-shell");
  assert(shell && !shell.textContent.trim() && !ranges.length, "Hidden window loaded content");
  if (dashboard) assert(dashboardPresenceBatches === 1, "Startup presence must use one batch");
  if (dashboard) assert(sourceProbes === 0, "Hidden dashboard probed remote sources");
  show(true);
  if (dashboard) {
    // The bundled fixture has no chunk transport delay. A completed import
    // should render without the extra suspense reveal delay.
    await pause(150);
    assert(shell.querySelector(".db-set-page") && !ranges.length, "Cold navigation delayed or loaded overview");
    assert(sourceProbes === 1, "First show should probe remote sources once");
    await emit("zbar://dashboard-navigate", "about");
    await pause(150);
    assert(shell.querySelector(".db-about-page"), "First page switch delayed");
    await emit("zbar://dashboard-navigate", "settings");
    await pause(150);
    assert(shell.querySelector(".db-set-page") && !ranges.length, "Returning to a loaded page failed");
    await emit("zbar://dashboard-navigate", "overview");
    await pause(2000);
    assert(ranges.length === 1, "Expected one overview request");
    const sources = shell.querySelector(".db-usage-sources");
    assert(sources && sources.childElementCount === 1, "Folded source details retained their content");
    sources.open = true;
    await pause(100);
    assert(sources.querySelector("dl"), "Source details missing on demand");
    sources.open = false;
    await pause(100);
    assert(sources.childElementCount === 1, "Closing source details did not release content");
    assert(historyModes.length === 1 && historyModes[0], "Overview requested full quota history");
    await checkCursorRefresh(shell);
    await checkCliRefresh(shell);
    await checkGeminiReports(shell, "overview");
    await checkGeminiReports(shell, "compare");
    await checkCursorWeeklyHelpers();
    await checkCursorWeeklyDashboard(shell);
    await checkDeviceLogin(shell);
    await checkDashboardGrokDiscovery(shell);
    await checkDashboardDeepSeekBalance(shell);
    await checkDashboardDeepSeekDiscovery(shell);
    await checkDashboardResumeProviders(shell);
  } else {
    await pause(1100);
    assert(shell.querySelector(".p-tabs") && ranges.length === 1, "Unexpected first request count");
    show(false);
    await pause(5000);
    assert(ranges.length === 1, "Hidden panel continued prefetching");
    show(true);
    await pause(5500);
    assert(ranges.length === 5 && new Set(ranges.slice(1)).size === 4, "Missing or repeated preset");
    assert(historyModes.length && historyModes.every(mode => !mode), "Panel requires complete samples");
    await checkQuotaAnchors();
    await checkCursorBudgets(shell);
    await checkCursorWeeklyPanel(shell);
    await checkGrokQuotaPanel(shell);
    await checkDshQuotaPanel(shell);
    await checkPanelResumeProviders(shell);
  }
  await checkCopilotLogin(shell);
  if (!dashboard) await checkPanelIdleRelease(shell);
}
const report = document.querySelector("#report");
run().then(
  () => { report.textContent = JSON.stringify({ ok: true, surface: TEST_SURFACE, requests: ranges.length }); },
  e => { report.textContent = JSON.stringify({ ok: false, surface: TEST_SURFACE, error: String(e), ranges }); },
);
