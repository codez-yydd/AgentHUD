use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// 单个模型的单价（USD/百万 token）。
/// 注：included 来源的 input_tokens 已包含 cache_read_tokens；separate 来源的
/// input_tokens 本身就是非缓存输入。非缓存输入口径见 `price_cost_and_parts`。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ModelPrice {
    pub input: f64,
    pub output: f64,
    pub cache_read: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_write: Option<f64>,
}

impl Default for ModelPrice {
    fn default() -> Self {
        Self {
            input: 0.0,
            output: 0.0,
            cache_read: 0.0,
            cache_write: None,
        }
    }
}

/// 与总额同一组权重的四项估算费用（USD，已按每百万 token 折算）。
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize)]
pub struct PriceCostParts {
    pub non_cache_input: f64,
    pub cache_read: f64,
    pub cache_write: f64,
    pub output: f64,
}

struct PriceCostWeights {
    non_cache_input: f64,
    cache_read: f64,
    cache_write: f64,
    output: f64,
}

fn price_cost_weights(
    separate: bool,
    price: &ModelPrice,
    input_tokens: i64,
    output_tokens: i64,
    cache_read_tokens: i64,
    cache_write_tokens: i64,
    total_tokens: i64,
) -> PriceCostWeights {
    let cache_write = if separate {
        (total_tokens - input_tokens - output_tokens - cache_read_tokens)
            .max(cache_write_tokens)
            .max(0)
    } else {
        cache_write_tokens.max(0)
    };
    let non_cache_input = if separate {
        input_tokens.max(0)
    } else {
        (input_tokens - cache_read_tokens - cache_write).max(0)
    } as f64;
    PriceCostWeights {
        non_cache_input: non_cache_input * price.input,
        cache_read: cache_read_tokens as f64 * price.cache_read,
        cache_write: cache_write as f64 * price.cache_write.unwrap_or(price.input),
        output: output_tokens as f64 * price.output,
    }
}

/// 返回同一次请求的总额与四项估算费用。两项都从同一组权重派生，保证
/// 「分项合计」与聚合后的总估算使用完全相同的计费口径。
pub fn price_cost_and_parts(
    separate: bool,
    price: &ModelPrice,
    input_tokens: i64,
    output_tokens: i64,
    cache_read_tokens: i64,
    cache_write_tokens: i64,
    total_tokens: i64,
) -> (f64, PriceCostParts) {
    let weights = price_cost_weights(
        separate,
        price,
        input_tokens,
        output_tokens,
        cache_read_tokens,
        cache_write_tokens,
        total_tokens,
    );
    // Keep the original addition order and single division for the total.
    let total =
        (weights.non_cache_input + weights.output + weights.cache_read + weights.cache_write)
            / 1_000_000.0;
    let parts = PriceCostParts {
        non_cache_input: weights.non_cache_input / 1_000_000.0,
        cache_read: weights.cache_read / 1_000_000.0,
        cache_write: weights.cache_write / 1_000_000.0,
        output: weights.output / 1_000_000.0,
    };
    (total, parts)
}

pub fn price_cost(
    separate: bool,
    price: &ModelPrice,
    input_tokens: i64,
    output_tokens: i64,
    cache_read_tokens: i64,
    cache_write_tokens: i64,
    total_tokens: i64,
) -> f64 {
    price_cost_and_parts(
        separate,
        price,
        input_tokens,
        output_tokens,
        cache_read_tokens,
        cache_write_tokens,
        total_tokens,
    )
    .0
}

/// 桌面端既有来源口径：Claude / Kimi 的 input_tokens 不含缓存读写，其他来源
/// 的 input_tokens 已包含缓存读写。未知来源在桌面端按 included 处理；CLI 会
/// 先用 `is_known_source` 拒绝未知来源。
pub fn source_is_separate(source: &str) -> bool {
    matches!(source, "claude" | "kimi")
}

/// 用量来源的规范名称（与桌面 `request_logs::SOURCES` 对齐）。
pub const KNOWN_SOURCES: [&str; 9] = [
    "zcode",
    "codex",
    "claude",
    "kimi",
    "dsh",
    "opencode",
    "minimaxcode",
    "copilot",
    "gemini",
];

pub fn is_known_source(source: &str) -> bool {
    KNOWN_SOURCES.contains(&source)
}

/// 点号/连字符归一（"claude-sonnet-4.5" ↔ "claude-sonnet-4-5" 视为同一写法）。
pub fn normalize_dots(s: &str) -> String {
    s.replace('.', "-")
}

/// 价格与隐藏名单查找的 model_id 候选形态（有序，永不改写原始 id）：
/// 原始 id 优先；仅当原始形态未命中时，才追加「去掉首个 "/" 之前那一段」
/// 的形态。按首个 "/" 切分，保留模型名自身可能含有的 "/"。
pub fn model_id_candidates(id: &str) -> Vec<&str> {
    let mut out = vec![id];
    if let Some((head, rest)) = id.split_once('/') {
        if !head.is_empty() && !rest.is_empty() {
            out.push(rest);
        }
    }
    out
}

/// 按桌面计费同款规则查价：每个候选先精确匹配，再做小写 + 点号归一的
/// 兜底；原始候选优先于 provider 前缀剥离候选，命中第一个归一 key。
pub fn lookup_model_price<'a>(
    prices: &'a BTreeMap<String, ModelPrice>,
    model_id: &str,
) -> Option<&'a ModelPrice> {
    for candidate in model_id_candidates(model_id) {
        if let Some(price) = prices.get(candidate) {
            return Some(price);
        }
        let target = normalize_dots(&candidate.to_lowercase());
        if let Some((_, price)) = prices
            .iter()
            .find(|(key, _)| normalize_dots(&key.to_lowercase()) == target)
        {
            return Some(price);
        }
    }
    None
}

/// 单次用量的已知费用与四项；未知模型返回 None（与显式零价 Some(0) 区分）。
pub fn priced_cost_parts_for_model(
    prices: &BTreeMap<String, ModelPrice>,
    model_id: &str,
    source: &str,
    input_tokens: i64,
    output_tokens: i64,
    cache_read_tokens: i64,
    cache_write_tokens: i64,
    total_tokens: i64,
) -> Option<(f64, PriceCostParts)> {
    let price = lookup_model_price(prices, model_id)?;
    Some(price_cost_and_parts(
        source_is_separate(source),
        price,
        input_tokens,
        output_tokens,
        cache_read_tokens,
        cache_write_tokens,
        total_tokens,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn close(actual: f64, expected: f64) {
        let scale = expected.abs().max(1.0);
        assert!(
            (actual - expected).abs() <= 1e-12 * scale,
            "{actual} != {expected}"
        );
    }

    fn priced(cache_write: Option<f64>) -> ModelPrice {
        ModelPrice {
            input: 2.0,
            output: 10.0,
            cache_read: 0.5,
            cache_write,
        }
    }

    fn parts_total(parts: &PriceCostParts) -> f64 {
        parts.non_cache_input + parts.cache_read + parts.cache_write + parts.output
    }

    #[test]
    fn price_cost_and_parts_share_the_same_cache_rules_and_total() {
        let (total, parts) =
            price_cost_and_parts(false, &priced(Some(2.5)), 1000, 200, 400, 100, 1300);
        close(parts.non_cache_input, 500.0 * 2.0 / 1_000_000.0);
        close(parts.cache_read, 400.0 * 0.5 / 1_000_000.0);
        close(parts.cache_write, 100.0 * 2.5 / 1_000_000.0);
        close(parts.output, 200.0 * 10.0 / 1_000_000.0);
        close(parts_total(&parts), total);
        close(
            price_cost(false, &priced(Some(2.5)), 1000, 200, 400, 100, 1300),
            total,
        );

        let (_, default_write) =
            price_cost_and_parts(false, &priced(None), 1000, 200, 400, 100, 1300);
        close(default_write.cache_write, 100.0 * 2.0 / 1_000_000.0);
        close(parts_total(&default_write), 0.0034);

        let (separate_total, separate) =
            price_cost_and_parts(true, &priced(Some(2.5)), 500, 200, 400, 100, 1300);
        close(separate.non_cache_input, 500.0 * 2.0 / 1_000_000.0);
        close(separate.cache_write, 200.0 * 2.5 / 1_000_000.0);
        close(parts_total(&separate), separate_total);
        let (_, explicit) =
            price_cost_and_parts(true, &priced(Some(2.5)), 500, 200, 400, 250, 1300);
        close(explicit.cache_write, 250.0 * 2.5 / 1_000_000.0);

        let (clamped_total, clamped) =
            price_cost_and_parts(false, &priced(Some(2.5)), 100, 20, 80, 30, 150);
        assert_eq!(clamped.non_cache_input, 0.0);
        close(clamped.cache_read, 80.0 * 0.5 / 1_000_000.0);
        close(clamped.cache_write, 30.0 * 2.5 / 1_000_000.0);
        close(parts_total(&clamped), clamped_total);
    }

    #[test]
    fn zero_price_is_a_real_zero_and_tiny_cost_stays_nonzero() {
        let free = ModelPrice {
            input: 0.0,
            output: 0.0,
            cache_read: 0.0,
            cache_write: Some(0.0),
        };
        let (total, parts) = price_cost_and_parts(
            false, &free, 1_000_000, 1_000_000, 500_000, 250_000, 1_750_000,
        );
        assert_eq!(total, 0.0);
        assert_eq!(parts, PriceCostParts::default());
        assert_eq!(parts_total(&parts), 0.0);

        let tiny = ModelPrice {
            input: 0.000001,
            output: 0.000002,
            cache_read: 0.0000005,
            cache_write: None,
        };
        let (tiny_total, tiny_parts) = price_cost_and_parts(false, &tiny, 2, 1, 1, 0, 3);
        assert!(tiny_total > 0.0);
        assert!(tiny_parts.non_cache_input > 0.0);
        assert!(tiny_parts.cache_read > 0.0);
        assert!(tiny_parts.output > 0.0);
        close(parts_total(&tiny_parts), tiny_total);
        close(price_cost(false, &tiny, 2, 1, 1, 0, 3), 3.5e-12);
    }

    #[test]
    fn known_sources_match_desktop_separate_rule() {
        for source in ["claude", "kimi"] {
            assert!(is_known_source(source));
            assert!(source_is_separate(source));
        }
        for source in [
            "zcode",
            "codex",
            "dsh",
            "opencode",
            "minimaxcode",
            "copilot",
            "gemini",
        ] {
            assert!(is_known_source(source));
            assert!(!source_is_separate(source));
        }
        assert!(!is_known_source("unknown"));
    }

    #[test]
    fn shared_price_lookup_matches_prefix_case_dots_and_preserves_unknown_vs_zero() {
        assert_eq!(
            model_id_candidates("zhipuai-coding-plan/glm-5.3-flash"),
            vec!["zhipuai-coding-plan/glm-5.3-flash", "glm-5.3-flash"]
        );
        assert_eq!(
            model_id_candidates("stealth/ox-alpha"),
            vec!["stealth/ox-alpha", "ox-alpha"]
        );
        assert_eq!(model_id_candidates("/glm"), vec!["/glm"]);
        assert_eq!(model_id_candidates("zhipuai/"), vec!["zhipuai/"]);

        let mut prices = BTreeMap::new();
        for (id, input, output, cache_read) in [
            ("GLM-5.3-Flash", 0.3, 1.2, 0.03),
            ("stealth/ox-alpha", 1.0, 2.0, 0.1),
            ("ox-alpha", 9.0, 9.0, 9.0),
        ] {
            prices.insert(
                id.to_string(),
                ModelPrice {
                    input,
                    output,
                    cache_read,
                    cache_write: None,
                },
            );
        }
        assert_eq!(
            lookup_model_price(&prices, "zhipuai-coding-plan/glm-5.3-flash")
                .unwrap()
                .input,
            0.3
        );
        assert_eq!(
            lookup_model_price(&prices, "glm-5-3-FLASH").unwrap().input,
            0.3
        );
        assert_eq!(
            lookup_model_price(&prices, "stealth/ox-alpha")
                .unwrap()
                .input,
            1.0
        );
        assert!(lookup_model_price(&prices, "unknown/nothing").is_none());

        let one_million = 1_000_000;
        let known = priced_cost_parts_for_model(
            &prices,
            "zhipuai-coding-plan/glm-5.3-flash",
            "codex",
            one_million,
            0,
            0,
            0,
            one_million,
        )
        .expect("known price");
        close(known.0, 0.3);

        let mut zero_prices = BTreeMap::new();
        zero_prices.insert(
            "free-model".to_string(),
            ModelPrice {
                input: 0.0,
                output: 0.0,
                cache_read: 0.0,
                cache_write: Some(0.0),
            },
        );
        let zero = priced_cost_parts_for_model(
            &zero_prices,
            "free-model",
            "codex",
            one_million,
            0,
            0,
            0,
            one_million,
        );
        assert_eq!(zero, Some((0.0, PriceCostParts::default())));
        assert!(priced_cost_parts_for_model(
            &zero_prices,
            "unknown-model",
            "codex",
            one_million,
            0,
            0,
            0,
            one_million
        )
        .is_none());
    }
}
