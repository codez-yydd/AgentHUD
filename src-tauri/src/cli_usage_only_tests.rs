//! Exercise the real Tauri command bodies with isolated logs and an empty account directory.
//! On Unix, HOME controls the database location. Launch a single test subprocess to
//! avoid changing HOME or initializing any global import cache in the main test run.
use super::*;

#[test]
fn imports_local_usage_without_quota() {
    const CHILD: &str = "AGENTHUD_ISOLATED_USAGE_TEST";
    if let Some(root) = std::env::var_os(CHILD) {
        let root = std::path::PathBuf::from(root);
        assert_eq!(pricing::config_dir().unwrap(), root.join(".agenthud"));
        assert_eq!(codex::sessions_dir_path(), root.join(".codex/sessions"));
        assert_eq!(claude::projects_dir_path(), root.join(".claude/projects"));
        assert_eq!(kimi::sessions_dir_path(), root.join(".kimi-code/sessions"));
        let request = || CliUsageRequest {
            from_ms: 1_755_999_999_000,
            to_ms: 1_756_000_060_000,
            bucket: "day".into(),
            with_modes: true,
            usage_only: true,
        };
        tauri::async_runtime::block_on(async {
            // Synthetic logs exist but the test home has no subscriptions. None of
            // the manual quota commands may open a usage DB or fall back to logs.
            for source in ["codex", "claude", "kimi"] {
                let cli = serde_json::from_value(serde_json::json!(source)).unwrap();
                let result = refresh_cli_quota(cli).await;
                assert_eq!(result.unwrap_err(), "无法刷新订阅额度");
                assert!(!root.join(format!(".agenthud/{source}.sqlite")).exists());
            }
            assert!(!agent_quota_history::history_path().unwrap().exists());

            let codex = get_codex_usage(request()).await.unwrap();
            let claude = get_claude_usage(request()).await.unwrap();
            let kimi = get_kimi_usage(request()).await.unwrap();
            assert!(codex.rate_limits.is_none());
            let modes = serde_json::to_value(&codex.mode_usage).unwrap();
            assert_eq!(modes[0]["modes"]["fast"]["total_tokens"], 15);
            assert!(claude.rate_limits.is_none() && claude.rate_limits_error.is_none());
            assert!(kimi.rate_limits.is_none() && kimi.rate_limits_error.is_none());
            for (name, stats, trend) in [
                ("codex", codex.stats, codex.trend),
                ("claude", claude.stats, claude.trend),
                ("kimi", kimi.stats, kimi.trend),
            ] {
                assert_eq!(stats.overall.requests, 1, "{name}");
                assert_eq!(stats.overall.total_tokens, 15, "{name}");
                assert_eq!(
                    trend.iter().map(|day| day.total_tokens).sum::<i64>(),
                    15,
                    "{name}"
                );
                assert!(trend.iter().any(|day| day.cost_usd > 0.0), "{name}");
            }
        });
        // Backfill prepares the Codex index once per day/period. A failed
        // attempt must not suppress the next refresh or invent a sample.
        let mut limits = codex::CodexRateLimits::default();
        codex::backfill(&limits, || panic!("missing login")).unwrap();
        limits.login_period = Some("mock-period".into());
        limits.plan_type = Some("pro".into());
        assert!(codex::backfill(&limits, || Err("index unavailable".into())).is_err());
        let mut prepared = 0;
        codex::backfill(&limits, || {
            prepared += 1;
            Ok(())
        })
        .unwrap();
        assert_eq!(prepared, 1);
        codex::backfill(&limits, || panic!("repeated import")).unwrap();
        limits.login_period = Some("other-period".into());
        codex::backfill(&limits, || {
            prepared += 1;
            Ok(())
        })
        .unwrap();
        assert_eq!(prepared, 2);
        assert!(!agent_quota_history::history_path().unwrap().exists());
        return;
    }

    let root = tempfile::tempdir().unwrap();
    let write = |relative: &str, body: &str| {
        let path = root.path().join(relative);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, format!("{body}\n")).unwrap();
    };
    // An explicitly empty file prevents macOS from falling back to the keychain.
    write(".claude/.credentials.json", "{}");
    write(
        ".agenthud/pricing.json",
        r#"{"usd":{"local-model":{"input":1,"output":2,"cache_read":0}}}"#,
    );
    write(
        ".codex/sessions/rollout-2025-08-24T01-46-40-00000000-0000-4000-8000-000000000001.jsonl",
        r#"{"timestamp":"2025-08-24T01:46:39.100Z","type":"event_msg","payload":{"type":"thread_settings_applied","thread_id":"00000000-0000-4000-8000-000000000001","thread_settings":{"service_tier":"priority"}}}
{"timestamp":"2025-08-24T01:46:39.200Z","type":"event_msg","payload":{"type":"task_started","turn_id":"turn"}}
{"timestamp":"2025-08-24T01:46:39.500Z","type":"turn_context","payload":{"turn_id":"turn","model":"local-model"}}
{"timestamp":"2025-08-24T01:46:40.000Z","type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":10,"output_tokens":5,"total_tokens":15}}}}"#,
    );
    write(
        ".claude/projects/demo/session.jsonl",
        r#"{"timestamp":"2025-08-24T01:46:40.000Z","type":"assistant","message":{"id":"msg_a","model":"local-model","stop_reason":"end_turn","content":[],"usage":{"input_tokens":10,"output_tokens":5}}}"#,
    );
    write(
        ".kimi-code/sessions/demo/agents/main/wire.jsonl",
        r#"{"type":"usage.record","model":"local-model","time":1756000000000,"usage":{"inputOther":10,"output":5}}"#,
    );

    let status = std::process::Command::new(std::env::current_exe().unwrap())
        .env_clear()
        .env("HOME", root.path())
        .env(CHILD, root.path())
        .args([
            "--exact",
            "cli_usage_only_tests::imports_local_usage_without_quota",
            "--nocapture",
        ])
        .status()
        .unwrap();
    assert!(status.success());
    // Also catch a renamed test that no longer matched --exact.
    for db in ["codex", "claude", "kimi"] {
        assert!(root.path().join(format!(".agenthud/{db}.sqlite")).is_file());
    }
}
