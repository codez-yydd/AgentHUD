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
const cursorQueries = [];
const cliQueries = [];
const cliPeriods = {};
let forecastReads = 0;
let suspended = false;
let cursorPeriod = null;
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
const copilotPlanByPeriod = { first: "enterprise", other: "proPlus", new: "max" };
const openedUrls = [];
let delayCopilotRead = false;
let error;
const cursorPanelSnapshot = {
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
  if (dashboard && cmd === "list_provider_credentials") {
    return args.provider === "kimi" && signedIn
      ? [{ id: "fixture", kind: "token", label: "Kimi test account", maskedSecret: "••••" }]
      : [];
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
    return cursorPeriod ? [{
      source: "cursor", ts: Date.now() - 10, login_period: cursorPeriod, plan_type: "pro",
      windows: [{ key: "cursor_total", used_pct: 25, reset_at: Date.now() + 86400000 }],
    }, ...cli] : cli;
  }
  if (cmd === "get_agent_quota_periods") return { cursor: cursorPeriod, kimi: null, gemini: geminiRow?.login_period ?? null, ...cliPeriods, codex_forecast_suspended: suspended };
  if (["refresh_cursor_quota", "get_cursor_usage", "get_cursor_usage_events"].includes(cmd)) {
    cursorQueries.push(cmd);
    if (cmd === "refresh_cursor_quota") {
      cursorPeriod = "current";
      return true;
    }
  }
  if (!dashboard && cmd === "get_cursor_usage") return cursorPanelSnapshot;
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

async function run() {
  if (dashboard) await import("../src/dashboard-main");
  else await import("../src/main");
  await pause(2600);
  const shell = document.querySelector(dashboard ? ".db-main" : ".panel-shell");
  assert(shell && !shell.textContent.trim() && !ranges.length, "Hidden window loaded content");
  show(true);
  await pause(1100);
  if (dashboard) {
    assert(shell.textContent.length > 20 && !ranges.length, "Direct navigation loaded overview");
    await emit("zbar://dashboard-navigate", "overview");
    await pause(2000);
    assert(ranges.length === 1, "Expected one overview request");
    assert(historyModes.length === 1 && historyModes[0], "Overview requested full quota history");
    await checkCursorRefresh(shell);
    await checkCliRefresh(shell);
    await checkGeminiReports(shell, "overview");
    await checkGeminiReports(shell, "compare");
    await checkDeviceLogin(shell);
  } else {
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
  }
  await checkCopilotLogin(shell);
}
const report = document.querySelector("#report");
run().then(
  () => { report.textContent = JSON.stringify({ ok: true, surface: TEST_SURFACE, requests: ranges.length }); },
  e => { report.textContent = JSON.stringify({ ok: false, surface: TEST_SURFACE, error: String(e), ranges }); },
);
