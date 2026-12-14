//! Qoder（大模型积分订阅）额度查询模块。
//!
//! 凭证型：kind=cookie 的 secret 是用户从浏览器复制的 Cookie 请求头（或整段
//! Copy as cURL 粘贴，由 cookie_util::normalize_cookie_secret 归一），按
//! Chrome 浏览器仿真头请求用量接口。host 按凭证 region 分流：
//! - `region == Some("global")` → https://qoder.com（国际站）
//! - 其余（None 或 "cn"）→ https://qoder.com.cn（中国站，默认）
//!
//! 数据来源：GET {host}/api/v2/me/usages/big_model_credits，头为
//! chrome_like_headers 产物 + `X-Requested-With: XMLHttpRequest` +
//! `Bx-V: 2.5.35`（Origin 用所选站点根，Referer 用 {host}/account/usage）。
//!
//! 响应字段 camelCase/snake_case 双兼容（每对都试）：
//! `{"totalQuota":{"quotaSummary":{"usedValue":30,"limitValue":100,
//!   "remainingValue":70,"usagePercentage":30,"unit":"credits"}},
//!  "sharedQuota":{...同构...},"nextResetAt":"2030-10-27T00:00:00Z"}`
//! - 先在各自积分池内补足已用量，再合并同单位的完整读数。
//!   两项 usage_percentage 不可直接相加，合并池按合并后 used/limit 重算；
//! - nextResetAt|next_reset_at 支持 ISO-8601 或 epoch 秒/毫秒（自适应）。
//!
//! 成员池明确为零时，额外查询同站点 /sash/api/v2/me/usage 的团队资源包。
//! 团队积分 qoder_org 仅供本机展示。普通积分 credits 优先服务端
//! usage_percentage（缺失时 used/limit*100），used/total 原始数值带上。
//! 401/403 → expired「会话已失效，请重新登录 qoder.com 后更新 Cookie」；
//! 缺 quotaSummary 结构 → error「响应格式无法解析」。
//!
//! 工程纪律（对齐 minimax.rs）：网络 ureq 同步 + 15s 超时 + resolve_proxy，
//! 调用方 spawn_blocking；解析纯函数可单测；错误消息中文且不含 secret；
//! Cookie 值不进任何日志。

use crate::cookie_util::{chrome_like_headers, normalize_cookie_secret, parse_time_flexible};
use crate::provider_credentials::CredentialQuerySnapshot;
use crate::provider_quota::{
    flatten_response, get_any, now_ms, parse_flexible_f64, quota_http_builder, ProviderQuotaEntry,
    ProviderQuotaWindow, QUOTA_TIMEOUT_SECS,
};

/// region → 站点根 URL（纯函数，便于单测）：global 走国际站 qoder.com，
/// 其余（None/"cn"/未知值）默认中国站 qoder.com.cn。
fn host_for_region(region: Option<&str>) -> &'static str {
    if region == Some("global") {
        "https://qoder.com"
    } else {
        "https://qoder.com.cn"
    }
}

/// 逐凭证查询 Qoder 大模型积分（串行；单凭证失败产出 error/expired 条目，
/// 不阻塞其他凭证）。只消费 kind=cookie 的凭证，由 provider_quota 骨架分发。
pub(crate) fn fetch_quota_entries(
    snapshots: &[CredentialQuerySnapshot],
) -> Vec<ProviderQuotaEntry> {
    let agent = quota_http_builder(QUOTA_TIMEOUT_SECS).redirects(0).build();
    snapshots
        .iter()
        .filter(|cred| cred.kind == "cookie")
        .map(|cred| {
            // Cookie 内容支持裸串 / 整段 cURL 粘贴，查询时归一（保存原样）
            let cookie = normalize_cookie_secret(&cred.secret);
            let host = host_for_region(cred.region.as_deref());
            let raw = if cookie.is_empty() {
                Err("未能从粘贴内容中解析出 Cookie，请重新复制请求头或 cURL 命令".to_string())
            } else if !matches_site(&cred.secret, host) {
                Err("请求站点与所选区域不符，请核对 Qoder 区域".into())
            } else {
                fetch_raw(
                    &agent,
                    host,
                    &cookie,
                    "/api/v2/me/usages/big_model_credits",
                    QUOTA_TIMEOUT_SECS,
                )
            };
            let member = entry_from_raw(&cred.id, &cred.label, &raw);
            with_team_credits(member, || {
                let (200, Some(body)) =
                    fetch_raw(&agent, host, &cookie, "/sash/api/v2/me/usage", 3).ok()?
                else {
                    return None;
                };
                serde_json::from_str(&body).ok()
            })
        })
        .collect()
}

// Only use the selected site. For a copied cURL command, check the target
// before normalizing away the origin. Plain Cookie headers rely on the region.
fn matches_site(secret: &str, host: &str) -> bool {
    let mut args = secret.split_whitespace();
    if !args
        .next()
        .is_some_and(|arg| arg.eq_ignore_ascii_case("curl"))
    {
        return true;
    }
    let mut found = false;
    for arg in args {
        let arg = arg.trim_start_matches("--url=").trim_matches(['\'', '"']);
        if arg.starts_with("http://") || arg.starts_with("https://") {
            let Ok(url) = tauri::Url::parse(arg) else {
                return false;
            };
            if url.origin().ascii_serialization() != host
                || !url.username().is_empty()
                || url.password().is_some()
            {
                return false;
            }
            found = true;
        }
    }
    found
}

/// 单凭证查询（网络层）：GET 选定站点，
/// 浏览器仿真头 + XHR 标记。返回展平的 (HTTP 状态码, 响应体)；网络层彻底
/// 失败返回 Err（中文原因，不含 secret）。解析交给 entry_from_raw 纯函数。
fn fetch_raw(
    agent: &ureq::Agent,
    host: &str,
    cookie: &str,
    path: &str,
    timeout: u64,
) -> Result<(u16, Option<String>), String> {
    let mut req = agent
        .get(&format!("{host}{path}"))
        .timeout(std::time::Duration::from_secs(timeout));
    for (name, value) in chrome_like_headers(cookie, host, &format!("{host}/account/usage")) {
        req = req.set(&name, &value);
    }
    let resp = req
        .set("X-Requested-With", "XMLHttpRequest")
        .set("Bx-V", "2.5.35")
        .call();
    flatten_response(resp).map_err(|e| format!("Qoder 额度{e}"))
}

/// quotaSummary 的内存形态（双兼容键归一后）。
struct SummaryFields {
    used: Option<f64>,
    limit: Option<f64>,
    percentage: Option<f64>,
    unit: Option<String>,
}

/// 从 quota 对象（totalQuota / sharedQuota）取 quotaSummary 字段组
///（纯函数）：quotaSummary|quota_summary 缺失或非对象 → None。
fn summary_fields(quota: &serde_json::Value) -> Option<SummaryFields> {
    let summary = get_any(quota, &["quotaSummary", "quota_summary"]).filter(|s| s.is_object())?;
    let count = |keys: &[&str]| -> Option<Option<f64>> {
        let Some(v) = get_any(summary, keys) else {
            return Some(None);
        };
        parse_flexible_f64(v).filter(|x| *x >= 0.0).map(Some)
    };
    let limit = count(&["limitValue", "limit_value"])?;
    let remaining = count(&["remainingValue", "remaining_value"])?;
    let used =
        count(&["usedValue", "used_value"])?.or_else(|| limit.zip(remaining).map(|(l, r)| l - r));
    let percentage = count(&["usagePercentage", "usage_percentage"])?.map(|p| p.min(100.0));
    if remaining.zip(limit).is_some_and(|(r, l)| r > l)
        || (limit == Some(0.0) && used.is_some_and(|u| u > 0.0))
        || (used.is_none() && percentage.is_none())
    {
        return None;
    }
    Some(SummaryFields {
        used,
        limit,
        percentage,
        unit: summary
            .get("unit")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(str::to_string),
    })
}

impl SummaryFields {
    fn merge(self, shared: Self) -> Option<Self> {
        if let (Some(a), Some(b)) = (&self.unit, &shared.unit) {
            if !a.eq_ignore_ascii_case(b) {
                return None;
            }
        }
        let used = self.used? + shared.used?;
        let limit = self.limit? + shared.limit?;
        if !used.is_finite() || !limit.is_finite() {
            return None;
        }
        Some(Self {
            used: Some(used),
            limit: Some(limit),
            percentage: None,
            unit: self.unit.or(shared.unit),
        })
    }
}

fn reset_time(data: &serde_json::Value, keys: &[&str]) -> Option<i64> {
    get_any(data, keys)
        .and_then(parse_time_flexible)
        .filter(|ts| *ts > 0)
}

// A separate resource package is available on some Teams accounts. Never
// substitute its counters into the member's own quota history.
fn team_window(data: &serde_json::Value) -> Option<ProviderQuotaWindow> {
    let usage = data.get("qoderUsage")?;
    let package = usage.get("orgResourcePackage")?;
    if data.get("displayMode")? != "qoder"
        || usage.get("userType")? != "teams"
        || get_any(usage, &["usageType"]).is_some_and(|v| v != "credits")
        || package.get("available").is_some_and(|v| v != true)
    {
        return None;
    }
    let cap = package.get("cap")?.as_f64().filter(|n| *n > 0.0)?;
    let (used, pct) = if let Some(remaining) = get_any(package, &["remaining"]) {
        let remaining = remaining.as_f64().filter(|n| (0.0..=cap).contains(n))?;
        (Some(cap - remaining), (cap - remaining) / cap * 100.0)
    } else if usage.get("isQuotaExceeded").and_then(|v| v.as_bool()) == Some(true) {
        (None, 100.0)
    } else {
        let used = package.get("used")?.as_f64().filter(|n| *n >= 0.0)?;
        (Some(used), (used / cap * 100.0).min(100.0))
    };
    Some(ProviderQuotaWindow {
        key: "qoder_org".into(),
        title: "团队积分".into(),
        used_percent: Some(pct),
        used,
        total: Some(cap),
        unit: Some("credits".into()),
        // A member's nextResetAt does not establish a team renewal date.
        resets_at: reset_time(usage, &["refreshAt"]).or_else(|| reset_time(usage, &["expiresAt"])),
    })
}

fn with_team_credits(
    mut entry: ProviderQuotaEntry,
    fetch: impl FnOnce() -> Option<serde_json::Value>,
) -> ProviderQuotaEntry {
    let Some(member) = entry.windows.first() else {
        return entry;
    };
    if entry.status != "ok" || member.total != Some(0.0) || member.used != Some(0.0) {
        return entry;
    }
    if let Some(window) = fetch().and_then(|data| team_window(&data)) {
        entry.windows = vec![window];
        entry.plan_name = Some("Qoder Teams".into());
        entry.updated_at = now_ms();
    } else {
        entry.message = Some("成员积分上限为 0，未取得团队积分".into());
    }
    entry
}

/// 已用/总量 → 百分比（纯函数）：total 缺失或 ≤0 → None（前端只展示
/// used/total）；结果 clamp 到 0-100。
fn pct_of(used: Option<f64>, total: Option<f64>) -> Option<f64> {
    match (used, total) {
        (Some(u), Some(t)) if t > 0.0 => Some(((u / t) * 100.0).clamp(0.0, 100.0)),
        _ => None,
    }
}

/// 解析单凭证查询结果 → 展示条目（纯函数，网络无关，单测直接构造输入）。
/// 分支优先级：网络失败(error) > 401/403(expired) > 非 200(error) >
/// body 解析失败(error) > 缺 totalQuota/quotaSummary 结构(error「响应格式
/// 无法解析」) > 成功(ok + 单积分窗)。
fn entry_from_raw(
    cred_id: &str,
    label: &str,
    raw: &Result<(u16, Option<String>), String>,
) -> ProviderQuotaEntry {
    // 失败条目构造（windows 恒空；message 承载原因）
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
        return fail("error", format!("Qoder 额度{}", raw.as_ref().unwrap_err()));
    };
    // 会话被服务端拒绝：Cookie 失效（凭证卡显示「已过期」徽章）
    if *http_status == 401 || *http_status == 403 {
        return fail(
            "expired",
            "会话已失效，请重新登录 qoder.com 后更新 Cookie".to_string(),
        );
    }
    if *http_status != 200 {
        return fail("error", format!("Qoder 额度查询失败（HTTP {http_status}）"));
    }
    let Some(body) = body.as_deref() else {
        return fail("error", "Qoder 额度响应为空".to_string());
    };
    let Ok(v) = serde_json::from_str::<serde_json::Value>(body) else {
        return fail("error", "Qoder 额度响应解析失败".to_string());
    };
    let Some(total_quota) = get_any(&v, &["totalQuota", "total_quota"]).filter(|q| q.is_object())
    else {
        return fail("error", "响应格式无法解析".to_string());
    };
    let Some(total) = summary_fields(total_quota) else {
        return fail("error", "响应格式无法解析".to_string());
    };
    let total = match get_any(&v, &["sharedQuota", "shared_quota"]) {
        Some(shared) if get_any(shared, &["quotaSummary", "quota_summary"]).is_some() => {
            let Some(merged) = summary_fields(shared).and_then(|s| total.merge(s)) else {
                return fail("error", "Qoder 共享积分数据不完整，无法计算合计".into());
            };
            merged
        }
        _ => total,
    };
    let SummaryFields {
        used,
        limit,
        percentage,
        unit,
    } = total;
    let used_percent = percentage
        .filter(|_| limit != Some(0.0))
        .or_else(|| pct_of(used, limit));
    let keys = &["nextResetAt", "next_reset_at"];
    let resets_at = reset_time(&v, keys)
        .or_else(|| reset_time(total_quota, keys))
        .or_else(|| {
            reset_time(
                get_any(total_quota, &["quotaSummary", "quota_summary"])?,
                keys,
            )
        });

    ProviderQuotaEntry {
        credential_id: cred_id.to_string(),
        label: label.to_string(),
        status: "ok".to_string(),
        windows: vec![ProviderQuotaWindow {
            key: "credits".to_string(),
            title: "大模型积分".to_string(),
            used_percent,
            used,
            total: limit,
            unit: Some(unit.unwrap_or_else(|| "积分".to_string())),
            resets_at,
        }],
        balance: None,
        plan_name: None,
        message: None,
        updated_at: now_ms(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const CRED_ID: &str = "qd-1";
    const LABEL: &str = "主账号";

    fn ok_raw(body: &str) -> Result<(u16, Option<String>), String> {
        Ok((200, Some(body.to_string())))
    }

    #[test]
    fn community_quota_samples() {
        for case in crate::quota_samples::cases(include_str!("../fixtures/quota/qoder.json")) {
            let member = entry_from_raw(CRED_ID, LABEL, &ok_raw(&case.input["member"].to_string()));
            let mut called = false;
            let entry = with_team_credits(member, || {
                called = true;
                case.input.get("team").cloned()
            });
            assert_eq!(entry.status, "ok");
            assert_eq!(called, case.input.get("team").is_some());
            assert_eq!(entry.plan_name.is_some(), called);
            case.check(&entry.windows, None);
        }
    }

    #[test]
    fn team_lookup_is_bounded_to_empty_members_and_preserves_member_on_failure() {
        use serde_json::json;
        for raw in [
            Err("offline".into()),
            Ok((403, None)),
            ok_raw("{}"),
            ok_raw(r#"{"totalQuota":{"quotaSummary":{"limitValue":50,"usedValue":50}}}"#),
            ok_raw(r#"{"totalQuota":{"quotaSummary":{"usagePercentage":0}}}"#),
        ] {
            let member = entry_from_raw(CRED_ID, LABEL, &raw);
            with_team_credits(member, || panic!("unexpected second request"));
        }
        let raw = ok_raw(
            r#"{"totalQuota":{"quotaSummary":{"limitValue":0,"usedValue":0,"usagePercentage":0}}}"#,
        );
        let member = entry_from_raw(CRED_ID, LABEL, &raw);
        for bad in [
            None,
            Some(json!({})),
            Some(
                json!({"displayMode":"qoder","qoderUsage":{"userType":"personal","orgResourcePackage":{"cap":10,"used":5}}}),
            ),
            Some(
                json!({"displayMode":"qoder","qoderUsage":{"userType":"teams","orgResourcePackage":{"available":false,"cap":10,"used":5}}}),
            ),
            Some(
                json!({"displayMode":"qoder","qoderUsage":{"userType":"teams","orgResourcePackage":{"cap":10,"remaining":11}}}),
            ),
        ] {
            let result = with_team_credits(member.clone(), || bad);
            assert_eq!(result.status, "ok");
            assert_eq!(result.updated_at, member.updated_at);
            assert_eq!(result.windows[0].key, "credits");
            assert_eq!(result.windows[0].used_percent, None);
            assert!(result.message.is_some());
        }
    }

    #[test]
    fn team_does_not_inherit_the_member_reset_or_invent_used_credits() {
        let raw = ok_raw(
            r#"{"totalQuota":{"quotaSummary":{"limitValue":0,"usedValue":0}},
            "nextResetAt":"2030-01-01T00:00:00Z"}"#,
        );
        let result = with_team_credits(entry_from_raw(CRED_ID, LABEL, &raw), || {
            Some(serde_json::json!({"displayMode":"qoder","qoderUsage":{
                "userType":"teams","isQuotaExceeded":true,
                "orgResourcePackage":{"cap":100,"used":15}
            }}))
        });
        let window = &result.windows[0];
        assert_eq!(window.key, "qoder_org");
        assert_eq!(window.used_percent, Some(100.0));
        assert!(window.used.is_none());
        assert!(window.resets_at.is_none());
    }

    #[test]
    fn incomplete_or_mismatched_pools_cannot_dilute_the_percent() {
        for shared in [
            serde_json::json!({"limitValue":100}),
            serde_json::json!({"limitValue":100, "usedValue":1, "unit":"requests"}),
        ] {
            let raw = ok_raw(&serde_json::json!({
                "totalQuota":{"quotaSummary":{"limitValue":100,"usedValue":60,"unit":"credits"}},
                "sharedQuota":{"quotaSummary":shared}
            }).to_string());
            let entry = entry_from_raw(CRED_ID, LABEL, &raw);
            assert_eq!(entry.status, "error");
            assert!(entry.windows.is_empty());
        }
    }

    #[test]
    fn copied_request_must_match_the_selected_site() {
        let cn = host_for_region(Some("cn"));
        let global = host_for_region(Some("global"));
        let command = "curl 'https://qoder.com.cn/account/usage' -H 'Cookie: example=1'";
        assert!(matches_site(command, cn));
        assert!(!matches_site(command, global));
        assert!(matches_site("Cookie: example=1", global));
        assert!(!matches_site(
            "curl https://qoder.com.example.invalid/",
            global
        ));
        assert!(!matches_site(
            "curl https://qoder.com@other.invalid/",
            global
        ));
    }

    #[test]
    fn derive_each_pool_before_combining_counters() {
        let raw = ok_raw(
            r#"{"totalQuota":{"quotaSummary":{"usedValue":30,"limitValue":100}},
            "sharedQuota":{"quotaSummary":{"remainingValue":25,"limitValue":50}}}"#,
        );
        let entry = entry_from_raw(CRED_ID, LABEL, &raw);
        assert_eq!(entry.windows[0].used, Some(55.0));
        assert_eq!(entry.windows[0].total, Some(150.0));
    }

    #[test]
    fn malformed_counters_cannot_create_a_full_gauge() {
        for summary in [
            r#"{}"#,
            r#"{"limitValue":100}"#,
            r#"{"usedValue":-1,"limitValue":100}"#,
            r#"{"usedValue":"NaN","limitValue":100}"#,
            r#"{"remainingValue":20,"limitValue":10}"#,
            r#"{"usedValue":3,"limitValue":0}"#,
        ] {
            let raw = ok_raw(&format!(r#"{{"totalQuota":{{"quotaSummary":{summary}}}}}"#));
            let entry = entry_from_raw(CRED_ID, LABEL, &raw);
            assert_eq!(entry.status, "error");
            assert!(entry.windows.is_empty());
        }
    }

    /// camelCase 样例：成功路径（服务端百分比、unit、ISO-8601 重置时间）。
    #[test]
    fn parses_camel_case_sample() {
        let raw = ok_raw(
            r#"{"totalQuota":{"quotaSummary":{"usedValue":30,"limitValue":100,
               "remainingValue":70,"usagePercentage":30,"unit":"credits"}},
               "nextResetAt":"2030-10-27T05:06:07Z"}"#,
        );
        let entry = entry_from_raw(CRED_ID, LABEL, &raw);
        assert_eq!(entry.status, "ok");
        assert_eq!(entry.credential_id, CRED_ID);
        assert_eq!(entry.label, LABEL);
        assert_eq!(entry.windows.len(), 1);
        let w = &entry.windows[0];
        assert_eq!(w.key, "credits");
        assert_eq!(w.title, "大模型积分");
        assert_eq!(w.used_percent, Some(30.0)); // 服务端 usage_percentage 优先
        assert_eq!(w.used, Some(30.0));
        assert_eq!(w.total, Some(100.0));
        assert_eq!(w.unit.as_deref(), Some("credits"));
        assert_eq!(w.resets_at, Some(1_919_307_967_000)); // ISO-8601 → ms
    }

    /// snake_case 样例：字段名全换蛇形仍可解析；缺失 usage_percentage 时
    /// 按 used/limit*100 回退。
    #[test]
    fn parses_snake_case_and_percent_fallback() {
        let raw = ok_raw(
            r#"{"total_quota":{"quota_summary":{"used_value":25,"limit_value":200,
               "remaining_value":175}}}"#,
        );
        let entry = entry_from_raw(CRED_ID, LABEL, &raw);
        assert_eq!(entry.status, "ok");
        let w = &entry.windows[0];
        assert_eq!(w.used_percent, Some(12.5)); // 25/200*100 回退
        assert_eq!(w.used, Some(25.0));
        assert_eq!(w.total, Some(200.0));
        // unit 缺失 → 默认「积分」；重置时间缺失 → None
        assert_eq!(w.unit.as_deref(), Some("积分"));
        assert_eq!(w.resets_at, None);
    }

    /// sharedQuota 合并：used/limit/remaining 逐项相加；百分比按合并池重算
    ///（30/100 与 50/100 合并 → 80/200 = 40%，而非 30+50=80%）。
    #[test]
    fn shared_quota_merges_and_recomputes_percent() {
        let raw = ok_raw(
            r#"{"totalQuota":{"quotaSummary":{"usedValue":30,"limitValue":100,
               "remainingValue":70,"usagePercentage":30,"unit":"credits"}},
               "sharedQuota":{"quotaSummary":{"usedValue":50,"limitValue":100,
               "remainingValue":50,"usagePercentage":50}},
               "next_reset_at":1919289600}"#,
        );
        let entry = entry_from_raw(CRED_ID, LABEL, &raw);
        assert_eq!(entry.status, "ok");
        let w = &entry.windows[0];
        assert_eq!(w.used, Some(80.0)); // 30 + 50
        assert_eq!(w.total, Some(200.0)); // 100 + 100
        assert_eq!(w.used_percent, Some(40.0)); // 80/200 重算
        assert_eq!(w.resets_at, Some(1_919_289_600_000)); // epoch 秒 → 毫秒
    }

    /// HTTP 401/403 → expired「会话已失效，请重新登录 qoder.com 后更新
    /// Cookie」（假 Cookie 手测链路的预期分支）。
    #[test]
    fn unauthorized_maps_to_expired() {
        for status in [401u16, 403] {
            let raw = Ok((status, Some(r#"{"detail":"unauthorized"}"#.to_string())));
            let entry = entry_from_raw(CRED_ID, LABEL, &raw);
            assert_eq!(entry.status, "expired", "HTTP {status} 应判定为 expired");
            assert_eq!(
                entry.message.as_deref(),
                Some("会话已失效，请重新登录 qoder.com 后更新 Cookie")
            );
            assert!(entry.windows.is_empty());
            // 错误消息不得回显响应体（可能含敏感信息）
        }
    }

    /// 缺 totalQuota / quotaSummary 结构 → error「响应格式无法解析」。
    #[test]
    fn missing_summary_structure_maps_to_error() {
        for body in [
            r#"{"detail":"Not found."}"#,
            r#"{"totalQuota":{"other":1}}"#,
            r#"{}"#,
        ] {
            let entry = entry_from_raw(CRED_ID, LABEL, &ok_raw(body));
            assert_eq!(entry.status, "error", "body={body}");
            assert_eq!(entry.message.as_deref(), Some("响应格式无法解析"));
        }
    }

    /// 网络层失败 / 非 200 非 401/403 → error（原因透传，不含 secret）。
    #[test]
    fn network_and_server_failures_map_to_error() {
        let raw: Result<(u16, Option<String>), String> =
            Err("网络错误或服务不可用: connection timed out".to_string());
        let entry = entry_from_raw(CRED_ID, LABEL, &raw);
        assert_eq!(entry.status, "error");
        assert!(entry.message.unwrap().contains("网络错误或服务不可用"));

        let raw = Ok((500, Some("internal error".to_string())));
        let entry = entry_from_raw(CRED_ID, LABEL, &raw);
        assert_eq!(entry.status, "error");
        assert!(entry.message.unwrap().contains("500"));
    }

    /// region → 站点分流：global 国际站 qoder.com，其余默认中国站。
    #[test]
    fn region_maps_to_host() {
        assert_eq!(host_for_region(Some("global")), "https://qoder.com");
        assert_eq!(host_for_region(Some("cn")), "https://qoder.com.cn");
        assert_eq!(host_for_region(None), "https://qoder.com.cn");
        assert_eq!(host_for_region(Some("weird")), "https://qoder.com.cn");
    }

    /// 无法解析出 Cookie 的空串入参在 fetch 层即产出 error（不发起请求），
    /// 归一逻辑本身由 cookie_util 单测覆盖；这里验证非 cookie 凭证被过滤。
    #[test]
    fn non_cookie_credentials_are_skipped() {
        let snapshots = [
            CredentialQuerySnapshot {
                auth_period: None,
                id: "a".into(),
                label: "apiKey 条目".into(),
                kind: "apiKey".into(),
                secret: "sk-x".into(),
                region: None,
            },
            CredentialQuerySnapshot {
                auth_period: None,
                id: "b".into(),
                label: "cookie 条目".into(),
                kind: "cookie".into(),
                // 无法解析的 cURL → 该条目产出 error，而非 panic/跳过
                secret: "curl 'https://qoder.com' -H 'User-Agent: x'".into(),
                region: None,
            },
        ];
        let entries = fetch_quota_entries(&snapshots);
        assert_eq!(
            entries.len(),
            1,
            "apiKey 凭证不应被 cookie 型 provider 消费"
        );
        assert_eq!(entries[0].credential_id, "b");
        assert_eq!(entries[0].status, "error");
        assert!(entries[0]
            .message
            .as_ref()
            .unwrap()
            .contains("解析出 Cookie"));
    }
}
