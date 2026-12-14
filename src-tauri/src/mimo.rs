//! 小米 MiMo 开放平台额度查询模块。
//!
//! 凭证型（两种形态，fetch_quota_entries 按凭证 kind 分流）：
//! - kind=cookie：secret 是用户从浏览器复制的 Cookie 请求头（或整段
//!   Copy as cURL 粘贴，由 cookie_util::normalize_cookie_secret 归一）。必需
//!   cookie：`api-platform_serviceToken` + `userId`（对齐 CodexBar
//!   MiMoCookieHeader.requiredCookieNames；其余域内 cookie 一并携带）。
//! - kind=apiKey：Token Plan 专用 API Key（`tp-` 开头），见下方 B 段。
//!
//! A. Cookie 通道端点（对齐 CodexBar MiMoUsageFetcher，单一域名无区域之分，
//!    该形态下 region 字段被有意忽略）：
//! - 余额（与套餐用量分别解析）：GET `{BASE}/balance`
//! - Token 套餐详情（失败静默）：GET `{BASE}/tokenPlan/detail`
//! - Token 套餐用量（失败静默）：GET `{BASE}/tokenPlan/usage`
//!   BASE = https://platform.xiaomimimo.com/api/v1
//! 请求头（CodexBar fetchAuthenticated 照抄口径）：浏览器仿真头
//! （chrome_like_headers：Cookie / Accept / Accept-Language / Chrome UA /
//! Origin / Referer，Referer 用 #/console/balance 页）+ `x-timeZone`。
//!
//! B. kind=apiKey：Token Plan API Key 通道（对齐 CodexBar 的 Token Plan
//! API key 通道，不依赖浏览器、无需任何 Cookie）：
//! - GET `https://token-plan-{cn|sgp}.xiaomimimo.com/v1/platform/token_plan`，
//!   `Authorization: Bearer <key>`。cn = 中国大陆站（默认），sgp = 新加坡站
//!   ——取值要与 Token Plan 控制台展示的 base URL 站点一致（凭证的 region）；
//! - 响应 `{object:"token_plan", quota:{total_credits, used_credits,
//!   remaining_credits}, period:{start_at, end_at}, plan_code}`：积分计数 →
//!   「当前积分」窗（已用 / 总量 / 已用百分比，与 Cookie 通道同名窗口），
//!   period.end_at（UTC，无时区的 `yyyy-MM-dd HH:mm:ss`）→ 重置时间，
//!   plan_code → 套餐名；API 通道不含现金钱包余额（balance 留空）；
//!   total 为 0（未开通套餐）时不出窗口。
//! - 错误映射（对齐 CodexBar）：401 → expired（Key 无效）、403 → expired
//!   （非 Token Plan 专用 Key）、429 / 5xx / 其他非 200 → error。
//!
//! 响应信封 `{code: 0, message, data}`：
//! - balance：`data{balance:"12.34"(字符串数字), currency:"CNY",
//!   cashBalance, giftBalance}`（paid/granted 拆分，映射 toppedUp/granted）；
//! - tokenPlan/detail：`data{planCode, currentPeriodEnd:"yyyy-MM-dd HH:mm:ss"
//!   (UTC), expired}`（planCode → plan_name，periodEnd → 窗口重置时间）；
//! - tokenPlan/usage：`data{monthUsage:{percent(0-1), items:[{name, used,
//!   limit, percent(0-1)}]}}` 单项取该项，多个项目只取月度汇总（percent 0-1，
//!   usedPercent=percent*100）。
//!
//! 错误映射（对齐 CodexBar）：HTTP 401/403 → expired；响应体为 HTML（会话
//! 过期被重定向到登录页，ureq 自动跟随 3xx 后的落点）→ expired；信封
//! code 401/403 → expired；其他非 0 → error（带 message）。
//!
//! 工程纪律（对齐 qoder.rs）：网络 ureq 同步 + 15s 超时 + resolve_proxy，
//! 调用方 spawn_blocking；解析纯函数可单测；错误消息中文且不含 secret；
//! Cookie 值不进任何日志。

use crate::cookie_util::{chrome_like_headers, normalize_cookie_secret, parse_time_flexible};
use crate::provider_credentials::CredentialQuerySnapshot;
use crate::provider_quota::{
    flatten_response, get_any, now_ms, num_any, quota_http_agent, ProviderQuotaBalance,
    ProviderQuotaEntry, ProviderQuotaWindow,
};

/// Cookie 通道的 API 根（单一域名，无区域之分；该形态下 region 字段被有意忽略）。
const BASE: &str = "https://platform.xiaomimimo.com/api/v1";

/// Token Plan API Key 通道：两个站点（中国大陆 / 新加坡），与 Cookie 通道的
/// platform.xiaomimimo.com 是不同域名。
const TOKEN_PLAN_BASE_CN: &str = "https://token-plan-cn.xiaomimimo.com";
const TOKEN_PLAN_BASE_SGP: &str = "https://token-plan-sgp.xiaomimimo.com";
const TOKEN_PLAN_PATH: &str = "/v1/platform/token_plan";

/// 必需 cookie 名（CodexBar MiMoCookieHeader.requiredCookieNames）。
const REQUIRED_COOKIES: [&str; 2] = ["api-platform_serviceToken", "userId"];

// ============================================================
// 网络层（ureq 同步；调用方 spawn_blocking）
// ============================================================

/// 单凭证三端点的抓取结果（保留余额与用量各自的查询结果）。
struct QuotaBundle {
    balance: Result<(u16, Option<String>), String>,
    detail: Option<(u16, Option<String>)>,
    usage: Option<(u16, Option<String>)>,
}

/// 逐凭证查询 MiMo 额度（串行；单凭证失败产出 error/expired 条目，不阻塞
/// 其他凭证）。按凭证 kind 分流：apiKey → Token Plan API Key
/// 通道（中国大陆 / 新加坡站），cookie → 浏览器 Cookie 通道；其余类型不消费。
/// 由 provider_quota 骨架分发。
pub(crate) fn fetch_quota_entries(
    snapshots: &[CredentialQuerySnapshot],
) -> Vec<ProviderQuotaEntry> {
    let agent = quota_http_agent();
    snapshots
        .iter()
        .filter_map(|cred| match cred.kind.as_str() {
            "apiKey" => Some(fetch_token_plan_entry(&agent, cred)),
            "cookie" => Some(fetch_cookie_entry(&agent, cred)),
            _ => None,
        })
        .collect()
}

/// Token Plan API Key 通道：单凭证请求 + 解析（网络层与解析层分离，解析见
/// entry_from_token_plan 纯函数）。
fn fetch_token_plan_entry(
    agent: &ureq::Agent,
    cred: &CredentialQuerySnapshot,
) -> ProviderQuotaEntry {
    let url = format!("{}{}", token_plan_base(cred.region.as_deref()), TOKEN_PLAN_PATH);
    let resp = agent
        .get(&url)
        .set("Authorization", &format!("Bearer {}", cred.secret.trim()))
        .call();
    let raw = flatten_response(resp).map_err(|e| format!("MiMo Token Plan 额度{e}"));
    entry_from_token_plan(&cred.id, &cred.label, cred.region.as_deref(), &raw)
}

/// Cookie 通道：单凭证的三端点抓取 + 解析。
fn fetch_cookie_entry(
    agent: &ureq::Agent,
    cred: &CredentialQuerySnapshot,
) -> ProviderQuotaEntry {
    // Cookie 内容支持裸串 / 整段 cURL 粘贴，查询时归一（保存原样）
    let cookie = normalize_cookie_secret(&cred.secret);
    let bundle = if !has_required_cookies(&cookie) {
        QuotaBundle {
            balance: Err("缺少必需 Cookie（api-platform_serviceToken / userId）".to_string()),
            detail: None,
            usage: None,
        }
    } else {
        fetch_bundle(agent, &cookie)
    };
    entry_from_bundle(&cred.id, &cred.label, &bundle)
}

/// 抓取单凭证的三端点（balance 失败保留原始 Result 供状态判定；
/// detail/usage 对齐 CodexBar 的 `try?` 语义，任何失败静默为 None）。
fn fetch_bundle(agent: &ureq::Agent, cookie: &str) -> QuotaBundle {
    let mut bundle = QuotaBundle {
        balance: fetch_api_raw(agent, "balance", cookie),
        detail: None,
        usage: None,
    };
    if matches!(bundle.balance, Ok((401 | 403, _))) {
        return bundle;
    }
    bundle.detail = fetch_api_raw(agent, "tokenPlan/detail", cookie).ok();
    bundle.usage = fetch_api_raw(agent, "tokenPlan/usage", cookie).ok();
    bundle
}

/// 单端点请求（网络层）：GET `{BASE}/{path}`，头为浏览器仿真 + x-timeZone。
/// 返回展平的 (HTTP 状态码, 响应体)；网络层彻底失败返回 Err（中文原因，
/// 不含 secret）。解析交给 entry_from_bundle 纯函数。
fn fetch_api_raw(
    agent: &ureq::Agent,
    path: &str,
    cookie: &str,
) -> Result<(u16, Option<String>), String> {
    let mut req = agent.get(&format!("{BASE}/{path}"));
    for (name, value) in chrome_like_headers(
        cookie,
        "https://platform.xiaomimimo.com",
        "https://platform.xiaomimimo.com/#/console/balance",
    ) {
        req = req.set(&name, &value);
    }
    let resp = req.set("x-timeZone", "UTC+01:00").call();
    flatten_response(resp).map_err(|e| format!("MiMo 额度{e}"))
}

// ============================================================
// 解析纯函数（网络无关，单测直接构造输入）
// ============================================================

/// 归一后的 cookie 串是否含全部必需 cookie 名（纯函数；顺序无关，
/// 其余 cookie 共存不受影响）。
fn has_required_cookies(cookie: &str) -> bool {
    REQUIRED_COOKIES.iter().all(|required| {
        cookie.split(';').any(|part| {
            part.split_once('=').is_some_and(|(name, value)| {
                name.trim().eq_ignore_ascii_case(required) && !value.trim().is_empty()
            })
        })
    })
}

/// 信封语义判定（纯函数）：`{code, message}` 中 code 非 0 时的条目状态与
/// 原因 —— 401/403 → expired「会话已失效…」；其他 → error（带 message）。
fn envelope_failure(code: f64, message: Option<&str>) -> (String, String) {
    if code == 401.0 || code == 403.0 {
        return (
            "expired".to_string(),
            "会话已失效，请重新登录 platform.xiaomimimo.com 后更新 Cookie".to_string(),
        );
    }
    let reason = match message.map(str::trim).filter(|m| !m.is_empty()) {
        Some(m) => m.to_string(),
        None => format!("code {code}"),
    };
    ("error".to_string(), format!("MiMo 平台返回错误: {reason}"))
}

/// Keep tiny nonzero ratios intact until presentation.
fn used_percent_from_ratio(ratio: f64) -> Option<f64> {
    if !(0.0..=1.0).contains(&ratio) {
        return None;
    }
    Some(ratio * 100.0)
}

/// region → Token Plan API 根（纯函数，便于单测）："sgp" 走新加坡站，其余
/// （None / "cn" / 未知值）默认中国大陆站（与 CodexBar 的 `cn` 默认一致）。
fn token_plan_base(region: Option<&str>) -> &'static str {
    if region == Some("sgp") {
        TOKEN_PLAN_BASE_SGP
    } else {
        TOKEN_PLAN_BASE_CN
    }
}

/// Token Plan API Key 被拒（401）的过期文案（纯函数）：默认区域（走中国大陆
/// 站）附新加坡站切换提示——新加坡站的 Key 误用默认区域是最常见的「假过期」；
/// 已选新加坡站则不附加（区域无错配可能）。
fn token_plan_rejected_message(region: Option<&str>) -> String {
    if region == Some("sgp") {
        "API Key 无效或已过期".to_string()
    } else {
        "API Key 无效或已过期（新加坡站的 Key 请在编辑中把区域切换为新加坡）".to_string()
    }
}

/// Token Plan 响应的解析结果（纯数据）。
struct TokenPlan {
    total: f64,
    used: f64,
    resets_at: Option<i64>,
    plan_code: Option<String>,
}

/// Token Plan 响应体 → 积分与周期（纯函数，网络无关，单测直接构造输入）。
/// 结构对齐 CodexBar 的 mimo 插件：`object` 必须是 `token_plan`；三个积分
/// 计数必须是非负整数，且 remaining == max(0, total - used)（不自洽视为脏
/// 数据）；`period.end_at`（UTC，无时区的 `yyyy-MM-dd HH:mm:ss`）弹性解析，
/// 缺失 / 不可解析时重置时间留空（不影响积分展示）。
fn parse_token_plan(body: &str) -> Result<TokenPlan, &'static str> {
    let v: serde_json::Value =
        serde_json::from_str(body.trim()).map_err(|_| "响应解析失败")?;
    if v.get("object").and_then(|o| o.as_str()) != Some("token_plan") {
        return Err("响应格式异常（缺少 token_plan）");
    }
    let quota = get_any(&v, &["quota"])
        .filter(|q| q.is_object())
        .ok_or("响应缺少 quota 数据")?;
    // 积分计数：非负整数（小数 / 负数 / 缺失都视为脏数据）
    let count =
        |key: &str| num_any(quota, &[key]).filter(|n| *n >= 0.0 && n.fract() == 0.0);
    let total = count("total_credits").ok_or("响应缺少 total_credits")?;
    let used = count("used_credits").ok_or("响应缺少 used_credits")?;
    let remaining = count("remaining_credits").ok_or("响应缺少 remaining_credits")?;
    if remaining != (total - used).max(0.0) {
        return Err("积分数据不自洽");
    }
    let resets_at = get_any(&v, &["period"])
        .and_then(|p| get_any(p, &["end_at", "endAt"]))
        .and_then(parse_time_flexible);
    let plan_code = get_any(&v, &["plan_code", "planCode"])
        .and_then(|p| p.as_str())
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .map(str::to_string);
    Ok(TokenPlan {
        total,
        used,
        resets_at,
        plan_code,
    })
}

/// Token Plan API 响应 → 展示条目（纯函数，网络无关）。分支优先级：网络失败
/// (error) > 401/403(expired) > 429 / 5xx / 其他非 200(error) > 响应为空 /
/// 解析失败 / 结构不符 / 数据不自洽(error) > 成功(ok +「当前积分」窗 + 套餐名；
/// total 为 0 时不出窗口)。
fn entry_from_token_plan(
    cred_id: &str,
    label: &str,
    region: Option<&str>,
    raw: &Result<(u16, Option<String>), String>,
) -> ProviderQuotaEntry {
    // 失败条目构造（windows 恒空；message 承载原因，不含 secret）
    let fail = |status: &str, message: String| ProviderQuotaEntry {
        credential_id: cred_id.to_string(),
        label: label.to_string(),
        status: status.to_string(),
        windows: vec![],
        balance: None,
        plan_name: None,
        message: Some(message),
        updated_at: now_ms(),
    };

    let Ok((http_status, body)) = raw else {
        return fail("error", raw.as_ref().unwrap_err().clone());
    };
    match *http_status {
        401 => return fail("expired", token_plan_rejected_message(region)),
        403 => return fail(
            "expired",
            "API Key 无权读取 Token Plan 用量（请确认使用的是 Token Plan 专用 Key，而非普通推理 API Key）"
                .to_string(),
        ),
        429 => return fail("error", "MiMo 请求过于频繁，请稍后再试".to_string()),
        s if s >= 500 => return fail("error", format!("MiMo 服务暂不可用（HTTP {s}）")),
        s if s != 200 => {
            return fail("error", format!("MiMo Token Plan 额度查询失败（HTTP {s}）"))
        }
        _ => {}
    }
    let Some(body) = body.as_deref().filter(|b| !b.trim().is_empty()) else {
        return fail("error", "MiMo Token Plan 额度响应为空".to_string());
    };
    let plan = match parse_token_plan(body) {
        Ok(plan) => plan,
        Err(reason) => return fail("error", format!("MiMo Token Plan 额度{reason}")),
    };
    let windows = if plan.total > 0.0 {
        vec![ProviderQuotaWindow {
            key: "credits".to_string(),
            title: "当前积分".to_string(),
            // Keep the actual counts, but cap the gauge for history and sync.
            used_percent: Some((plan.used / plan.total * 100.0).min(100.0)),
            used: Some(plan.used),
            total: Some(plan.total),
            unit: Some("积分".to_string()),
            resets_at: plan.resets_at,
        }]
    } else {
        vec![]
    };
    ProviderQuotaEntry {
        credential_id: cred_id.to_string(),
        label: label.to_string(),
        status: "ok".to_string(),
        windows,
        // API 通道不含现金钱包余额
        balance: None,
        plan_name: plan.plan_code,
        message: None,
        updated_at: now_ms(),
    }
}

fn parse_balance(bundle: &QuotaBundle) -> Result<ProviderQuotaBalance, (String, String)> {
    let fail = |status: &str, message: String| Err((status.to_string(), message));
    let Ok((http_status, body)) = &bundle.balance else {
        return fail("error", format!("MiMo 额度{}", bundle.balance.as_ref().unwrap_err()));
    };
    // 会话被服务端拒绝：Cookie 失效（凭证卡显示「已过期」徽章）
    if *http_status == 401 || *http_status == 403 {
        return fail(
            "expired",
            "会话已失效，请重新登录 platform.xiaomimimo.com 后更新 Cookie".to_string(),
        );
    }
    if *http_status != 200 {
        return fail("error", format!("MiMo 额度查询失败（HTTP {http_status}）"));
    }
    let Some(body) = body.as_deref().filter(|b| !b.trim().is_empty()) else {
        return fail("error", "MiMo 额度响应为空".to_string());
    };
    let Ok(v) = serde_json::from_str::<serde_json::Value>(body) else {
        // 会话过期时 API 会 3xx 重定向到登录页（ureq 自动跟随），落点为
        // HTML——JSON 解析必失败，按会话失效处理（对齐 CodexBar 3xx →
        // loginRequired 的语义）
        if body.trim_start().starts_with('<') {
            return fail(
                "expired",
                "会话已失效，请重新登录 platform.xiaomimimo.com 后更新 Cookie".to_string(),
            );
        }
        return fail("error", "MiMo 额度响应解析失败".to_string());
    };
    // 业务信封：code != 0 按语义分流
    let code = match num_any(&v, &["code"]) {
        Some(code) => code,
        None if v.get("code").is_none() => 0.0,
        None => return fail("error", "MiMo 余额响应状态异常".into()),
    };
    if code != 0.0 {
        let message = get_any(&v, &["message"]).and_then(|m| m.as_str());
        let (status, reason) = envelope_failure(code, message);
        return fail(&status, reason);
    }
    // 余额必需字段：balance（字符串数字）+ currency
    let Some(data) = get_any(&v, &["data"]).filter(|d| d.is_object()) else {
        return fail("error", "MiMo 额度响应缺少余额数据".to_string());
    };
    let Some(amount) = num_any(data, &["balance"]) else {
        return fail("error", "MiMo 额度响应缺少余额数据".to_string());
    };
    let Some(currency) = get_any(data, &["currency"])
        .and_then(|c| c.as_str())
        .map(str::trim)
        .filter(|c| !c.is_empty())
        .map(str::to_string)
    else {
        return fail("error", "MiMo 额度响应缺少余额数据".to_string());
    };
    Ok(ProviderQuotaBalance {
        amount,
        currency,
        // paid/granted 拆分：cashBalance → toppedUp、giftBalance → granted
        granted: num_any(data, &["giftBalance"]),
        topped_up: num_any(data, &["cashBalance"]),
        total_cost: None,
        api_unavailable: None,
    })
}

fn entry_from_bundle(cred_id: &str, label: &str, bundle: &QuotaBundle) -> ProviderQuotaEntry {
    let mut entry = ProviderQuotaEntry {
        credential_id: cred_id.into(),
        label: label.into(),
        status: "ok".into(),
        windows: vec![],
        balance: None,
        plan_name: None,
        message: None,
        updated_at: now_ms(),
    };
    let balance_error = match parse_balance(bundle) {
        Ok(balance) => {
            entry.balance = Some(balance);
            None
        }
        Err((status, message)) if status == "expired" => {
            entry.status = status;
            entry.message = Some(message);
            return entry;
        }
        Err((_, message)) => Some(message),
    };
    let (name, reset, expired) = bundle.detail.as_ref()
        .and_then(|(status, body)| parse_token_plan_detail(*status, body.as_deref()))
        .unwrap_or_default();
    if !expired {
        entry.plan_name = name;
        if let Some((status, body)) = &bundle.usage {
            entry.windows.extend(parse_token_plan_usage(*status, body.as_deref(), reset));
        }
    }
    if let Some(error) = balance_error {
        if entry.windows.is_empty() {
            entry.status = "error".into();
            entry.message = Some(error);
        } else {
            entry.message = Some("MiMo 余额暂不可用，显示本次套餐用量".into());
        }
    } else if expired {
        entry.message = Some("MiMo 套餐已到期，显示当前余额".into());
    } else if entry.windows.is_empty() && entry.plan_name.is_some() {
        entry.message = Some("MiMo 套餐用量暂不可用，显示当前余额".into());
    }
    entry
}

/// tokenPlan/detail 解析（纯函数）：200 + code==0 时取
/// (planCode, currentPeriodEnd, expired)；其余（非 200 / 信封错误 / 结构变化）→ None
///（详情非致命，静默降级）。
fn parse_token_plan_detail(
    http_status: u16,
    body: Option<&str>,
) -> Option<(Option<String>, Option<i64>, bool)> {
    if http_status != 200 {
        return None;
    }
    let v = serde_json::from_str::<serde_json::Value>(body?.trim()).ok()?;
    if num_any(&v, &["code"]).unwrap_or(1.0) != 0.0 {
        return None;
    }
    let data = get_any(&v, &["data"]).filter(|d| d.is_object())?;
    let plan_code = get_any(data, &["planCode", "plan_code"])
        .and_then(|p| p.as_str())
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .map(str::to_string);
    // currentPeriodEnd："yyyy-MM-dd HH:mm:ss"（UTC 解释）等，弹性解析
    let period_end = get_any(data, &["currentPeriodEnd", "current_period_end"])
        .and_then(parse_time_flexible);
    Some((plan_code, period_end.filter(|t| *t > 0), data.get("expired").and_then(|v| v.as_bool()) == Some(true)))
}

/// A monthly aggregate and an individual item's counters can have different
/// denominators. Only combine counts from the same item.
fn parse_token_plan_usage(
    http_status: u16,
    body: Option<&str>,
    resets_at: Option<i64>,
) -> Option<ProviderQuotaWindow> {
    if http_status != 200 {
        return None;
    }
    let v = serde_json::from_str::<serde_json::Value>(body?.trim()).ok()?;
    if num_any(&v, &["code"]).unwrap_or(1.0) != 0.0 {
        return None;
    }
    let month = get_any(&v, &["data"])
        .and_then(|d| get_any(d, &["monthUsage", "month_usage"]))?;
    let item = get_any(month, &["items"])
        .and_then(|i| i.as_array())
        .filter(|items| items.len() == 1)
        .and_then(|items| items.first());
    let used = item.and_then(|it| num_any(it, &["used"])).filter(|n| *n >= 0.0);
    let total = item.and_then(|it| num_any(it, &["limit"])).filter(|n| *n > 0.0);
    let ratio = |v: &serde_json::Value| num_any(v, &["percent"]).and_then(used_percent_from_ratio);
    let item_pct = item.and_then(ratio)
        .or_else(|| used.zip(total).map(|(u, t)| (u / t * 100.0).min(100.0)));
    let used_percent = item_pct.or_else(|| ratio(month));
    if used.is_none() && used_percent.is_none() {
        return None;
    }
    let aggregate_only = item_pct.is_none() && used_percent.is_some();
    Some(ProviderQuotaWindow {
        key: "credits".to_string(),
        title: "当前积分".to_string(),
        used_percent,
        used: used.filter(|_| !aggregate_only),
        total: total.filter(|_| !aggregate_only),
        unit: Some("积分".to_string()),
        resets_at,
    })
}

// ============================================================
// 单元测试（纯函数，不联网）
// ============================================================

#[cfg(test)]
mod tests {
    use super::*;

    const CRED_ID: &str = "mimo-1";
    const LABEL: &str = "MiMo 主号";

    fn ok_raw(body: &str) -> Result<(u16, Option<String>), String> {
        Ok((200, Some(body.to_string())))
    }

    /// detail/usage 用的成功元组形态（已剥 Result，与 QuotaBundle 字段对齐）。
    fn ok_tuple(body: &str) -> (u16, Option<String>) {
        (200, Some(body.to_string()))
    }

    /// 余额 + Token 套餐样例（对齐 CodexBar 解码结构：字符串数字、0-1
    /// percent、`yyyy-MM-dd HH:mm:ss` UTC 周期结束）。
    #[test]
    fn parses_balance_and_token_plan() {
        let bundle = QuotaBundle {
            balance: ok_raw(
                r#"{"code":0,"message":"","data":{"balance":"12.34","currency":"CNY",
                   "cashBalance":"10.00","giftBalance":"2.34"}}"#,
            ),
            detail: Some(ok_tuple(
                r#"{"code":0,"message":"","data":{"planCode":"mimo_pro",
                   "currentPeriodEnd":"2030-10-27 05:06:07","expired":false}}"#,
            )),
            usage: Some(ok_tuple(
                r#"{"code":0,"message":"","data":{"monthUsage":{"percent":0.55,
                   "items":[{"name":"模型调用","used":450,"limit":1000,"percent":0.45}]}}}"#,
            )),
        };
        let entry = entry_from_bundle(CRED_ID, LABEL, &bundle);
        assert_eq!(entry.status, "ok");
        assert_eq!(entry.credential_id, CRED_ID);
        assert_eq!(entry.label, LABEL);

        // 余额：amount/currency + paid/granted 拆分（cashBalance→toppedUp）
        let balance = entry.balance.expect("余额必须产出");
        assert_eq!(balance.amount, 12.34);
        assert_eq!(balance.currency, "CNY");
        assert_eq!(balance.topped_up, Some(10.0));
        assert_eq!(balance.granted, Some(2.34));

        // Token 套餐窗：items[0] percent 0-1 → 45%
        assert_eq!(entry.windows.len(), 1);
        let w = &entry.windows[0];
        assert_eq!(w.key, "credits");
        assert_eq!(w.title, "当前积分");
        assert_eq!(w.used_percent, Some(45.0));
        assert_eq!(w.used, Some(450.0));
        assert_eq!(w.total, Some(1000.0));
        assert_eq!(w.unit.as_deref(), Some("积分"));
        // "2030-10-27 05:06:07"（无时区按 UTC）→ 毫秒
        assert_eq!(w.resets_at, Some(1_919_307_967_000));

        // planCode → plan_name
        assert_eq!(entry.plan_name.as_deref(), Some("mimo_pro"));
    }

    /// 缺必需 cookie（归一后无 serviceToken 或无 userId）→ error，不发请求。
    #[test]
    fn missing_required_cookies_maps_to_error() {
        let bundle = QuotaBundle {
            balance: Err("缺少必需 Cookie（api-platform_serviceToken / userId）".to_string()),
            detail: None,
            usage: None,
        };
        let entry = entry_from_bundle(CRED_ID, LABEL, &bundle);
        assert_eq!(entry.status, "error");
        let msg = entry.message.as_deref().unwrap_or("");
        assert!(msg.contains("api-platform_serviceToken"));
        assert!(msg.contains("userId"));

        // has_required_cookies 各形态
        assert!(has_required_cookies(
            "userId=42; api-platform_serviceToken=tok; theme=dark"
        ));
        assert!(has_required_cookies("api-platform_serviceToken=tok; userId=42"));
        assert!(!has_required_cookies("userId=42; theme=dark"));
        assert!(!has_required_cookies("api-platform_serviceToken=tok"));
        assert!(!has_required_cookies(""));
    }

    /// HTTP 401/403 与信封 code 401/403 → expired（假 Cookie 手测链路的
    /// 预期分支），文案含重新登录指引且不回显 Cookie。
    #[test]
    fn unauthorized_maps_to_expired() {
        for status in [401u16, 403] {
            let bundle = QuotaBundle {
                balance: Ok((status, Some(r#"{"detail":"unauthorized"}"#.to_string()))),
                detail: None,
                usage: None,
            };
            let entry = entry_from_bundle(CRED_ID, LABEL, &bundle);
            assert_eq!(entry.status, "expired", "HTTP {status} 应判定为 expired");
            assert_eq!(
                entry.message.as_deref(),
                Some("会话已失效，请重新登录 platform.xiaomimimo.com 后更新 Cookie")
            );
            assert!(entry.windows.is_empty());
        }
        // 信封 code 形态
        for code in [401.0, 403.0] {
            let body = serde_json::json!({ "code": code, "message": "login required" })
                .to_string();
            let bundle = QuotaBundle {
                balance: ok_raw(&body),
                detail: None,
                usage: None,
            };
            let entry = entry_from_bundle(CRED_ID, LABEL, &bundle);
            assert_eq!(entry.status, "expired", "code {code} 应判定为 expired");
        }
    }

    /// 字段弹性：数字/字符串数字余额、可选拆分缺省、items[0] percent 缺失
    /// 回退 monthUsage.percent、detail/usage 请求失败静默（仅余额条目 ok）。
    #[test]
    fn flexible_fields_and_silent_detail_usage() {
        // balance 数字形态 + 拆分缺省 + usage 仅 monthUsage.percent 回退
        let bundle = QuotaBundle {
            balance: ok_raw(
                r#"{"code":0,"message":"","data":{"balance":88.5,"currency":"CNY"}}"#,
            ),
            detail: None, // 详情请求失败 → 静默
            usage: Some(ok_tuple(
                r#"{"code":0,"message":"","data":{"monthUsage":{"percent":0.3,"items":[]}}}"#,
            )),
        };
        let entry = entry_from_bundle(CRED_ID, LABEL, &bundle);
        assert_eq!(entry.status, "ok");
        let balance = entry.balance.expect("余额必须产出");
        assert_eq!(balance.amount, 88.5);
        assert_eq!(balance.topped_up, None);
        assert_eq!(balance.granted, None);
        assert_eq!(entry.plan_name, None);
        assert_eq!(entry.windows.len(), 1);
        assert_eq!(entry.windows[0].used_percent, Some(30.0));
        assert_eq!(entry.windows[0].used, None); // items 空 → 无原始计数
        assert_eq!(entry.windows[0].resets_at, None);

        // usage 请求也失败 → 仅余额条目，无窗口，仍 ok
        let bundle = QuotaBundle {
            balance: ok_raw(
                r#"{"code":0,"message":"","data":{"balance":"1.00","currency":"CNY"}}"#,
            ),
            detail: None,
            usage: None,
        };
        let entry = entry_from_bundle(CRED_ID, LABEL, &bundle);
        assert_eq!(entry.status, "ok");
        assert!(entry.windows.is_empty());
        assert!(entry.balance.is_some());
    }

    #[test]
    fn community_quota_samples() {
        for case in crate::quota_samples::cases(include_str!("../fixtures/quota/mimo.json")) {
            let raw = |key: &str| case.input.get(key).map(|v| ok_tuple(&v.to_string()));
            let entry = if let Some(api) = raw("api") {
                entry_from_token_plan(CRED_ID, LABEL, Some("sgp"), &Ok(api))
            } else {
                entry_from_bundle(CRED_ID, LABEL, &QuotaBundle {
                    balance: raw("balance").ok_or_else(|| "offline".into()),
                    detail: raw("detail"),
                    usage: raw("usage"),
                })
            };
            assert_eq!(entry.status, "ok");
            if let Some(balance) = &entry.balance {
                assert_eq!(balance.currency, "USD");
            }
            case.check(&entry.windows, entry.balance.map(|b| b.amount));
        }
    }

    #[test]
    fn invalid_or_empty_item_does_not_create_a_quota() {
        for fields in [
            serde_json::json!({"used":-1,"limit":100}),
            serde_json::json!({"limit":100}),
            serde_json::json!({"percent":"NaN"}),
            serde_json::json!({"percent":1.5}),
        ] {
            let body = serde_json::json!({"code":0,"data":{"monthUsage":{"items":[fields]}}});
            assert!(parse_token_plan_usage(200, Some(&body.to_string()), None).is_none());
        }
    }

    #[test]
    fn wallet_outage_keeps_usable_counts_but_rejected_login_stays_expired() {
        let mut bundle = QuotaBundle {
            balance: Ok((503, None)),
            detail: None,
            usage: Some(ok_tuple(r#"{"code":0,"data":{"monthUsage":{"items":[{"used":1,"limit":200}]}}}"#)),
        };
        let result = entry_from_bundle(CRED_ID, LABEL, &bundle);
        assert_eq!(result.status, "ok");
        assert!(result.balance.is_none());
        assert!(result.message.is_some());
        assert_eq!(result.windows[0].used_percent, Some(0.5));
        bundle.balance = Ok((401, None));
        let expired = entry_from_bundle(CRED_ID, LABEL, &bundle);
        assert_eq!(expired.status, "expired");
        assert!(expired.windows.is_empty());
    }

    #[test]
    fn monthly_total_never_uses_one_of_multiple_item_limits() {
        let body = r#"{"code":0,"data":{"monthUsage":{"percent":0.2,
            "items":[{"limit":10,"used":9,"percent":0.9},{"limit":100,"used":13}]}}}"#;
        let window = parse_token_plan_usage(200, Some(body), None).unwrap();
        assert_eq!(window.used_percent, Some(20.0));
        assert!(window.used.is_none() && window.total.is_none());
    }

    /// 会话过期重定向落点（HTML）→ expired；其他信封非 0 → error 带 message。
    #[test]
    fn html_redirect_maps_expired_and_other_codes_error() {
        let bundle = QuotaBundle {
            balance: ok_raw("<!DOCTYPE html><html>login page</html>"),
            detail: None,
            usage: None,
        };
        let entry = entry_from_bundle(CRED_ID, LABEL, &bundle);
        assert_eq!(entry.status, "expired");
        assert_eq!(
            entry.message.as_deref(),
            Some("会话已失效，请重新登录 platform.xiaomimimo.com 后更新 Cookie")
        );

        let bundle = QuotaBundle {
            balance: ok_raw(r#"{"code":1001,"message":"quota query failed"}"#),
            detail: None,
            usage: None,
        };
        let entry = entry_from_bundle(CRED_ID, LABEL, &bundle);
        assert_eq!(entry.status, "error");
        let msg = entry.message.expect("error 条目必须有原因");
        assert!(msg.contains("quota query failed"), "消息应带 message: {msg}");

        // 无 message 的非 0 code → 带 code 的 error
        let bundle = QuotaBundle {
            balance: ok_raw(r#"{"code":500}"#),
            detail: None,
            usage: None,
        };
        let entry = entry_from_bundle(CRED_ID, LABEL, &bundle);
        assert_eq!(entry.status, "error");
        assert!(entry.message.unwrap().contains("500"));
    }

    /// 网络层失败 / 非 200 非 401/403 / 坏 JSON / 缺余额字段 → error。
    #[test]
    fn network_and_structure_failures_map_to_error() {
        let bundle = QuotaBundle {
            balance: Err("网络错误或服务不可用: connection timed out".to_string()),
            detail: None,
            usage: None,
        };
        let entry = entry_from_bundle(CRED_ID, LABEL, &bundle);
        assert_eq!(entry.status, "error");
        assert!(entry.message.unwrap().contains("网络错误或服务不可用"));

        for (status, body_text) in [
            (500u16, "internal".to_string()),
            (200, "not json".to_string()),
            (200, r#"{"code":0,"data":{}}"#.to_string()),          // 缺 balance
            (200, r#"{"code":0,"data":{"balance":"1"}}"#.to_string()), // 缺 currency
        ] {
            let case = format!("case ({status}, {body_text}) 应判定 error");
            let bundle = QuotaBundle {
                balance: Ok((status, Some(body_text))),
                detail: None,
                usage: None,
            };
            let entry = entry_from_bundle(CRED_ID, LABEL, &bundle);
            assert_eq!(entry.status, "error", "{case}");
        }
    }

    /// 其余类型（既非 apiKey 也非 cookie）的凭证被过滤；Cookie 通道不读
    /// region（单一域名，不同 region 值走同一 BASE）。apiKey 凭证现在走
    /// Token Plan 通道（会发起网络请求，不进本测试），其解析由下方纯函数
    /// 测试覆盖。
    #[test]
    fn other_kind_credentials_are_skipped_and_cookie_region_ignored() {
        let snapshots = [
            CredentialQuerySnapshot {
                auth_period: None,
                id: "a".into(),
                label: "token 条目".into(),
                kind: "token".into(),
                secret: "whatever".into(),
                region: Some("global".into()),
            },
            CredentialQuerySnapshot {
                auth_period: None,
                id: "b".into(),
                label: "cookie 条目".into(),
                kind: "cookie".into(),
                // 缺必需 cookie → 该条目产出 error（不发请求），而非 panic
                secret: "theme=dark; userId=42".into(),
                region: Some("cn".into()),
            },
        ];
        let entries = fetch_quota_entries(&snapshots);
        assert_eq!(entries.len(), 1, "token 型凭证不应被 MiMo 消费");
        assert_eq!(entries[0].credential_id, "b");
        assert_eq!(entries[0].status, "error");
        assert!(entries[0]
            .message
            .as_ref()
            .unwrap()
            .contains("api-platform_serviceToken"));
    }

    // ===== Token Plan API Key 通道（kind=apiKey）=====

    /// region → 站点分流：sgp 走新加坡站，其余（None / cn / 未知）默认中国大陆站
    #[test]
    fn token_plan_base_routes_sgp_and_defaults_cn() {
        assert_eq!(
            token_plan_base(Some("sgp")),
            "https://token-plan-sgp.xiaomimimo.com"
        );
        assert_eq!(
            token_plan_base(Some("cn")),
            "https://token-plan-cn.xiaomimimo.com"
        );
        assert_eq!(token_plan_base(None), "https://token-plan-cn.xiaomimimo.com");
        assert_eq!(
            token_plan_base(Some("global")),
            "https://token-plan-cn.xiaomimimo.com"
        );
    }

    /// Token Plan 样例（对齐 CodexBar mimo 插件的解码结构）
    const TOKEN_PLAN_BODY: &str = r#"{"object":"token_plan","plan_code":"mimo_tp_pro",
        "quota":{"total_credits":1000,"used_credits":450,"remaining_credits":550},
        "period":{"start_at":"2030-10-01 00:00:00","end_at":"2030-10-27 05:06:07"}}"#;

    /// 成功响应 → ok +「当前积分」窗（已用 / 总量 / 已用百分比 45% / 重置时间
    /// 按 UTC 解析）+ plan_code 套餐名；API 通道不带钱包余额
    #[test]
    fn token_plan_success_maps_credits_window() {
        let raw = ok_raw(TOKEN_PLAN_BODY);
        let entry = entry_from_token_plan(CRED_ID, LABEL, Some("cn"), &raw);
        assert_eq!(entry.status, "ok");
        assert!(entry.message.is_none());
        assert!(entry.balance.is_none(), "API 通道不含现金钱包余额");
        assert_eq!(entry.plan_name.as_deref(), Some("mimo_tp_pro"));
        assert_eq!(entry.windows.len(), 1);
        let w = &entry.windows[0];
        assert_eq!(w.key, "credits");
        assert_eq!(w.used_percent, Some(45.0));
        assert_eq!(w.used, Some(450.0));
        assert_eq!(w.total, Some(1000.0));
        assert_eq!(w.unit.as_deref(), Some("积分"));
        assert_eq!(w.resets_at, Some(1_919_307_967_000));
    }

    /// total 为 0（未开通套餐）→ 仍是 ok 条目，但不出窗口
    #[test]
    fn token_plan_zero_total_has_no_window() {
        let body = r#"{"object":"token_plan","quota":{"total_credits":0,"used_credits":0,
            "remaining_credits":0},"period":{}}"#;
        let raw = ok_raw(body);
        let entry = entry_from_token_plan(CRED_ID, LABEL, None, &raw);
        assert_eq!(entry.status, "ok");
        assert!(entry.windows.is_empty());
        assert!(entry.plan_name.is_none());
    }

    /// 脏数据统一按 error 处理：object 不符 / 积分不自洽 / 非整数 / 缺 quota / 非 JSON
    #[test]
    fn token_plan_malformed_bodies_map_to_error() {
        let cases = [
            r#"{"object":"other","quota":{"total_credits":1,"used_credits":0,"remaining_credits":1}}"#,
            r#"{"object":"token_plan","quota":{"total_credits":10,"used_credits":4,"remaining_credits":9}}"#,
            r#"{"object":"token_plan","quota":{"total_credits":10.5,"used_credits":4,"remaining_credits":6}}"#,
            r#"{"object":"token_plan"}"#,
            "not json",
        ];
        for case in cases {
            let raw = ok_raw(case);
            let entry = entry_from_token_plan(CRED_ID, LABEL, None, &raw);
            assert_eq!(entry.status, "error", "{case}");
            assert!(entry.windows.is_empty(), "{case}");
        }
    }

    /// HTTP 状态语义：401 → expired（默认区域带新加坡站切换提示，sgp 不带）；
    /// 403 → expired；429 / 5xx / 其他非 200 / 网络失败 → error
    #[test]
    fn token_plan_http_statuses_map_to_entry_status() {
        let rejected = Ok((401, None));
        let entry = entry_from_token_plan(CRED_ID, LABEL, None, &rejected);
        assert_eq!(entry.status, "expired");
        assert!(entry
            .message
            .as_deref()
            .unwrap_or_default()
            .contains("新加坡"));

        let entry = entry_from_token_plan(CRED_ID, LABEL, Some("sgp"), &rejected);
        assert_eq!(entry.status, "expired");
        assert!(!entry
            .message
            .as_deref()
            .unwrap_or_default()
            .contains("新加坡"));

        let forbidden = Ok((403, None));
        assert_eq!(
            entry_from_token_plan(CRED_ID, LABEL, None, &forbidden).status,
            "expired"
        );
        for status in [429u16, 500, 404] {
            let raw = Ok((status, None));
            let entry = entry_from_token_plan(CRED_ID, LABEL, None, &raw);
            assert_eq!(entry.status, "error", "HTTP {status}");
        }
        let network = Err("请求失败: connection timed out".to_string());
        let entry = entry_from_token_plan(CRED_ID, LABEL, None, &network);
        assert_eq!(entry.status, "error");
        assert_eq!(
            entry.message.as_deref(),
            Some("请求失败: connection timed out")
        );
    }
}
