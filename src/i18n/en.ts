/**
 * 英文词典：typeof zh 约束保证与中文键集完全一致（缺键/多键编译报错）。
 * 译文追求自然简洁，窄面板处用短词（如 Custom 而非 Customize）；
 * 品牌名（AgentHUD、Claude、Codex、Gemini、Cursor 等）不翻译。
 */
import { common } from "./dicts/common";
import { layout } from "./dicts/layout";
import { stats, speed } from "./dicts/stats";
import { summary } from "./dicts/summary";
import { pricing } from "./dicts/pricing";
import { sync } from "./dicts/sync";
import { compare } from "./dicts/compare";
import { report } from "./dicts/report";
import { settings } from "./dicts/settings";
import { theme } from "./dicts/theme";
import { projects } from "./dicts/projects";
import { share } from "./dicts/share";
import { credentials } from "./dicts/credentials";
import { dashboard } from "./dicts/dashboard";
import { customizeEn } from "./dicts/customize";
import { fontEn } from "./dicts/font";
import { exportImageEn } from "./dicts/exportImage";
import { agentAssetsEn } from "./dicts/agentAssets";
import { sessionsEn } from "./dicts/sessions";
import { speedHudEn } from "./dicts/speedHud";
import { zh } from "./zh";

export const en: typeof zh = {
  ...customizeEn,
  ...fontEn,
  ...exportImageEn,
  ...agentAssetsEn,
  ...sessionsEn,
  ...speedHudEn,
  ...({
    // 基础状态
    "common.loading": "Loading…",
    "common.loadingUsage": "Loading {name} usage…",
    "common.retryingUsage": "Retrying remote usage for {name}…",
    "common.failedUsage": "Could not load remote usage for {name}. Totals may be low. Refresh before reconciling.",
    "common.retryFailedUsage": "Retry failed sources",
    "common.retryIncompleteUsage": "Recheck usage",
    "common.usagePendingIncomplete": "Pending local usage for {names} could not be fully verified. Confirmed cloud usage is included.",
    "common.usageExportIncomplete": "Cross-device usage is incomplete for {names}. Totals may be low.",
    "common.retryUsageSource": "Retry {name}",
    "common.retry": "Retry",
    "common.retryInProgress": "Retrying…",
    "common.retryProgress": "Retries {done}/{total}",
    "common.retryFinished": "Retries complete ({total})",
    "common.retryRecovered": "Recovered · {names}",
    "common.retryIncomplete": "Incomplete data · {names}",
    "common.retryStillFailed": "Still failing · {names}",
    "common.dismissRetry": "Dismiss retry results",
    "common.retryReadyUsage": "Retry available sources ({n})",
    "common.usageSeconds": "{s}s remaining",
    "common.usageMinutes": "{m}m {s}s remaining",
    "common.usageHours": "{h}h {m}m remaining",
    "common.usageRetryAt": "Retry around {time}",
    "common.usageAuth": "Remote access denied for {name}. Check sync credentials and device permissions.",
    "common.usageLimited": "Rate limit reached for {name}. Try again later.",
    "common.usageTimeout": "Remote query timed out for {name}. Check your connection and retry.",
    "common.usageNetwork": "Could not reach the sync service for {name}. Check your connection and server address.",
    "common.usageService": "Sync service unavailable for {name}. Try again later.",
    "common.switchLanguage": "Switch language",
    "common.refresh": "Refresh",
    "common.cancel": "Cancel",
    "common.confirm": "Confirm",
    "common.delete": "Delete",
    "common.show": "Show",
    "common.hide": "Hide",

    // 保存动作
    "common.save": "Save",
    "common.saving": "Saving…",
    "common.saved": "Saved ✓",
    "common.deleting": "Deleting…",

    // 额度 / 指标通用
    "common.refreshIn": "Refreshes in {time}",
    // 剩余额度百分比：紧跟数值都有窗口标签（5h/Week/MCP），英文不再带
    // "left" 后缀——260px 窄窗固定列宽下 "88% left" 会溢出（zh「剩 88%」不变）
    "common.remaining": "{pct}%",
    "common.cacheHit": "Cache hit {pct}",
    "common.hour5": "5h",
    "common.weekly": "Week",
    "common.resetAt": "Resets at {time}",

    // 用量页通用指标
    "common.totalCost": "Total cost",
    "common.totalTokens": "Total tokens",
    "common.cost": "Cost",
    "common.requests": "Requests",
    "common.requestCount": "Requests",
    "common.output": "Output",
    "common.cacheRate": "Cache rate",
    "common.tokenComposition": "Token breakdown",
    "common.input": "Input",
    "common.cache": "Cache",
    "common.reasoning": "Reasoning",
    "common.modelUsage": "Models",
    "common.noPrice": "No price set",

    // Speed / current model
    "common.avgSpeed": "Avg speed",
    "common.avgSpeedLocal": "Local avg speed",
    "common.avgSpeedLocalShort": "Local avg",
    "common.fastestRequest": "Fastest request",
    "common.ttft": "First token",
    "common.currentModel": "Current model",
    "common.justNow": "just now",
    "common.minutesAgo": "{n}m ago",
    "common.hoursAgo": "{n}h ago",
    "common.daysAgo": "{n}d ago",

    // 趋势图
    "common.usageTrend": "Usage trend",
    "common.trendFlat": "Flat",
    "common.trendNew": "New",
    "common.trendVsHour": "Last hour vs previous",
    "common.trendVsDay": "Last day vs previous",

    // 设备下拉选项
    "common.deviceOption": "{name} ({id})",

    // 时间范围预设
    "range.today": "Today",
    "range.24h": "24h",
    "range.7d": "7d",
    "range.30d": "30d",
    "range.custom": "Custom",

    // 日期选择器星期表头
    "date.weekdays": "Su Mo Tu We Th Fr Sa",

    // 日期选择器上/下月图标按钮（无文字，读屏用）
    "date.prevMonth": "Previous month",
    "date.nextMonth": "Next month",
  } satisfies typeof common),

  ...({
    "layout.back": "← Back",
    "layout.themeLight": "Switch to light",
    "layout.themeDark": "Switch to dark",
    // 语言切换按钮的目标语言字形（en 界面下点击切回中文）
    "layout.langGlyph": "中",
  } satisfies typeof layout),

  ...({
    // 统计面板顶栏
    "stats.tab.summary": "Summary",
    "stats.tab.speed": "Speed",
    "stats.reports": "Reports",
    "stats.syncOn": "Device sync",
    "stats.syncOff": "Set up device sync",
    "stats.settings": "Settings",
    "stats.pin": "Always on top",
    "stats.unpin": "Disable always on top",
    "stats.github": "GitHub repository",
    "stats.more": "More",
    // Footer update pill and the redesigned "More" menu: version line in the
    // menu header (updateReadyShort in accent color when an update is ready,
    // v falls back to "—") and the dark-appearance toggle row
    "stats.newVersionShort": "New version {v}",
    "stats.updateReadyShort": "Update available: {v}",
    "stats.appVersion": "Version {v}",
    "stats.menuDark": "Dark appearance",
    "stats.footLocal": "Local only",
    "stats.footSynced": "Synced · {count} devices",
    "stats.footSyncedShort": "Synced",
    "stats.hudBar": "Dynamic island",
    "stats.hudBarOn": "Dynamic island is on (click to hide)",
    "stats.hudBarOff": "Dynamic island is off (click to show)",
    "stats.priceSettings": "Pricing",
    // Title/aria for the "Pricing" footer button: pricing now lives in the main window
    "stats.priceSettingsHint": "Pricing (opens in main window)",
    "stats.sourcesAria": "Data sources",

    // 设备筛选
    "stats.deviceFilter": "Filter devices",
    "stats.deviceAll": "All",
    "stats.deviceLocal": "Local",
    "stats.deviceLocalName": "Local ({name})",

    // Coding Plan 额度面板
    "quota.title": "Coding Plan quota",
    "quota.configHint": "Sign in to a Coding Plan in the ZCode client; quota is read automatically",
    "quota.refresh": "Refresh quota",
    "quota.todayDelta": "+{pct}% today",
    // Account entry title when no multi-account snapshot exists (live quota
    // only, overall failure or loading placeholder) in the unified quota section
    "quota.currentAccount": "Current account",
    "quota.quotaFail": "Quota query failed",
    "quota.weekShort": "Wk",
    "quota.hour5Short": "5h",
    // 悬浮面板改版：来源详情页额度卡（QuotaCard）与「其他账号」单行卡
    "quota.windowRemaining": "{name} left",
    "quota.extraUsedOf": "{used} of {limit} used",
    "quota.extraLimitOnly": "Limit {limit}",
    "stats.claudeMonthlySpend": "Monthly budget",
    "stats.codexSample": "As of {time}",
    "stats.codexLocalSample": "Local log {time}",
    "stats.codexLocalOnly": "Local log",
    "stats.codexFallback": "Live lookup failed · Local log {time}",
    "stats.codexFallbackUnknown": "Live lookup failed. Showing a local log with no timestamp.",
    "stats.subscriptionNoLogs": "No {name} logs on this device yet",
    "stats.kimiMonthlyExhausted": "The monthly allowance is exhausted. Usage may be blocked even if shorter windows show quota remaining.",
    "stats.subscriptionNoLogsHint": "Subscription limits are available separately. Refresh after your first {name} session to see local usage.",
    "quota.extraUsedOnly": "{used} used",
    "quota.expand": "Show",
    "quota.collapse": "Hide",

    // Agent 用量面板
    "stats.rateLimits": "Quotas",
    "stats.noDataFor": "No {name} data",
    "stats.codexNotFound": "No Codex detected",
    "stats.codexNotFoundHint":
      "Install and run OpenAI Codex CLI to create local sessions\n(~/.codex/sessions), then check back",
    "stats.claudeNotFound": "No Claude Code detected",
    "stats.claudeNotFoundHint":
      "Install and run Claude Code to create local sessions\n(~/.claude/projects), then check back",
    "stats.geminiQuota": "Gemini account quotas",
    "stats.geminiEmpty": "No local Gemini CLI usage found",
    "stats.geminiHint": "Run a task in Gemini CLI with session recording enabled.",
    "stats.copilotQuota.title": "Copilot quota",
    "stats.copilotQuota.query": "Check quota",
    "stats.copilotQuota.refresh": "Refresh quota",
    "stats.copilotQuota.loading": "Checking…",
    "stats.copilotQuota.intro": "Check the account signed in to Copilot CLI on this device. No session history is needed.",
    "stats.copilotQuota.free": "Free",
    "stats.copilotQuota.individual": "Individual",
    "stats.copilotQuota.pro": "Pro",
    "stats.copilotQuota.proPlus": "Pro+",
    "stats.copilotQuota.max": "Max",
    "stats.copilotQuota.student": "Student",
    "stats.copilotQuota.business": "Business",
    "stats.copilotQuota.enterprise": "Enterprise",
    "stats.copilotQuota.usageBased": "Usage-based billing. Request limits do not show your AI credit balance.",
    "stats.copilotQuota.credits": "AI credits this cycle",
    "stats.copilotQuota.creditSource": "Credit usage comes from the CLI account snapshot and may lag.",
    "stats.copilotQuota.openUsage": "View usage on GitHub.com",
    "stats.copilotQuota.browserAccount": "Check that your browser and Copilot CLI use the same account.",
    "stats.copilotQuota.noRequestCap": "No individual request cap",
    "stats.copilotQuota.seat": "These limits apply to your seat. Ask your admin about shared budgets.",
    "stats.copilotQuota.scope": "Check separately. Results stay on this page and are excluded from totals and history.",
    "stats.copilotQuota.left": "{pct}% left",
    "stats.copilotQuota.account": "Local CLI account",
    "stats.copilotQuota.sample": "Checked {time}",
    "stats.copilotQuota.note": "Refresh quota after switching accounts.",
    "stats.copilotQuota.verifying": "Checking the local Copilot account…",
    "stats.copilotQuota.recheck": "We couldn’t confirm the same Copilot account is active. The previous quota is hidden. Check quota again.",
    "stats.copilotQuota.premium_interactions": "Premium requests",
    "stats.copilotQuota.chat": "Chat",
    "stats.copilotQuota.completions": "Completions",
    "stats.copilotQuota.unlimited": "Unlimited",
    "stats.copilotQuota.used": "Used {n}",
    "stats.copilotQuota.overage": "Overage {n}",
    "stats.copilotQuota.canContinue": "Usage can continue",
    "stats.copilotQuota.paused": "Usage paused",
    "stats.copilotQuota.overageOn": "Overage allowed",
    "stats.copilotQuota.overageOff": "Overage disabled",
    "stats.copilotQuota.reset": "Resets {time}",
    "stats.copilotQuota.notInstalled": "Install Copilot CLI and restart AgentHUD, or set COPILOT_CLI_PATH to its absolute executable path.",
    "stats.copilotQuota.startFailed": "Could not start Copilot CLI. Check its path and permissions.",
    "stats.copilotQuota.signIn": "Run copilot login in a terminal, then check quota again.",
    "stats.copilotQuota.unsupported": "Update Copilot CLI to a version that supports quota checks.",
    "stats.copilotQuota.changed": "The account changed during the check. Try again.",
    "stats.copilotQuota.timeout": "The check timed out. Check your connection and try again.",
    "stats.copilotQuota.busy": "A check is already in progress. Try again shortly.",
    "stats.copilotQuota.unavailable": "Quota is unavailable for this account. Try again later.",
    "stats.copilotEmpty": "No Copilot CLI usage found",
    "stats.copilotHint": "Run a task in GitHub Copilot CLI. Older versions may only record totals when you exit.",
    "stats.dshNotFound": "No DSH session data found",
    "stats.dshNotFoundHint":
      "Make sure DeepSeek Harness is installed and has been used; data is read from the ~/.dsh session directory.",
    // OpenCode panel: local usage (opencode.db import) + Go plan quota block
    "stats.opencodeQuota": "Go plan quota",
    "stats.opencodeNotFound": "No OpenCode session data found",
    "stats.opencodeNotFoundHint":
      "Make sure OpenCode is installed and has been used; data is read from the local database\n(~/.local/share/opencode/opencode.db).",
    // MiniMax Code panel: local usage (~/.minimax) + plan quota block
    "stats.minimaxQuota": "Plan quota",
    "stats.minimaxcodeNotFound": "No MiniMax Code session data found",
    "stats.minimaxcodeNotFoundHint":
      "Make sure MiniMax Code is installed and has been used; data is read from the local database\n(~/.minimax).",
    // Claude subscription quota incremental windows (rendered only when the API returns them)
    "stats.claudeOpusWeekly": "Opus weekly",
    "stats.claudeSonnetWeekly": "Sonnet weekly",
    "stats.claudeExtraUsage": "Extra usage",
    "stats.claudeOtherAccounts": "Other accounts",
    "stats.cursorOtherAccounts": "Other accounts",
    "stats.kimiOtherAccounts": "Other accounts",
    // Manual API key section at the bottom of the OpenCode / MiniMax Code panels
    "stats.opencodeOtherAccounts": "Other accounts",
    "stats.minimaxOtherAccounts": "Other accounts",
    // DeepSeek Harness bottom section: manual DeepSeek platform API key → balance
    "stats.dshPlatformBalance": "DeepSeek platform balance",
    // Bottom credential section title, distinct from the top platform-balance block
    "stats.dshOtherAccounts": "Other accounts",
    // Z.ai tab bottom: manual API key section; manual credential quota cards
    // render only here (renderQuotaCards), matching the kimi/dsh convention
    "stats.zaiOtherAccounts": "Other accounts",
    "stats.kimiNotFound": "No Kimi Code detected",
    "stats.kimiNotFoundHint":
      "Install and run Kimi Code CLI to create local sessions\n(~/.kimi-code/sessions), then check back",
    "stats.boosterBalance": "Booster balance",
    "stats.boosterMonthlyUsed": "Monthly used ¥{amount}",
    "stats.codex30d": "30 days",
    "stats.kimiMonthlyQuota": "Monthly quota",

    // Cursor 面板
    "cursor.notLoggedIn": "Cursor not signed in",
    "cursor.loginHint":
      "Sign in to the Cursor app; local usage is read automatically",
    "cursor.unknown": "Unknown",
    "cursor.planTotal": "Plan total",
    "cursor.planQuota": "Plan quotas",
    "cursor.sharedWeekly": "Shared weekly",
    "cursor.sharedWeeklyWithGrok": "with Grok",
    "cursor.sharedWeeklyRemaining": "Shared weekly left",
    "cursor.sharedWeeklyNote": "This weekly allowance is shared with Grok.",
    "cursor.sharedWeeklyUnavailable":
      "The weekly quota shared with Grok has expired or is unavailable. Refresh to check again.",
    // Primary-row labels in the plan quota card head (spacing between the
    // English window name and the remaining marker)
    "cursor.autoRemaining": "Auto left",
    "cursor.apiRemaining": "API left",
    "cursor.noQuotaData": "No quota data",
    "cursor.onDemand": "On-demand",
    "cursor.budgets": "Spending budgets and shared pools",
    "cursor.personalBudget": "Personal spending cap",
    "cursor.teamPool": "Shared team pool",
    "cursor.teamPoolNote":
      "The shared team pool is used across your team and shown separately from your personal cap.",
    "cursor.budgetUsed": "Used {amount}",
    "cursor.budgetLimit": "Limit {amount}",
    "cursor.budgetRemaining": "Remaining {amount}",
    "cursor.planDisabled": "Personal plan quota is disabled",
    "cursor.cycle": "Cycle {date}",
    "cursor.resetDate": "Resets {date}",
    "cursor.tokenSpend": "Token spend",
    "cursor.selectedRange": "Selected range",
    "cursor.byModel": "By model",
    "cursor.eventsFailed": "Failed to load token usage: {msg}",
    "cursor.eventsIncomplete": "Cursor usage is incomplete. Totals include only the records received.",
    "cursor.noEvents": "No token usage in the selected range",
  } satisfies typeof stats),

  ...({
    // 模型速度统计面板
    "speed.subtitle": "Compare average streaming output speed across models",
    // Data scope toggle (local / all devices, scope parameter)
    "speed.scopeLocal": "Local",
    "speed.scopeAll": "All",
    "speed.scopeLabel": "Data scope",
    "speed.scopeAllTitle":
      "All devices: preserves the originating device's speed basis; legacy records use request-average speed",
    // Weak hint when the remote fetch fails in all-devices scope (local data still shown)
    "speed.remoteUnavailable": "Remote data unavailable, showing local only",
    "speed.fastest": "Fastest average speed",
    "speed.fastestHint": "in selected range",
    "speed.autoRefresh": "Auto-refreshes every 30s",
    // Weak hint when the silent 30s auto-refresh fails (restored on next success)
    "speed.autoRefreshFailed": "Auto-refresh failed",
    "speed.overviewModels": "Models",
    "speed.overviewRequests": "Requests",
    "speed.overviewMean": "Average speed",
    // Mean-cell title: in all-devices scope the per-group P50 may mix exact
    // (generation) and approximate (request_average) scopes; simple mean gets
    // an explanation only, no ≈ prefix
    "speed.overviewMeanHint":
      "Simple mean of group P50s: stream groups take precedence; otherwise request-average groups. Not overall throughput.",
    "speed.overviewSuccess": "Success",
    "speed.ranking": "Model ranking",
    "speed.modelCount": "{n} models",
    "speed.speedSamples": "{n} speed samples",
    "speed.samplesNone": "No speed samples",
    // Approximate-speed quality hint (title on values when speedQuality is
    // request_average: imported stores lack event timestamps)
    "speed.approxHint":
      "Request-average speed: output tokens divided by total request duration, including TTFT. Used only when no stream samples are available.",
    "speed.streamHint":
      "Client-observed stream speed: output tokens divided by the first nonempty output-to-completion span. Includes text, reasoning and tool arguments; chunking and provider buffering affect this value. Not server decode speed.",
    "speed.sourceUnknown": "Unknown source",
    "speed.relativeSpeed": "{pct}% of fastest model",
    "speed.relativeLabel": "Relative to fastest model",
    "speed.averagePeak": "Average {avg} · peak {max}",
    "speed.averageSlower": "Average {avg} · slower {slow}",
    "speed.requestSummary": "{n} · {pct} success",
    "speed.p10": "Slow",
    "speed.p50": "Average",
    "speed.p90": "Fast",
    "speed.ttft": "TTFT",
    "speed.latency": "Latency",
    "speed.inputShort": "Input",
    "speed.outputShort": "Output",
    "speed.latencyShort": "Latency",
    "speed.samplesShort": "Requests",
    "speed.waitingData": "Waiting for local request data",
    "speed.live": "Live",
    "speed.loadFailed": "Could not load speed data",
    "speed.retry": "Retry",
    "speed.empty": "No model requests in the selected range",
    "speed.emptyHint": "Stats appear automatically after you chat in ZCode, Codex, Claude, etc.",
    "speed.fail": "Failed to load model speed stats: {msg}",
    // 数据截至标识（每次查询成功后更新，Ns 随时间自走）；短句用于行内
    "speed.updatedAt": "As of {time} · {ago}s ago",
    "speed.updatedShort": "{time} · {ago}s ago",
    // Amber dot next to models whose success rate is below 95%
    "speed.lowSuccessTip": "Success rate below 95%",
    "speed.updatedHint": "Last successful query; auto-refreshes every 30s",
    "speed.refresh": "Refresh now",
  } satisfies typeof speed),

  ...({
    "summary.totalCost": "Total cost",
    "summary.sources": "{count} sources",
    "summary.sourcesShort": "sources",
    "summary.resetDate": "Resets {date}",
    "summary.noToken": "Coding Plan not signed in",
    // Softened empty state when manual API keys exist on the Z.ai tab (same
    // trigger as the Z.ai quota section's sign-in hint); the summary card has
    // no "below" reference, so state the quota source directly
    "summary.noTokenManual":
      "Coding Plan not signed in; quota comes from manually added API keys",
    "summary.quotaFailed": "Quota unavailable",
    "summary.noData": "No data",
    "summary.loadFailed": "Failed to load",
    "summary.notLoggedIn": "Not signed in",
    "summary.noQuotaData": "No quota data",
    // OpenCode Go quota provenance: the official API returns authoritative
    // values; the local DB is an estimate from fixed constants. The badge must
    // keep them apart so estimated numbers are never mistaken for official ones.
    "summary.opencodeOfficial": "Official",
    "summary.opencodeEstimated": "Local estimate",
    "summary.opencodeLocalRisk":
      "Estimates from OpenCode Go sessions on this device may include usage from other accounts.",
    "summary.minimaxWeeklyUnlimited": "Unlimited weekly quota",
    // DSH has no subscription cap, so its summary quota row shows today's usage
    "summary.dshTodayUsage": "Today {tokens} tokens · {cost}",
    // Fallback when there is no usage today but a local platform balance exists;
    // granted is an optional tail (e.g. " · ¥X granted", or an empty string)
    "summary.dshBalanceSummary": "Balance {balance} · Spent {cost}{granted}",
  } satisfies typeof summary),

  ...({
    "pricing.loading": "Loading pricing…",
    "pricing.title": "Pricing",
    "pricing.cny": "¥ CNY",
    "pricing.usd": "$ USD",
    "pricing.unitHint": "Unit: $/M tokens. CNY converted at {rate}.",
    "pricing.checkUpdates": "Check updates",
    "pricing.syncModelsdev": "Sync from models.dev",
    "pricing.syncing": "Syncing…",
    "pricing.syncFailHint": "configure a network proxy in Settings and retry",
    "pricing.missingCount": "{count} models unpriced",
    "pricing.upToDate": "Up to date ✓",

    "pricing.diffTitle": "Price updates · built-in reference",
    "pricing.diffTitleModelsdev": "Price updates · models.dev",
    "pricing.diffHint":
      "Compared offline against the built-in reference. Items marked ≈ inherit a base model's price by variant name — verify before applying.",
    "pricing.diffHintModelsdev":
      "Official vendor prices fetched online (whitelisted vendors only, no resellers). Items marked ≈ still inherit a base model's price by variant name — verify before applying.",
    "pricing.modelsdevFetchedAt": "Data as of {time}",
    "pricing.modelsdevFromCache": "cache (offline)",
    "pricing.missingWarn":
      "{count} models in use have no price (their cost counts as 0):",
    "pricing.addPriceBelow": "Add prices manually in the list below",
    "pricing.badgeNew": "New",
    "pricing.badgeChanged": "Changed",
    "pricing.refFrom":
      "Reference price from base model {model} (same family); verify before applying",
    "pricing.old": "Old",
    "pricing.unpriced": "unpriced",
    "pricing.noDiff": "No differences — prices are up to date",
    "pricing.collapse": "Collapse",
    "pricing.applying": "Applying…",
    "pricing.applySelected": "Apply selected",
    "pricing.applySelectedCount": "Apply selected ({count})",
    "pricing.noModels": "No models yet. Make sure Z.ai has usage records.",

    "pricing.removeModel": "Remove from list",
    "pricing.removeConfirmDesc":
      "Removes the model from the list and records it as hidden — restore it anytime under \"Hidden models\" below.",
    "pricing.hiddenCount": "{count} model(s) hidden",
    "pricing.restore": "Restore",
  } satisfies typeof pricing),

  ...({
    "sync.loading": "Loading sync settings…",
    "sync.title": "Device Sync",

    "sync.never": "Never",
    "sync.justNow": "Just now",
    "sync.minAgo": "{n} min ago",
    "sync.hourAgo": "{n} h ago",
    "sync.dayAgo": "{n} d ago",

    "sync.connectTitle": "Connect to sync server",
    "sync.connectHint":
      "Deploy the zbar-sync server with Docker first, then copy the Master Token from its logs.",
    "sync.serverUrl": "Server URL",
    "sync.masterLabel": "Credential (Master Token)",
    "sync.masterPh": "MASTER_TOKEN from docker logs",
    "sync.deviceName": "Device name",
    "sync.namePh": "e.g. work / home",
    "sync.httpWarn":
      "⚠️ HTTP is unencrypted. Keep it on a LAN or add an HTTPS reverse proxy.",
    "sync.connecting": "Connecting…",
    "sync.connect": "Connect & register",
    "sync.needMaster": "Enter the Master Token first (from server logs)",
    "sync.needMasterAuto": "Auto-cleanup requires the Master Token",

    "sync.server": "Server",
    "sync.lastSync": "Last sync",
    "sync.pending": "Pending",
    "sync.recordsCount": "{count} records",
    "sync.uploadCursor": "Last upload",
    "sync.mode": "Sync mode",
    "sync.manual": "Manual",
    "sync.auto": "Auto",
    "sync.interval": "Interval (s)",
    "sync.syncing": "Syncing…",
    "sync.syncNow": "Sync now",
    "sync.saveMode": "Save mode",
    "sync.disconnect": "Disconnect",

    "sync.uploaded": "Uploaded {count} records",
    "sync.deletedBoth": "Deleted {records} records and {devices} devices",
    "sync.deleted": "Deleted {count} records",
    "sync.merged": "Merged {count} records into \"{name}\"",
    "sync.targetDevice": "target device",
    "sync.renamed": "Renamed to \"{name}\"",
    "sync.deviceMissing": "Device not found or already deleted",

    "sync.dataMgmt": "Data management",
    "sync.totalRecords": "{count} in total",
    "sync.masterForCleanup": "Master Token (for cleanup)",
    "sync.pasteMasterPh": "Paste Master Token",
    "sync.autoCleanup": "Auto cleanup",
    "sync.on": "On",
    "sync.off": "Off",
    "sync.keepDays": "Retention days",
    "sync.localBadge": "Local",
    "sync.rename": "Rename",
    "sync.merge": "Merge",
    "sync.mergeInto": "Merge into another device",
    "sync.deleteDeviceData": "Delete this device's data",
    "sync.cleanByTime": "Clean by time",
    "sync.clearAll": "Clear all",
    "sync.reset": "Reset",

    "sync.mergeTitle": "Merge devices",
    "sync.mergeDesc": "Merge {count} records from \"{name} ({id})\" into:",
    "sync.mergeLocalWarn":
      "After merging into this device, the merged history may not appear in this device's \"All devices\" view. Prefer merging into the instance that device currently uses.",
    "sync.mergeWarn":
      "Records move to the target device and the source device is deleted — this cannot be undone. If the source device still syncs on another machine, disconnect and re-register there.",
    "sync.mergeConfirm": "Merge",

    "sync.renameTitle": "Rename device",
    "sync.renameDesc": "Rename \"{name} ({id})\".",

    "sync.confirmTitleDevice": "Delete device data",
    "sync.confirmTitleReset": "Reset server",
    "sync.confirmDescDevice": "All of this device's records will be deleted. This cannot be undone.",
    "sync.confirmDescBefore":
      "Deletes all data older than {days} days and shortens trend history. Cannot be undone.",
    "sync.confirmDescAll": "Clears all usage data (device registrations kept). Cannot be undone.",
    "sync.confirmDescReset": "Clears all data and deletes all devices, returning to a clean slate. Cannot be undone.",
    "sync.confirmDelete": "Delete",
  } satisfies typeof sync),

  ...({
    "compare.title": "Quota compare",
    "compare.device": "Device",
    "compare.all": "All (combined)",
    "compare.remoteHistoryFailed": "Failed to load remote quota history: {msg}",
    "compare.emptyTitle": "No weekly quota data yet",
    "compare.emptyHint":
      "AgentHUD samples plan quotas while it runs.\nKeep it running to accumulate data.",
    "compare.chartTitle": "Weekly quota used by subscription",
    "compare.chartHint":
      "Bar height = peak used % of each subscription's weekly quota within a calendar week.",
    "compare.allPeriods": "All weeks",
    "compare.thisWeek": "This week",
    "compare.selectedWeek": "Selected week",
    "compare.weekRange": "{from} ~ {to}",
    "compare.seriesHint":
      "Peak used % of each subscription in this week; \"No data\" = no samples this week",
    "compare.peakShort": "Peak",
    "compare.noDataShort": "No data",
    "compare.peakUsedPct": "peak {pct}% in week",
    "compare.noSample": "no samples this week",
    "compare.samples": "{count} samples",
    "compare.tokensOfAgents": "Agent actual token count (not a quota percentage)",
    "compare.tokenShort": "tokens",
    "compare.requestsCount": "{count} requests",
    "compare.noUsage": "No usage from enabled agents in this week",
    "compare.footer":
      "Quota % = peak used percentage of each subscription's weekly quota window within a calendar week; tokens = actual usage from enabled agents in that week. They are different metrics.",
  } satisfies typeof compare),

  ...({
    "report.title": "Usage Report",
    "report.refresh": "Refresh report",
    // Range selection reuses the shared RangePicker (range.* dict)
    "report.allDevices": "All devices",
    "report.deviceUnavailable": "Usage for the selected device is unavailable. Refresh or choose another device.",
    "report.unavailableDeviceOption": "Selected device (unavailable)",
    "report.emptyTitle": "No usage in this range",
    "report.emptyHint":
      "Make sure agents are enabled and had requests within the selected range.",

    // Per-stage loading hints (local and remote load independently)
    "report.loadingLocal": "Loading local data…",
    "report.loadingRemote": "Syncing remote data…",
    "report.cachedHint": "Showing cached data, refreshing in background…",

    // Agent filter (pill segments, pure frontend filtering; only agents with data)
    "report.filter.all": "All",

    // KPI cards (value on top, label below)
    "report.kpi.tokens": "Total tokens",
    "report.kpi.cost": "Total cost",
    "report.kpi.requests": "Total requests",
    "report.kpi.activeDays": "Active days",

    // Activity summary strip (short labels to avoid truncation in the narrow panel)
    "report.activity": "Activity",
    "report.act.total": "Tokens",
    "report.act.dailyRequests": "Avg requests/day",
    "report.act.peakDay": "Peak",
    // ⓘ tooltip: peak metric definition
    "report.act.peakTip": "Highest single-day token day in range",
    "report.act.dailyAvg": "Daily avg",
    "report.act.streakCurrent": "Streak",
    "report.act.streakLongest": "Best",
    "report.act.daysUnit": "d",

    // Token activity heatmap
    "report.tokenActivity": "Token activity",
    "report.heat.window": "Selected range",
    "report.heat.daily": "Daily",
    "report.heat.weekly": "Weekly",
    "report.heat.cum": "Cumulative",
    "report.heat.empty": "No token activity",
    "report.heat.less": "Less",
    "report.heat.more": "More",
    // Two tooltip lines: date (+ week range / cumulative) / tokens and requests
    "report.heat.tooltipWeek": "Week of {date}",
    "report.heat.tooltipCum": "Cumulative to {date}",
    "report.heat.tooltipLine": "{tokens} tokens · {n} requests",

    // Usage trend bar chart
    "report.trend.days7": "Last 7 days",
    "report.trend.days30": "Last 30 days",
    "report.trend.other": "Other",
    "report.trend.allHidden": "All series hidden — click a legend item to restore",
    "report.trend.noDaily":
      "Current sources have no per-model daily breakdown to plot.",

    "report.noTrend": "No trend data to plot",
    "report.agentDist": "Agent breakdown",

    "report.copy": "Copy",
    "report.copied": "Copied ✓",
    "report.savedOpened": "Saved and opened ✓",

    "report.noteCursorDaily":
      "Cursor's official usage is daily, so the hourly trend excludes it; agent totals still include it.",

    "report.file.custom": "Report-",

    "report.md.custom": "Usage Report",
    "report.md.noData": "(no data)",
    "report.md.summaryLine": "Total cost {cost} | Tokens {tokens} | Requests {requests}",
    "report.md.agentLine": "{label}: {cost} | {tokens} tokens | {requests} requests",
    "report.md.top5": "Top 5 models",
    "report.md.modelLine": "{agent} / {model}: {cost} | {tokens} tokens",
    "report.md.tokenPeak": "Token peak: {label}, {tokens} tokens",
    "report.md.notes": "Notes",
    "report.md.footer": "Generated by AgentHUD · {date}",

    // Cache hit rate comparison (main window only; local sources only)
    "report.cacheCompare.title": "Cache hit rate comparison",
    "report.cacheCompare.current": "Current",
    "report.cacheCompare.previous": "Previous",
    "report.cacheCompare.localScope": "Local sources only",
    "report.cacheCompare.localScopeRemote":
      "Local sources only — other devices excluded",
    "report.cacheCompare.includesToday":
      "Includes today — the current period is still in progress",
    "report.cacheCompare.loading": "Checking local cache data…",
    "report.cacheCompare.loadError":
      "Cache hit rate comparison failed to load; the rest of the report is unaffected",
    "report.cacheCompare.empty":
      "No usable cache data for this source and range",
    "report.cacheCompare.deviceUnavailable":
      "Choose Local to compare cache hit rates.",
    "report.cacheCompare.sample": "Valid requests {known}/{requests}",
    "report.cacheCompare.readLabel": "Cache reads",
    "report.cacheCompare.inputTotalLabel": "Input total",
    "report.cacheCompare.tokenUnit": "tokens",
    "report.cacheCompare.basisIncluded":
      "Input total includes cache reads",
    "report.cacheCompare.basisSeparate":
      "Input total includes regular input, cache reads, and writes",
    "report.cacheCompare.deltaDown": "Down {delta} pp",
    "report.cacheCompare.deltaUp": "Up {delta} pp",
    "report.cacheCompare.deltaFlat": "Flat",
    "report.cacheCompare.deltaUnknown": "Not comparable",
    "report.cacheCompare.status.comparable": "Comparable",
    "report.cacheCompare.status.noCurrent":
      "No valid requests in the current period",
    "report.cacheCompare.status.noPrevious":
      "No valid requests in the previous period",
    "report.cacheCompare.status.noData": "No usable samples",
    "report.cacheCompare.status.insufficientHistory":
      "Historical data is incomplete (earliest record {date})",
    "report.cacheCompare.status.missingFields":
      "Older data lacks cache information; rate not calculated",
    "report.cacheCompare.status.invalidTokens":
      "Cache data looks invalid; not compared",
    "report.cacheCompare.status.zeroDenominator":
      "Input total is zero; rate unavailable",
    "report.cacheCompare.status.error": "Read failed",
    "report.cacheCompare.cursorUnavailable":
      "Unavailable: Cursor only provides remote event summaries without complete, reliable cache-write data",
    "report.cacheCompare.footnote":
      "Hit rate compares cache reads with the total input per source. Historical data may be incomplete. Statistics only; no cause is inferred.",

    // ===== Failures and retries (main-window local sources, current period) =====
    "report.requestOutcomes.title": "Failures and retries",
    "report.requestOutcomes.range": "Current {range}",
    "report.requestOutcomes.rangeEmpty": "Current —",
    "report.requestOutcomes.loading":
      "Checking local status and retry records for this source…",
    "report.requestOutcomes.loadError":
      "Failure and retry analysis failed to load; the rest of the report is unaffected",
    "report.requestOutcomes.empty":
      "No usable failure or retry records for this source and range",
    "report.requestOutcomes.deviceUnavailable":
      "Choose Local to review failures and retries.",
    "report.requestOutcomes.total": "Total requests",
    "report.requestOutcomes.failed": "Failed",
    "report.requestOutcomes.cancelled": "Cancelled",
    "report.requestOutcomes.retryRequests": "Requests with retries",
    "report.requestOutcomes.retryAttempts": "Recorded retries",
    "report.requestOutcomes.related": "Related requests (unique)",
    "report.requestOutcomes.cost": "Estimated related cost",
    "report.requestOutcomes.noData": "No requests in this period.",
    "report.requestOutcomes.readError": "Could not read status and retry records.",
    "report.requestOutcomes.unavailable":
      "This response does not include failure and retry summaries, so status and retry data cannot be determined.",
    "report.requestOutcomes.missingStatus":
      "This source does not provide status records; failed and cancelled are shown as —.",
    "report.requestOutcomes.missingRetry":
      "This source does not provide retry records; retry counts are shown as —.",
    "report.requestOutcomes.unknownStatus":
      "{n} rows have unknown status and are excluded from failed or cancelled.",
    "report.requestOutcomes.unknownRetry":
      "{n} rows have missing or invalid retry values and are excluded from retries.",
    "report.requestOutcomes.partialConfirmed":
      "A request is included when failure, cancellation or any retry is confirmed. * marks incomplete statistics.",
    "report.requestOutcomes.noConfirmed":
      "No failure, cancellation or retry is confirmed, and some records are uncertain, so no zero is shown.",
    "report.requestOutcomes.sourceUnavailable":
      "This source does not provide status or retry records.",
    "report.requestOutcomes.costError":
      "Cost is temporarily unavailable because the pricing query failed; status and retry counts are still usable.",
    "report.requestOutcomes.partialPricing":
      "Some related requests lack prices or complete token data; cost includes priced rows only.",
    "report.requestOutcomes.noPricing":
      "Related requests lack prices or complete token data, so no cost is estimated.",
    "report.requestOutcomes.cursorUnavailable":
      "Unavailable: Cursor only provides remote event aggregates without reliable failure, cancellation or retry records.",
    "report.requestOutcomes.footnote":
      "A request may both retry and fail or be cancelled. Cost uses current prices and exchange rate, counting each request once; it cannot isolate how much retries cost extra.",
    "report.requestOutcomes.pricedCoverage": "Priced {priced}/{related} requests",

    // ===== Sanitized weekly report (fixed last 7 days + previous 7 days, local only) =====
    "report.weekly.title": "Sanitized weekly report",
    "report.weekly.entry": "Sanitized weekly",
    "report.weekly.openHint":
      "Open the sanitized weekly report preview (fixed last 7 days and previous 7 days, local only)",
    "report.weekly.previewTitle": "Sanitized weekly report preview",
    "report.weekly.previewLabel": "Markdown preview",
    "report.weekly.close": "Close",
    "report.weekly.copy": "Copy Markdown",
    "report.weekly.save": "Save .md",
    "report.weekly.copied": "Sanitized weekly report Markdown copied",
    "report.weekly.copyError": "Copy failed. Please try again.",
    "report.weekly.saved": "Sanitized weekly report saved",
    "report.weekly.saveError": "Save failed. Please try again.",
    "report.weekly.waiting": "Waiting for the local report refresh to finish…",
    "report.weekly.loading":
      "Loading the local summary for the last 7 days and the previous 7 days…",
    "report.weekly.loadError":
      "The sanitized weekly report failed to load; no preview was generated.",
    "report.weekly.currentRange":
      "Current period (last 7 local days, includes today, still in progress): {range}",
    "report.weekly.previousRange": "Previous 7 days: {range}",
    "report.weekly.scopeLocal": "Local sources only; other devices excluded",
    "report.weekly.scopeAgents": "Currently visible agents: {agents}",
    "report.weekly.noLocalAgents": "No usable local sources",
    "report.weekly.cursorExcluded":
      "Cursor is excluded because it has no reliable local cache or status/retry records.",
    "report.weekly.independent":
      "Fixed range, independent of the report range and device filter above.",
    "report.weekly.privacy":
      "Contains only fixed source names, numbers, dates and fixed copy; no accounts, devices, paths, projects, models, sessions or raw errors.",
    "report.weekly.md.basis": "Basis",
    "report.weekly.md.change": "Change",
    "report.weekly.md.currentLabel": "Current",
    "report.weekly.md.previousLabel": "Previous 7 days",
    "report.weekly.md.outcomesTitle": "Failures and retries (current period only)",
    "report.weekly.md.outcomesCurrentOnly":
      "Failures and retries cover the current period (last 7 days) only; the previous 7 days have cache comparison only.",
    "report.weekly.md.readComparisonOmitted":
      "Repeated-read comparison is currently available only per session in “Sessions → Task timeline”. There is no reliable week-range aggregate, so it is not included in this weekly report and session logs are not scanned.",
    "report.weekly.md.footer": "Locally generated by AgentHUD · {date}",

  } satisfies typeof report),

  ...({
    "settings.title": "Settings",

    "settings.panelOpacity": "Panel opacity",
    "settings.opacity": "Opacity",
    "settings.opacityHint":
      "The floating panel is opaque by default. Lower the value to let the background show through; text may be hard to read at very low values.",
    "settings.language": "Language",
    "settings.langZh": "简体中文",
    "settings.langEn": "English",

    "settings.floatWindow": "Floating panel",
    "settings.floatWindowHint":
      "Turning it off destroys the floating panel to save memory (use the island or tray menu for usage monitoring). You can still summon it anytime via tray left-click, the global shortcut, or \"Open panel\" in the tray menu; this switch decides whether it is restored on startup. Note: automatic update checks pause while it is off — reopen the floating panel from the tray menu anytime to resume.",
    "settings.floatWindowReadFail": "Failed to read floating panel state: {msg}",
    "settings.floatWindowFailOn": "Failed to enable the floating panel: {msg}",
    "settings.floatWindowFailOff": "Failed to disable the floating panel: {msg}",
    "settings.floatWindowFailNote":
      "If the panel state doesn't match the switch, the state after the next launch prevails.",

    "settings.islandSettings": "Island Settings",
    "settings.islandSettingsOpen": "Open Island Settings",
    "settings.islandSettingsHint":
      "The island's position, opacity, mouse passthrough, and sections are all adjusted in a separate settings window. Once mouse passthrough is enabled or the island is hidden, you can reopen it here at any time.",

    "settings.autostart": "Launch at login",
    "settings.enable": "Enable",
    "settings.applying": "Applying…",
    "settings.autostartHint":
      "Start AgentHUD automatically after signing in to Windows or macOS. The panel stays hidden by default; open it from the tray.",
    "settings.readingState": "Reading status…",
    "settings.autostartReadFail": "Failed to read autostart state: {msg}",
    "settings.autostartFailOn": "Failed to enable autostart: {msg}",
    "settings.autostartFailOff": "Failed to disable autostart: {msg}",

    "settings.sources": "Stats sources",
    "settings.instant": "Instant",
    "settings.sourcesHint":
      "Hidden sources are omitted from tabs, summaries and the quota cockpit, including its refresh button. Local collection and device sync are unaffected.",
    // Group subtitles; membership comes from AGENT_GROUP (data origin) in
    // agentVisibility: local collection = zai/codex/claude/cursor/kimi/dsh/minimax
    "settings.groupLocal": "Local collection",
    "settings.groupCredential": "Credential-based",
    "settings.agentZaiDesc": "Z.ai usage & Coding Plan quota",
    "settings.agentCodexDesc": "Codex CLI usage & quotas",
    "settings.agentClaudeDesc": "Claude Code usage & plan quotas",
    "settings.agentCursorDesc": "Cursor usage & plan quotas",
    "settings.agentKimiDesc": "Kimi Code CLI usage & subscription quota",
    // DeepSeek Harness: local-collection agent for usage (nothing to add for it),
    // but the panel bottom hosts the DeepSeek platform balance section (manual
    // DeepSeek open-platform API key); still hidden by default and controlled by
    // the settings toggle — the only way in for users who never ran DSH
    "settings.agentCopilotDesc": "Local session usage and manual quota checks for the signed-in Copilot CLI account.",
    "settings.agentDshDesc":
      "DeepSeek Harness usage and cost (read from local ~/.dsh session data; add a DeepSeek platform API key to see the account balance)",
    // Credential-based providers: hidden by default; shown once enabled or a
    // credential is added (quota integrations rolling out progressively)
    "settings.agentGeminiDesc": "Local Gemini CLI session usage and model quotas for OAuth accounts",
    "settings.agentGrokDesc": "Grok subscription quota (hidden by default; shown once enabled or a credential is added)",
    "settings.agentQoderDesc": "Qoder subscription quota (hidden by default; shown once enabled or a credential is added)",
    // Dual-source: local CLI data or a manual API key, either one is enough; the
    // panel bottom provides the entry point for users without the CLI
    "settings.agentOpencodegoDesc":
      "OpenCode usage & plan quota (hidden by default; reads local OpenCode data, or add a Go plan API key to query the official API)",
    // MiniMax merged view: usage comes from local MiniMax Code data, the plan
    // quota from a manually added sk-cp- Coding Plan key (region must match)
    "settings.agentMinimaxDesc":
      "MiniMax Code usage & plan quota (hidden by default; reads local MiniMax Code data, or add a Coding Plan API key for the plan quota)",
    // Moonshot (月之暗面) open platform: reads an account balance
    // (recharge-based), not a subscription quota; Kimi Code credentials already
    // cover it, hence no credential entry
    "settings.agentMoonshotDesc": "Kimi open platform balance (hidden by default)",
    // Legacy key (no settings row any more — deepseek is not in
    // AGENT_VISIBILITY_OPTIONS): the DeepSeek platform balance entry now lives
    // inside the DeepSeek Harness panel (provider id stays deepseek, see
    // agentVisibility.CREDENTIAL_AGENT_ALIAS); worded like the zh entry
    "settings.agentDeepseekDesc": "DeepSeek balance (hidden by default)",
    "settings.agentKiloDesc": "Kilo Code personal balance and Kilo Pass usage",
    "settings.agentSyntheticDesc": "Synthetic subscription and hourly search quotas",
    "settings.agentLongcatDesc": "LongCat subscription quota (hidden by default; shown once enabled or a credential is added)",
    "settings.agentMimoDesc": "MiMo subscription quota (hidden by default; shown once enabled or a credential is added)",
    "settings.agentAlibabaDesc": "Alibaba Coding Plan (Tongyi Lingma) quota (hidden by default; shown once enabled or a credential is added)",
    "settings.agentAlibabatokenDesc": "Alibaba Token Plan balance (hidden by default; shown once enabled or a credential is added)",
    "settings.agentStepfunDesc": "StepFun subscription quota (hidden by default; shown once enabled or a credential is added)",
    "settings.agentDoubaoDesc": "Volcengine subscription quota (hidden by default; shown once enabled or a credential is added)",

    "settings.resetDisplay": "Reset time display",
    "settings.resetCountdown": "Countdown",
    "settings.resetDatetime": "Exact time",
    "settings.resetDisplayHint":
      "How quota reset time is shown; both can be on at once. Exact times use MM-DD HH:mm.",

    // Desktop pet size level names (shared by PetSizeLevelPicker in petStyles;
    // pet settings themselves now live in the skin page pet card only)
    "settings.petSizeLevel1": "Small",
    "settings.petSizeLevel2": "Medium",
    "settings.petSizeLevel3": "Default",
    "settings.petSizeLevel4": "Large",
    "settings.petSizeLevel5": "XL",

    "settings.fontSize": "Font size",
    "settings.fontSmall": "Small",
    "settings.fontStandard": "Default",
    "settings.fontLarge": "Large",
    "settings.fontXl": "Larger",
    "settings.fontSizeHint":
      "Scales all panel content proportionally. If larger fonts show less, drag the window bigger to see more.",
    "settings.winSize": "Window size",
    "settings.winSizeSmall": "Small",
    "settings.winSizeStandard": "Standard",
    "settings.winSizeLarge": "Large",
    "settings.winSizeXl": "XL",
    "settings.winSizeCustom": "Custom",
    "settings.winSizeHint":
      "Drag the panel edges to resize freely, or pick a preset; your size is remembered.",

    "settings.fxCard": "Exchange rate",
    "settings.fxAutoNote": "Auto-updating; uncheck to edit manually",
    "settings.fxNever": "Never fetched",
    "settings.fxUnknownSource": "unknown source",
    "settings.fxDailyTitle": "Refresh the rate online once a day",
    "settings.fxDaily": "Update rate daily",
    "settings.updateNow": "Update now",
    "settings.updating": "Updating…",
    "settings.updateNowTitle": "Fetch the latest rate online (multiple free sources with fallback)",
    "settings.fxNote":
      "Prices are stored in USD; CNY costs are converted at this rate (same source as the ¥ view in Pricing).",

    // Network proxy (shared by models.dev pricing sync and rate refresh)
    "settings.proxyCard": "Network proxy",
    "settings.proxyHint":
      "Outbound proxy for online model-pricing sync and rate refresh. Accepts http:// and socks5:// addresses; leave empty for direct connection.",
    "settings.proxyDirect": "Not configured — direct connection",

    "settings.shortcut": "Global shortcut",
    "settings.shortcutHint":
      "Show/hide the panel. Format like alt+shift+z (modifiers: ctrl/alt/shift/cmd; main key: a letter or number).",
    "settings.shortcutEnable": "Enable",
    "settings.apply": "Apply",
    "settings.applied": "Applied ✓",

    "settings.aboutCard": "About & update",
    "settings.currentVersion": "Version",
    "settings.checkUpdate": "Check update",
    "settings.checking": "Checking…",
    "settings.upToDate": "Up to date",
    "settings.newVersion": "New version {v}",
    "settings.downloadInstall": "Download & install",
    "settings.downloading": "Downloading {pct}%",
    "settings.installing": "Installing…",
    "settings.restartUpdate": "Restart to update",
    "settings.updateReady": "Version {v} is downloaded — restart to apply",
    "settings.backgroundDownloading": "Downloading update in the background…",
    "settings.updateFailed": "Update failed: {msg}",
    "settings.openDownloadPage": "Open download page",
    "settings.updateHint":
      "Checks for updates every hour and downloads in the background; a red dot appears on Settings when ready. Updates are signature-verified. The Chinese interface prefers the Gitee source and the English interface prefers GitHub, falling back to the other automatically on failure.",

    "settings.accountsCard": "ZCode account switch",
    "settings.accountsHint":
      "Capture the current ZCode login as a snapshot, then switch between accounts with one click (ZCode quits and relaunches automatically; the current login is backed up first and restored on failure). Snapshots stay local only and are never synced.",
    "settings.accountsCurrent": "Current",
    "settings.accountsUnknown": "Unrecognized",
    "settings.accountsCapture": "Capture login",
    "settings.accountsCapturing": "Capturing…",
    "settings.accountsCapturedNew": "New account snapshot saved ✓",
    "settings.accountsCapturedUpdate": "Account snapshot updated ✓",
    "settings.accountsSwitch": "Switch",
    "settings.accountsSwitching": "Switching…",
    "settings.accountsSwitched": "Switched to \"{name}\" ✓",
    "settings.accountsRelaunchFail":
      " (ZCode failed to relaunch automatically, please open it manually)",
    "settings.accountsConfirmTitle": "Switch account",
    "settings.accountsConfirmDesc":
      "This quits and relaunches the ZCode desktop app and switches the login to \"{name}\". The current login is backed up first and rolled back automatically on failure.",
    "settings.accountsRemoveConfirm":
      "Only the snapshot saved by this app is deleted; the current ZCode login is not affected.",
    "settings.accountsRename": "Rename",
    "settings.accountsRenameDesc": "Set a recognizable name for this snapshot.",
    "settings.accountsEmpty":
      "No snapshots yet. Log in to an account in the ZCode client and it is captured automatically while the app is running (\"Capture login\" saves it immediately); log in to another account and capture again, and you can switch with one click.",
    "settings.accountsLoadFail": "Failed to load accounts: {msg}",

    "settings.accountsAutoSwitch": "Smart",
    "settings.accountsAutoConfirmTitle": "Smart-switch to \"{name}\"",
    "settings.accountsAutoSummary": "5h {h5}% left · Wk {wk}% left",
    "settings.accountsAutoReasonReady":
      "Both 5h and weekly quotas available, with the best combined headroom",
    "settings.accountsAutoReasonWait":
      "All accounts' 5h quotas are exhausted; this account's 5h quota resets first (in ~{min} min)",
    "settings.accountsAutoReasonWaitNoTime":
      "All accounts' 5h quotas are exhausted; picked the account whose 5h quota resets sooner",
    "settings.accountsAutoNoTarget":
      "No suitable account to switch to: other accounts failed to query or their weekly quotas are exhausted",
    "settings.accountsAutoSingle": "Only one account — no other account to switch to",
    "settings.accountsAutoNoData": "Quota data not ready yet, please retry later",
    "settings.accountsAutoToggle": "Auto-switch when 5h quota is exhausted",
    "settings.accountsAutoToggleHint":
      "When the current account's 5h quota runs out, automatically switch to an available account and relaunch ZCode. Interrupted tasks must be resumed manually from the ZCode task list.",
    "settings.accountsAutoNotifyOk":
      "Auto-switched to \"{name}\" (5h quota exhausted). Resume interrupted tasks from the ZCode task list.",
    "settings.accountsAutoNotifyFail":
      "5h quota exhausted, but no available account to switch to",
    "settings.accountsAutoLogOk": "{time} auto-switched to \"{name}\"",
    "settings.accountsAutoLogFail": "{time} auto-switch failed: no available account",
    "settings.accountsAutoLinuxUnsupported":
      "Account switching is not supported on this platform",

    // Update-ready guidance at the bottom of the panel settings page: the
    // updater card moved to the main window's About page, so this row only
    // appears while the zbar.updateReady marker exists; open failure is a
    // transient hint (auto-clears after 2.4s)
    "settings.updateReadyMainHint":
      "A new version is ready — install it from the About page",
    "settings.openMainWindow": "Open main window",
    "settings.openMainWindowFail": "Failed to open",
  } satisfies typeof settings),

  ...({
    "theme.toolbarEntry": "Skin",
    "theme.zcodeCardDesc": "Live wallpapers, usage bars, session HUD, and desktop pets",
    "theme.backToAgents": "Back to agents",
    "theme.tabList": "ZCode skin modes",
    "theme.tabStandalone": "No injection",
    "theme.tabInjected": "Injection",
    "theme.loading": "Loading wallpaper state…",

    "theme.cardTitle": "ZCode Live Wallpaper",
    "theme.cardHint":
      "Inject a live video wallpaper into the ZCode desktop app as the chat background. The original app is backed up before installing and can be restored anytime.",
    "theme.version": "Version {v}",

    "theme.statusInstalled": "Installed",
    "theme.statusNotInstalled": "Not installed",
    "theme.statusNeedsReinstall": "Reinstall needed",

    "theme.install": "Install live wallpaper",
    "theme.reinstall": "Reinstall",
    "theme.uninstall": "Restore original",

    "theme.confirmInstallTitle": "Install live wallpaper",
    "theme.confirmInstallDesc":
      "About to inject a live wallpaper into the ZCode desktop app:\n· ZCode app files will be modified; the first time, allow AgentHUD to modify ZCode in the system prompt (an administrator password is usually not required; only certain install locations may ask for one)\n· The original app is backed up automatically first and can be restored anytime\n· ZCode updates invalidate the theme and require a reinstall\nMake sure you understand the risks before continuing.",
    "theme.confirmUninstallTitle": "Restore original",
    "theme.confirmUninstallDesc":
      "ZCode will be replaced with the backup taken before installation; the live wallpaper and its parameters will be removed, restoring the official original.\nThis action may also show the system confirmation prompt (allow AgentHUD to modify ZCode).",
    "theme.confirmQuitNote":
      "ZCode is running and will quit automatically — save your conversations first.",
    // macOS-only update impact note in the confirm dialog (not shown on Windows)
    "theme.confirmMacUpdateNote":
      "Note: On macOS, after modifying the app, ZCode's built-in updater will no longer work (restoring the original won't bring it back). To update ZCode, please re-download it from the official website:",
    "theme.zcodeOfficialSite": "ZCode official site (zcode.z.ai)",

    "theme.needsReinstallBanner":
      "The skin needs to be reinstalled to keep working (ZCode was upgraded, or the install predates the pet feature — see the note below); reinstalling restores everything.",
    "theme.nodeMissingBanner":
      "Node.js was not found — injection depends on it. Install Node.js first (run `brew install node`, or download from nodejs.org), then retry.",
    "theme.backupMissingBanner":
      "The original backup is missing, so restore is unavailable; reinstall ZCode to recover.",

    "theme.installing": "Installing live wallpaper",
    "theme.uninstalling": "Restoring original",
    "theme.stage.precheck": "Prechecking",
    "theme.stage.quit": "Quitting app",
    "theme.stage.extract": "Extracting",
    "theme.stage.inject": "Injecting theme",
    "theme.stage.pack": "Repacking",
    "theme.stage.verify": "Verifying",
    "theme.stage.backup": "Backing up original",
    "theme.stage.replace": "Replacing files",
    "theme.stage.sign": "Re-signing",
    "theme.stage.launch": "Launch check",
    "theme.stage.cleanup": "Cleaning up",
    "theme.stage.done": "Done",
    "theme.stage.error": "Failed",

    "theme.paramsTitle": "Effects",
    "theme.paramsHint":
      "Saved as you drag and applied live within ~1s — no restart needed. Chat, sidebar and right-panel sliders work independently; all other areas keep a fixed ambient opacity.",
    // Wallpaper background toggle (effects.js V6: unmounts the video/image
    // wallpaper layer and idles the theme's visual restyling — ZCode returns
    // to its original look; injected usage bars keep working)
    "theme.wallpaperEnabled": "Wallpaper background",
    "theme.wallpaperEnabledHint":
      "Turn off to restore ZCode's original look: the wallpaper layer is unmounted and theme visual changes (translucent backgrounds, text outlines, etc.) are suspended, keeping only injected info such as usage bars; parameter values are kept and come back when you turn it on",
    // Disabled-state notice for the visual effect sliders (effects card,
    // shown only while the wallpaper background is off)
    "theme.wallpaperOffVisualDisabled":
      "Wallpaper background is off — theme visual effects are suspended and can be adjusted once you turn it back on",
    "theme.paramWpBrightness": "Wallpaper brightness",
    "theme.paramWpSaturate": "Saturation",
    "theme.paramWpBlur": "Background blur",
    "theme.paramBaseAlpha": "Ambient tint",
    "theme.paramBaseAlphaHint":
      "Adds a semi-transparent theme-colored layer over the wallpaper to improve overall text readability; 50%+ recommended for light wallpapers.",
    "theme.paramMaskStrength": "Mask strength",
    "theme.paramTextShadow": "Text outline",
    "theme.paramTextShadowHint":
      "Adds a soft outline around UI text for better contrast; raise it for dark themes on light wallpapers, 0 disables it.",
    "theme.paramPanelOpacity": "Chat opacity",
    "theme.paramSidebarOpacity": "Sidebar opacity",
    "theme.paramSidebarRightOpacity": "Right panel opacity",
    "theme.paramPlaybackRate": "Playback speed",
    // Usage bar section (standalone card: font size + opacity + per-turn /
    // session total toggles, live reload)
    "theme.usageTitle": "Usage Bar",
    "theme.usageHint":
      "Look of the per-turn usage line (↑ input ↓ output · × requests · speed) at the end of each ZCode chat turn. Sliders save as you drag and apply live within ~1s.",
    "theme.paramUsageFontSize": "Font size",
    "theme.paramUsageFontSizeHint":
      "Text size of the usage line (9–24px logical pixels; bar height and composer padding adapt automatically)",
    "theme.paramUsageOpacity": "Opacity",
    "theme.paramUsageOpacityHint":
      "Text opacity of the usage line; the waiting state of an in-progress turn is fainter",
    // Session total bar toggle (usage.js V5: pinned above the chat input)
    "theme.usageSessionBar": "Session total bar",
    "theme.usageSessionBarHint":
      "Pins the running session total (total tokens plus the input/output/cache read/request breakdown) above the chat input, with live output speed and estimated growth while streaming",
    // Per-turn usage bar toggle (usage.js V19: usage line under each turn)
    "theme.usageTurnBar": "Per-turn usage bar",
    "theme.usageTurnBarHint":
      "Shows each turn's usage at the end of every chat turn (↑ input ↓ output · ⟲ cache read · × requests · speed · TTFT); font size and opacity follow the sliders above",
    // Quota row toggle (usage.js V28/V29: standalone quota line below the input box)
    "theme.usageQuotaBar": "Input quota row",
    "theme.usageQuotaBarHint":
      "Shows the remaining quota under the input box (5-hour/weekly window percentages, small right-aligned text); font size and opacity follow the sliders above",
    // Model speed rows toggle (usage.js V29: per-model speed rows above the
    // input box, split out of the session total bar as an independent container)
    "theme.usageModelRows": "Model speed rows",
    "theme.usageModelRowsHint":
      "Shows per-model speed rows above the input box (latest value color-coded with avg/fast/slow), controlled independently of the session total bar; font size and opacity follow the sliders above",
    // Symbol legend (mirrors the usage.js line format)
    "theme.usageLegend":
      "↑ input (non-cached) · ↓ output · ⟲ cache read · × model requests · t/s output speed · TTFT time to first token · Σ session total tokens (input+output+cache read) · ≈ in-flight output estimate (excluded from totals)",

    // Desktop pet section (the single entry for pet settings: master toggle
    // + injected/floating mode + style/size, persisted in pet.json, applies
    // instantly; injected-pet parameters apply within ~1s via variables.css
    // hot reload)
    "theme.petTitle": "Desktop Pet",
    "theme.petHint":
      "Keeps a pixel pet that animates with ZCode's live work state: by default it lives inside the ZCode chat page (requires the skin installed, draggable), or switch it to a standalone floating window; style and size apply to both modes and take effect immediately.",
    "theme.petEnabled": "Enable desktop pet",
    "theme.petEnabledHint":
      "Master switch: shows the pet in the mode selected below; off hides it entirely",
    "theme.petModeLabel": "Mode",
    "theme.petModeInjected": "Built-in",
    "theme.petModeFloating": "Floating window",
    "theme.petModeHint":
      "Built-in: rendered inside the ZCode chat page, follows the skin's hot reload (~1s) and can be dragged anywhere; requires the live wallpaper skin to be installed. Floating window: a standalone transparent always-on-top pet, independent of the skin, also draggable.",
    "theme.petApplyFail": "Failed to apply pet settings: {msg}",
    "theme.petLoadFail": "Failed to load pet settings: {msg}",
    // Custom pets (phase 3: Petdex-format import, PetStyleSection in petStyles;
    // since V8 the built-in group is the bundled Zhipu girl sheet pet, whose
    // name comes from the list data's meta.name)
    "theme.petGroupBuiltin": "Built-in styles",
    "theme.petGroupCustom": "Custom pets (Petdex)",
    "theme.petBuiltinLoading": "Loading built-in pet…",
    "theme.petCustomEmpty":
      "No custom pets yet. Drop a Petdex pet package onto the window to import one.",
    // Standalone sub-page variant: pet import is this page's only drop
    // semantic — zip / pet.json and bare png/webp sheets are all accepted
    "theme.petImportHintSkin":
      "Import a custom pet: drop a Petdex package onto the window (zip / pet.json with its spritesheet alongside; bare png/webp sheets can be dropped directly too)",
    "theme.petImporting": "Importing pet…",
    "theme.petImportDone": "Pet imported ✓ Tap it in the pet card to use",
    "theme.petImportFail": "Failed to import pet: {msg}",
    "theme.petDelete": "Delete",
    "theme.petDeleteConfirm":
      "Delete custom pet \"{name}\"? If it is currently in use, the built-in style will be restored.",
    "theme.petDeleteFail": "Failed to delete pet: {msg}",
    "theme.paramPetSize": "Pet size",
    "theme.paramPetSizeHint": "Sized by screen-height ratio (about 5.5%–15%); adapts when you switch screens or change resolution",
    // Pet state legend (mirrors the nine states of the pet.js state machine;
    // V9 splits thinking/walking)
    "theme.petLegend":
      "States: sleeping (ZCode idle for over 1 minute or AgentHUD not running) · idle (recent turn activity) · thinking (model planning, no output yet) · typing (output growing; speed tiers by token rate) · tool running (a tool is executing, e.g. command/build) · walking (heading to a new turn / waiting for the next) · celebrating (turn finished, about 3s) · failed (turn failed or cancelled, about 3s)",

    // Session HUD card (standalone always-on-top overlay showing today's
    // active sessions grouped by agent (ZCode/Claude/Codex/Kimi/Cursor)
    // with per-agent today totals and a grand total at the bottom; config
    // in session-hud.json, no skin dependency; freely resizable by
    // dragging, height auto-fits until resized, up to 3 rows per agent
    // with in-group folding. This card only keeps the master switch, the
    // active window and the display toggles — font size and opacity live
    // in the overlay's own settings panel)
    "theme.hudTitle": "Session HUD",
    "theme.hudHint":
      "A standalone transparent always-on-top overlay: the button at its top right opens a settings panel for the font size and window opacity. It aggregates today's data across ZCode/Claude/Codex/Kimi/Cursor: per-agent sections show the agent's today token total (header \"Name · Today Σ\") and its active session rows (model, state, Σ/↑/↓/⟲/× totals with speed t/s · TTFT, same convention as the in-chat session bar), sorted by recent activity, up to 3 rows per agent with in-group folding; the bottom Today row is the grand total across all agents. No skin required, drag to move, drag an edge to resize freely.",
    "theme.hudEnabled": "Enable Session HUD",
    "theme.hudEnabledHint": "Master switch: off hides the overlay and stops polling",
    "theme.hudApplyFail": "Failed to apply Session HUD settings: {msg}",
    "theme.hudLoadFail": "Failed to load Session HUD settings: {msg}",
    "theme.hudWindowLabel": "Active window",
    "theme.hudWindow5m": "5 min",
    "theme.hudWindow10m": "10 min",
    "theme.hudWindow30m": "30 min",
    "theme.hudWindowAll": "All",
    "theme.hudWindowHint":
      "Only sessions active (model requests or sent messages) within this window are shown; \"All\" falls back to the last 24 hours; up to 3 visible rows per agent, extras folded within the group",
    "theme.hudShowTokens": "Data row",
    "theme.hudShowTokensHint":
      "Per-session totals in the session-bar convention: Σ total · ↑ input · ↓ output · ⟲ cache read · × requests · speed t/s · TTFT; also shows each group header's \"Today Σ\" subtotal and the per-model speed rows below the list; turning it off hides the Today subtotals in group headers and the grand total row at the bottom",
    "theme.hudShowModel": "Model name",
    "theme.hudShowModelHint": "Show the session's most recently used model",
    "theme.currentWallpaper": "Current wallpaper",
    "theme.noWallpaper": "No wallpaper selected",
    "theme.lightWallpaperPreset": "Light wallpaper fit",
    "theme.lightWallpaperPresetDesc":
      "One click to apply the recommended values for light wallpapers (ambient tint 55%, mask 35%, brightness 60%, text outline 60%).",
    "theme.lightWallpaperPresetFail": "Failed to apply light wallpaper preset: {msg}",
    "theme.resetParams": "Reset to defaults",
    "theme.paramsSavedFlash": "Saved ✓",

    "theme.libraryTitle": "Wallpaper Library",
    "theme.libraryHint":
      "Click a wallpaper to apply it instantly (live within ~1s). Videos and images supported.",
    "theme.libraryDirLabel": "Wallpaper folder",
    "theme.libraryDirEmpty":
      "Not set. Drop a folder onto the zone below to set it as the wallpaper folder.",
    "theme.libraryClearDir": "Clear folder",
    "theme.libraryEmpty":
      "No wallpapers yet. Drop video / image files to import, or set a wallpaper folder to scan automatically.",
    "theme.libraryLoading": "Loading wallpapers…",
    "theme.libraryKindVideo": "Video",
    "theme.libraryKindImage": "Image",
    "theme.defaultWallpaperName": "Default Aurora",
    "theme.selecting": "Switching…",
    // Preview card: placeholder when the media file fails to load
    "theme.previewUnavailable": "Preview unavailable",

    // Drop zone (wallpaper / folder entry: the native file dialog is invisible
    // on dockless Accessory apps)
    "theme.dropWallpaperHint":
      "Drop a video / image file to change the wallpaper (mp4 / webm / mov / jpg / png / webp), or drop a folder to set the wallpaper folder",
    "theme.dropWallpaperBusy": "Processing dropped item…",

    "theme.installDone": "Live wallpaper installed ✓",
    "theme.uninstallDone": "ZCode restored to original ✓",
    "theme.wallpaperSet": "Wallpaper set to {name} ✓",
    "theme.wallpaperDirSet": "Wallpaper folder set: {path} ✓",
    "theme.wallpaperDirCleared": "Wallpaper folder cleared ✓",

    "theme.loadStateFail": "Failed to load wallpaper state: {msg}",
    "theme.loadParamsFail": "Failed to load effects: {msg}",
    "theme.setParamsFail": "Failed to save parameters: {msg}",
    "theme.setWallpaperFail": "Failed to set wallpaper: {msg}",
    "theme.selectWallpaperFail": "Failed to switch wallpaper: {msg}",
    "theme.setWallpaperDirFail": "Failed to set wallpaper folder: {msg}",
    "theme.listWallpapersFail": "Failed to load wallpapers: {msg}",
    "theme.resetParamsFail": "Failed to reset parameters: {msg}",
    "theme.installFail": "Install failed: {msg}",
    "theme.uninstallFail": "Restore failed: {msg}",

    // Restart ZCode (full reload of injected theme assets)
    "theme.restartZcode": "Restart ZCode",
    "theme.restarting": "Restarting…",
    "theme.confirmRestartTitle": "Restart ZCode",
    "theme.confirmRestartDesc":
      "ZCode will quit and relaunch (takes a few seconds) so the injected live wallpaper assets fully reload. If ZCode isn't running, it will simply be launched.\nSave any conversations in progress first.",
    "theme.restartDone": "ZCode restarted — injected assets fully reloaded ✓",
    "theme.launchDone": "ZCode wasn't running — launched directly ✓",
    "theme.restartFail": "Failed to restart ZCode: {msg}",
  } satisfies typeof theme),

  ...({
    // Projects tab (project list + session drill-down)
    "projects.tab": "Projects",
    "projects.title": "Project usage",
    "projects.back": "Back to projects",

    "projects.unknown": "Unknown project",
    "projects.loadFail": "Failed to load projects: {msg}",
    "projects.empty": "No project data in this range",
    "projects.emptyHint":
      "Projects with sessions in the selected range will show up here.",
    "projects.agentMix": "Agent mix",
    "projects.count": "{n} total",
    "projects.sessionCount": "{count} sessions",

    "projects.sessionsOf": "Sessions of {name}",
    "projects.agentFilter": "Agent",
    "projects.all": "All",
    "projects.loadMore": "Load more ({loaded}/{total})",
    "projects.loadingMore": "Loading…",
    "projects.noMore": "All loaded",
    "projects.sessionsEmpty": "No sessions for this project in the selected range",
    "projects.sessionsLoadFail": "Failed to load sessions: {msg}",

    "projects.models": "Models",
    "projects.in": "In",
    "projects.out": "Out",
    "projects.cacheRead": "Cache read",
    "projects.cacheWrite": "Cache write",
    "projects.duration": "Duration",
    "projects.speed": "Speed",
    "projects.ttft": "First tok",
  } satisfies typeof projects),

  ...({
    "share.button": "Share card",
    "share.title": "Generate share card",
    "share.totalCost": "Total cost",
    "share.totalTokens": "Total tokens",
    "share.totalRequests": "Total requests",
    "share.topModels": "Top 5 models",
    "share.heatTitle": "Token activity",
    "share.footer": "Generated by AgentHUD",
    "share.save": "Save image",
    "share.saving": "Saving…",
    "share.saved": "Saved ✓ {path}",
    "share.saveFail": "Save failed: {msg}",
    "share.close": "Close",
    "share.standard": "Standard",
    "share.wrapped": "Wrapped",
    "share.wrappedTitle": "Usage Wrapped",
    "share.highlightsTitle": "Highlights",
    "share.hiBusiest": "Busiest day",
    "share.hiPriciest": "Priciest day",
    "share.hiStreak": "Longest streak",
    "share.streakUnit": "d",
    "share.hiEmpty": "—",
  } satisfies typeof share),

  ...({
    // ===== Credential card =====
    "credentials.cardTitle": "Credentials",
    "credentials.emptyTitle": "No credentials yet",
    "credentials.add": "Add credential",
    "credentials.edit": "Edit credential",
    "credentials.countBadge": "{n}",

    // ===== Add / edit dialog =====
    "credentials.label": "Label",
    "credentials.labelPlaceholder": "e.g. Pro plan",
    "credentials.labelHint": "Up to 32 characters, to tell credentials apart",
    "credentials.secret": "Secret",
    "credentials.secretPlaceholderApiKey": "Paste the API key",
    "credentials.secretPlaceholderCookie": "Paste the cookie string",
    "credentials.secretPlaceholderToken": "Paste the access token",
    "credentials.secretKeepHint": "Leave empty to keep the saved secret unchanged",
    "credentials.secretHintCookie":
      "Paste the Cookie request header or the full cURL command copied from your browser",
    "credentials.secretShow": "Show secret",
    "credentials.secretHide": "Hide secret",
    "credentials.region": "Region",
    "credentials.regionNone": "Default",
    "credentials.regionCn": "China",
    "credentials.regionGlobal": "Global",
    // Singapore site: only MiMo's Token Plan API key channel so far
    "credentials.regionSgp": "Singapore",
    "credentials.secretRequired": "Please enter the secret",
    "credentials.labelRequired": "Label is required",

    // ===== Kind badges =====
    "credentials.kindApiKey": "API Key",
    "credentials.kindCookie": "Cookie",
    "credentials.kindToken": "Token",

    // ===== Check status / time =====
    "credentials.checkOk": "Verified",
    "credentials.checkFail": "Check failed",
    "credentials.notChecked": "Not checked",
    "credentials.updatedAt": "Updated {time}",

    // ===== Delete confirm / feedback =====
    "credentials.deleteTitle": "Delete credential",
    "credentials.deleteConfirm": "Delete \"{name}\"? This cannot be undone.",
    "credentials.saved": "Saved ✓",
    "credentials.saveFail": "Save failed: {msg}",
    "credentials.loadFail": "Failed to load credentials: {msg}",
    "credentials.resetFile": "Reset credentials file",
    "credentials.resetTitle": "Reset credentials file",
    "credentials.resetConfirm":
      "This clears every stored credential for this service and rebuilds an empty file (to repair a corrupted credentials file). Deleted credentials cannot be recovered and must be added again. Reset now?",
    "credentials.resetDone": "Reset ✓",
    "credentials.resetFail": "Reset failed: {msg}",

    // ===== Add-service entry (tab-bar "+" button / service picker / settings shortcut) =====
    "credentials.addService": "Add service",
    "credentials.addServiceTitle": "Add subscription service",
    "credentials.addServiceHint":
      "Pick a service and paste its credential; add as many subscriptions as you need",
    "credentials.comingSoon": "Quota coming soon",
    "credentials.entriesCount": "{n} credentials",

    // ===== Generic quota panel =====
    "credentials.quotaPending":
      "Quota queries are coming soon. Your credential is ready; usage and quota will appear here once connected.",
    "credentials.quotaRefreshing": "Querying quota, please wait…",
    // Self-repair hint shown when a provider quota query fails outright
    // (get_provider_quota returns Err, e.g. a corrupted credential file):
    // the raw backend message (already naming the provider) is shown separately
    // and the "Reset credentials file" button is embedded in the same banner
    // (the credentials section itself is unreachable while the file is corrupt,
    // see ProviderQuotaErrorBanner). This line states the consequences and what
    // happens afterwards: resetting clears stored credentials (re-add needed)
    // and querying resumes automatically — no manual retry required.
    "credentials.quotaCredResetHint":
      "The credential file may be corrupted. Use the button below to reset: this clears every stored credential for this service (re-add them afterwards); querying resumes automatically.",
    "credentials.noCredentialEntry":
      "This service has no credential entry: it queries credentials already on this machine or local data, and none is available right now.",
    "credentials.entryError": "Query failed",
    "credentials.entryExpired": "Expired",
    "credentials.entryPending": "Pending",
    "credentials.grokLoginExpired": "Login expired",
    "credentials.grokLoginInvalid": "Login invalid",
    "credentials.grokQuotaResetHint": "Quota period reset. Refresh to see the new period.",
    "credentials.grokNoAccount":
      "No Grok local login or manual Token detected. Run grok login or add a Token to query quota.",
    "credentials.sourceLocalLogin": "Local login",
    "credentials.sourceManualToken": "Manual Token",
    "credentials.balance": "Balance",
    "credentials.balanceGranted": "{amount} granted",
    "credentials.balanceToppedUp": "{amount} topped up",
    "credentials.balanceTotalCost": "{amount} spent",
    // Absolute line of a quota window (QuotaEntryCard): the percentage on the
    // right is always "% left" (matching Z.ai / Codex / Cursor), so the absolute
    // values must say "Used" explicitly to avoid being read as remaining.
    // {amount} already carries the unit when there is one (e.g. "700 calls")
    "credentials.windowUsedAbs": "Used {amount} / {total}",

    // ===== Quota window titles (QuotaEntryCard maps by window.key; the titles
    //      sent by the Rust provider modules are hardcoded Chinese, translated
    //      here for the English UI. Unknown keys fall back to the Rust title.)
    //      zh picks the most common wording across providers. =====
    "credentials.longcat.remaining": "{amount} tokens left",
    "credentials.longcat.mainUnavailable": "Main quota unavailable. Showing fuel balance",
    "credentials.longcat.expiry": "First fuel pack expiry {time}",
    "credentials.stepfun.combined": "Combined credits",
    "credentials.tokenPlan.monthly": "Billing month",
    "credentials.tokenPlan.weekly": "7-day quota",
    "credentials.tokenPlan.team": "Team credits",
    "credentials.mimo.walletUnavailable": "Balance unavailable. Showing current plan usage.",
    "credentials.mimo.usageUnavailable": "Plan usage unavailable. Showing account balance.",
    "credentials.mimo.expiredPlan": "Plan expired. Showing account balance.",
    "credentials.deepseek.balanceUnavailable": "Balance is not currently available for API calls.",
    "credentials.windowTitle.hour5": "5-hour",
    "credentials.windowTitle.weekly": "Weekly",
    "credentials.windowTitle.monthly": "Monthly",
    "credentials.windowTitle.mcp": "MCP",
    "credentials.windowTitle.interval": "Current window",
    "credentials.windowTitle.credits": "Credits",
    "credentials.windowTitle.qoder_org": "Team credits",
    "credentials.windowTitle.quota": "Token quota",
    "credentials.windowTitle.fuel": "Fuel pack",
    "credentials.windowTitle.sub_credits": "Subscription credits",
    "credentials.windowTitle.topup_credits": "Top-up credits",
    "credentials.windowTitle.opus_weekly": "Opus weekly",
    "credentials.windowTitle.sonnet_weekly": "Sonnet weekly",
    "credentials.windowTitle.extra_usage": "Extra usage",
    "credentials.windowTitle.pro": "Pro model",
    "credentials.windowTitle.flash_lite": "Flash Lite model",
    "credentials.windowTitle.search_hourly": "Hourly search",
    "credentials.windowTitle.subscription": "Subscription requests",
    "credentials.windowTitle.flash": "Flash model",
    "credentials.windowTitle.auto": "Auto",
    "credentials.windowTitle.api": "API",

    // ===== Optional-credentials hint for local-type providers (data read from
    //      local CLI login state / DB; credentials are not required) =====
    "credentials.localEmptyTitle": "Local data source, no credentials needed",
    "credentials.localEmptyHint":
      "This service reads the local CLI login state automatically; no credentials required. You can still add one manually.",
    // Dual-source (local DB + API key, either works): when no local data exists,
    // do not claim "no credentials needed" — the user needs the key entry point
    "credentials.localEmptyTitleDual": "No local data detected yet",
    "credentials.localEmptyHintDual":
      "Install the OpenCode CLI and sign in to the Go plan to read the local database automatically. Without the CLI it still works — add an API key to query the official endpoint directly.",
    // MiniMax Code is dual-source too, but the text above is OpenCode-specific;
    // override it via CredentialsCard's dualHintKey on the MiniMax panel
    "credentials.localEmptyHintDualMinimax":
      "Install MiniMax Code and sign in to read local usage automatically. Without it, adding a Coding Plan API key (starting with sk-cp-) still works — it queries the official endpoint for plan quota.",
    // Z.ai is dual-source as well (ZCode client login + manual API key);
    // phrased around the ZCode sign-in instead of an official CLI
    "credentials.localEmptyHintDualZai":
      "Sign in to a Coding Plan in the ZCode client to read quota automatically. Without signing in it still works — add an API key (Zhipu bigmodel platform for CN, z.ai for global; the region must match the site of the key) to query plan quota straight from the official endpoint.",
    "credentials.localEmptyTitleDualGrok": "Use local login or a manual Token",
    "credentials.localEmptyHintDualGrok":
      "Install the Grok CLI and run grok login to read the local account automatically; add a Token here to query other accounts.",
    "credentials.opencodego.localPending": "No OpenCode Go subscription sign-in detected.",
    "credentials.minimax.unavailable":
      "No model quota is currently available for this plan.",

    // ===== Per-provider guides (placeholders until each service is wired up) =====
    // guideBrief.<provider> is the first sentence shown in the empty state
    // (where to sign in / get the key); the full guide.<provider> (region
    // prerequisites, required cookie items, etc.) is revealed via "View setup steps"
    "credentials.guideMore": "View setup steps",
    "credentials.guideLess": "Hide steps",
    "credentials.guideBrief.claude":
      "Copy the sk-ant-oat OAuth access token from ~/.claude/.credentials.json on this machine and paste it here.",
    "credentials.guideBrief.cursor":
      "Sign in to cursor.com and paste the Cookie, or the local Cursor login state is read automatically.",
    "credentials.guideBrief.grok":
      "Install the Grok CLI and run grok login to read the local login state automatically; you can also copy the key from ~/.grok/auth.json and add it as a Token.",
    "credentials.guideBrief.opencodego":
      "Subscribe to Go / Go Plus in the OpenCode Console (opencode.ai/console) and paste the API key here to query usage straight from the official endpoint.",
    "credentials.guideBrief.qoder":
      "Sign in to Qoder (global: qoder.com / China: qoder.com.cn).",
    "credentials.guideBrief.minimax":
      "Create a Coding Plan API key under \"API Keys\" on the MiniMax platform.",
    "credentials.guideBrief.zai":
      "Create an API key under \"API Keys\" on the Zhipu BigModel platform (bigmodel.cn) or the global site z.ai.",
    "credentials.guideBrief.moonshot":
      "Create an API key under \"API Key Management\" on the Moonshot platform.",
    "credentials.guideBrief.deepseek":
      "Create an API key under \"API Keys\" on the DeepSeek platform (platform.deepseek.com).",
    "credentials.guideBrief.kilo": "Copy your personal API key from Your Profile on app.kilo.ai.",
    "credentials.guideBrief.synthetic": "Create an API key at synthetic.new.",
    "credentials.guideBrief.longcat":
      "Sign in to longcat.chat and open the platform/usage page.",
    "credentials.guideBrief.mimo":
      "Sign in to the Xiaomi MiMo platform (platform.xiaomimimo.com), or use a dedicated Token Plan API key (starting with tp-).",
    "credentials.guideBrief.alibaba":
      "Create a DashScope API key in the Alibaba Cloud Model Studio console and subscribe to a Coding Plan.",
    "credentials.guideBrief.alibabatoken":
      "Sign in to the Alibaba Cloud Bailian console subscription page (China / Global).",
    "credentials.guideBrief.stepfun":
      "Sign in to the StepFun platform (platform.stepfun.com).",
    "credentials.guideBrief.doubao":
      "Get an API key from Volcengine Ark and paste it here.",
    "credentials.guideBrief.kimi":
      "OAuth web sign-in is recommended (credentials are saved automatically); you can also paste an OAuth token (refresh_token) or an API key.",
    "credentials.guide.kimi":
      "Click \"Web sign-in\" and finish the Kimi authorization in your browser — the credential is saved automatically as a refresh_token (no Kimi Code CLI needed); or switch the credential type to API Key and paste it. The region must match the account's site (choose Global for global accounts, web sign-in included); 5-hour/weekly/monthly quota and fuel-package balance will appear automatically once added.",
    // ===== Kimi OAuth web sign-in (device code flow) =====
    "credentials.oauthEntryTitle": "Web sign-in (recommended)",
    "credentials.oauthEntryButton": "Web sign-in",
    "credentials.oauthEntryHint":
      "Finish the Kimi authorization in your browser; the credential is saved automatically — no manual token pasting. For global accounts, select Global below first",
    "credentials.oauthTitle": "Kimi web sign-in",
    "credentials.oauthStepHint":
      "1. Click \"Open authorization page\" and sign in / approve in your browser; 2. If the page asks for a code, paste the confirmation code below.",
    "credentials.oauthRegionCurrent": "Region: {region}",
    "credentials.oauthCopy": "Copy code",
    "credentials.oauthCopied": "Copied",
    "credentials.oauthCopyFail": "Copy failed — please copy manually",
    "credentials.oauthStarting": "Starting sign-in…",
    "credentials.oauthWaiting": "Waiting for authorization — please confirm in the newly opened page…",
    "credentials.oauthSlowed": "The authorization service asked us to slow down. We’ll retry automatically.",
    "credentials.oauthValidFor": "(code valid for {minutes} min)",
    "credentials.oauthSuccess": "Signed in, credential saved",
    "credentials.oauthDenied": "Authorization denied; start again if you want to sign in",
    "credentials.oauthExpired": "The authorization code has expired — please start again",
    "credentials.oauthBack": "Back to manual input",
    "credentials.oauthOpen": "Open authorization page",
    "credentials.oauthRetry": "Start again",
    "credentials.oauthDone": "Signed in via browser, credential saved",
    // ===== Kimi credential type switch (OAuth token / API key) =====
    "credentials.kindLabel": "Credential type",
    "credentials.kindOAuthToken": "OAuth token",
    "credentials.secretPlaceholderOauthToken":
      "Paste the OAuth token (refresh_token)",
    "credentials.guide.claude":
      "Copy claudeAiOauth.accessToken (an sk-ant-oat OAuth access token) from ~/.claude/.credentials.json on this machine — or from another machine where the account is logged in — and paste it here to show that account's subscription quota.",
    "credentials.guide.cursor":
      "Sign in to cursor.com → copy the Cookie request header of any request (starting with WorkosCursorSessionToken) from the F12 Network panel → paste it here; that account's plan quota will appear automatically. When the Cursor app is signed in on this machine, the main panel reads the local login state automatically — no credentials needed.",
    "credentials.guide.gemini":
      "Sign in to Gemini CLI with Google via OAuth to see account quotas. Local usage is available without OAuth.",
    "credentials.guide.grok":
      "Run grok login to check credits or monthly billing. Weekly and monthly labels appear when the period is known. You can also add the key from ~/.grok/auth.json as a Token.",
    "credentials.guide.qoder":
      "Select the region matching your Qoder usage page (qoder.com or qoder.com.cn). In the Network panel of your browser developer tools, copy the Cookie header or cURL command for that site’s usage request. When both member usage and the limit are zero, AgentHUD also checks team credits on the same site.",
    "credentials.guide.opencodego":
      "Two ways, either is enough: (1) Install the OpenCode CLI and sign in to the Go plan — usage is estimated automatically from the local database (~/.local/share/opencode/) with no credentials; (2) Subscribe to Go / Go Plus in the OpenCode Console (opencode.ai/console) and paste the API key — this queries the official endpoint (/zen/go/v1/usage) for authoritative 5-hour / weekly / monthly percentages and reset times, and does not consume plan quota. Use (2) if you do not have the CLI installed.",
    "credentials.guide.minimax":
      "Create a Coding Plan API key (an sk-cp- token) under \"API Keys\" on the MiniMax platform (platform.minimaxi.com; global: the minimax.io console) and paste it here; current-window and weekly usage will appear automatically. The region must match the site where the key was created (for a global-site key, select Global).",
    "credentials.guide.zai":
      "Create an API key under \"API Keys\" on the Zhipu BigModel platform (bigmodel.cn; global: z.ai) and paste it here; 5-hour / weekly / MCP monthly usage and the plan tier will appear automatically. The region must match the site where the key was created (for a z.ai global-site key, select Global).",
    "credentials.guide.moonshot":
      "Create an API key under \"API Key Management\" on the Moonshot platform (platform.moonshot.cn; global: platform.moonshot.ai) and paste it here; your balance with granted/topped-up breakdown will appear automatically. The region must match the site where the key was created (for a global-site key, select Global).",
    "credentials.guide.deepseek":
      "Create an API key under \"API Keys\" on the DeepSeek platform (platform.deepseek.com) and paste it here; your balance with granted/topped-up breakdown will appear automatically.",
    "credentials.guide.kilo": "Open Your Profile on app.kilo.ai and paste your personal API key. Shows personal balance and Kilo Pass usage when available. Organization credit pools are excluded. Keys are encrypted on this device.",
    "credentials.guide.synthetic": "Create a key at synthetic.new and paste it here to check subscription and search quotas. Keys are encrypted on this device.",
    "credentials.guide.longcat":
      "Sign in to longcat.chat → open the platform/usage page → copy the Cookie request header of any request (or the whole \"Copy as cURL\") from the F12 Network panel → paste it here; AgentHUD checks the active token pack first and shows the fuel balance and nearest expiry separately.",
    "credentials.guide.mimo":
      "Either way works: (1) Token Plan API key — get a dedicated tp- key from the Token Plan console of the Xiaomi MiMo platform, choose \"API Key\" as the credential type, and pick the region (China / Singapore) that matches the API host shown in your console; current credit usage and the reset time will appear automatically, no browser needed. (2) Cookie — sign in to the Xiaomi MiMo platform (platform.xiaomimimo.com) → copy the Cookie request header of any request (or the whole \"Copy as cURL\", which must include both api-platform_serviceToken and userId) from the F12 Network panel → paste it here; AgentHUD displays your balance and plan usage independently.",
    "credentials.guide.alibaba":
      "Create a DashScope API key under \"API-KEY Management\" in the Alibaba Cloud Model Studio console (China: bailian.console.aliyun.com / Global: modelstudio.console.alibabacloud.com — pick the region matching your credential), subscribe to a Coding Plan (Tongyi Lingma), and paste it here; 5-hour/weekly/monthly usage will appear automatically.",
    "credentials.guide.alibabatoken":
      "Sign in to the Alibaba Cloud Bailian console subscription page (China: bailian.console.aliyun.com / Global: modelstudio.console.alibabacloud.com — pick the region matching your credential) → filter \"tokenplan\" requests in the F12 Network panel → copy the Cookie request header of that request (or the whole \"Copy as cURL\") → paste it here; AgentHUD shows the team credit pool or the 5-hour, 7-day and billing-month quotas reported for Personal/Solo (Personal/Solo needs the Cookie of a request under the quota host bailian-cs.console.aliyun.com / bailian-singapore-cs.alibabacloud.com).",
    "credentials.guide.stepfun":
      "Sign in to the StepFun platform (platform.stepfun.com) → find any Dashboard request in the F12 Network panel → copy the Oasis-Token value from the request Cookie and paste it here; AgentHUD shows five-hour and weekly quotas or separate subscription and top-up balances. If only complete bucket counts are available, it shows combined credits.",
    "credentials.guide.doubao":
      "Get an API key from Volcengine Ark and paste it here; usage and quota will appear automatically once connected.",
  } satisfies typeof credentials),

  ...({
    "dashboard.subtitle": "Usage & quota console",
    // Standalone island settings window title-bar subtitle (TitleBar.subtitle)
    "dashboard.islandSettings.subtitle": "Island settings",

    // Self-drawn title bar window controls (tooltips + aria-labels)
    "dashboard.titlebar.minimize": "Minimize",
    "dashboard.titlebar.maximize": "Maximize",
    "dashboard.titlebar.restore": "Restore",
    "dashboard.titlebar.close": "Close",

    "dashboard.overview": "Overview",
    "dashboard.logs": "Request logs",
    "dashboard.speed": "Model speed",
    "dashboard.compare": "Quota comparison",
    "dashboard.quota": "Quota cockpit",
    "dashboard.logs.tier.standard": "Standard",
    "dashboard.logs.tier.fast": "Fast",
    "dashboard.logs.tier.ultrafast": "Ultrafast",
    "dashboard.logs.tier.flex": "Flex",
    "dashboard.logs.tier.unknown": "Mode unconfirmed",
    "dashboard.logs.tierEvidence": "Request mode from the originating device’s Codex log",
    "dashboard.logs.tierUnknown": "No mode evidence for this request",
    "dashboard.codexChanges.title": "Codex quota changes and local usage",
    "dashboard.codexChanges.method": "Compares consecutive readings for the same account, plan, window and reset time. Only local requests settled between those readings with a confirmed account and quota pool are included. Totals include cached input and output.",
    "dashboard.codexChanges.empty": "No comparable drops in the past 72 hours. Two live readings within 30 minutes in the same cycle are needed. Allow about two minutes after sampling.",
    "dashboard.codexChanges.error": "Local records could not be matched. Refresh to try again.",
    "dashboard.codexChanges.drop": "−{value} pp",
    "dashboard.codexChanges.matched": "Local sessions {count} · Requests {requests} · {tokens} tokens",
    "dashboard.codexChanges.unmatched": "No confirmed local requests in this interval",
    "dashboard.codexChanges.reset": "Reset {time}",
    "dashboard.codexChanges.sessions": "Session",
    "dashboard.codexChanges.cached": "Cached input",
    "dashboard.codexChanges.untitled": "Session · {id}",
    "dashboard.codexChanges.open": "Open “{name}” in the task timeline",
    "dashboard.codexChanges.limit": "Top {count} sessions by tokens. Totals include all matched sessions.",
    "dashboard.codexChanges.partial": "Records with an unverified account, quota pool or session were excluded.",
    "dashboard.codexChanges.multiple": "Several sessions had requests in this interval. Other devices and reporting delays may also affect the reading. The drop cannot be split reliably by session.",
    "dashboard.codexChanges.caution": "Other devices and reporting delays may affect the reading. Timing alone cannot establish which task used the quota.",
    "dashboard.codexChanges.scope": "Past 72 hours · Up to 12 recent drops per window. Windows can cover the same requests. Do not add their totals.",
    "dashboard.codexChanges.link": "From the Codex quota interval {start} to {end}. This page shows usage for the full selected period.",
    "dashboard.codexChanges.notFound": "Session unavailable for this interval",
    "dashboard.codexChanges.noForecast": "Fixed 30-day readings are available for review only. Token forecasts do not cover this window.",
    "dashboard.codexQuota.title": "Codex subscription forecast",
    "dashboard.codexQuota.model": "Forecast model",
    "dashboard.codexQuota.loading": "Reading local quota samples…",
    "dashboard.codexQuota.error": "Could not load quota analysis. Refresh to retry.",
    "dashboard.codexQuota.signIn": "Check your Codex login and refresh to confirm the current account and plan.",
    "dashboard.codexQuota.noObservation": "Use Refresh above to collect a quota snapshot for this account.",
    "dashboard.codexQuota.official": "Official Fast reference {value}×",
    "dashboard.codexQuota.profile": "Past 7 days · {cache} input cache hit rate · {output} output share",
    "dashboard.codexQuota.hour5": "5-hour quota remaining",
    "dashboard.codexQuota.weekly": "Weekly quota remaining",
    "dashboard.codexQuota.awaitingChange": "Awaiting quota change",
    "dashboard.codexQuota.insufficient": "Insufficient samples",
    "dashboard.codexQuota.unchanged": "Same quota in {count} live snapshots",
    "dashboard.codexQuota.rolloutSamples": "{count} log observation intervals",
    "dashboard.codexQuota.rolloutEstimate": "Log-based estimate · Limited confidence",
    "dashboard.codexQuota.stale": "Refresh needed",
    "dashboard.codexQuota.observed": "Sampled {time}",
    "dashboard.codexQuota.remainingTokens": "About {value} tokens left",
    "dashboard.codexQuota.sameAllowance": "Both estimates start from the same balance, assuming you use only Standard or only Fast from now on.",
    "dashboard.codexQuota.showBasis": "How this was estimated",
    "dashboard.codexQuota.rangeLow": "Higher quota use · About {value} tokens",
    "dashboard.codexQuota.rangeHigh": "Lower quota use · About {value} tokens",
    "dashboard.codexQuota.rangeHint": "The same number of tokens used different amounts of quota in past requests. When each token uses more quota, fewer tokens fit in the balance. Both values are estimates.",
    "dashboard.codexQuota.samples": "{count} local samples",
    "dashboard.backtest.title": "7-day backtest",
    "dashboard.backtest.count": "{mode} ({count})",
    "dashboard.backtest.empty": "No independent checks for {mode} yet. Reference multipliers and log-based estimates are excluded.",
    "dashboard.backtest.small": "Mean error available after 3 checks",
    "dashboard.backtest.error": "Mean absolute error of {value} percentage points",
    "dashboard.backtest.latest": "Latest check for {tokens} tokens · Predicted drop {predicted} pp · Observed drop {observed} pp",
    "dashboard.backtest.interval": "{start} to {end} · Based on {count} earlier samples",
    "dashboard.backtest.method": "Uses current prices and earlier settled samples for the same model and mode to estimate the quota drop for the tokens used.",
    "dashboard.backtest.limits": "Each mode checks up to 24 recent eligible intervals with a drop of at least 2 percentage points. Other devices and reporting delays can affect the readings.",
    "dashboard.codexQuota.limited": "Limited confidence",
    "dashboard.codexQuota.moderate": "Moderate confidence",
    "dashboard.codexQuota.referenceEstimate": "Estimated using the official multiplier",
    "dashboard.codexQuota.measured": "Locally calibrated multiplier {value}×",
    "dashboard.report": "Usage report",
    "dashboard.sync": "Sync & devices",
    "dashboard.accounts": "Credentials",
    "dashboard.pricing": "Pricing",
    "dashboard.skin": "Skin center",
    "dashboard.settings": "Settings",
    "dashboard.about": "About",

    "dashboard.overview.desc":
      "Aggregated usage, cost and trends across services.",
    "dashboard.logs.desc":
      "Per-request details: time, model, token breakdown, cost and duration; filterable by device, source and model.",
    "dashboard.speed.desc":
      "Streaming output speed by model across sources and channels; the same model ranks separately per source/channel, approximate scopes carry a ≈ mark.",
    "dashboard.compare.desc":
      "Weekly quota left per subscription, used-% trends over the selected range, and local vs. other-device token comparison.",
    // Scope note in the header: percentages and bars uniformly show remaining
    // quota (= 100 − used)
    "dashboard.quota.desc":
      "Per-account/credential quota panorama: current remaining, 90-day history and reset windows. Percentages and gauges show remaining quota (= 100 − used).",
    // Usage report page: defaults to the last 90 days, with presets and a
    // custom range within the last 365 days
    "dashboard.report.desc":
      "Usage summary for the selected range: token and cost KPIs, activity, activity heatmap, usage trend and model usage table. Defaults to the last 90 days; choose today, 7, 30 or 90 days, or a custom range within the last 365 days, and filter by device or agent. Supports Markdown export and share cards.",
    "dashboard.sync.desc":
      "This machine's sync status, server-side device management and data cleanup.",
    "dashboard.accounts.desc":
      "ZCode account snapshot management and an overview of local agent credentials.",
    "dashboard.pricing.desc":
      "Model unit-price maintenance and pricing table updates.",
    "dashboard.about.desc":
      "App info, version and updates, plus project links and feedback.",

    "dashboard.mainWindow": "Main window",
    "dashboard.openMainWindow": "Open main window",
    // Inline hint when the dashboard window cannot be created
    "dashboard.openMainWindowFailed": "Open failed",

    // ===== Overview page: header & states =====
    "dashboard.overview.rangeLabel": "Time range",
    "dashboard.overview.range.today": "Today",
    "dashboard.overview.range.7d": "Last 7 days",
    "dashboard.overview.range.30d": "Last 30 days",
    "dashboard.overview.range.90d": "Last 90 days",
    // Data scope (this machine / all devices): defaults to All devices to match
    // the menu-bar title scope
    "dashboard.overview.scopeLabel": "Data scope",
    "dashboard.overview.scope.local": "This machine",
    "dashboard.overview.scope.all": "All devices",
    // Agent filter (all + each agent's brand name): metric cards / trend /
    // heatmap / model table narrow to the selected agent; the agent table
    // stays cross-agent for comparison
    "dashboard.overview.agentLabel": "Agent",
    "dashboard.overview.agent.all": "All agents",
    // Multi-device sync off: scope control is disabled, explain why
    "dashboard.overview.syncDisabledHint":
      "Multi-device sync is off, so only this machine's data is shown. Turn on sync to include other devices.",
    // Remote fetch failed while in All-devices scope: degraded to local-only
    "dashboard.overview.remoteDegraded":
      "The sync server returned incomplete usage. Refresh before comparing totals.",
    // Progressive render: local data is visible while remote devices still merge
    "dashboard.overview.remoteMerging": "Merging remote…",
    // Marker next to tokens-in-range when the row uses synced history.
    "dashboard.overview.remoteIncluded": "incl. synced",
    "dashboard.overview.remoteIncludedHint":
      "Includes usage history uploaded by this device and other devices",
    "dashboard.overview.lastUpdated": "Updated {time}",
    // Header refresh button tooltip ("last updated" no longer sits in the
    // header); plain "Refresh" until the first successful load
    "dashboard.refreshLastAt": "Refresh · last {time}",
    // Header "updated N ago" dim text (RefreshedAgo, pages without auto
    // refresh): < 1 min uses refreshedJustNow, otherwise refreshedAgo
    // composed with timeAgo (dashboard.sync.*)
    "dashboard.refreshedJustNow": "Updated just now",
    "dashboard.refreshedAgo": "Updated {time}",
    // Header rightmost "⋯" more-actions menu (borderless icon button)
    "dashboard.moreActions": "More actions",
    "dashboard.overview.errorBanner": "Failed to load data: {error}",
    "dashboard.overview.partialFailures":
      "Some agents failed to load and were skipped: {names}",
    "dashboard.overview.emptyTitle": "No usage data yet",
    "dashboard.overview.emptyHint":
      "No local usage collected from any agent yet.\nOpen the matching agent's stats in the panel once, or install and run a supported CLI, then reload.",
    "dashboard.overview.retry": "Reload",
    // Dedicated error state when every agent failed (no usable data at all)
    "dashboard.overview.errorTitle": "Failed to load",
    "dashboard.overview.errorReason": "Reason: {error}",

    // ===== Overview page: metric cards =====
    // Cards 1/2 have a fixed two-column sub line (in|out, avg|today); each
    // column truncates on its own, so no "A · B" joined single line here
    "dashboard.overview.rangeTokens": "Tokens in range",
    "dashboard.overview.subInput": "In {value}",
    "dashboard.overview.subOutput": "Out {value}",
    "dashboard.overview.estCost": "Estimated cost",
    "dashboard.overview.subAvg": "avg {value}/day",
    "dashboard.overview.subToday": "today {value}",
    "dashboard.overview.requestCount": "Requests",
    "dashboard.overview.dailyAvgRequests": "avg {n}/day",
    "dashboard.overview.todayTokens": "Tokens today",
    "dashboard.overview.todayRequests": "{n} requests today",
    // 4th card on the "today" range (the today-token card would duplicate
    // "Tokens in range"): shows the change vs yesterday plus yesterday's tokens
    "dashboard.overview.vsYesterday": "vs yesterday",
    "dashboard.overview.yesterdayTokens": "Yesterday {n}",

    // ===== Overview page: trend chart =====
    "dashboard.overview.trendTitle": "Usage trend",
    // Metric switch group (aria-label): cost / token / requests
    "dashboard.overview.metricLabel": "Metric",
    "dashboard.overview.trendSub": "{range} · {total} total",
    // Trend card sub when the agent filter is active: the agent name goes
    // between range and total (marks the data scope); otherwise trendSub
    "dashboard.overview.trendSubAgent": "{range} · {agent} · {total} total",
    "dashboard.overview.seriesInput": "Input side",
    "dashboard.overview.seriesOutput": "Output",
    "dashboard.overview.peak": "Peak {value} ({date})",
    "dashboard.overview.ttTotal": "Total",
    "dashboard.overview.ttOutput": "Output",
    "dashboard.overview.ttInput": "Input side",
    "dashboard.overview.ttRequests": "Requests",
    "dashboard.overview.ttCost": "Cost",
    "dashboard.overview.splitNote":
      "* Cursor and legacy data have no per-day input/output split; their tokens count as input side",

    // ===== Overview page: heatmap (52 weeks, ZCode-style, three modes) =====
    "dashboard.overview.heatTitle": "Activity heatmap",
    "dashboard.overview.heatSub": "Last 52 weeks (fixed window)",
    // Total covers the 52 natural weeks shown in the grid
    "dashboard.overview.heatTotal": "52-week total",
    "dashboard.overview.heatActiveDays": "Active days",
    "dashboard.overview.heatActiveAvg": "Avg / active day",
    "dashboard.overview.heatLess": "Less",
    "dashboard.overview.heatMore": "More",
    // The legend keeps only levels 1..4; the no-data grey cell gets its own label
    "dashboard.overview.heatNoData": "No data",
    // Aggregation mode switch (pure client-side, no refetch)
    "dashboard.overview.heatModeLabel": "Aggregation",
    "dashboard.overview.heatMode.daily": "Daily",
    "dashboard.overview.heatMode.weekly": "Weekly",
    "dashboard.overview.heatMode.cumulative": "Cumulative",
    // Column tooltips in weekly / cumulative modes
    "dashboard.overview.heatWeekTotal": "This week",
    "dashboard.overview.heatCumTotal": "Cumulative to week",
    // A custom date range can extend synced history.
    "dashboard.overview.heatFootnote":
      "Synced usage covers 90 days by default and extends with an earlier custom date range. Cursor covers the last 90 days on this machine.",

    // ===== Overview page: agent table =====
    "dashboard.overview.agentTitle": "Agent usage",
    "dashboard.overview.agentSub": "Sorted by tokens in range",
    "dashboard.overview.colAgent": "Agent",
    "dashboard.overview.codexModes": "Codex usage by mode · Selected period",
    "dashboard.overview.codexFastShare": "Confirmed Fast share of all Codex tokens: {share}",
    "dashboard.overview.codexModeRequests": "{count} requests",
    "dashboard.overview.codexModeEvidenceMissing": "Requests without mode evidence: {count} · {tokens} tokens",
    "dashboard.overview.codexServerModesUnavailable": "The sync server returned no mode data for {count} remote requests ({tokens} tokens). Update the sync server and sync again.",
    "dashboard.overview.colToday": "Tokens today",
    "dashboard.overview.colRange": "Tokens in range",
    "dashboard.overview.colCost": "Cost in range",
    "dashboard.overview.colQuota": "Plan quota left",
    // 5-hour window left (Z.ai / Codex / Claude / Kimi snapshots and the
    // same-named provider-quota window; agents without it show "--")
    "dashboard.overview.colHour5": "5h",
    "dashboard.overview.colHour5Hint":
      "Quota left in the rolling 5-hour window (only for subscriptions that have it, otherwise --)",
    "dashboard.overview.hour5ResetHint": "5h window · resets {time}",
    "dashboard.overview.unpriced": "Unpriced",
    "dashboard.overview.agentEmpty": "No agent usage data yet",
    "dashboard.overview.billingCycle": "billing cycle",
    // Short label for the weekly quota row in the agent table (pairs with "Mo" below)
    "dashboard.overview.weekShort": "Wk",
    // Monthly quota second-line label (provider monthly window, e.g. OpenCode Go)
    "dashboard.overview.monthlyShort": "Mo",
    "dashboard.overview.costFootnote":
      "Costs use this machine's price table and the current exchange rate. Cursor usage comes from this machine.",

    // ===== Overview page: model usage table =====
    "dashboard.overview.modelTitle": "Model usage",
    "dashboard.overview.modelSub": "Sorted by tokens in range",
    "dashboard.overview.colModel": "Model",
    "dashboard.overview.colRequests": "Requests",
    "dashboard.overview.colModelInput": "Input tokens",
    // Input column header tooltip: same measure as the "input side" metric card
    // (total − output; cache read and cache write both count as input side)
    "dashboard.overview.colModelInputHint":
      "Input side: total − output, including cache read and cache write",
    "dashboard.overview.colModelOutput": "Output tokens",
    "dashboard.overview.colModelCacheRate": "Cache hit rate",
    "dashboard.overview.colModelCacheRateHint": "Cache read tokens ÷ input-side tokens (total minus output, including cache reads and writes); — when data is incomplete",
    "dashboard.overview.colModelOutputShare": "Output share",
    "dashboard.overview.colModelOutputShareHint": "Output tokens ÷ total tokens for this model; — when data is incomplete",
    "dashboard.overview.colModelTotal": "Total tokens",
    "dashboard.overview.colShare": "Share",
    "dashboard.overview.modelEmpty": "No model usage in this range",
    // Collapsed to the first 10 rows by default; the link button shows the rest
    "dashboard.overview.modelExpandAll": "Show all {count} models",
    "dashboard.overview.modelCollapse": "Collapse",
    // Aggregated row for legacy data / sources without a per-model split
    "dashboard.overview.modelUnsplit": "(not split)",
    "dashboard.overview.modelUnsplitHint":
      "Legacy data or sources without a per-model split: tokens count as input side and carry no model cost",
    // Appended to the model name tooltip when several spellings of the same model
    // fold into one row; lists each raw spelling with its request count
    // (joined by " · "). Spellings include provider-prefixed full ids
    // (e.g. zhipuai-coding-plan/glm-5.3-flash) folded with the bare name
    "dashboard.overview.modelVariantsHint": "Merged spellings: {list}",
    "dashboard.overview.modelVariantItem": "{model} ({count} requests)",
    "dashboard.overview.modelFootnote":
      "Model cost is estimated with this machine's price table (USD price × current FX rate); models without a price show \"Unpriced\". Cursor model detail is split by day and only covers models used in the selected range. \"(not split)\" aggregates legacy data or sources without a per-model split: those tokens count as input side and carry no cost.",

    // ===== Compare page (wide window) =====
    "dashboard.compare.device": "Device",
    "dashboard.compare.deviceAll": "All (merged)",
    "dashboard.compare.rangeLabel": "Time range",
    "dashboard.compare.errorBanner": "Failed to load data: {error}",
    "dashboard.compare.remoteHistoryFailed":
      "Failed to load remote quota history: {msg}",
    // Summary mode fell back to local-only because remote history failed
    "dashboard.compare.remoteDegraded":
      "Other-device data was unavailable this time; local figures only",
    "dashboard.compare.emptyTitle": "No quota data yet",
    "dashboard.compare.emptyHint":
      "AgentHUD samples plan quotas while it runs.\nKeep it running to collect data, or open the matching agent's stats once before refreshing.",
    "dashboard.compare.retry": "Reload",
    "dashboard.compare.matrixTitle": "Plan quota left by agent",
    "dashboard.compare.matrixSub":
      "Latest sample per series (local + other devices, deduplicated)",
    // The card subtitle states the most recent sampling time directly
    // (was a native title tooltip on each quota block)
    "dashboard.compare.matrixSampledLatest": "Latest sample {time}",
    // Accessible name / tooltip for the ↻ reset time (the glyph alone says nothing)
    "dashboard.compare.matrixNextReset": "Next reset",
    "dashboard.compare.matrixEmpty": "No quota series to show",
    "dashboard.compare.matrixNoData": "No data",
    "dashboard.compare.trendTitle": "Quota trend",
    "dashboard.compare.trendSub": "{range} · used ratio over time",
    "dashboard.compare.trendEmpty": "No quota samples in this range",
    "dashboard.compare.trendLegendHint":
      "Click a legend item to show / hide a series",
    "dashboard.compare.trendShowAll": "Show all",
    "dashboard.compare.trendFootnote":
      "Lines show the percentage used for each plan. Reset periods can differ.",
    "dashboard.compare.trendSnapshotNote":
      "Quota snapshots only cover the last {days} days; earlier dates cannot be selected.",
    "dashboard.compare.tokensTitle": "Agent token comparison",
    "dashboard.compare.tokensSub": "{range} · local + other devices merged",
    "dashboard.compare.tokensLocal": "Local",
    "dashboard.compare.tokensRemote": "Other devices",
    "dashboard.compare.tokensRequests": "{count} requests",
    "dashboard.compare.tokensEmpty": "No token usage to compare in this range",
    "dashboard.compare.tokensFootnote":
      "Tokens = actual usage per agent in the selected range: local aggregation plus uploaded data from synced devices. Cursor details are not uploaded, so it is local-only.",
    "dashboard.compare.footnote":
      "Quota follows the plan’s reset period. Duplicate samples use the higher percentage. Tokens reflect actual usage in the selected date range.",

    // ===== Quota cockpit page (wide window): current overview / history
    // trend / reset timeline =====
    // Scope rule: percentages and bars on this page uniformly show remaining
    // quota (= 100 − used), matching the overview agent table's remainingPct
    // (the HUD dock bar is the used-pct convention)
    // Whole-page hard error (all three local history channels failed with no
    // data at all) and the no-data guide state
    "dashboard.quota.errorTitle": "Failed to load",
    "dashboard.quota.errorReason": "Reason: {error}",
    "dashboard.quota.retry": "Reload",
    "dashboard.quota.offTitle": "No quota sources enabled",
    "dashboard.quota.offHint": "Enable an agent in Settings to view its quota.",
    "dashboard.quota.emptyTitle": "No quota history yet",
    "dashboard.quota.emptyHint":
      "Choose Refresh to update sources that support history.",
    "dashboard.quota.grokEmptyTitle": "No Grok quota history yet",
    "dashboard.quota.grokEmptyHint":
      "Choose Refresh to check Grok quota. First time? Run grok login or add a Token.",
    // Local history channel names (joined in the partial-failure banner)
    "dashboard.quota.channelZai": "Z.ai",
    "dashboard.quota.channelProvider": "credential-based providers",
    "dashboard.quota.partialFailures":
      "Some history channels failed to load and are shown as no data: {names}",
    // Header refresh button (history sources only)
    "dashboard.quota.refreshHint":
      "Update enabled sources that support history and save local samples. Check Copilot separately.",
    "dashboard.quota.refreshing": "Querying…",
    "dashboard.quota.refreshFailed":
      "Some quota for {names} did not update. Choose Refresh to try again later.",
    // Freshness pill in the header
    "dashboard.quota.liveLabel": "Latest sample",
    "dashboard.quota.sampleSpan": "Current readings were sampled between {oldest} and {newest}.",

    // ---- Cockpit deck: overall reserve / risk split / situation readings ----
    "dashboard.quota.deckEyebrow": "Overall reserve",
    "dashboard.quota.deckSubOne": "Remaining across 1 quota window",
    "dashboard.quota.deckSub": "Mean remaining across {count} quota windows",
    "dashboard.quota.weeklyPairingLabel": "Cursor weekly quota",
    "dashboard.quota.weeklyPairingSeparate": "Count separately",
    "dashboard.quota.weeklyPairingShare": "Shared with {series}",
    "dashboard.quota.weeklyPairingHint":
      "Affects only the overall average and lasts for this page visit. When shared, the selected Grok week replaces Cursor's week and is counted once.",
    "dashboard.quota.deckStatusHealthy": "Reserve healthy",
    "dashboard.quota.deckStatusWarningCount": "{count} windows low",
    "dashboard.quota.deckStatusWarningCountOne": "1 window low",
    "dashboard.quota.deckStatusCriticalCount": "{count} windows critical",
    "dashboard.quota.deckStatusCriticalCountOne": "1 window critical",
    "dashboard.quota.noCurrentQuota": "No current quota. Refresh to check again.",
    "dashboard.quota.grokMonthlyUsed": "Used this month {amount}",
    "dashboard.quota.platformBalance": "Platform balance {amount}",
    "dashboard.quota.riskHealthy": "OK",
    "dashboard.quota.riskWarning": "Low",
    "dashboard.quota.riskCritical": "Critical",
    "dashboard.quota.deckWorst": "Tightest window",
    "dashboard.quota.deckNoSamples": "No samples",
    "dashboard.quota.deckResets": "Upcoming resets",
    "dashboard.quota.deckResetsEmpty": "No upcoming resets",
    "dashboard.quota.deckNextReset": "Next in {time}",
    "dashboard.quota.deckCoverage": "Source coverage",
    "dashboard.quota.deckCoverageHint": "{series} series · last 90 days",

    // ---- Instrument grid: one card per account / credential ----
    "dashboard.quota.fleetTitle": "Quota instruments",
    "dashboard.quota.fleetSub": "{count} accounts / credentials · tightest first",
    "dashboard.quota.fleetSubOne": "1 account / credential · tightest first",
    // Instrument-card footer: sparkline caption + hover hint on the line itself
    "dashboard.quota.codexPeriod": "{window} · current account",
    "dashboard.quota.codexRange": "Current account and plan",
    "dashboard.quota.codexPeriodHint": "Local readings for the current account and plan. Without an account ID or plan, only readings from this login are shown.",
    "dashboard.quota.loginPeriod": "{window} · current login",
    "dashboard.quota.loginRange": "Current login",
    "dashboard.quota.loginPeriodHint": "Local readings only. History starts over after a restart, a credential change or a plan change.",
    "dashboard.quota.sparkLabel": "{window} · remaining, last 90 days",
    "dashboard.quota.sparkHint":
      "Remaining-ratio trend across quota samples, for direction only; current values are the gauges above.",
    "dashboard.quota.windowUnitOne": "window",
    "dashboard.quota.windowUnit": "windows",
    "dashboard.quota.windowNoReset": "Reset time unavailable",
    "dashboard.quota.updatedAgo": "Updated {time}",
    "dashboard.quota.staleData": "stale",

    // Window tier labels (known keys; provider-specific keys like credits are
    // shown as-is)
    "dashboard.quota.win.hour5": "5-hour window",
    "dashboard.quota.win.weekly": "Weekly quota",
    "dashboard.quota.win.monthly": "Monthly quota",
    "dashboard.quota.win.cursor_auto": "Auto pool",
    "dashboard.quota.win.cursor_api": "API pool",
    "dashboard.quota.win.mcp": "MCP monthly",
    "dashboard.quota.win.credits": "Credits",
    // Sources without history data merged into one muted line (no empty cards)
    "dashboard.quota.sourcesEmptyLabel": "No history data",

    // ---- Section 2: history trend (series + window selectors, 90-day
    // remaining curve) ----
    "dashboard.quota.trendTitle": "History trend",
    "dashboard.quota.trendRangeSub": "{range} · remaining quota",
    "dashboard.quota.seriesLabel": "Series",
    "dashboard.quota.windowLabel": "Window",
    "dashboard.quota.trendEmpty": "No history data for this window",
    "dashboard.quota.remaining": "Remaining",
    "dashboard.quota.trendCurrent": "Current",
    "dashboard.quota.trendLastReading": "Last reading",
    "dashboard.quota.trendLow": "Period low",
    "dashboard.quota.trendHigh": "Period high",
    "dashboard.quota.trendSamples": "Samples",
    "dashboard.quota.trendDanger": "Critical ≤20%",
    "dashboard.quota.trendFootnote":
      "The line shows the window's remaining % (= 100 − used): it drops with usage and jumps back to 100 when the window resets; points are joined by sample time, gaps are not connected.",

    // ---- Reset sequence (future resetAt, ascending) ----
    "dashboard.quota.resetTitle": "Reset timeline",
    "dashboard.quota.timelineOrder": "Earliest reset first",
    "dashboard.quota.timelineNext": "Next",
    "dashboard.quota.resetEmpty": "No windows with an upcoming reset",
    "dashboard.quota.resetIn": "in {time}",

    // Footer scope note (data source / granularity / retention / risk bins)
    "dashboard.quota.footnote":
      "Local samples are kept for 90 days and grouped by account or credential. Overall reserve averages the remaining percentages across enabled quota windows. Balance-only services are excluded. Up to 20% is Critical, and above 20% through 50% is Low.",
    "dashboard.quota.grokMonthlyFootnote":
      "This Grok bill has no monthly limit listed, so only spending is shown.",

    // ===== Sync & devices page (wide window): local status card / device
    // table / server data management =====
    // Relative time (same wording as the panel's sync.* keys, kept separate
    // for this page's context)
    "dashboard.sync.never": "never",
    "dashboard.sync.justNow": "just now",
    "dashboard.sync.minAgo": "{n} min ago",
    "dashboard.sync.hourAgo": "{n} h ago",
    "dashboard.sync.dayAgo": "{n} d ago",
    // No-data placeholder (last_seen_at missing / null: old server or
    // snapshot-only devices)
    "dashboard.sync.noData": "—",

    // ---- Section 1: local sync status card ----
    "dashboard.sync.statusTitle": "This machine",
    "dashboard.sync.stateEnabled": "Running",
    "dashboard.sync.statePaused": "Paused",
    "dashboard.sync.fieldServer": "Server",
    "dashboard.sync.fieldIdentity": "Identity",
    "dashboard.sync.fieldPing": "Reachability",
    "dashboard.sync.fieldLastSync": "Last sync",
    "dashboard.sync.fieldPending": "Pending upload",
    "dashboard.sync.pendingCount": "{count} records",
    "dashboard.sync.pingOk": "OK",
    "dashboard.sync.pingUnreachable": "Unreachable",
    "dashboard.sync.pingDisabled": "Not enabled",
    "dashboard.sync.pingDisabledHint":
      "No device registered, no server to probe",
    "dashboard.sync.mode": "Sync mode",
    "dashboard.sync.manual": "Manual",
    "dashboard.sync.auto": "Auto",
    "dashboard.sync.interval": "Interval (s)",
    // Flash after mode/interval are saved on change
    "dashboard.sync.modeSaved": "Saved",
    "dashboard.sync.syncNow": "Sync now",
    "dashboard.sync.syncing": "Syncing…",
    // Disable reason (title) for "Sync now" while paused
    "dashboard.sync.syncPausedHint":
      "Sync is paused; resume sync to upload manually",
    "dashboard.sync.pause": "Pause sync",
    "dashboard.sync.resume": "Resume sync",
    "dashboard.sync.disconnect": "Disconnect",
    "dashboard.sync.uploaded": "Uploaded {count} records",
    // Registration guide (form card shown before registering)
    "dashboard.sync.registerTitle": "Connect to a sync server",
    "dashboard.sync.registerDesc":
      "Enter your self-hosted server address and master token to register this machine; sync starts automatically afterwards and uploads full history.",
    "dashboard.sync.serverUrl": "Server URL",
    "dashboard.sync.masterToken": "Master token",
    "dashboard.sync.deviceName": "Device name",
    "dashboard.sync.register": "Connect & register",
    "dashboard.sync.registering": "Connecting…",
    // Any address without https:// (bare addresses get http:// prepended by
    // the backend) is flagged as cleartext
    "dashboard.sync.httpWarn":
      "Cleartext transfer: this address does not use HTTPS; prefer a LAN or an HTTPS reverse proxy.",

    // ---- Section 2: server device table (unlocked by master token) ----
    "dashboard.sync.devicesTitle": "Server devices",
    "dashboard.sync.devicesSub": "{count} devices · {records} records",
    "dashboard.sync.colDevice": "Device",
    "dashboard.sync.colDeviceId": "Device ID",
    "dashboard.sync.colRegistered": "Registered",
    "dashboard.sync.colLastSeen": "Last active",
    "dashboard.sync.lastSeenHint":
      "Data time of the device's latest request record (missing on old servers or snapshot-only devices)",
    "dashboard.sync.colRecords": "Records",
    "dashboard.sync.recordsHint":
      "Request records only, quota snapshots excluded",
    "dashboard.sync.colOps": "Actions",
    "dashboard.sync.localBadge": "This machine",
    "dashboard.sync.rename": "Rename",
    "dashboard.sync.merge": "Merge",
    "dashboard.sync.deleteData": "Wipe data",
    // Hover titles for the merge / wipe-data buttons (bare button labels
    // carry no semantics)
    "dashboard.sync.mergeHint":
      "Click to open a dialog and pick a target device (this machine included): all data of this device moves into the target, then this device itself is deleted — irreversible. Useful for cleaning up a machine that ended up registered twice.",
    "dashboard.sync.deleteDataHint":
      "Clear the usage data this device stored on the server (records and quota snapshots); its registration and other devices are unaffected.",
    // Operations note above the device table (weak hint covering all three
    // action buttons)
    "dashboard.sync.devicesOpsHint":
      "Rename: change the display name only. Merge: click, then pick a target device in the dialog (this machine included); the device's data moves into the target and the device itself is deleted. Wipe data: clear that device's usage data on the server.",
    "dashboard.sync.devicesEmpty":
      "No devices found; try refreshing. If the server was just reset, re-register this machine.",
    "dashboard.sync.devicesError": "Failed to load devices: {error}",
    "dashboard.sync.masterLabel": "Master token",
    "dashboard.sync.masterHint":
      "Device management and data cleanup require the master token (found in the server startup log). It lives only in this page's memory and is gone once you leave the page.",
    "dashboard.sync.masterPlaceholder":
      "Paste the master token to unlock management",
    "dashboard.sync.masterNeeded": "Enter the master token first",
    // Weak hint at the top of section 3 while locked (paired with the
    // disabled buttons, not just titles)
    "dashboard.sync.masterLockedHint":
      "Enter the master token above to manage data cleanup",
    // Rename dialog
    "dashboard.sync.renameTitle": "Rename device",
    "dashboard.sync.renameDesc": "Rename \"{name} ({id})\" (1-32 chars).",
    // Merge dialog
    "dashboard.sync.mergeTitle": "Merge devices",
    "dashboard.sync.mergeDesc":
      "Merge {count} records of \"{name} ({id})\" into:",
    "dashboard.sync.mergeTarget": "Target device",
    "dashboard.sync.mergeWarn":
      "All data of this device (the one you clicked in the list, i.e. the source), records and quota snapshots alike, moves into the target device you choose above; the source device is then deleted — irreversible. If the source device is still registered on a machine, disconnect and re-register there.",
    "dashboard.sync.mergeConfirm": "Merge",
    "dashboard.sync.merged": "Merged {count} records into \"{name}\"",

    // ---- Section 3: server data management ----
    "dashboard.sync.dataTitle": "Server data management",
    // Scope note at the top of section 3: these ops act on server-side
    // aggregated data only
    "dashboard.sync.dataHint":
      "The operations below clean up aggregated data on the sync server (records and quota snapshots uploaded by all devices). Data on this machine is untouched, and every action asks you to confirm first.",
    "dashboard.sync.totalRecords": "{count} records total",
    "dashboard.sync.autoCleanup": "Auto cleanup",
    // Sub-caption for the auto-cleanup toggle (days input is always visible:
    // make clear the keep-days is customizable)
    "dashboard.sync.autoCleanupHint":
      "When on, the server automatically deletes data older than the keep-days setting once a day (the value is yours to set — enter 90 to keep only the last 90 days), keeping its database from growing without bound. Off by default.",
    "dashboard.sync.on": "On",
    "dashboard.sync.off": "Off",
    "dashboard.sync.keepDays": "Days to keep",
    "dashboard.sync.cleanByTime": "Clean by age",
    // Sub-captions for the three dangerous operations (next to each button)
    "dashboard.sync.cleanByTimeHint":
      "Immediately deletes remote data older than the chosen number of days across all devices — a one-time action.",
    "dashboard.sync.clearAll": "Clear all",
    "dashboard.sync.clearAllHint":
      "Deletes all usage data on the server; device registrations are kept. Note: uploaded history will not re-upload, so the \"All devices\" view in the main window loses those remote records.",
    "dashboard.sync.reset": "Reset server",
    "dashboard.sync.resetHint":
      "Deletes all data and removes every device registration (factory reset). Afterwards, every device must re-register before it can sync again.",
    "dashboard.sync.cleanupError": "Failed to load cleanup status: {error}",
    // Flash after the auto-cleanup switch / keep-days are saved
    "dashboard.sync.autoCleanupSaved": "Auto cleanup updated",
    "dashboard.sync.deleted": "Deleted {count} records",
    "dashboard.sync.deletedBoth":
      "Deleted {records} records and {devices} devices",

    // ---- Confirm dialogs (disconnect / wipe device / clean by age / clear
    // all / reset) ----
    // Confirm-button labels are named per action (escalating severity:
    // disconnect keeps no data loss and uses the normal primary button)
    "dashboard.sync.confirmDisconnectTitle": "Disconnect",
    "dashboard.sync.confirmDisconnectDesc":
      "Clears this machine's sync credentials and upload cursors (server data is kept). After re-registering, the full history uploads again.",
    "dashboard.sync.confirmDisconnect": "Disconnect",
    "dashboard.sync.confirmDeviceTitle": "Wipe device data",
    "dashboard.sync.confirmDeviceDesc":
      "Deletes only this device's data on the server (all of its records and quota snapshots) — irreversible. The device registration itself is kept.",
    "dashboard.sync.confirmDelete": "Delete",
    "dashboard.sync.confirmBeforeTitle": "Clean by age",
    "dashboard.sync.confirmBeforeDesc":
      "Deletes all data older than {days} days (records and snapshots) — irreversible. Data on this machine is untouched, but uploaded history will not re-upload.",
    "dashboard.sync.confirmClean": "Clean",
    "dashboard.sync.confirmAllTitle": "Clear all",
    "dashboard.sync.confirmAllDesc":
      "Clears usage data of every device (device registrations are kept) — irreversible. Data on this machine is untouched, but uploaded history will not re-upload.",
    "dashboard.sync.confirmClear": "Clear",
    "dashboard.sync.confirmResetTitle": "Reset server",
    "dashboard.sync.confirmResetDesc":
      "Clears all data and removes every device's registration (including this machine's), returning the server to its initial state. Every device, including this one, must re-register before it can sync again. Irreversible.",
    "dashboard.sync.confirmReset": "Reset",

    // ---- Dedicated retry state when the config cannot be read (prevents a
    // registered user from being misled into re-registering) ----
    "dashboard.sync.errorTitle": "Failed to load",
    "dashboard.sync.errorReason": "Reason: {error}",
    "dashboard.sync.retry": "Reload",
    "dashboard.sync.corruptTitle": "Sync settings are corrupted",
    "dashboard.sync.recover": "Recover sync settings",
    "dashboard.sync.confirmRecoverDesc":
      "Recovery backs up the damaged settings and preserves local usage and server records. Then use the original server address and Master Token to register this device again.",
    "dashboard.sync.confirmRecover": "Back up and recover",
    "dashboard.sync.recovered": "Damaged settings backed up. Reconnect to your sync server.",
    "dashboard.sync.recoverFailed": "Could not recover sync settings: {error}",

    // ===== Credentials & accounts page (wide window): ZCode snapshots + other-source credential overview =====
    // Time words (never/justNow/…) and the no-data dash reuse dashboard.sync.* above.
    // Whole-page retry state (both data sources failed with no data at all)
    "dashboard.accounts.errorTitle": "Failed to load",
    "dashboard.accounts.errorReason": "Reason: {error}",
    "dashboard.accounts.retry": "Reload",

    // ---- Section 1: ZCode accounts (accounts.rs snapshot system) ----
    "dashboard.accounts.zcodeTitle": "ZCode accounts",
    "dashboard.accounts.zcodeSub": "{count} snapshots",
    "dashboard.accounts.autoCaptureHint":
      "While the app is running, new ZCode logins are captured automatically every minute; you can also click \"Capture current login\" to save one now. Snapshots stay on this machine only and are never synced.",
    "dashboard.accounts.capture": "Capture current login",
    "dashboard.accounts.capturing": "Capturing…",
    "dashboard.accounts.capturedNew": "New account snapshot saved ✓",
    "dashboard.accounts.capturedUpdate": "Snapshot updated ✓",
    "dashboard.accounts.currentLogin": "Current login",
    "dashboard.accounts.unknown": "Unrecognized",
    "dashboard.accounts.colName": "Account",
    "dashboard.accounts.colProvider": "Login provider",
    "dashboard.accounts.colUpdated": "Captured/updated",
    "dashboard.accounts.colOps": "Actions",
    "dashboard.accounts.currentBadge": "Current",
    "dashboard.accounts.switch": "Switch",
    "dashboard.accounts.switching": "Switching…",
    "dashboard.accounts.rename": "Rename",
    "dashboard.accounts.renameSave": "Save",
    "dashboard.accounts.renameCount": "{n}/32",
    "dashboard.accounts.delete": "Delete",
    "dashboard.accounts.deleting": "Deleting…",
    "dashboard.accounts.empty":
      "No account snapshots yet. Log in to an account in the ZCode client and it will be saved as a snapshot automatically (or click \"Capture current login\"); capture another account later to switch between them in one click.",
    "dashboard.accounts.accountsError": "Failed to load accounts: {error}",
    "dashboard.accounts.switched": "Switched to \"{name}\" ✓",
    "dashboard.accounts.relaunchFail": " (ZCode relaunch failed, please open it manually)",
    "dashboard.accounts.renamed": "Renamed to \"{name}\"",
    "dashboard.accounts.deleted": "Deleted snapshot \"{name}\"",
    "dashboard.accounts.confirmSwitchTitle": "Switch account",
    "dashboard.accounts.confirmSwitchDesc":
      "ZCode will quit and relaunch with the login of \"{name}\". The current login is backed up first and rolled back automatically on failure.",
    "dashboard.accounts.confirmSwitch": "Switch login",
    "dashboard.accounts.confirmDeleteTitle": "Delete account snapshot",
    "dashboard.accounts.confirmDeleteDesc":
      "Only the snapshot stored by this app is deleted; the ZCode login is not affected. If it belongs to the current login account, auto-capture (when enabled) will recreate it from the current login within about a minute.",
    "dashboard.accounts.confirmDelete": "Delete",

    // ---- Auto switch (unattended toggle + smart pick, migrated from the
    //      panel's AccountsCard): semantics match settings.accountsAuto*
    //      (both share the autoSwitch.ts picker), wording mirrors the panel
    //      verbatim under the page's own dashboard.accounts.auto* keys ----
    "dashboard.accounts.autoPick": "Smart switch",
    "dashboard.accounts.autoConfirmTitle": "Smart-switch to \"{name}\"",
    "dashboard.accounts.autoSummary": "5h {h5}% left · Wk {wk}% left",
    "dashboard.accounts.autoReasonReady":
      "Both 5h and weekly quotas available, with the best combined headroom",
    "dashboard.accounts.autoReasonWait":
      "All accounts' 5h quotas are exhausted; this account's 5h quota resets first (in ~{min} min)",
    "dashboard.accounts.autoReasonWaitNoTime":
      "All accounts' 5h quotas are exhausted; picked the account whose 5h quota resets sooner",
    "dashboard.accounts.autoNoTarget":
      "No suitable account to switch to: other accounts failed to query or their weekly quotas are exhausted",
    "dashboard.accounts.autoSingle":
      "Only one account — no other account to switch to",
    "dashboard.accounts.autoNoData": "Quota data not ready yet, please retry later",
    "dashboard.accounts.autoToggle": "Auto-switch when 5h quota is exhausted",
    "dashboard.accounts.autoToggleHint":
      "When the current account's 5h quota runs out, automatically switch to an available account and relaunch ZCode. Interrupted tasks must be resumed manually from the ZCode task list.",
    "dashboard.accounts.autoLinuxUnsupported":
      "Account switching is not supported on this platform",
    "dashboard.accounts.autoLogOk": "{time} auto-switched to \"{name}\"",
    "dashboard.accounts.autoLogFail":
      "{time} auto-switch failed: no available account",

    // ---- Section 3: other-source credential overview (read-only, no HTTP) ----
    "dashboard.accounts.overviewTitle": "Other sources",
    "dashboard.accounts.overviewSub":
      "{count}/{total} sources with local credentials",
    "dashboard.accounts.overviewHint":
      "Read-only overview of the local login/credential files of each agent source. For safety, credential contents are never shown and no online checks are performed.",
    "dashboard.accounts.colSource": "Source",
    "dashboard.accounts.colAccount": "Account",
    "dashboard.accounts.colKind": "Credential type",
    "dashboard.accounts.colPath": "Credential file",
    "dashboard.accounts.colModified": "Last modified",
    "dashboard.accounts.colStatus": "Status",
    "dashboard.accounts.kindOauth": "OAuth",
    "dashboard.accounts.kindApiKey": "API Key",
    "dashboard.accounts.kindUnknown": "Unknown",
    "dashboard.accounts.statusMissing": "Not detected",
    "dashboard.accounts.statusFound": "Detected",
    "dashboard.accounts.sourceError": "Read failed",
    "dashboard.accounts.overviewError":
      "Failed to load credential overview: {error}",

    // ---- Section 2: manual credentials (saved in this app, editable) ----
    "dashboard.accounts.manualTitle": "Manual credentials",
    "dashboard.accounts.manualSub": "{count} credentials",
    "dashboard.accounts.manualHint":
      "New credentials are encrypted locally using keys in your system credential store. Existing files are upgraded on first access. Unlock the store and reload if prompted.",
    "dashboard.accounts.manualService": "Service",
    "dashboard.accounts.manualColSecret": "Key",
    "dashboard.accounts.manualColCheck": "Last check",
    "dashboard.accounts.manualEmpty":
      "No manual credentials yet. Click \"Add credential\" in the top right — subscriptions and balances can be checked even without the official CLI installed.",
    "dashboard.accounts.manualLoadError": "Failed to load credentials: {error}",

    // ===== Pricing page (wide window) =====
    "dashboard.pricing.currencyLabel": "Currency",
    "dashboard.pricing.cny": "¥ CNY",
    "dashboard.pricing.usd": "$ USD",
    // View-only currency switch for this page (the global currency derives
    // from the interface language; there is no manual switch)
    "dashboard.pricing.currencyViewOnly": "this page only",
    "dashboard.pricing.currencyViewOnlyHint":
      "View-only for this page; does not change the global currency (the global currency follows the interface language: Chinese ¥ / English $).",
    // Unsaved-changes hint + Save button dirty label
    "dashboard.pricing.dirtyHint": "{count} unsaved",
    "dashboard.pricing.remoteUpdated":
      "Prices were updated on another device. Different models are merged; for the same model the last write wins.",
    "dashboard.pricing.saveDirty": "Save *",
    // Light confirmation after applying price updates
    "dashboard.pricing.appliedCount": "Applied {count}",
    "dashboard.pricing.unitHint":
      "Unit: $/million tokens. CNY is converted for display at rate {rate}.",
    "dashboard.pricing.fxRefresh": "Refresh FX rate",
    "dashboard.pricing.fxRefreshing": "Updating…",
    "dashboard.pricing.checkUpdates": "Check price updates",
    "dashboard.pricing.syncModelsdev": "Sync from models.dev",
    "dashboard.pricing.syncing": "Syncing…",
    "dashboard.pricing.syncFailHint":
      "configure a network proxy in Settings and retry",
    "dashboard.pricing.upToDate": "Up to date ✓",
    "dashboard.pricing.missingCount": "{count} models unpriced",
    "dashboard.pricing.tableTitle": "Model prices",
    "dashboard.pricing.tableSub":
      "Input / output / cache read in $ per million tokens; click Save to persist edits",
    "dashboard.pricing.searchPlaceholder": "Search model ID / display name",
    "dashboard.pricing.filterEmpty": "No matching models",
    "dashboard.pricing.count": "{n} models",
    "dashboard.pricing.colModel": "Model",
    "dashboard.pricing.colInput": "Input",
    "dashboard.pricing.colOutput": "Output",
    "dashboard.pricing.colCacheRead": "Cache read",
    "dashboard.pricing.colSource": "Source",
    "dashboard.pricing.colActions": "Actions",
    "dashboard.pricing.sourceConfigured": "Priced",
    "dashboard.pricing.sourceUnpriced": "Unpriced",
    "dashboard.pricing.sourceManual": "Manual",
    "dashboard.pricing.removeModel": "Remove from list",
    "dashboard.pricing.removeConfirmDesc":
      "Removes the model from the list and records it as hidden — restore it anytime under \"Hidden models\" below.",
    "dashboard.pricing.addTitle": "Add model price",
    "dashboard.pricing.addIdLabel": "Model ID",
    "dashboard.pricing.addPlaceholder": "e.g. glm-5.4-flash",
    "dashboard.pricing.add": "Add",
    "dashboard.pricing.addEmptyId": "Enter a model ID",
    "dashboard.pricing.addExists":
      "This model is already listed (case / invisible-character variants count as the same model)",
    "dashboard.pricing.hiddenTitle": "Hidden models",
    "dashboard.pricing.hiddenCount": "{count} models hidden",
    "dashboard.pricing.hiddenCountOne": "1 model hidden",
    "dashboard.pricing.restore": "Restore",
    "dashboard.pricing.noModels":
      "No model data yet. Make sure some usage has been recorded, or add a model price manually.",
    "dashboard.pricing.footnote":
      "Prices are a local unit-price configuration used only for this app's cost estimates (not a billable amount); applying reference prices never overwrites unselected entries.",
    // Full-page pricing load error (e.g. corrupt pricing.json) with retry; model
    // list failures do not block rendering and fall back to an empty list
    "dashboard.pricing.loadErrorTitle": "Failed to load",
    "dashboard.pricing.loadErrorReason": "Reason: {error}",
    "dashboard.pricing.retry": "Reload",
    "dashboard.pricing.modelsLoadFailed":
      "Failed to load the model list; continuing with an empty list: {error}",

    // ===== Price diff panel (built-in reference / models.dev) =====
    "dashboard.pricing.diffTitle": "Price updates · built-in reference",
    "dashboard.pricing.diffTitleModelsdev": "Price updates · models.dev",
    "dashboard.pricing.diffHint":
      "Reference comparison is offline. Items marked ≈ matched a base model by variant name; please confirm before applying.",
    "dashboard.pricing.diffHintModelsdev":
      "Official vendor prices from models.dev (whitelisted vendors only, no proxy channels). Items marked ≈ still matched a base model by variant name; please confirm before applying.",
    "dashboard.pricing.modelsdevFetchedAt": "Data fetched: {time}",
    "dashboard.pricing.modelsdevFromCache": "cached (offline)",
    "dashboard.pricing.missingWarn":
      "{count} models are in use but have no price (cost counted as 0):",
    "dashboard.pricing.addPriceBelow":
      "Add prices manually in the model list below",
    "dashboard.pricing.badgeNew": "New",
    "dashboard.pricing.badgeChanged": "Changed",
    "dashboard.pricing.refFrom":
      "Reference price taken from base model {model} (same family variant); confirm before applying",
    "dashboard.pricing.old": "old",
    "dashboard.pricing.unpriced": "unpriced",
    "dashboard.pricing.noDiff": "No differences, prices are up to date",
    "dashboard.pricing.collapse": "Collapse",
    "dashboard.pricing.applying": "Applying…",
    "dashboard.pricing.applySelected": "Apply selected",
    "dashboard.pricing.applySelectedCount": "Apply selected ({count})",

    // ===== Settings page: language / theme / currency / auto capture / HUD bar =====
    // Each row = title + short hint (what it does) + control (segmented or switch)
    "dashboard.settings.desc":
      "Language, appearance, currency and always-on feature toggles; app-level settings (autostart, proxy, shortcut, exchange rate, data sources and the floating panel) now live here only — changes apply instantly and sync across windows.",
    // ① Language
    "dashboard.settings.language": "Language",
    "dashboard.settings.languageHint":
      "UI display language; the panel and the main window switch together.",
    "dashboard.settings.languageZh": "中文",
    "dashboard.settings.languageEn": "English",
    // ② Theme
    "dashboard.settings.theme": "Appearance",
    "dashboard.settings.themeHint":
      "Light / dark look; \"Follow system\" tracks your OS dark-mode setting automatically.",
    "dashboard.settings.themeLight": "Light",
    "dashboard.settings.themeDark": "Dark",
    "dashboard.settings.themeSystem": "Follow system",
    // ③ Currency (global conversion scope; default = pre-upgrade language-follow)
    "dashboard.settings.currency": "Currency",
    "dashboard.settings.currencyHint":
      "Single currency used for cost conversion on every page and in the menu-bar title; defaults to the UI language (zh ¥ / en $), a manual pick pins all pages to it.",
    "dashboard.settings.currencyFollow": "Follow language",
    "dashboard.settings.currencyCny": "¥ CNY",
    "dashboard.settings.currencyUsd": "$ USD",
    // ④ Auto capture of new ZCode logins (accounts.rs background poll, default on)
    "dashboard.settings.autoCapture": "Auto-capture new logins",
    "dashboard.settings.autoCaptureHint":
      "While the app runs, checks once a minute for a new ZCode login and saves it as an account snapshot; turning it off keeps manual capture on the Credentials page. Takes effect within a minute, no restart needed.",
    // ⑤ HUD bar (same config as the tray menu / panel button)
    "dashboard.settings.hudBar": "Dynamic island",
    "dashboard.settings.hudBarHint":
      "The top-center dynamic island that expands on hover; shares its on/off state with the tray menu and the panel header button.",
    // ⑥ Island settings entry (reopen path when mouse passthrough hides the context menu)
    "dashboard.settings.islandSettings": "Island Settings",
    "dashboard.settings.islandSettingsHint":
      "Adjust the island's position, opacity, mouse passthrough, and panels in its dedicated settings window; once passthrough is on, reopen it from here.",
    "dashboard.settings.islandSettingsOpen": "Open Island Settings",

    // ===== Three sections migrated from the panel settings page: group
    //      titles + data-source guidance. Row wording reuses settings.*
    //      (entries kept shared although the panel entry points are gone) =====
    "dashboard.settings.groupGeneral": "General",
    "dashboard.settings.groupPanel": "Floating Panel",
    "dashboard.settings.groupSources": "Data Sources",
    "dashboard.settings.sourcesAddHint":
      "Add or manage service credentials on the Credentials & Accounts page.",
    "dashboard.settings.sourcesGoAccounts": "Open Credentials & Accounts",

    // ===== About page: brand / check for updates / project links & license =====
    // Updates run in the panel (the Update resource's rid is only valid in the
    // panel webview); this page reads/writes state via the cross-window event
    // bridge (updaterEvents.ts / updaterBridge.ts). Result / ready / failure
    // wording mirrors the panel's settings.* update block verbatim.
    "dashboard.about.updateTitle": "Software update",
    "dashboard.about.checkUpdate": "Check update",
    "dashboard.about.checking": "Checking…",
    "dashboard.about.upToDate": "Up to date",
    "dashboard.about.backgroundDownloading":
      "Downloading new version {v} in the background",
    "dashboard.about.downloading": "Downloading {pct}%",
    // Same values as the panel's settings.updateReady / settings.restartUpdate
    "dashboard.about.updateReady": "Version {v} is downloaded — restart to apply",
    "dashboard.about.restartUpdate": "Restart to update",
    "dashboard.about.readyShort": "Ready",
    "dashboard.about.openDownloadPage": "Open download page",
    "dashboard.about.installing": "Installing…",
    "dashboard.about.updateFailed": "Update failed: {msg}",
    // Fallback when the panel does not respond: "Check update" clicked but no
    // state broadcast arrived within 3s (the trailing "or" leads into the
    // inline "Open download page" button, same as the zh copy)
    "dashboard.about.panelUnresponsive":
      "The panel did not respond — try again later, or",
    // Dashboard-specific update hint (the panel's settings.updateHint mentions
    // a settings-entry red dot that only exists in the panel, so this window
    // gets its own copy without that claim)
    "dashboard.about.updateHint":
      "Checks hourly and downloads in the background; once ready, restart to install right from here. Updates are signature-checked. zh UI prefers Gitee, en prefers GitHub, with automatic fallback.",
    // Project & info (title + de-emphasized scheme-less path subtitle; the
    // paths themselves are not translated)
    "dashboard.about.linksTitle": "Project & info",
    "dashboard.about.linkGitHub": "GitHub repository",
    "dashboard.about.linkGitee": "Gitee repository",
    "dashboard.about.linkReleases": "Releases",
    "dashboard.about.linkIssues": "Report an issue",
    // Read-only info rows (value literals: MIT / stack / data dir unlocalized)
    "dashboard.about.infoLicense": "License",
    "dashboard.about.infoStack": "Tech stack",
    "dashboard.about.infoDataDir": "Local data directory",
    "dashboard.about.infoDataDirHint":
      "Data stays on this machine in this folder by default; it is only uploaded after multi-device sync is enabled.",

    "dashboard.logs.rangeLabel": "Time range",
    // Header auto-refresh interval (Off / Real-time / 5s / 10s / 30s / 60s,
    // default 30s): the compact trigger shows only the active option (+ a
    // clock icon), the full sentence lives in title/aria-label
    "dashboard.logs.autoRefresh": "Auto-refresh",
    "dashboard.logs.autoRefreshOff": "Off",
    "dashboard.logs.autoRefreshRealtime": "Real-time",
    "dashboard.logs.autoRefreshSec": "{n}s",
    "dashboard.logs.autoRefreshHint": "Auto-refresh interval: {value}",
    "dashboard.logs.sourceLabel": "Source",
    "dashboard.logs.sourceAll": "All sources",
    "dashboard.logs.modelLabel": "Model",
    "dashboard.logs.modelAll": "All models",
    // Header device dropdown (all / local / each remote device; own preference
    // zbar-logs-device). "All" and bare "local" reuse dashboard.overview.scope.*
    "dashboard.logs.deviceLabel": "Device",
    "dashboard.logs.deviceLocalName": "{name} (this device)",
    "dashboard.logs.deviceHint": "Device filter: {value}",
    "dashboard.logs.metricsRequests": "Total requests",
    "dashboard.logs.metricsCost": "Total cost",
    "dashboard.logs.metricsCostHint":
      "Nothing priced in this range (models here have no price configured)",
    "dashboard.logs.metricsCacheHit": "Cache hit rate",
    "dashboard.logs.metricsCacheHint":
      "Cache-read tokens ÷ input tokens (merged per source convention; shown as — when there is no input)",
    // Token triplet (total / input / output): compact values; the hint entries
    // are pure caliber notes (no numbers) — the component prefixes the exact
    // number (exactCount) to build the title ("exact · note"; the dash state
    // shows the note alone), same "exact value in title" precedent as the
    // table's cacheCellTitle. The per-source input scope difference must live
    // in the title (see src-tauri/src/request_logs.rs "Summary metrics":
    // included sources count cache reads inside input, separate sources keep
    // them in own columns)
    "dashboard.logs.metricsTokensTotal": "Total tokens",
    "dashboard.logs.metricsTokensTotalHint":
      "Input + output + cache combined (all-scope total; summed per source recording convention)",
    "dashboard.logs.metricsInputTokens": "Input",
    "dashboard.logs.metricsInputTokensHint":
      "Input tokens (scope varies by source: ZCode / Codex / DSH / OpenCode / MiniMax already include cache reads, Claude / Kimi exclude cache read/write)",
    "dashboard.logs.metricsOutputTokens": "Output",
    "dashboard.logs.metricsOutputTokensHint":
      "Output tokens (per source recording convention)",
    "dashboard.logs.metricsOutputShare": "Output share",
    "dashboard.logs.metricsOutputShareHint": "Output tokens ÷ total tokens (— when total is zero)",
    "dashboard.logs.tableTitle": "Request details",
    "dashboard.logs.localOnly": "This machine only",
    "dashboard.logs.colTime": "Time",
    "dashboard.logs.colSource": "Source",
    "dashboard.logs.colModel": "Model",
    "dashboard.logs.colInput": "Input",
    "dashboard.logs.colOutput": "Output",
    "dashboard.logs.colCache": "Cache hit rate",
    "dashboard.logs.cacheCellTitle":
      "Cache read {read} · cache write {write}",
    "dashboard.logs.colCost": "Cost",
    "dashboard.logs.colDuration": "Duration",
    "dashboard.logs.colTtft": "TTFT",
    "dashboard.logs.colSpeed": "Speed",
    "dashboard.logs.colStatus": "Status",
    "dashboard.logs.statusUnknownTitle": "Request status is unavailable",
    // Model-speed page table columns (speed percentiles / TTFT / duration /
    // input-output / success reuse the speed.* keys from the stats dict)
    "dashboard.speed.colRank": "Rank",
    "dashboard.speed.colProvider": "Channel",
    "dashboard.speed.colSamples": "Samples",
    // Rank column always shows the speed rank (independent of sort column)
    "dashboard.speed.rankHint":
      "Ranked by P50 output speed within the current source filter (independent of the sort column; rows without speed samples are unranked)",
    // Percentile semantics on the sortable speed column headers (title)
    "dashboard.speed.p10Hint": "P10 of output speed (boundary of the slowest 10%), tok/s",
    "dashboard.speed.p50Hint": "P50 median of output speed (half of requests are faster), tok/s",
    "dashboard.speed.p90Hint": "P90 of output speed (90% of requests are faster), tok/s",
    // Summary metric row scope hints (titles)
    "dashboard.speed.metricRequestsHint":
      "Total requests across groups in the window (all-devices scope includes other devices)",
    "dashboard.speed.metricSuccessHint":
      "Group success rates weighted by local requests (remote rows carry no status and are excluded)",
    // Source-filtered empty state (LogsPage model-empty precedent)
    "dashboard.speed.emptySourceTitle":
      "No model requests for this source in the range",
    "dashboard.speed.emptySourceHint":
      "Source {source} has no requests in the selected time range",
    "dashboard.speed.clearSource": "Clear source filter",
    // Input/output columns: total-scope hints (header title) + per-request avg
    "dashboard.speed.inTotalHint":
      "Total input tokens in the window (input includes cache reads)",
    "dashboard.speed.outTotalHint": "Total output tokens in the window",
    "dashboard.speed.avgPerRequest": "avg {v}/request",
    "dashboard.logs.rowHint": "Click a row for details",
    "dashboard.logs.cellNoData": "No data",
    // Remote-suffixed entries are for remote rows (all-devices scope): their
    // synced records simply carry no such columns, so the wording must not
    // point at "session records". Claude/Codex-suffixed entries are for
    // import-library rows and explain which timing event is missing.
    "dashboard.logs.noDurationTitle":
      "This source's session records contain no duration data",
    "dashboard.logs.noDurationRemoteTitle":
      "Remote devices' synced records contain no duration data",
    "dashboard.logs.noDurationClaudeTitle":
      "No request start found in the logs (the record predates the backfill range, or that version left no usable clue)",
    "dashboard.logs.noDurationCodexTitle":
      "No request start found in the Codex session logs",
    "dashboard.logs.noTtftTitle":
      "This source's session records contain no TTFT data",
    "dashboard.logs.noTtftRemoteTitle":
      "Remote devices' synced records contain no TTFT data",
    "dashboard.logs.noTtftClaudeTitle":
      "The logs do not record a first-output time (the reply starts with text or a tool call and has no stream timing)",
    "dashboard.logs.noTtftCodexTitle":
      "The Codex session logs do not record a first-output time (older version, or the response contained only tool calls)",
    "dashboard.logs.noSpeedTitle":
      "No usable timing data, or this row's timing is inconsistent, so no speed can be computed",
    // Request-status badge next to the time cell: error rows show the error
    // code (or "Failed" without one), cancelled shows "Cancelled", retried-
    // and-succeeded rows show the attempt count; hover titles spell out the
    // full meaning. statusOk is only used by the drawer's status row (unknown
    // / in-flight rows show no badge in the table)
    "dashboard.logs.statusFailed": "Failed",
    "dashboard.logs.statusCancelled": "Cancelled",
    "dashboard.logs.statusOk": "Succeeded",
    "dashboard.logs.statusRetry": "Retried {n}",
    "dashboard.logs.statusErrorTitle": "Request failed with error code {code}",
    "dashboard.logs.statusErrorNoCodeTitle": "Request failed",
    "dashboard.logs.statusErrorRetryTitle":
      "Request failed with error code {code}; retried {n} times before that",
    "dashboard.logs.statusErrorRetryTitleOne":
      "Request failed with error code {code}; retried 1 time before that",
    "dashboard.logs.statusErrorRetryNoCodeTitle":
      "Request failed; retried {n} times before that",
    "dashboard.logs.statusErrorRetryNoCodeTitleOne":
      "Request failed; retried 1 time before that",
    "dashboard.logs.statusCancelledTitle": "Request was cancelled",
    "dashboard.logs.statusRetryTitle":
      "Succeeded after {n} retries, last error code {code}",
    "dashboard.logs.statusRetryTitleOne":
      "Succeeded after 1 retry, last error code {code}",
    "dashboard.logs.statusRetryNoCodeTitle": "Succeeded after {n} retries",
    "dashboard.logs.statusRetryNoCodeTitleOne": "Succeeded after 1 retry",
    // ≈ marker (timing_estimated): the request start was inferred from session logs
    "dashboard.logs.timingEstimatedHint":
      "≈ means the request start was inferred from session logs rather than precisely recorded; duration and TTFT are approximations",
    "dashboard.logs.unpriced": "Unpriced",
    "dashboard.logs.unpricedHint":
      "This model has no price configured; cost counted as 0",
    "dashboard.logs.export": "Export",
    "dashboard.logs.exporting": "Exporting…",
    "dashboard.logs.exportCsv": "Export CSV",
    "dashboard.logs.exportJson": "Export JSON",
    "dashboard.logs.exported": "Exported: {path}",
    "dashboard.logs.exportTruncated":
      "(capped at {n} rows; only the first {n} were exported)",
    "dashboard.logs.exportFailed": "Export failed: {msg}",
    "dashboard.logs.emptyTitle": "No requests in this time range",
    "dashboard.logs.emptyHint":
      "Try another time range or source.\nSources that are not installed or never used do not appear here.",
    "dashboard.logs.emptyModelTitle":
      "No requests for this model under the current filters",
    "dashboard.logs.emptyModelHint":
      "No requests for \"{model}\" in the current source / time range. Clear the model filter to see all models.",
    "dashboard.logs.clearModel": "Clear model filter",
    // Device-filter empty state (specific-device scope, table empty): dedicated
    // title naming the device + one-click back to all devices; does not replace
    // the unreachable hint bar above (that one explains the fetch failure)
    "dashboard.logs.emptyDeviceTitle": "No requests from {name} in this range",
    "dashboard.logs.emptyDeviceHint":
      "No records from this device in the current source / time range. View all devices to see every device's records.",
    "dashboard.logs.viewAllDevices": "View all devices",
    "dashboard.logs.pageEmptyHint":
      "No data on this page — it may be beyond the record range; go back a page.",
    "dashboard.logs.errorTitle": "Failed to load",
    "dashboard.logs.errorReason": "Reason: {error}",
    "dashboard.logs.retry": "Reload",
    "dashboard.logs.partialFailures":
      "Some sources could not be read this time, so data may be incomplete: {names}",
    // Remote lane failure (unreachable / sync off / legacy server 404) gets its
    // own bar spelling out the consequence instead of joining the names above
    "dashboard.logs.remoteDegraded":
      "Remote data is unreachable; only this machine's records are shown",
    "dashboard.logs.remoteUnreachableDevice":
      "Remote device data is unreachable; no records were fetched for this device",
    "dashboard.logs.pagePrev": "Prev",
    "dashboard.logs.pageNext": "Next",
    "dashboard.logs.pageInfo": "Page {page} / {total}",
    "dashboard.logs.pageTotal": "{n} requests",
    "dashboard.logs.detailTitle": "Request details",
    "dashboard.logs.close": "Close",
    "dashboard.logs.detailBasic": "Basic",
    "dashboard.logs.detailSource": "Source",
    // Device ownership of remote rows (device_id brought back from the server
    // under the all-devices scope); local rows don't show this line
    "dashboard.logs.detailDevice": "Device",
    "dashboard.logs.detailModel": "Model",
    "dashboard.logs.detailProvider": "Provider",
    "dashboard.logs.detailSession": "Session ID",
    "dashboard.logs.detailProject": "Project",
    // Drawer status & retries (retry row only when retry_count > 0; unknown
    // status shows "—")
    "dashboard.logs.detailStatus": "Status",
    "dashboard.logs.detailStatusFailed": "Failed (error code {code})",
    "dashboard.logs.detailRetry": "Retries",
    "dashboard.logs.detailRetryValue": "{n} times, last error code {code}",
    "dashboard.logs.detailRetryValueNoCode": "{n} times",
    "dashboard.logs.detailTokens": "Token breakdown",
    "dashboard.logs.detailInput": "Input",
    "dashboard.logs.detailOutput": "Output",
    "dashboard.logs.detailCacheRead": "Cache read",
    "dashboard.logs.detailCacheWrite": "Cache write",
    "dashboard.logs.detailReasoning": "Reasoning",
    "dashboard.logs.detailTotal": "Total",
    "dashboard.logs.detailCost": "Cost",
    "dashboard.logs.detailEquivalent": "Equivalent cost (reference)",
    "dashboard.logs.detailEquivalentHint":
      "What the same tokens would cost on other models; defaults to the most-used models in the current range and can be edited. Built-in reference prices, estimate only and not part of local billing",
    "dashboard.logs.detailEquivalentAdd": "Add comparison model",
    "dashboard.logs.detailEquivalentRemove": "Remove comparison model",
    "dashboard.logs.detailEquivalentEmpty":
      "No comparison models yet — add one below",
    "dashboard.logs.detailEquivalentSearch": "Search models…",
    "dashboard.logs.detailEquivalentNoMatch": "No matching models",
    "dashboard.logs.detailEquivalentFresh":
      "Reference prices: models.dev live table · synced {time}",
    "dashboard.logs.detailEquivalentStale":
      "Reference prices: built-in snapshot (never synced online)",
    "dashboard.logs.detailPerf": "Performance",
    "dashboard.logs.detailDuration": "Duration",
    "dashboard.logs.detailTtft": "TTFT",
    "dashboard.logs.speedRequestAverage": "Request avg.",
    "dashboard.logs.speedStream": "Stream rate",
    "dashboard.logs.speedFirstTokenEstimate": "TTFT estimate",
    "dashboard.logs.speedFirstTokenEstimateHint":
      "Divides output tokens by the time from the database’s first token to request completion. Some tool arguments may have streamed before that timestamp.",
    "dashboard.logs.speedApproxHint":
      "Stream timing is unavailable. The request average divides output tokens by total request time, including the wait for the first output.",
    "dashboard.logs.speedStreamHint":
      "Measured from the first observed output to request completion. Includes text, reasoning and tool arguments. Chunking and buffering affect the observed rate.",
    "dashboard.logs.speedDshStreamHint":
      "Measured between the first and last stream events recorded by DSH. The wait before the first stream event is excluded.",
    // Claude/Codex stream-rate hints: the timing evidence comes from the
    // importer's first-output → completion span in the session logs, distinct
    // from DSH's stream events and the generic client-observed wording
    "dashboard.logs.speedClaudeStreamHint":
      "Measured from the first output time to the end of the reply in the session logs. Includes text, reasoning and tool arguments.",
    "dashboard.logs.speedCodexStreamHint":
      "Measured from the first output item's start to the end of the reply in the session logs. Includes text, reasoning and tool-call arguments.",

    // ===== Custom time range (shared range control of the three pages) =====
    // Trigger shows the active preset name, or the "MM-DD ~ MM-DD" summary when
    // a custom range is applied (with a calendar icon and an accent outline);
    // the panel's preset row mirrors each page's existing presets
    "dashboard.customRange": "Custom",
    "dashboard.customRange.title": "Time range",
    "dashboard.customRange.selectedHint": "Custom range {range} (click to edit)",
    "dashboard.customRange.presets": "Quick ranges",
    "dashboard.customRange.start": "Start date",
    "dashboard.customRange.end": "End date",
    // Placeholder while that end of the range has not been picked yet
    "dashboard.customRange.empty": "Not set",
    "dashboard.customRange.apply": "Apply",
    "dashboard.customRange.cancel": "Cancel",
    // Calendar month navigation (accessible name + tooltip)
    "dashboard.customRange.prevMonth": "Previous month",
    "dashboard.customRange.nextMonth": "Next month",
    "dashboard.customRange.thisMonth": "Back to current month",
    // Earliest selectable date (page specific: fetch window / snapshot retention)
    "dashboard.customRange.minHint": "Earliest date: {date}",
    "dashboard.customRange.errorIncomplete": "Pick both a start and an end date",
    "dashboard.customRange.errorOrder":
      "Start date cannot be later than the end date",
    "dashboard.customRange.errorOutOfRange":
      "Selected dates are outside the available range",
  } satisfies typeof dashboard),
};
