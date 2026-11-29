//! Z.ai / 智谱 BigModel（Coding Plan 订阅）手动凭证额度查询模块。
//!
//! 目标用户：没有（或不想用）ZCode 客户端登录态的用户，在 Z.ai 页「其他账号」
//! 区手动填开放平台 API Key 后直查官方额度端点（对齐 CodexBar 的 provider
//! 口径：z.ai 用 API token 查 quota API，国内 BigModel CN 与国际 z.ai 两类 host）。
//!
//! 数据来源：GET {base}/api/monitor/usage/quota/limit，`Authorization: <API Key>`
//! （不带 Bearer 前缀，与 ZCode 登录态链路完全同构）。base 按凭证 region 分流
//! （与 minimax「默认国内」口径一致）：
//! - `region == Some("global")` → https://api.z.ai（国际站）
//! - 其余（None 或 "cn"）→ https://open.bigmodel.cn（国内站，默认）
//!
//! 网络与解析整体复用 quota::query_quota_with——这正是 ZCode 登录态额度链路
//! 在用的同端点查询函数，凭证形态一致，不另写一份请求/解析代码。代价是该
//! 函数把网络层错误展平成错误串（ureq 的 Error::Status Display 为
//! "<url>: status code <code>"），HTTP 状态码在类型上不可得，凭证被拒
//! （401/403 → expired）只能对固定短语做子串匹配（is_credential_rejected，
//! 单测固化格式；ureq 升级改格式时短语失配，降级为 error 条目，不丢条目）。
//! 不改 quota.rs 的任何错误文案（前端 QuotaPanel / SummaryTab 凭固定前缀
//! 识别登录引导分支）。
//!
//! 窗口映射（QuotaResult → ProviderQuotaWindow，key 与前端 QuotaEntryCard 的
//! WINDOW_TITLE_KEYS 已收录键对齐，无需补登记）：
//! - hour5  → key "hour5"（「5 小时」）
//! - weekly → key "weekly"（「本周」）
//! - mcp    → key "mcp"（「MCP」；MCP 月度额度，沿用产品自己的叫法。percentage
//!   为已用口径 → usedPercent；currentValue/usage → used/total，单位「次」——
//!   接口字段名 usage 语义是总额度次数，见 quota.rs QuotaLimit 的字段注释）
//! - 两个 token 窗口接口只给百分比与重置时间，无绝对值，used/total/unit 留空
//! - nextResetTime → resetsAt；level → plan_name（前端徽标，做与前端
//!   format.ts levelLabel 同款的首字母大写；label 仍用凭证 label）
//!
//! 失败处理（对齐 moonshot/minimax 先例）：网络失败/解析失败 → error
//! （message 为 query_quota_with 的中文原文，不含 secret）；401/403 →
//! expired（默认区域附加国际站切换提示——国际站 z.ai Key 误填默认国内区是
//! 最常见的「假过期」场景）；单条失败不阻塞其他凭证。

use crate::provider_credentials::CredentialQuerySnapshot;
use crate::provider_quota::{now_ms, ProviderQuotaEntry, ProviderQuotaWindow};
use crate::quota::{query_quota_with, QuotaLimit, QuotaResult};

/// region → 额度接口 base（纯函数，便于单测）：global 走国际站 z.ai，
/// 其余（None/"cn"/未知值）默认国内站 open.bigmodel.cn。
fn base_for_region(region: Option<&str>) -> &'static str {
    if region == Some("global") {
        "https://api.z.ai"
    } else {
        "https://open.bigmodel.cn"
    }
}

/// 凭证被拒（401/403）判定（纯函数，便于单测）：query_quota_with 把
/// ureq::Error 展平进错误串，其 Status 变体 Display 格式为
/// "<url>: status code <code>"（ureq 2.12，格式由单测固化样例锚定）。
fn is_credential_rejected(err: &str) -> bool {
    err.contains("status code 401") || err.contains("status code 403")
}

/// 401/403 的过期文案（纯函数，便于单测）：默认区域（None/"cn"，走国内站
/// 端点）附加国际站切换提示；global 不附加（区域无错配可能）。
fn expired_message(region: Option<&str>) -> String {
    if region == Some("global") {
        "API Key 无效或已过期".to_string()
    } else {
        "API Key 无效或已过期（如为国际站 z.ai 的 Key 请在编辑中将区域切换为国际站）".to_string()
    }
}

/// 套餐等级 → 徽标文案（纯函数，便于单测）：已知/未知等级统一做首字母
/// 大写（与前端 format.ts 的 levelLabel 观感一致），空串/纯空白视为无等级
/// 返回 None（不渲染空徽标）。
fn plan_label(level: &str) -> Option<String> {
    let level = level.trim();
    let mut chars = level.chars();
    chars.next().map(|first| {
        first.to_uppercase().collect::<String>() + chars.as_str()
    })
}

/// 单窗口构造（纯函数）：窗口标识 key 与前端 WINDOW_TITLE_KEYS 对齐，title
/// 为兜底中文（key 已收录时前端按 i18n 渲染，title 不展示）；percentage 为
/// 已用口径直接透传；有绝对值时补 used/total + 单位。
fn window_from_limit(
    key: &str,
    title: &str,
    limit: &QuotaLimit,
    abs: Option<(i64, i64, &'static str)>,
) -> ProviderQuotaWindow {
    let (used, total, unit) = match abs {
        Some((u, t, unit)) => (Some(u as f64), Some(t as f64), Some(unit.to_string())),
        None => (None, None, None),
    };
    ProviderQuotaWindow {
        key: key.to_string(),
        title: title.to_string(),
        used_percent: Some(limit.percentage as f64),
        used,
        total,
        unit,
        resets_at: limit.next_reset_time,
    }
}

/// 解析单凭证查询结果 → 展示条目（纯函数，网络无关，单测直接构造输入）。
/// 分支优先级：凭证被拒 401/403(expired) > 其他失败(error) > 成功(ok)。
fn entry_from_result(
    cred_id: &str,
    label: &str,
    region: Option<&str>,
    result: &Result<QuotaResult, String>,
) -> ProviderQuotaEntry {
    // 失败条目构造（windows 恒空、无余额；message 承载原因）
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

    let Ok(quota) = result else {
        let err = result.as_ref().unwrap_err();
        return if is_credential_rejected(err) {
            fail("expired", expired_message(region))
        } else {
            // query_quota_with 的错误串已是中文（网络/解析/业务码），不含
            // secret，原样透传
            fail("error", err.clone())
        };
    };

    let windows: Vec<ProviderQuotaWindow> = [
        quota
            .hour5
            .as_ref()
            .map(|l| window_from_limit("hour5", "5小时", l, None)),
        quota
            .weekly
            .as_ref()
            .map(|l| window_from_limit("weekly", "本周", l, None)),
        quota.mcp.as_ref().map(|l| {
            // MCP 月度额度带绝对值：currentValue=已用次数，usage=总额度次数
            // （接口字段名如此，非「已用量」，见 quota.rs QuotaLimit 注释）
            window_from_limit(
                "mcp",
                "MCP",
                l,
                match (l.current_value, l.usage) {
                    (Some(used), Some(total)) => Some((used, total, "次")),
                    _ => None,
                },
            )
        }),
    ]
    .into_iter()
    .flatten()
    .collect();

    ProviderQuotaEntry {
        credential_id: cred_id.to_string(),
        label: label.to_string(),
        status: "ok".to_string(),
        windows,
        balance: None,
        plan_name: plan_label(&quota.level),
        message: None,
        updated_at: now_ms(),
    }
}

/// 逐凭证查询 Z.ai / 智谱 Coding Plan 额度（串行；单凭证失败产出
/// error/expired 条目，不阻塞其他凭证）。由 provider_quota 骨架分发调用。
pub(crate) fn fetch_quota_entries(
    snapshots: &[CredentialQuerySnapshot],
) -> Vec<ProviderQuotaEntry> {
    snapshots
        .iter()
        .map(|cred| {
            let base = base_for_region(cred.region.as_deref());
            let result = query_quota_with(&cred.secret, base);
            entry_from_result(&cred.id, &cred.label, cred.region.as_deref(), &result)
        })
        .collect()
}

// ============================================================
// 单元测试（纯函数部分，网络无关）
// ============================================================

#[cfg(test)]
mod tests {
    use super::*;

    const CRED_ID: &str = "abc-1";
    const LABEL: &str = "主账号";

    /// token 窗口 fixture（quota.rs 的 QuotaLimit：TOKENS_LIMIT 无绝对值字段）
    fn token_limit(percentage: u32, reset: Option<i64>) -> QuotaLimit {
        QuotaLimit {
            kind: "TOKENS_LIMIT".into(),
            unit: 3,
            number: 5,
            percentage,
            next_reset_time: reset,
            current_value: None,
            usage: None,
            usage_details: None,
        }
    }

    /// MCP 月度窗口 fixture（TIME_LIMIT：带已用次数与总额度次数）
    fn mcp_limit(percentage: u32, used: i64, total: i64, reset: Option<i64>) -> QuotaLimit {
        QuotaLimit {
            kind: "TIME_LIMIT".into(),
            unit: 0,
            number: 0,
            percentage,
            next_reset_time: reset,
            current_value: Some(used),
            usage: Some(total),
            usage_details: None,
        }
    }

    fn quota_result(
        level: &str,
        hour5: Option<QuotaLimit>,
        weekly: Option<QuotaLimit>,
        mcp: Option<QuotaLimit>,
    ) -> QuotaResult {
        QuotaResult {
            level: level.into(),
            hour5,
            weekly,
            mcp,
        }
    }

    /// region → base 分流：global 走 z.ai，其余（None/"cn"/未知）默认国内站
    #[test]
    fn base_for_region_routes_global_and_default_cn() {
        assert_eq!(base_for_region(Some("global")), "https://api.z.ai");
        assert_eq!(base_for_region(Some("cn")), "https://open.bigmodel.cn");
        assert_eq!(base_for_region(None), "https://open.bigmodel.cn");
        assert_eq!(base_for_region(Some("weird")), "https://open.bigmodel.cn");
    }

    /// 凭证被拒判定：锚定 query_quota_with 错误串的真实形态（ureq 2.12 的
    /// Error::Status Display 为 "<url>: status code <code>"）。ureq 升级若改
    /// 格式，本测试先红，提示同步 is_credential_rejected 的短语。
    #[test]
    fn credential_rejected_matches_ureq_status_display() {
        let unauthorized =
            "请求额度接口失败: https://open.bigmodel.cn/api/monitor/usage/quota/limit: status code 401";
        let forbidden =
            "请求额度接口失败: https://api.z.ai/api/monitor/usage/quota/limit: status code 403";
        assert!(is_credential_rejected(unauthorized));
        assert!(is_credential_rejected(forbidden));
        // 网络层彻底失败 / 解析失败 / 业务码失败都不含状态码短语
        assert!(!is_credential_rejected(
            "请求额度接口失败: network error: connection timed out"
        ));
        assert!(!is_credential_rejected("解析额度响应失败: EOF"));
        assert!(!is_credential_rejected("额度接口返回失败"));
    }

    /// 套餐等级徽标：首字母大写、空串视为无等级
    #[test]
    fn plan_label_capitalizes_and_skips_empty() {
        assert_eq!(plan_label("pro").as_deref(), Some("Pro"));
        assert_eq!(plan_label("max").as_deref(), Some("Max"));
        assert_eq!(plan_label("ultra").as_deref(), Some("Ultra"));
        assert_eq!(plan_label("team").as_deref(), Some("Team"));
        assert_eq!(plan_label(""), None);
        assert_eq!(plan_label("   "), None);
    }

    /// 成功结果 → 三窗口映射：key 对齐前端已收录键、percentage 已用口径、
    /// MCP 绝对值带单位、重置时间透传、level 进 plan_name
    #[test]
    fn entry_from_result_maps_all_windows() {
        let result = Ok(quota_result(
            "pro",
            Some(token_limit(30, Some(1_730_000_000_000))),
            Some(token_limit(40, Some(1_730_060_000_000))),
            Some(mcp_limit(50, 120, 1000, Some(1_733_000_000_000))),
        ));
        let entry = entry_from_result(CRED_ID, LABEL, None, &result);
        assert_eq!(entry.credential_id, CRED_ID);
        assert_eq!(entry.label, LABEL);
        assert_eq!(entry.status, "ok");
        assert!(entry.message.is_none());
        assert_eq!(entry.plan_name.as_deref(), Some("Pro"));

        assert_eq!(entry.windows.len(), 3);
        let (hour5, weekly, mcp) = (
            &entry.windows[0],
            &entry.windows[1],
            &entry.windows[2],
        );
        assert_eq!(hour5.key, "hour5");
        assert_eq!(hour5.used_percent, Some(30.0));
        assert_eq!(hour5.used, None);
        assert_eq!(hour5.total, None);
        assert_eq!(hour5.resets_at, Some(1_730_000_000_000));

        assert_eq!(weekly.key, "weekly");
        assert_eq!(weekly.used_percent, Some(40.0));
        assert_eq!(weekly.resets_at, Some(1_730_060_000_000));

        // MCP：key 落在前端已收录的 "mcp"，currentValue/usage → used/total
        assert_eq!(mcp.key, "mcp");
        assert_eq!(mcp.used_percent, Some(50.0));
        assert_eq!(mcp.used, Some(120.0));
        assert_eq!(mcp.total, Some(1000.0));
        assert_eq!(mcp.unit.as_deref(), Some("次"));
        assert_eq!(mcp.resets_at, Some(1_733_000_000_000));
    }

    /// 窗口部分缺失时只产出存在的窗口；level 为空不产徽标（仍是 ok 条目）
    #[test]
    fn entry_from_result_skips_missing_windows_and_empty_level() {
        let result = Ok(quota_result(
            " ",
            None,
            Some(token_limit(40, None)),
            None,
        ));
        let entry = entry_from_result(CRED_ID, LABEL, Some("global"), &result);
        assert_eq!(entry.status, "ok");
        assert_eq!(entry.windows.len(), 1);
        assert_eq!(entry.windows[0].key, "weekly");
        // 无重置时间不产出该字段
        assert_eq!(entry.windows[0].resets_at, None);
        assert_eq!(entry.plan_name, None);
    }

    /// 401/403 → expired；默认区域附加国际站切换提示，global 不附加
    #[test]
    fn entry_from_result_marks_rejected_as_expired_with_region_hint() {
        let rejected = Err("请求额度接口失败: https://open.bigmodel.cn/api/monitor/usage/quota/limit: status code 401".to_string());
        let entry = entry_from_result(CRED_ID, LABEL, None, &rejected);
        assert_eq!(entry.status, "expired");
        assert!(entry.windows.is_empty());
        assert!(entry.plan_name.is_none());
        let msg = entry.message.as_deref().unwrap_or_default();
        assert!(msg.contains("国际站"), "默认区域应带切换提示: {msg}");

        let entry = entry_from_result(CRED_ID, LABEL, Some("cn"), &rejected);
        assert_eq!(entry.status, "expired");
        assert!(entry.message.as_deref().unwrap_or_default().contains("国际站"));

        let entry = entry_from_result(CRED_ID, LABEL, Some("global"), &rejected);
        assert_eq!(entry.status, "expired");
        assert!(!entry
            .message
            .as_deref()
            .unwrap_or_default()
            .contains("国际站"));
    }

    /// 其他失败 → error + message 原文透传（不含 secret 的中文错误串）
    #[test]
    fn entry_from_result_wraps_other_failures_as_error() {
        let network = Err("请求额度接口失败: network error: connection timed out".to_string());
        let entry = entry_from_result(CRED_ID, LABEL, None, &network);
        assert_eq!(entry.status, "error");
        assert!(entry.windows.is_empty());
        assert_eq!(
            entry.message.as_deref(),
            Some("请求额度接口失败: network error: connection timed out")
        );

        let biz = Err("额度接口返回失败".to_string());
        let entry = entry_from_result(CRED_ID, LABEL, None, &biz);
        assert_eq!(entry.status, "error");
        assert_eq!(entry.message.as_deref(), Some("额度接口返回失败"));
    }
}
