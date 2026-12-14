// Reject unknown keys and unbounded strings before running fixture tests.
// Never include user input, file contents or parser exceptions in CI logs.
import assert from "node:assert/strict";
import { lstatSync, readFileSync, readdirSync } from "node:fs";

const dir = new URL("../src-tauri/fixtures/quota/", import.meta.url);
const object = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const fields = (spec) => (value) => object(value) && Object.entries(value).every(
  ([key, v]) => Object.hasOwn(spec, key) && spec[key](v)
);
const optional = (check) => (v) => v === null || check(v);
const oneOf = (...allowed) => (v) => allowed.includes(v);
const list = (check) => (v) => Array.isArray(v) && v.length <= 32 && v.every(check);
const amount = (v) => Number.isFinite(v) && v >= 0 && v <= 1_000_000;
const pct = (v) => amount(v) && v <= 100;
const cents = (v) => Number.isSafeInteger(v) && v >= 0 && v <= 1_000_000;
const timestamp = oneOf("2030-01-01T00:00:00Z");
const claudeWindow = { utilization: optional(pct), resets_at: optional(timestamp) };
const claude = optional(fields(claudeWindow));
const codex = optional(fields({
  used_percent: optional(pct),
  window_minutes: oneOf(300, 10080, 43200),
  resets_at: optional(oneOf(1893456000)),
}));
const demand = fields({ enabled: oneOf(true, false), remaining: amount });
const cursorAmounts = {
  used: optional(cents), limit: optional(cents), remaining: optional(cents),
};
const cursorBudget = fields({ enabled: oneOf(true, false), ...cursorAmounts });
const kimiCount = optional(fields({ limit: amount, remaining: amount, used: amount, resetTime: timestamp }));
const kimiRatio = optional(fields({
  used_ratio: (n) => typeof n === "number" && n >= 0 && n <= 1,
  reset_time: timestamp,
}));
const counter = fields({
  requests: amount, used: amount, limit: amount, remaining: amount,
  percentRemaining: pct, percentUsed: pct, nextRegenAt: timestamp, renewsAt: timestamp,
});
const goWindow = optional(fields({
  percent: optional(v => pct(v) || v === "37.5"),
  resetsAt: optional(timestamp), resets_at: optional(timestamp),
}));
const miniModels = list(fields({
  current_interval_total_count: optional(amount), current_interval_usage_count: optional(amount),
  current_interval_remaining_percent: optional(pct), end_time: oneOf(1893456000, 1893456000000),
  current_weekly_total_count: optional(amount), current_weekly_usage_count: optional(amount),
  current_weekly_remaining_percent: optional(pct),
}));
const grokAmount = fields({ val: amount });
const grokStart = oneOf("2029-12-25T00:00:00Z", "2029-12-01T00:00:00Z");
const qoderSummary = fields({
  usedValue: amount, limitValue: amount, remainingValue: amount, usagePercentage: pct,
  used_value: amount, limit_value: amount, remaining_value: amount, usage_percentage: pct,
});
const qoderPool = fields({ quotaSummary: qoderSummary, quota_summary: qoderSummary });
const aliWindows = Object.fromEntries(
  ["per5Hour", "perFiveHour", "perWeek", "perMonth", "perBillMonth"].flatMap(prefix => [
    [prefix + "UsedQuota", amount], [prefix + "TotalQuota", amount],
    [prefix + "QuotaNextRefreshTime", timestamp],
  ])
);
const aliQuota = fields(aliWindows);
const aliFields = { ...aliWindows, codingPlanQuotaInfo: aliQuota, coding_plan_quota_info: aliQuota };
const aliInstances = list(fields({
  ...aliFields, status: oneOf("ACTIVE", "VALID", "EXPIRED", "STOPPED"),
}));
const ratio = v => amount(v) && v <= 1;
const mimoResponse = data => fields({ code: oneOf(0), data: fields(data) });
const longcatLot = fields({ status: oneOf("ACTIVE", "EXPIRED"), totalToken: amount, consumedToken: amount });
const longcatUsage = { totalToken: amount, usedToken: amount, availableToken: amount };
const stepTime = value => timestamp(value) || oneOf(0, 1893456000, 1893456000000)(value);
const copilotMeter = fields({
  isUnlimitedEntitlement: oneOf(true, false), entitlementRequests: v => v === -1 || amount(v),
  usedRequests: amount, remainingPercentage: pct, overage: amount,
  resetDate: value => timestamp(value) || value === "2030-01-01",
  usageAllowedWithExhaustedQuota: oneOf(true, false), overageAllowedWithExhaustedQuota: oneOf(true, false),
});
const copilotCredits = fields({
  credits_used: value => amount(value) || value === "37.25",
  token_based_billing: oneOf(true, false), overage_count: amount,
  quota_reset_at: oneOf(1893456000),
});
const copilotPlan = oneOf(
  "free", "individual", "pro", "proPlus", "max", "student", "business", "enterprise"
);
const copilotSku = oneOf(
  "free_limited_copilot", "free_educational_quota", "monthly_subscriber_quota",
  "no_access", "future_sku"
);
const providers = {
  copilot: {
    windows: ["premium_interactions", "chat", "completions"],
    input: fields({
      quotaSnapshots: fields({
        premium_interactions: copilotMeter, chat: copilotMeter, completions: copilotMeter,
      }),
      copilotUser: fields({
        copilot_plan: oneOf(
          "free", "individual", "individual_edu", "individual_pro", "individual_max",
          "business", "enterprise", "future_plan"
        ),
        access_type_sku: copilotSku,
        can_signup_for_limited: oneOf(true, false),
        token_based_billing: oneOf(true, false),
        quota_snapshots: fields({
          premium_interactions: copilotCredits, chat: copilotCredits, completions: copilotCredits,
        }),
      }),
    }),
  },
  longcat: {
    windows: ["quota", "fuel"],
    input: fields({
      summary: fields({ code: oneOf(0, 200), currentLot: longcatLot, data: fields({ currentLot: longcatLot }) }),
      legacy: fields({ usage: fields(longcatUsage), data: fields({ ...longcatUsage, usage: fields(longcatUsage) }) }),
      fuel: fields({ data: fields({
        totalQuota: amount, list: list(fields({ availableToken: amount, expireTime: timestamp })),
      }) }),
    }),
  },
  stepfun: {
    windows: ["hour5", "weekly", "sub_credits", "topup_credits", "credits"],
    input: fields({
      status: oneOf(1), plan_family: oneOf(1, 2),
      five_hour_usage_left_rate: ratio, weekly_usage_left_rate: ratio, weekly_usage_reset_time: stepTime,
      data: fields({ weeklyUsageLeftRate: ratio, weeklyUsageResetTime: stepTime }),
      plan_credit_rate_limit: fields({
        subscription_credit_left_rate: ratio, subscription_credit_reset_time: stepTime,
        topup_credit_left_rate: ratio, credit_buckets: list(fields({ credit_total: amount, credit_residual: amount })),
      }),
    }),
  },
  alibabatoken: {
    windows: ["credits", "hour5", "weekly", "monthly"],
    input: fields({
      team: fields({ Data: fields({
        TotalCount: amount, usedQuota: amount, totalQuota: amount,
        remainingQuota: amount, nextRefreshTime: timestamp,
      }) }),
      usage: fields({
        per5HourPercentage: optional(ratio), per5HourResetTime: timestamp,
        per1WeekPercentage: optional(ratio), per1WeekResetTime: timestamp,
        per1MonthPercentage: optional(ratio), per1MonthResetTime: timestamp,
      }),
      subscription: fields({ specCode: oneOf("standard") }),
      config: fields({ standard: fields({ monthly: amount }) }),
    }),
  },
  mimo: {
    windows: ["credits"],
    input: fields({
      api: fields({
        object: oneOf("token_plan"), period: fields({ end_at: timestamp }),
        quota: fields({ total_credits: amount, used_credits: amount, remaining_credits: amount }),
      }),
      balance: mimoResponse({ currency: oneOf("USD"), balance: amount }),
      detail: mimoResponse({ expired: oneOf(true, false), currentPeriodEnd: timestamp }),
      usage: mimoResponse({ monthUsage: fields({
        percent: ratio, items: list(fields({ used: amount, limit: amount, percent: ratio })),
      }) }),
    }),
  },
  alibaba: {
    windows: ["hour5", "weekly", "monthly"],
    input: fields({ data: fields({
      ...aliFields, codingPlanInstanceInfos: aliInstances, coding_plan_instance_infos: aliInstances,
    }) }),
  },
  qoder: {
    windows: ["credits", "qoder_org"],
    input: fields({
      member: fields({
        totalQuota: qoderPool, sharedQuota: qoderPool, total_quota: qoderPool, shared_quota: qoderPool,
        nextResetAt: timestamp, next_reset_at: timestamp,
      }),
      team: fields({ displayMode: oneOf("qoder"), qoderUsage: fields({
        userType: oneOf("teams"), usageType: oneOf("credits"), isQuotaExceeded: oneOf(true, false),
        orgResourcePackage: fields({ available: oneOf(true, false), cap: amount, remaining: amount, used: amount }),
        refreshAt: timestamp, expiresAt: timestamp,
      }) }),
    }),
  },
  grok: {
    windows: ["weekly", "monthly", "credits"],
    input: fields({
      config: fields({
        creditUsagePercent: pct, currentPeriod: fields({ start: grokStart, end: timestamp }),
        billingPeriodStart: grokStart, billingPeriodEnd: timestamp,
        onDemandUsed: grokAmount, onDemandCap: grokAmount,
      }),
      monthlyLimit: grokAmount, billingCycle: fields({ billingPeriodEnd: timestamp }),
      usage: fields({ totalUsed: grokAmount, onDemandUsed: grokAmount }),
    }),
  },
  opencodego: {
    windows: ["hour5", "weekly", "monthly"],
    input: fields({ usage: fields({ rolling: goWindow, weekly: goWindow, monthly: goWindow }) }),
  },
  minimax: {
    windows: ["interval", "weekly"],
    input: fields({ data: fields({ model_remains: miniModels }), model_remains: miniModels }),
  },
  kimi: {
    windows: ["hour5", "weekly", "monthly"],
    input: fields({
      usage: kimiCount, totalQuota: kimiCount,
      limits: optional(list(fields({
        window: fields({ duration: oneOf(300, 5, 7, 1), timeUnit: oneOf("TIME_UNIT_MINUTE", "HOUR", "DAY", "WEEK") }),
        detail: kimiCount,
      }))),
      usages: fields({
        limit_5h: kimiRatio, limit_7d: kimiRatio, limit_month_total: kimiRatio, limit_month_code: kimiRatio,
      }),
    }),
  },
  claude: {
    windows: ["hour5", "weekly", "opus_weekly", "sonnet_weekly", "extra_usage"],
    input: fields({
      five_hour: claude, seven_day: claude, seven_day_opus: claude, seven_day_sonnet: claude,
      seven_day_oauth_apps: claude,
      extra_usage: optional(fields({
        is_enabled: oneOf(true, false), currency: oneOf("USD"), utilization: optional(pct),
        used_credits: optional(amount), monthly_limit: optional(amount),
      })),
      limits: optional(list(fields({
        ...claudeWindow, weekly_scoped: oneOf(true, false),
        scope: oneOf("Opus", "Sonnet", "All models"), limit_type: oneOf("five_hour", "seven_day"),
      }))),
    }),
  },
  codex: {
    windows: ["hour5", "weekly", "codex_30d"],
    input: fields({ primary: codex, secondary: codex }),
  },
  cursor: {
    windows: ["auto", "api", "cursor_total"],
    input: fields({
      billingCycleEnd: timestamp,
      membershipType: oneOf(
        "free", "hobby", "team", "pro", "pro_plus", "pro_student", "ultra",
        "business", "enterprise", "future_plan"
      ),
      individualUsage: fields({
        overall: cursorBudget,
        plan: fields({
          enabled: oneOf(true, false), ...cursorAmounts, autoPercentUsed: optional(pct),
          apiPercentUsed: optional(pct), totalPercentUsed: optional(pct),
        }),
        onDemand: demand,
      }),
      teamUsage: fields({ pooled: cursorBudget, onDemand: demand }),
    }),
  },
  gemini: {
    windows: ["pro", "flash", "flash_lite"],
    input: fields({
      buckets: list(fields({
        modelId: oneOf("gemini-2.5-pro", "gemini-2.5-flash", "gemini-2.5-flash-lite"),
        remainingFraction: optional((v) => amount(v) && v <= 1), resetTime: timestamp,
      })),
    }),
  },
  kilo: {
    windows: ["kilo_pass"],
    input: fields({
      balance: amount,
      subscription: optional(fields({
        status: oneOf("active", "trialing", "past_due", "canceled"),
        currentPeriodBaseCreditsUsd: amount, currentPeriodBonusCreditsUsd: amount,
        currentPeriodUsageUsd: amount, nextBillingAt: timestamp,
      })),
    }),
  },
  synthetic: {
    windows: ["weekly", "hour5", "subscription", "search_hourly"],
    input: fields({
      planWeeklyLimit: counter, weeklyTokenLimit: counter, rollingFiveHourLimit: counter,
      search: fields({ hourly: counter }), subscription: counter,
    }),
  },
};

function accepts(provider, raw) {
  try {
    const cases = JSON.parse(raw);
    // Reject shadowed keys and noncanonical escapes that JSON.parse would discard.
    if (JSON.stringify(cases) !== raw.replace(/"(?:[^"\\]|\\.)*"|\s+/gu,
        (match) => match.startsWith('"') ? match : "")) return false;
    const byWindow = (check) => fields(Object.fromEntries(provider.windows.map((k) => [k, check])));
    const validate = fields({
      input: provider.input, usedPercent: byWindow(pct), resetMs: byWindow(oneOf(1893456000000)),
      balanceUsd: amount,
      ...(provider === providers.copilot ? { plan: copilotPlan, creditsUsed: amount } : {}),
    });
    return list((v) => validate(v) && object(v.input) && object(v.usedPercent)
      && Object.keys(v.resetMs ?? {}).every((key) => Object.hasOwn(v.usedPercent, key))
    )(cases) && cases.length > 0;
  } catch {
    return false;
  }
}

const names = Object.keys(providers);
const entries = readdirSync(dir);
if (entries.length !== names.length || !names.every((k) => entries.includes(k + ".json"))) {
  throw new Error("Unexpected or missing quota sample file. Check the list in check-quota-samples.mjs.");
}
let count = 0;
for (const [name, provider] of Object.entries(providers)) {
  const path = new URL(name + ".json", dir);
  const file = lstatSync(path);
  if (!file.isFile() || file.size > 32768) throw new Error("Expected a small, regular quota sample file.");
  const raw = readFileSync(path, "utf8");
  if (!accepts(provider, raw)) {
    throw new Error(name + ".json failed the sample check. Use only synthetic fields from CONTRIBUTING.md.");
  }
  count += JSON.parse(raw).length;
}

// Test the guard independently of the checked-in examples.
for (const [provider, input] of [
  [providers.copilot, { copilotUser: { quota_snapshots: { premium_interactions: { credits_used: "private" } } } }],
  [providers.copilot, { copilotUser: { quota_snapshots: { chat: { credits_used: -1 } } } }],
  [providers.copilot, { copilotUser: { quota_snapshots: { premium_interactions: { login: "private" } } } }],
  [providers.copilot, { copilotUser: { organization_list: [] } }],
  [providers.copilot, { copilotUser: { copilot_plan: "custom" } }],
  [providers.copilot, { copilotUser: { copilot_plan: 1 } }],
  [providers.copilot, { copilotUser: { access_type_sku: "private" } }],
  [providers.copilot, { copilotUser: { access_type_sku: false } }],
  [providers.copilot, { copilotUser: { can_signup_for_limited: "true" } }],
  [providers.copilot, { copilotUser: { can_signup_for_limited: 1 } }],
  [providers.copilot, { copilotUser: { token_based_billing: 1 } }],
  [providers.copilot, { login: "example", quotaSnapshots: {} }],
  [providers.copilot, { quotaSnapshots: { chat: { remainingPercentage: 101 } } }],
  [providers.copilot, { quotaSnapshots: { premium_interactions: { gitHubToken: "example" } } }],
  [providers.longcat, { summary: { data: { currentLot: { token: "example" } } } }],
  [providers.longcat, { fuel: { data: { list: [{ availableToken: -1 }] } } }],
  [providers.stepfun, { weekly_usage_left_rate: 50 }],
  [providers.stepfun, { plan_credit_rate_limit: { credit_buckets: [{ user: "example" }] } }],
  [providers.alibabatoken, { usage: { per1MonthPercentage: 25 } }],
  [providers.alibabatoken, { team: { Data: { name: "example" } } }],
  [providers.mimo, { usage: { data: { monthUsage: { percent: -1 } } } }],
  [providers.mimo, { api: { quota: { token: "example" } } }],
  [providers.alibaba, { data: { codingPlanInstanceInfos: [{ accountId: 1 }] } }],
  [providers.alibaba, { data: { codingPlanQuotaInfo: { perWeekUsedQuota: -1 } } }],
  [providers.qoder, { member: { totalQuota: { quotaSummary: { usagePercentage: 101 } } } }],
  [providers.qoder, { team: { qoderUsage: { orgResourcePackage: { name: "example" } } } }],
  [providers.grok, { config: { creditUsagePercent: -1 } }],
  [providers.grok, { config: { currentPeriod: { email: "example" } } }],
  [providers.opencodego, { usage: { weekly: { percent: "example" } } }],
  [providers.opencodego, { usage: { monthly: { token: 0 } } }],
  [providers.minimax, { model_remains: [{ current_weekly_remaining_percent: -1 }] }],
  [providers.minimax, { data: { model_remains: [{ email: "example" }] } }],
]) assert(!accepts(provider, JSON.stringify([{ input, usedPercent: {} }])));
for (const input of [
  { usages: { limit_week: { used_ratio: 0.5 } } },
  { usages: { limit_5h: { used_ratio: 25 } } },
  { usages: { limit_7d: { used_ratio: "example" } } },
  { totalQuota: { remaining: -2 } },
  { usage: { access_token: 0 } },
  { limits: [{ window: { duration: 0, timeUnit: "example" } }] },
]) assert(!accepts(providers.kimi, JSON.stringify([{ input, usedPercent: {} }])));
for (const input of [
  { seven_day_oauth_apps: { utilization: 101 } },
  { extra_usage: { currency: "example" } },
  { extra_usage: { is_enabled: "true" } },
  { extra_usage: { used_credits: "example" } },
  { extra_usage: { monthly_limit: -1 } },
  { extra_usage: { token: 0 } },
]) assert(!accepts(providers.claude, JSON.stringify([{ input, usedPercent: {} }])));
for (const bad of [
  { input: { email: "example" }, usedPercent: {} },
  { input: { membershipType: "example" }, usedPercent: {} },
  { input: { individualUsage: { plan: { token: 0 } } }, usedPercent: {} },
  { input: { individualUsage: { plan: { apiPercentUsed: "example" } } }, usedPercent: {} },
  { input: { individualUsage: { overall: { used: -1 } } }, usedPercent: {} },
  { input: { individualUsage: { overall: { limit: -1 } } }, usedPercent: {} },
  { input: { individualUsage: { overall: { remaining: -1 } } }, usedPercent: {} },
  { input: { individualUsage: { overall: { used: 1.5 } } }, usedPercent: {} },
  { input: { individualUsage: { overall: { limit: 0.5 } } }, usedPercent: {} },
  { input: { individualUsage: { overall: { remaining: 1.5 } } }, usedPercent: {} },
  { input: { individualUsage: { overall: { limit: "1000" } } }, usedPercent: {} },
  { input: { individualUsage: { overall: { enabled: "true" } } }, usedPercent: {} },
  { input: { individualUsage: { overall: { token: 0 } } }, usedPercent: {} },
  { input: { teamUsage: { pooled: { used: -1 } } }, usedPercent: {} },
  { input: { teamUsage: { pooled: { limit: -1 } } }, usedPercent: {} },
  { input: { teamUsage: { pooled: { remaining: -1 } } }, usedPercent: {} },
  { input: { teamUsage: { pooled: { used: 1.5 } } }, usedPercent: {} },
  { input: { teamUsage: { pooled: { limit: 0.5 } } }, usedPercent: {} },
  { input: { teamUsage: { pooled: { remaining: 900.5 } } }, usedPercent: {} },
  { input: { teamUsage: { pooled: { enabled: "true" } } }, usedPercent: {} },
  { input: { teamUsage: { pooled: { token: 0 } } }, usedPercent: {} },
  { input: { individualUsage: { plan: { used: -1 } } }, usedPercent: {} },
  { input: { individualUsage: { plan: { limit: -1 } } }, usedPercent: {} },
  { input: { individualUsage: { plan: { remaining: -1 } } }, usedPercent: {} },
  { input: { individualUsage: { plan: { limit: 0.5 } } }, usedPercent: {} },
  { input: {}, usedPercent: { label: 10 } },
  { input: {}, usedPercent: {}, resetMs: { api: 1893456000000 } },
]) assert(!accepts(providers.cursor, JSON.stringify([bad])));
assert(!accepts(providers.cursor, '[{"input":{"cookie":0},"input":{},"usedPercent":{}}]'));
for (const plan of ["custom", "pro-plus", "PRO", "", null, 1]) {
  assert(!accepts(providers.copilot, JSON.stringify([{ input: {}, usedPercent: {}, plan }])));
}
assert(!accepts(providers.longcat, JSON.stringify([{
  input: {}, usedPercent: {}, plan: "individual",
}])));
console.log(`Checked ${count} synthetic quota samples across ${names.length} services.`);
