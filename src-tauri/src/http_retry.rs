/// Retry-After can be delay-seconds or an HTTP date.
pub(crate) fn retry_seconds(header: &str, now: i64) -> Option<u64> {
    let value = header.trim();
    if value.bytes().all(|b| b.is_ascii_digit()) {
        return value.parse().ok();
    }
    let until = chrono::DateTime::parse_from_rfc2822(value)
        .ok()?
        .timestamp();
    u64::try_from(until.saturating_sub(now)).ok()
}

/// Only the validated delay crosses IPC. Legacy errors use a colon after
/// the status code, so their response bodies cannot impersonate a header.
pub(crate) fn usage_limit_error(response: &ureq::Response) -> String {
    let now = response
        .header("Date")
        .and_then(|s| chrono::DateTime::parse_from_rfc2822(s).ok())
        .map(|date| date.timestamp())
        .unwrap_or_else(|| chrono::Utc::now().timestamp());
    let delay = match response.all("Retry-After").as_slice() {
        [header] => retry_seconds(header, now),
        _ => None,
    };
    match delay {
        Some(seconds) => format!("查询远端数据失败: HTTP 429; retry-after={seconds}"),
        None => "查询远端数据失败: HTTP 429:".into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn usage_retry_after() {
        for (headers, suffix) in [
            ("Retry-After: 90\r\n", "; retry-after=90"),
            ("retry-after: 0\r\n", "; retry-after=0"),
            (
                "Retry-After: Thu, 01 Jan 1970 00:01:00 GMT\r\n",
                "; retry-after=15",
            ),
            ("Retry-After: bad\r\n", ":"),
            ("Retry-After: -1\r\n", ":"),
            ("Retry-After: 1\r\nRetry-After: 2\r\n", ":"),
            ("", ":"),
        ] {
            let response = format!(
                "HTTP/1.1 429 Too Many Requests\r\nDate: Thu, 01 Jan 1970 00:00:45 GMT\r\n{headers}\r\nsecret"
            ).parse().unwrap();
            assert_eq!(
                usage_limit_error(&response),
                format!("查询远端数据失败: HTTP 429{suffix}")
            );
        }
    }
}
