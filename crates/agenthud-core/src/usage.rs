//! 桌面会话检查与只读 CLI 共用的单条 Token 口径纯函数。
//!
//! 汇总输出的 `input_tokens` 是 prompt 侧：included 来源包含缓存读并补上缓存写；
//! separate 来源是非缓存输入 + 缓存读 + 缓存写。调用方不得再把缓存字段加一次。

/// Prompt-side token count for one row. Copilot CLI input already includes both
/// cache reads and writes; other included sources already include cache reads.
pub fn prompt_tokens_of(
    source: &str,
    input_tokens: i64,
    cache_read_tokens: i64,
    cache_write_tokens: i64,
) -> i64 {
    if source == "copilot" {
        return input_tokens.max(0);
    }
    let base = input_tokens
        .max(0)
        .saturating_add(cache_write_tokens.max(0));
    if crate::pricing::source_is_separate(source) {
        base.saturating_add(cache_read_tokens.max(0))
    } else {
        base
    }
}

/// Adaptive total-token rule used by desktop session inspection: a positive
/// reported total wins, except for legacy OpenCode/MiniMax rows whose totals
/// omit cache writes; only then use prompt + output as the fallback.
pub fn total_tokens_of(
    source: &str,
    prompt_tokens: i64,
    output_tokens: i64,
    reported_total_tokens: i64,
) -> i64 {
    if reported_total_tokens > 0 && !matches!(source, "opencode" | "minimaxcode") {
        reported_total_tokens
    } else {
        prompt_tokens.saturating_add(output_tokens.max(0))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prompt_included_and_separate_sources_match_desktop_semantics() {
        assert_eq!(prompt_tokens_of("codex", 1_000, 600, 100), 1_100);
        assert_eq!(prompt_tokens_of("claude", 400, 600, 100), 1_100);
        assert_eq!(prompt_tokens_of("kimi", 0, 900, 0), 900);
        assert_eq!(prompt_tokens_of("copilot", 100, 300, 200), 100);
        assert_eq!(prompt_tokens_of("zcode", -5, -1, -2), 0);
        assert_eq!(prompt_tokens_of("claude", -5, 30, -2), 30);
    }

    #[test]
    fn total_uses_positive_reported_value_and_falls_back_only_when_needed() {
        assert_eq!(total_tokens_of("claude", 1_100, 200, 1_350), 1_350);
        assert_eq!(total_tokens_of("claude", 150, 50, 0), 200);
        assert_eq!(total_tokens_of("codex", 1_100, 200, -1), 1_300);
        assert_eq!(total_tokens_of("opencode", 115, 20, 135), 135);
        assert_eq!(total_tokens_of("minimaxcode", 115, 20, 135), 135);
        assert_eq!(total_tokens_of("opencode", 115, 20, 100), 135);
    }
}
