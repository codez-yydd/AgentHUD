//! 本地自然日/本地时间解析的共享纯函数。
//!
//! 所有从 UTC 毫秒到本地 naive 时间的转换都显式检查可表示范围，避免
//! Chrono 的 `DateTime<Local>::naive_local` / `date_naive` 在极值处 panic。

use chrono::{Days, NaiveDate, NaiveDateTime, NaiveTime, TimeZone};

/// UTC 毫秒 → 可表示的本地 naive 时间；本地时间越过 NaiveDateTime 范围时
/// 返回 None。
pub(crate) fn local_naive_at(ms: i64) -> Option<NaiveDateTime> {
    let dt = chrono::Local.timestamp_millis_opt(ms).single()?;
    dt.naive_utc().checked_add_offset(*dt.offset())
}

/// 候选时间戳逐一转回本地并严格匹配请求的 naive 时间，再取最小有效值。
/// 时区库可能为夏令时切换返回伪候选（转回后日期/分钟不同），必须过滤。
pub(crate) fn earliest_roundtrip_candidate<I, F>(
    naive: NaiveDateTime,
    candidates: I,
    local_naive_at: F,
) -> Option<i64>
where
    I: IntoIterator<Item = i64>,
    F: Fn(i64) -> Option<NaiveDateTime>,
{
    candidates
        .into_iter()
        .filter(|ms| local_naive_at(*ms) == Some(naive))
        .min()
}

/// 本地 naive 时间 → UTC 毫秒：重复时间取较早有效候选；缺失或只有伪候选时
/// 返回 None。
pub(crate) fn local_datetime_ms(naive: NaiveDateTime) -> Option<i64> {
    match chrono::Local.from_local_datetime(&naive) {
        chrono::LocalResult::Single(dt) => {
            earliest_roundtrip_candidate(naive, [dt.timestamp_millis()], local_naive_at)
        }
        chrono::LocalResult::Ambiguous(a, b) => earliest_roundtrip_candidate(
            naive,
            [a.timestamp_millis(), b.timestamp_millis()],
            local_naive_at,
        ),
        chrono::LocalResult::None => None,
    }
}

/// 指定本地日期内按分钟找第一个可表示的本地时刻。DST 可能让午夜不存在，
/// 最多扫描 24 小时；找不到返回 None。
pub(crate) fn first_valid_day_start_with<F>(
    date: NaiveDate,
    resolve: &mut F,
) -> Option<i64>
where
    F: FnMut(NaiveDateTime) -> Option<i64>,
{
    for minute in 0..(24_u32 * 60) {
        let time = NaiveTime::from_hms_opt(minute / 60, minute % 60, 0)?;
        if let Some(ms) = resolve(date.and_time(time)) {
            return Some(ms);
        }
    }
    None
}

fn first_valid_day_start(date: NaiveDate) -> Option<i64> {
    first_valid_day_start_with(date, &mut local_datetime_ms)
}

const DAY_START_LOOKAHEAD_DAYS: usize = 7;

/// 从 date 起找第一个可表示的本地日界；整天被跳过时向后有界查找。
pub(crate) fn day_start_on_or_after_with<F>(
    mut date: NaiveDate,
    resolve: &mut F,
) -> Option<i64>
where
    F: FnMut(NaiveDateTime) -> Option<i64>,
{
    for _ in 0..=DAY_START_LOOKAHEAD_DAYS {
        if let Some(ms) = first_valid_day_start_with(date, resolve) {
            return Some(ms);
        }
        date = date.succ_opt()?;
    }
    None
}

fn day_start_on_or_after(date: NaiveDate) -> Option<i64> {
    day_start_on_or_after_with(date, &mut local_datetime_ms)
}

/// 指定本地日期最早可表示的日界；整天被跳过时返回 None。
pub(crate) fn local_day_start_on_date(date: NaiveDate) -> Option<i64> {
    first_valid_day_start(date)
}

/// 从指定本地日期起第一个可表示的日界；整天被跳过时向后有界查找。
pub(crate) fn local_day_start_on_or_after_date(date: NaiveDate) -> Option<i64> {
    day_start_on_or_after(date)
}

/// 指定本地日期的第一个可表示时刻（重复午夜取较早，缺失午夜从 00:01
/// 起找首个有效分钟）；无法表示时返回 None。
pub(crate) fn day_bucket_start(ms: i64) -> Option<i64> {
    let local = local_naive_at(ms)?;
    first_valid_day_start(local.date())
}

/// 严格晚于 start_ms 的下一个可表示本地日界；跳过的日期会向后合并。
pub(crate) fn next_day_bucket_start(start_ms: i64) -> Option<i64> {
    let local = local_naive_at(start_ms)?;
    let next = day_start_on_or_after(local.date().succ_opt()?)?;
    (next > start_ms).then_some(next)
}

/// 本地自然日 0 点（毫秒）。DST 让 00:00 不存在时用当天第一个可表示时刻；
/// 无法解析时回退原 now_ms。
pub(crate) fn local_day_start(now_ms: i64) -> i64 {
    let Some(local) = local_naive_at(now_ms) else {
        return now_ms;
    };
    local_day_start_on_date(local.date()).unwrap_or(now_ms)
}

/// 本地自然日 days_ago 天前的开始（毫秒）。按本地日历日期 `checked_sub_days`
/// 回退，不能按固定 24 小时毫秒；整天跳过时向后有界取下一可表示日。
/// 日期越界或找不到可表示日时回退 now_ms。
pub(crate) fn local_day_start_days_ago(now_ms: i64, days_ago: u32) -> i64 {
    let Some(local) = local_naive_at(now_ms) else {
        return now_ms;
    };
    let Some(date) = local
        .date()
        .checked_sub_days(Days::new(u64::from(days_ago)))
    else {
        return now_ms;
    };
    local_day_start_on_or_after_date(date).unwrap_or(now_ms)
}
