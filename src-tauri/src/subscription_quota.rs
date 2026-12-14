//! Read-only personal subscriptions. Fixed hosts, manual API keys only.
//! Kilo gateway: packages/kilo-gateway/src/api/{profile,kilo-pass}.ts
//! Synthetic: https://dev.synthetic.new/docs/synthetic/quotas and CodexBar docs/synthetic.md.
use crate::cookie_util::parse_time_flexible;
use crate::provider_credentials::CredentialQuerySnapshot;
use crate::provider_quota::{
    get_any, now_ms, num_any, quota_http_agent, ProviderQuotaBalance, ProviderQuotaEntry,
    ProviderQuotaWindow,
};
use serde_json::Value;

const KILO_BALANCE: &str = "https://api.kilo.ai/api/profile/balance";
const KILO_PASS: &str =
    "https://api.kilo.ai/api/trpc/kiloPass.getState?batch=1&input=%7B%220%22%3Anull%7D";
const SYNTHETIC: &str = "https://api.synthetic.new/v2/quotas";

#[derive(Clone, Copy)]
pub(crate) enum Service {
    Kilo,
    Synthetic,
}

#[derive(Debug)]
enum Failure {
    Http(u16),
    Network,
    Invalid,
}

type Reply = Result<Value, Failure>;

pub(crate) fn fetch(
    service: Service,
    credentials: &[CredentialQuerySnapshot],
) -> Vec<ProviderQuotaEntry> {
    let agent = quota_http_agent();
    credentials
        .iter()
        .filter(|c| c.kind == "apiKey")
        .map(|c| {
            let get = |url: &str| {
                let response = agent
                    .get(url)
                    .set("Accept", "application/json")
                    .set("Content-Type", "application/json")
                    .set("Authorization", &format!("Bearer {}", c.secret.trim()))
                    .call()
                    .map_err(|e| match e {
                        ureq::Error::Status(status, _) => Failure::Http(status),
                        _ => Failure::Network,
                    })?;
                if response.status() != 200 {
                    return Err(Failure::Http(response.status()));
                }
                response.into_json().map_err(|_| Failure::Invalid)
            };
            query(service, c, get)
        })
        .collect()
}

fn query(
    service: Service,
    c: &CredentialQuerySnapshot,
    get: impl Fn(&str) -> Reply,
) -> ProviderQuotaEntry {
    let mut entry = ProviderQuotaEntry {
        credential_id: c.id.clone(),
        label: c.label.clone(),
        status: "ok".into(),
        windows: vec![],
        balance: None,
        plan_name: None,
        message: None,
        updated_at: 0,
    };
    let result = match service {
        Service::Synthetic => get(SYNTHETIC).and_then(|body| parse_synthetic(&body, &mut entry)),
        Service::Kilo => {
            let balance = get(KILO_BALANCE);
            // Do not retry rejected keys or immediately repeat rate-limited requests.
            match balance {
                Err(e @ Failure::Http(401 | 403 | 429)) => Err(e),
                other => parse_kilo(other, get(KILO_PASS), &mut entry),
            }
        }
    };
    if let Err(failure) = result {
        entry.status = if matches!(failure, Failure::Http(401)) {
            "expired"
        } else {
            "error"
        }
        .into();
        entry.message = Some(match failure {
            Failure::Http(401) => "API Key 无效或已过期".into(),
            Failure::Http(403) => "当前账号无权查询额度（HTTP 403）".into(),
            Failure::Http(429) => "请求过于频繁，请稍后重试（HTTP 429）".into(),
            Failure::Http(status) => format!("查询额度失败（HTTP {status}）"),
            Failure::Network => "无法连接额度服务，请稍后重试".into(),
            Failure::Invalid => "未识别到可用额度，请核对套餐或更新 AgentHUD".into(),
        });
    }
    entry.updated_at = now_ms();
    entry
}

fn amount(v: &Value, names: &[&str]) -> Option<f64> {
    num_any(v, names).filter(|n| n.is_finite() && *n >= 0.0)
}

fn reset(v: &Value, keys: &[&str]) -> Option<i64> {
    keys.iter()
        .find_map(|k| parse_time_flexible(&v[*k]).filter(|t| *t > 0 && *t < 253402300800000))
}

fn parse_kilo(balance: Reply, pass: Reply, entry: &mut ProviderQuotaEntry) -> Result<(), Failure> {
    if let Ok(v) = &balance {
        entry.balance = num_any(v, &["balance"])
            .filter(|n| n.is_finite())
            .map(|amount| ProviderQuotaBalance {
                amount,
                currency: "$".into(),
                granted: None,
                topped_up: None,
                total_cost: None,
                api_unavailable: None,
            });
    }
    if let Ok(v) = &pass {
        let item = v.get(0).unwrap_or(v);
        let data = item.pointer("/result/data").unwrap_or(item);
        let root = data.get("json").unwrap_or(data);
        let sub = root.get("subscription").unwrap_or(root);
        if let Some(window) = kilo_window(sub) {
            entry.windows.push(window);
            entry.plan_name = Some(
                match sub["tier"].as_str() {
                    Some("tier_19") => "Starter",
                    Some("tier_49") => "Pro",
                    Some("tier_199") => "Expert",
                    _ => "Kilo Pass",
                }
                .into(),
            );
        }
    }
    if entry.balance.is_some() && pass.is_err() {
        entry.message = Some("已获取个人余额，暂时无法查询 Kilo Pass".into());
    } else if !entry.windows.is_empty() && entry.balance.is_none() {
        entry.message = Some("已获取 Kilo Pass，暂时无法查询个人余额".into());
    }
    if entry.windows.is_empty() && entry.balance.is_none() {
        return Err(balance
            .err()
            .or_else(|| pass.err())
            .unwrap_or(Failure::Invalid));
    }
    Ok(())
}

fn kilo_window(sub: &Value) -> Option<ProviderQuotaWindow> {
    // Cancelled subscriptions can still be present in the gateway response.
    if !matches!(sub.get("status"), None | Some(Value::Null))
        && !matches!(
            sub["status"].as_str(),
            Some("active" | "trialing" | "past_due")
        )
    {
        return None;
    }
    let used = amount(sub, &["currentPeriodUsageUsd"])?;
    let bonus = if sub["currentPeriodBonusCreditsUsd"].is_null() {
        0.0
    } else {
        amount(sub, &["currentPeriodBonusCreditsUsd"])?
    };
    let total = amount(sub, &["currentPeriodBaseCreditsUsd"])? + bonus;
    if !total.is_finite() || total <= 0.0 {
        return None;
    }
    Some(ProviderQuotaWindow {
        key: "kilo_pass".into(),
        title: "Kilo Pass".into(),
        used_percent: Some((used / total * 100.0).min(100.0)),
        used: Some(used),
        total: Some(total),
        unit: Some("USD".into()),
        resets_at: reset(sub, &["nextBillingAt", "nextRenewalAt"]),
    })
}

fn synthetic_window(v: &Value, key: &str, title: &str) -> Option<ProviderQuotaWindow> {
    let total = amount(v, &["limit", "total"]).filter(|n| *n > 0.0);
    let used = amount(v, &["requests", "used", "usage", "consumed"]).or_else(|| {
        let remaining = amount(v, &["remaining"])?;
        let limit = total?;
        (remaining <= limit).then_some(limit - remaining)
    });
    // percentRemaining is in percentage points. 0.5 means half a percent left.
    let pct = if !v["percentRemaining"].is_null() {
        100.0 - amount(v, &["percentRemaining"])?
    } else if !v["percentUsed"].is_null() {
        amount(v, &["percentUsed"])?
    } else {
        (used? / total? * 100.0).min(100.0)
    };
    if !(0.0..=100.0).contains(&pct) {
        return None;
    }
    Some(ProviderQuotaWindow {
        key: key.into(),
        title: title.into(),
        used_percent: Some(pct),
        used,
        total,
        unit: None,
        // nextRegenAt can be a partial refill. Do not advertise it as a full reset.
        resets_at: reset(v, &["renewsAt", "resetAt", "resetsAt"]),
    })
}

fn parse_synthetic(body: &Value, entry: &mut ProviderQuotaEntry) -> Result<(), Failure> {
    let field = |key: &str| get_any(body, &[key]).unwrap_or(&body["data"][key]);
    let weekly = field("planWeeklyLimit");
    let legacy_week = field("weeklyTokenLimit");
    let rolling = field("rollingFiveHourLimit");
    let search = &field("search")["hourly"];
    let mut add = |v, key, title| {
        if let Some(window) = synthetic_window(v, key, title) {
            entry.windows.push(window);
        }
    };
    if !weekly.is_null() {
        add(weekly, "weekly", "本周");
    } else {
        add(legacy_week, "weekly", "本周");
        add(rolling, "hour5", "5h");
        if legacy_week.is_null() && rolling.is_null() && search.is_null() {
            add(field("subscription"), "subscription", "订阅请求");
        }
    }
    add(search, "search_hourly", "每小时搜索");
    if entry.windows.is_empty() {
        return Err(Failure::Invalid);
    }
    entry.plan_name = ["planName", "plan", "tier"].iter().find_map(|key| {
        field(key)
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.len() <= 64)
            .map(String::from)
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn community_quota_samples_synthetic() {
        for case in crate::quota_samples::cases(include_str!("../fixtures/quota/synthetic.json")) {
            let entry = query(Service::Synthetic, &credential(), |_| Ok(case.input.clone()));
            assert_eq!(entry.status, "ok");
            case.check(&entry.windows, entry.balance.map(|b| b.amount));
        }
    }

    #[test]
    fn community_quota_samples_kilo() {
        for case in crate::quota_samples::cases(include_str!("../fixtures/quota/kilo.json")) {
            let entry = query(Service::Kilo, &credential(), |url| match url {
                KILO_BALANCE => Ok(json!({"balance": case.input["balance"]})),
                KILO_PASS => Ok(json!({"subscription": case.input["subscription"]})),
                _ => panic!("unexpected endpoint"),
            });
            assert_eq!(entry.status, "ok");
            case.check(&entry.windows, entry.balance.map(|b| b.amount));
        }
    }

    fn credential() -> CredentialQuerySnapshot {
        CredentialQuerySnapshot {
            auth_period: None,
            id: "c1".into(),
            label: "Personal".into(),
            kind: "apiKey".into(),
            secret: "not-a-real-key".into(),
            region: None,
        }
    }

    #[test]
    fn synthetic_legacy_zero_is_real_usage() {
        let entry = query(Service::Synthetic, &credential(), |url| {
            assert_eq!(url, "https://api.synthetic.new/v2/quotas");
            Ok(
                json!({"subscription":{"requests":0,"limit":135,"renewsAt":"2025-09-21T14:36:14.288Z"}}),
            )
        });
        assert_eq!(entry.status, "ok");
        let w = &entry.windows[0];
        assert_eq!(w.used_percent, Some(0.0));
        assert_eq!(w.total, Some(135.0));
        assert_eq!(w.resets_at, Some(1758465374288));
    }

    #[test]
    fn synthetic_new_plan_suppresses_retired_counters() {
        let entry = query(Service::Synthetic, &credential(), |_| {
            Ok(json!({"data":{
                "planName":"Example", "planWeeklyLimit":{"percentRemaining":"0.5","nextRegenAt":"2026-12-14T10:00:00Z"},
                "rollingFiveHourLimit":{"limit":100,"used":80}, "subscription":{"requests":23,"limit":135},
                "search":{"hourly":{"remaining":0,"limit":50}}
            }}))
        });
        assert_eq!(entry.plan_name.as_deref(), Some("Example"));
        assert_eq!(entry.windows.len(), 2);
        assert_eq!(entry.windows[0].used_percent, Some(99.5));
        assert_eq!(entry.windows[0].resets_at, None);
        assert_eq!(entry.windows[1].key, "search_hourly");
        assert_eq!(entry.windows[1].used_percent, Some(100.0));
    }

    #[test]
    fn legacy_rolling_and_weekly_can_coexist() {
        let entry = query(Service::Synthetic, &credential(), |_| {
            Ok(json!({
                "weeklyTokenLimit":{"percentRemaining":80}, "rollingFiveHourLimit":{"used":"3","limit":"4"}
            }))
        });
        assert_eq!(entry.windows.len(), 2);
        assert_eq!(entry.windows[0].used_percent, Some(20.0));
        assert_eq!(entry.windows[1].used_percent, Some(75.0));
    }

    #[test]
    fn incomplete_or_invalid_data_does_not_become_free_quota() {
        for body in [
            json!({}),
            json!({"subscription":{"limit":10}}),
            json!({"subscription":{"limit":0,"requests":0}}),
            json!({"planWeeklyLimit":{"percentRemaining":101}}),
            json!({"planWeeklyLimit":{"percentRemaining":"NaN"}}),
        ] {
            let entry = query(Service::Synthetic, &credential(), |_| Ok(body.clone()));
            assert_eq!(entry.status, "error");
            assert!(entry.windows.is_empty());
        }
    }

    #[test]
    fn kilo_pass_is_separate_from_balance() {
        let entry = query(Service::Kilo, &credential(), |url| match url {
            KILO_BALANCE => Ok(json!({"balance":4.75})),
            KILO_PASS => Ok(json!([{"result":{"data":{"json":{"subscription":{
                "status":"active","tier":"tier_49","currentPeriodBaseCreditsUsd":49,
                "currentPeriodBonusCreditsUsd":1,"currentPeriodUsageUsd":12.5,
                "nextBillingAt":"2026-12-25T00:00:00Z"
            }}}}}])),
            _ => panic!("unexpected endpoint"),
        });
        assert_eq!(entry.balance.unwrap().amount, 4.75);
        assert_eq!(entry.plan_name.as_deref(), Some("Pro"));
        assert_eq!(entry.windows[0].used_percent, Some(25.0));
        assert_eq!(entry.windows[0].total, Some(50.0));
        assert!(entry.windows[0].resets_at.is_some());
    }

    #[test]
    fn kilo_stale_or_missing_pass_keeps_zero_balance() {
        for pass in [
            json!({"subscription":null}),
            json!({"subscription":{
                "status":"canceled", "currentPeriodUsageUsd":1,"currentPeriodBaseCreditsUsd":2
            }}),
        ] {
            let entry = query(Service::Kilo, &credential(), |url| {
                if url == KILO_PASS {
                    Ok(pass.clone())
                } else {
                    Ok(json!({"balance":0}))
                }
            });
            assert_eq!(entry.balance.unwrap().amount, 0.0);
            assert!(entry.windows.is_empty());
            assert!(entry.plan_name.is_none());
        }
        let entry = query(Service::Kilo, &credential(), |url| {
            if url == KILO_PASS {
                Err(Failure::Network)
            } else {
                Ok(json!({"balance":1}))
            }
        });
        assert_eq!(entry.status, "ok");
        assert!(entry.windows.is_empty());
    }

    #[test]
    fn rejected_key_does_not_trigger_second_request_or_leak_secrets() {
        for (status, expected) in [(401, "expired"), (403, "error"), (429, "error")] {
            let c = credential();
            let entry = query(Service::Kilo, &c, |url| {
                assert_eq!(url, KILO_BALANCE);
                Err(Failure::Http(status))
            });
            assert_eq!(entry.status, expected);
            assert!(!serde_json::to_string(&entry).unwrap().contains(&c.secret));
        }
    }
}
