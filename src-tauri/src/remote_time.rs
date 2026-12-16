//! 远端绝对时间标签解析（与 `src/merge.ts` 的 `resolveRemoteLabel` 对齐）。
//!
//! 严格接受正整数秒/毫秒时间戳与带时区 ISO；所有按字节解析，非 ASCII
//! 输入不会触发字符串切片越界。

fn parse_ascii_u32(bytes: &[u8], start: usize, len: usize) -> Option<u32> {
    let end = start.checked_add(len)?;
    let digits = bytes.get(start..end)?;
    if !digits.iter().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    std::str::from_utf8(digits).ok()?.parse::<u32>().ok()
}

/// 正整数 epoch 标签：< 1_000_000_000_000 按秒，否则按毫秒；溢出/零返回 None。
pub(crate) fn parse_positive_epoch_ms(label: &str) -> Option<i64> {
    let bytes = label.as_bytes();
    if bytes.is_empty() || !bytes.iter().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let value = std::str::from_utf8(bytes).ok()?.parse::<u128>().ok()?;
    if value == 0 {
        return None;
    }
    let ms = if value < 1_000_000_000_000 {
        value.checked_mul(1000)?
    } else {
        value
    };
    (ms <= i64::MAX as u128).then_some(ms as i64)
}

/// 严格带时区 ISO → 非负 UTC 毫秒；日期与时分秒由 Chrono 校验真实有效性。
pub(crate) fn parse_iso_timestamp_ms(label: &str) -> Option<i64> {
    let bytes = label.as_bytes();
    if bytes.len() < 16
        || bytes[4] != b'-'
        || bytes[7] != b'-'
        || (bytes[10] != b'T' && bytes[10] != b't')
        || bytes[13] != b':'
    {
        return None;
    }
    let year = parse_ascii_u32(bytes, 0, 4)?;
    let month = parse_ascii_u32(bytes, 5, 2)?;
    let day = parse_ascii_u32(bytes, 8, 2)?;
    let hour = parse_ascii_u32(bytes, 11, 2)?;
    let minute = parse_ascii_u32(bytes, 14, 2)?;

    let mut index = 16usize;
    let mut second = 0u32;
    let mut millis = 0u32;
    if bytes.get(index) == Some(&b':') {
        second = parse_ascii_u32(bytes, index + 1, 2)?;
        index += 3;
        if bytes.get(index) == Some(&b'.') {
            index += 1;
            let fraction_start = index;
            while bytes
                .get(index)
                .is_some_and(|byte| byte.is_ascii_digit())
            {
                index += 1;
            }
            let fraction_len = index - fraction_start;
            if fraction_len == 0 {
                return None;
            }
            let take = fraction_len.min(3);
            let fraction = parse_ascii_u32(bytes, fraction_start, take)?;
            millis = fraction * 10u32.pow((3 - take) as u32);
        }
    }

    let offset_ms = match bytes.get(index).copied()? {
        b'Z' | b'z' => {
            index += 1;
            0i64
        }
        sign @ (b'+' | b'-') => {
            let offset_hour = parse_ascii_u32(bytes, index + 1, 2)?;
            let (offset_minute, consumed) =
                if bytes.get(index + 3) == Some(&b':') {
                    (parse_ascii_u32(bytes, index + 4, 2)?, 6usize)
                } else {
                    (parse_ascii_u32(bytes, index + 3, 2)?, 5usize)
                };
            if offset_hour > 23 || offset_minute > 59 {
                return None;
            }
            index += consumed;
            let total_minutes =
                i64::from(offset_hour) * 60 + i64::from(offset_minute);
            let offset_ms = total_minutes * 60_000;
            if sign == b'-' { -offset_ms } else { offset_ms }
        }
        _ => return None,
    };
    if index != bytes.len() {
        return None;
    }
    let date = chrono::NaiveDate::from_ymd_opt(year as i32, month, day)?;
    let naive = date.and_hms_milli_opt(hour, minute, second, millis)?;
    let utc_ms = naive.and_utc().timestamp_millis();
    let ms = utc_ms.checked_sub(offset_ms)?;
    (ms >= 0).then_some(ms)
}

/// 远端绝对时间标签 → Chrono UTC 可表示的毫秒时间戳。
pub(crate) fn parse_remote_absolute_ms(label: &str) -> Option<i64> {
    let ms = parse_positive_epoch_ms(label)
        .or_else(|| parse_iso_timestamp_ms(label))?;
    chrono::DateTime::<chrono::Utc>::from_timestamp_millis(ms)?;
    Some(ms)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn absolute_parsers_validate_ranges_and_reject_non_ascii() {
        assert_eq!(
            parse_positive_epoch_ms("1797386400"),
            Some(1_797_386_400_000)
        );
        assert_eq!(
            parse_positive_epoch_ms("0001797386400000"),
            Some(1_797_386_400_000)
        );
        assert_eq!(
            parse_positive_epoch_ms("999999999999"),
            Some(999_999_999_999_000)
        );
        assert_eq!(
            parse_positive_epoch_ms("1000000000000"),
            Some(1_000_000_000_000)
        );
        for label in [
            "",
            "0",
            "000",
            "+1797386400",
            "-1797386400",
            " 1797386400",
            "1797386400 ",
            "1.7973864e9",
            "１７９７３８６４００",
            "999999999999999999999999999999999999999999",
        ] {
            assert_eq!(parse_positive_epoch_ms(label), None, "非正整数 {label}");
        }

        assert_eq!(
            parse_iso_timestamp_ms("2026-12-16T02:00:00Z"),
            Some(1_797_386_400_000)
        );
        assert_eq!(
            parse_iso_timestamp_ms("2026-12-16T02:00Z"),
            Some(1_797_386_400_000)
        );
        assert_eq!(
            parse_iso_timestamp_ms("2026-12-16T10:00:00+08:00"),
            Some(1_797_386_400_000)
        );
        assert_eq!(
            parse_iso_timestamp_ms("2026-12-16T10:00:00+0800"),
            Some(1_797_386_400_000)
        );
        assert_eq!(
            parse_iso_timestamp_ms("2026-12-15T21:00:00-05:00"),
            Some(1_797_386_400_000)
        );
        assert_eq!(
            parse_iso_timestamp_ms("2026-12-16t02:00:00.123456z"),
            Some(1_797_386_400_123)
        );
        assert_eq!(parse_iso_timestamp_ms("1970-01-01T00:00:00Z"), Some(0));
        assert!(parse_iso_timestamp_ms("2024-02-29T02:00:00Z").is_some());

        for label in [
            "",
            "2026-12-16T02:00:00",
            "2026-12-16 02:00:00Z",
            "2026-02-29T02:00:00Z",
            "2026-13-01T00:00:00Z",
            "2026-04-31T00:00:00Z",
            "2026-12-16T24:00:00Z",
            "2026-12-16T02:60:00Z",
            "2026-12-16T02:00:60Z",
            "2026-12-16T02:00:00+24:00",
            "2026-12-16T02:00:00+08:60",
            "2026-12-16T02:00:00+08",
            "2026-12-16T02:00:00+8:00",
            "2026-12-16T02:00.123Z",
            "2026-12-16T02:00:00.Z",
            "1969-12-31T23:59:59Z",
            "1970-01-01T00:00:00+01:00",
            "2026-12-16T02:00:00Zé",
            "2026-12-16T02:00:00+08:0é",
            "２０２６-１２-１６T０２:００:００Z",
        ] {
            assert_eq!(parse_iso_timestamp_ms(label), None, "非法 ISO {label}");
            let _ = parse_remote_absolute_ms(label);
        }

        assert_eq!(
            parse_remote_absolute_ms("2026-12-16T02:00:00Z"),
            Some(1_797_386_400_000)
        );
        assert_eq!(parse_remote_absolute_ms("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(parse_remote_absolute_ms("0"), None);
        assert_eq!(parse_remote_absolute_ms("9223372036854775807"), None);
    }
}
