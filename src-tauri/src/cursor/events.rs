//! Cursor event pagination and account-scoped in-memory range cache.
use super::{http_agent, map_http_error, EventsPage, UsageEvent, CURSOR_BASE};
use crate::login_cache::{digest, Key};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

/// events API 的分页上限，防止分页 bug 死循环（200 页 × 1000 = 20 万条）
const MAX_PAGES: usize = 200;
const PAGE_SIZE: usize = 1000;
/// events 结果缓存 TTL（2 分钟，与前端刷新间隔对齐）
const EVENTS_CACHE_TTL: Duration = Duration::from_secs(120);

enum PageError {
    Rejected(String),
    Interrupted(String),
}

#[derive(Clone)]
pub(super) struct EventBatch {
    pub rows: Arc<Vec<UsageEvent>>,
    pub incomplete: bool,
}

impl EventBatch {
    pub fn complete_rows(&self) -> Option<&[UsageEvent]> {
        (!self.incomplete).then_some(self.rows.as_slice())
    }
}

/// POST /api/dashboard/get-filtered-usage-events（分页拉取全部事件）
fn fetch_usage_events(cookie: &str, from_ms: i64, to_ms: i64) -> Result<EventBatch, String> {
    let url = format!("{CURSOR_BASE}/api/dashboard/get-filtered-usage-events");
    let agent = http_agent();

    let start_str = from_ms.to_string();
    let end_str = to_ms.to_string();

    collect_pages(from_ms, to_ms, |page| {
        let body = serde_json::json!({
            "page": page,
            "pageSize": PAGE_SIZE,
            "startDate": start_str,
            "endDate": end_str,
        });

        let resp = agent
            .post(&url)
            .set("Content-Type", "application/json")
            .set("Accept", "application/json")
            .set("Cookie", cookie)
            // Cursor 对 POST 端点做 CSRF 校验，必须带匹配的 Origin
            .set("Origin", CURSOR_BASE)
            .send_json(body);

        let rejected = matches!(&resp, Err(ureq::Error::Status(401 | 403, _)));
        let resp = map_http_error(resp, "events").map_err(|error| {
            if rejected {
                PageError::Rejected(error)
            } else {
                PageError::Interrupted(error)
            }
        })?;
        resp.into_json::<EventsPage>()
            .map_err(|e| PageError::Interrupted(format!("解析 events 响应失败: {e}")))
    })
}

// Count raw rows before local filtering. A server can cap its effective page
// size below PAGE_SIZE, so a short page alone cannot override an explicit total.
fn collect_pages(
    from_ms: i64,
    to_ms: i64,
    mut read: impl FnMut(usize) -> Result<EventsPage, PageError>,
) -> Result<EventBatch, String> {
    let mut rows = Vec::new();
    let mut expected = None;
    let mut incomplete = false;
    let mut previous_start = 0;
    for page in 1..=MAX_PAGES {
        let data = match read(page) {
            Ok(data) => data,
            // Never display earlier pages after the server rejects this session.
            Err(PageError::Rejected(error)) => return Err(error),
            Err(PageError::Interrupted(error)) if rows.is_empty() => return Err(error),
            Err(PageError::Interrupted(_)) => {
                incomplete = true;
                break;
            }
        };
        if let Some(total) = data.total_usage_events_count.filter(|n| *n >= 0) {
            // Changing totals can shift page boundaries while reading.
            incomplete |= expected.is_some_and(|old| old != total);
            expected = Some(total);
        }
        let next = data.usage_events_display;
        let count = next.len();
        if count == 0 {
            incomplete |= expected.is_some_and(|n| rows.len() as i64 != n);
            break;
        }
        // Some servers ignore the page number. Never multiply the same page
        // up to the cap. Do not deduplicate individual requests by timestamp.
        if page > 1 && rows[previous_start..] == next {
            incomplete = true;
            break;
        }
        previous_start = rows.len();
        rows.extend(next);
        if let Some(total) = expected {
            if rows.len() as i64 >= total {
                incomplete |= rows.len() as i64 != total;
                break;
            }
        } else if count < PAGE_SIZE {
            break;
        }
        if page == MAX_PAGES {
            incomplete = true;
        }
    }
    // Use the same half-open range as the local database and billing periods.
    rows.retain(|row| match row.timestamp {
        Some(ts) if ts > 0 => (from_ms..to_ms).contains(&ts),
        _ => {
            incomplete = true;
            false
        }
    });
    Ok(EventBatch {
        rows: Arc::new(rows),
        incomplete,
    })
}

const CACHE_SLOTS: usize = 8;
type Cache = HashMap<(Key, i64, i64), (EventBatch, Instant)>;
static CACHE: OnceLock<Mutex<Cache>> = OnceLock::new();

#[derive(Clone, Copy)]
enum ReadMode {
    Exact,
    // Only the background HUD polls today's running total every 30 seconds.
    Today,
}

fn cached(
    cache: &Mutex<Cache>,
    login: Key,
    from_ms: i64,
    to_ms: i64,
    mode: ReadMode,
    fetch: impl FnOnce() -> Result<EventBatch, String>,
) -> Result<EventBatch, String> {
    if from_ms >= to_ms {
        return Err("Cursor 用量查询时间范围无效".into());
    }
    let key = (login, from_ms, to_ms);
    {
        let mut slots = cache.lock().unwrap_or_else(|e| e.into_inner());
        slots.retain(|_, (_, at)| at.elapsed() < EVENTS_CACHE_TTL);
        if let Some((batch, _)) = slots.get(&key) {
            return Ok(batch.clone());
        }
        // A fresh snapshot since midnight can serve a later background tick.
        // Never relabel the cached interval or renew its TTL on a hit.
        if matches!(mode, ReadMode::Today) {
            let earliest = to_ms.saturating_sub(EVENTS_CACHE_TTL.as_millis() as i64);
            if let Some((_, (batch, _))) = slots
                .iter()
                .filter(|((id, start, end), _)| {
                    *id == login && *start == from_ms && (earliest..to_ms).contains(end)
                })
                .max_by_key(|((_, _, end), _)| *end)
            {
                return Ok(batch.clone());
            }
        }
    }
    let batch = fetch()?;
    if !batch.incomplete {
        let mut slots = cache.lock().unwrap_or_else(|e| e.into_inner());
        if slots.len() >= CACHE_SLOTS && !slots.contains_key(&key) {
            if let Some(oldest) = slots.iter().min_by_key(|(_, (_, at))| *at).map(|(k, _)| *k) {
                slots.remove(&oldest);
            }
        }
        slots.insert(key, (batch.clone(), Instant::now()));
    }
    Ok(batch)
}

fn load(cookie: &str, from_ms: i64, to_ms: i64, mode: ReadMode) -> Result<EventBatch, String> {
    cached(
        CACHE.get_or_init(Default::default),
        digest(&[cookie]),
        from_ms,
        to_ms,
        mode,
        || fetch_usage_events(cookie, from_ms, to_ms),
    )
}

pub(super) fn fetch_events_cached(
    cookie: &str,
    from_ms: i64,
    to_ms: i64,
) -> Result<EventBatch, String> {
    load(cookie, from_ms, to_ms, ReadMode::Exact)
}

pub(super) fn fetch_today_cached(
    cookie: &str,
    from_ms: i64,
    to_ms: i64,
) -> Result<EventBatch, String> {
    load(cookie, from_ms, to_ms, ReadMode::Today)
}

#[cfg(test)]
mod tests {
    use super::super::{event_usage, period_buckets};
    use super::*;
    use serde_json::json;

    fn page(total: Option<i64>, times: &[i64]) -> EventsPage {
        let rows: Vec<_> = times
            .iter()
            .map(|ts| {
                json!({
                    "timestamp": ts.to_string(),
                    "tokenUsage": { "inputTokens": 5, "totalCents": 25 }
                })
            })
            .collect();
        serde_json::from_value(json!({
            "totalUsageEventsCount": total.map(|n| n.to_string()),
            "usageEventsDisplay": rows,
        }))
        .unwrap()
    }

    #[test]
    fn short_pages_follow_the_reported_total_even_if_omitted_later() {
        let batch = collect_pages(100, 200, |n| {
            Ok(match n {
                1 => page(Some(3), &[101, 102]),
                2 => page(None, &[103]),
                _ => panic!("already complete"),
            })
        })
        .unwrap();
        assert_eq!(batch.complete_rows().unwrap().len(), 3);
        let usage = event_usage(&batch);
        assert_eq!((usage.events.requests, usage.events.total_tokens), (3, 15));
        assert_eq!(usage.events.total_cost_usd, 0.75);
        assert!(!usage.events_incomplete);
    }

    #[test]
    fn absent_total_and_exact_page_boundaries() {
        for total in [None, Some(PAGE_SIZE as i64)] {
            let batch = collect_pages(100, 200, |n| {
                Ok(match n {
                    1 => page(total, &vec![101; PAGE_SIZE]),
                    2 if total.is_none() => page(None, &[102]),
                    _ => panic!("no trailing request"),
                })
            })
            .unwrap();
            assert_eq!(
                batch.complete_rows().unwrap().len(),
                PAGE_SIZE + usize::from(total.is_none())
            );
        }
        let empty = collect_pages(100, 200, |_| Ok(page(Some(0), &[]))).unwrap();
        assert!(empty.complete_rows().unwrap().is_empty());
    }

    #[test]
    fn empty_repeated_changed_or_capped_pages_are_never_complete() {
        for tail in [
            page(None, &[]),
            page(Some(4), &[101, 102]),
            page(Some(3), &[103]),
        ] {
            let mut tail = Some(tail);
            let batch = collect_pages(100, 200, |n| {
                Ok(match n {
                    1 => page(Some(4), &[101, 102]),
                    2 => tail.take().unwrap(),
                    _ => panic!("no progress"),
                })
            })
            .unwrap();
            assert!(batch.complete_rows().is_none());
            let usage = event_usage(&batch);
            assert!(usage.events_incomplete);
            assert!(matches!(usage.events.requests, 2 | 3));
        }
        let capped = collect_pages(1, 10000, |n| Ok(page(Some(10000), &[n as i64]))).unwrap();
        assert!(capped.incomplete);
        assert_eq!(capped.rows.len(), MAX_PAGES);
    }

    #[test]
    fn later_interruption_keeps_partial_rows_but_rejected_login_discards_them() {
        let first = collect_pages(100, 200, |_| Err(PageError::Interrupted("offline".into())));
        assert_eq!(first.err().as_deref(), Some("offline"));
        let later = collect_pages(100, 200, |n| match n {
            1 => Ok(page(Some(2), &[101])),
            _ => Err(PageError::Interrupted("offline".into())),
        })
        .unwrap();
        assert_eq!(later.rows.len(), 1);
        assert!(later.complete_rows().is_none());
        let failed = collect_pages(100, 200, |n| match n {
            1 => Ok(page(Some(2), &[101])),
            _ => Err(PageError::Rejected("HTTP 401".into())),
        });
        assert_eq!(failed.err().as_deref(), Some("HTTP 401"));
    }

    #[test]
    fn nested_and_overlapping_windows_count_each_event_once_per_window() {
        let events = page(None, &[90, 100, 110, 120]).usage_events_display;
        let totals = |periods: &[(i64, i64)]| {
            period_buckets(&events, periods)
                .iter()
                .map(|b| (b.total_tokens, b.requests))
                .collect::<Vec<_>>()
        };
        // Today starts at 100. The 24h window also includes yesterday's 90.
        assert_eq!(
            totals(&[(100, 120), (90, 120), (90, 110), (120, 130)]),
            [(10, 2), (15, 3), (10, 2), (5, 1)]
        );
        assert_eq!(totals(&[(90, 120), (100, 120)]), [(15, 3), (10, 2)]);
    }

    #[test]
    fn exact_ranges_filter_both_ends_and_isolate_accounts() {
        let slots = Mutex::new(Cache::new());
        let query = |id, from, to| {
            cached(&slots, [id; 32], from, to, ReadMode::Exact, || {
                collect_pages(from, to, |_| {
                    Ok(page(Some(4), &[1200000, 1320000, 1440000, 1560000]))
                })
            })
            .unwrap()
        };
        let first = query(1, 1200000, 1440000);
        let second = query(1, 1320000, 1560000);
        let times = |b: &EventBatch| {
            b.complete_rows()
                .unwrap()
                .iter()
                .map(|e| e.timestamp.unwrap())
                .collect::<Vec<_>>()
        };
        assert_eq!(times(&first), [1200000, 1320000]);
        assert_eq!(times(&second), [1320000, 1440000]);
        assert_eq!(times(&query(1, 1200000, 1560000)).len(), 3);
        assert!(Arc::ptr_eq(&first.rows, &query(1, 1200000, 1440000).rows));
        assert!(!Arc::ptr_eq(&first.rows, &query(2, 1200000, 1440000).rows));
        assert!(cached(&slots, [1; 32], 50, 50, ReadMode::Exact, || panic!()).is_err());
    }

    #[test]
    fn incomplete_pages_retry_and_only_background_totals_can_reuse_a_recent_end() {
        let slots = Mutex::new(Cache::new());
        let partial = cached(&slots, [1; 32], 100, 300, ReadMode::Exact, || {
            collect_pages(100, 300, |_| Ok(page(Some(2), &[])))
        })
        .unwrap();
        assert!(partial.incomplete);
        assert!(slots.lock().unwrap().is_empty());
        let query = |to, mode| {
            cached(&slots, [1; 32], 100, to, mode, || {
                collect_pages(100, to, |_| Ok(page(None, &[199, 300])))
            })
            .unwrap()
        };
        let good = query(300, ReadMode::Exact);
        assert_eq!(good.rows.len(), 1);
        assert!(Arc::ptr_eq(&good.rows, &query(310, ReadMode::Today).rows));
        assert!(query(199, ReadMode::Today).rows.is_empty());
        assert_eq!(query(310, ReadMode::Exact).rows.len(), 2);
        let later = query(130000, ReadMode::Today);
        assert_eq!(later.rows.len(), 2);
        for (_, at) in slots.lock().unwrap().values_mut() {
            *at -= EVENTS_CACHE_TTL;
        }
        assert!(!Arc::ptr_eq(
            &later.rows,
            &query(130000, ReadMode::Exact).rows
        ));
        for i in 0..20 {
            query(500 + i, ReadMode::Exact);
        }
        assert_eq!(slots.lock().unwrap().len(), CACHE_SLOTS);
    }
}
