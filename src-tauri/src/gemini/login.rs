//! CLI files belong to Gemini. Keep renewals in memory, and check the login
//! again after the request before publishing either a reading or a failure.
use super::*;
use crate::agent_quota_history::{append_snapshot, AgentQuotaSnapshot, AgentQuotaWindow};
use crate::login_cache::{digest, Key, LiveCache, Login};
use std::path::Path;

struct Account {
    key: Key,
    creds: OAuthCreds,
    project: Option<String>,
}

#[derive(Clone)]
struct Reading {
    entry: ProviderQuotaEntry,
    project: Option<String>,
    period: String,
}

#[derive(Clone)]
enum Failure {
    Missing,
    Entry(ProviderQuotaEntry),
    Denied(ProviderQuotaEntry),
}

fn failure(status: &str, message: &str) -> Failure {
    Failure::Entry(ProviderQuotaEntry {
        credential_id: "local".into(),
        label: "Gemini CLI 账号".into(),
        status: status.into(),
        windows: vec![],
        balance: None,
        plan_name: None,
        message: Some(message.into()),
        updated_at: now_ms(),
    })
}

impl Login for Account {
    type Limits = Reading;
    type Error = Failure;
    fn key(&self) -> Key {
        self.key
    }
    fn changed() -> Failure {
        failure("error", "Gemini 登录或配额项目已变更，请刷新额度")
    }
    fn rejected(e: &Failure) -> bool {
        !matches!(e, Failure::Entry(entry) if entry.status == "error")
    }
    fn plan(&self, reading: &Reading) -> Option<String> {
        // Project selection can change the quota even for the same account.
        Some(format!(
            "{:?}",
            (&reading.entry.plan_name, &reading.project)
        ))
    }
    fn bind(&self, reading: &mut Reading, period: String) {
        reading.period = period;
    }
}

fn load(home: &Path) -> Result<Account, Failure> {
    load_with_env(
        home,
        std::env::var("GOOGLE_CLOUD_PROJECT").ok().as_deref(),
        std::env::var("GOOGLE_CLOUD_PROJECT_ID").ok().as_deref(),
    )
}

fn load_with_env(
    home: &Path,
    primary: Option<&str>,
    alias: Option<&str>,
) -> Result<Account, Failure> {
    let raw = std::fs::read_to_string(home.join("oauth_creds.json")).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            Failure::Missing
        } else {
            failure("error", "读取 Gemini 凭证文件失败")
        }
    })?;
    if let Ok(raw) = std::fs::read_to_string(home.join("settings.json")) {
        if serde_json::from_str(&raw).is_ok_and(|settings| auth_type_unsupported(&settings)) {
            return Err(failure(
                "pending",
                "Gemini CLI 当前认证方式不受支持（需 OAuth 个人登录）",
            ));
        }
    }
    let creds = parse_creds(&raw).ok_or_else(|| {
        failure(
            "error",
            "Gemini 凭证文件解析失败，请在终端重新运行 gemini 登录",
        )
    })?;
    if needs_refresh(&creds, now_ms()) && creds.refresh_token.is_none() {
        return Err(failure(
            "error",
            "Gemini 登录态已失效，请在终端重新运行 gemini 登录",
        ));
    }
    let project = project::resolve(home, primary, alias).map_err(|_| {
        failure(
            "error",
            "无法读取 Gemini 配额项目，请检查环境变量或 .gemini/.env 中的项目 ID",
        )
    })?;
    Ok(Account {
        key: digest(&[
            &home.to_string_lossy(),
            &raw,
            project.as_deref().unwrap_or_default(),
        ]),
        project,
        creds,
    })
}

#[derive(Default)]
struct Renewal(Mutex<Option<(Key, OAuthCreds)>>);

impl Renewal {
    fn resolve(
        &self,
        account: &Account,
        refresh: impl FnOnce(&str) -> Result<RefreshOutcome, Failure>,
    ) -> Result<OAuthCreds, Failure> {
        let mut creds = account.creds.clone();
        if !needs_refresh(&creds, now_ms()) {
            return Ok(creds);
        }
        {
            let cache = self.0.lock().unwrap_or_else(|e| e.into_inner());
            if let Some((key, saved)) = cache.as_ref() {
                if *key == account.key && !needs_refresh(saved, now_ms()) {
                    return Ok(saved.clone());
                }
            }
        }
        let token = creds
            .refresh_token
            .take()
            .ok_or_else(|| failure("expired", "请在终端重新运行 gemini 登录"))?;
        let outcome = refresh(&token)?;
        creds.expiry_date_ms =
            Some(now_ms().saturating_add(outcome.expires_in.saturating_mul(1000)));
        creds.access_token = Some(outcome.access_token);
        if outcome.id_token.is_some() {
            creds.id_token = outcome.id_token;
        }
        *self.0.lock().unwrap_or_else(|e| e.into_inner()) = Some((account.key, creds.clone()));
        Ok(creds)
    }

    fn invalidate(&self, key: Key) {
        let mut cache = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if cache.as_ref().is_some_and(|(k, _)| *k == key) {
            *cache = None;
        }
    }
}

fn refresh(agent: &ureq::Agent, token: &str) -> Result<RefreshOutcome, Failure> {
    let hash = credential_fingerprint(token);
    if gemini_circuit_before_refresh(hash) {
        return Err(failure(
            "expired",
            "Gemini 登录态已失效，请在终端重新运行 gemini 登录",
        ));
    }
    let result = refresh_access_token(agent, token);
    let outcome = match &result {
        Ok(_) => crate::kimi::RefreshOutcome::Success,
        Err(e) => classify_gemini_refresh_error(e),
    };
    if gemini_circuit_after_refresh(hash, outcome) {
        eprintln!("[agenthud-gemini] OAuth 续期连续 {MAX_REFRESH_FAILURES} 次失败，已停止自动重试");
    }
    result.map_err(|e| {
        failure(
            if matches!(outcome, crate::kimi::RefreshOutcome::RequiresRelogin) {
                "expired"
            } else {
                "error"
            },
            &e,
        )
    })
}

fn apply_workspace_hint(assist: &mut CodeAssistStatus, id_token: Option<&str>) {
    if jwt_claim(id_token, "hd").is_some() {
        assist.unsupported_client = false;
        if assist.plan.as_deref() == Some("Free") {
            assist.plan = Some("Workspace".into());
        }
    }
}

fn quota_project(
    assist: &CodeAssistStatus,
    configured: Option<&str>,
    discover: impl FnOnce() -> Option<String>,
) -> Option<String> {
    assist
        .project_id
        .as_deref()
        .or(configured)
        .map(str::to_owned)
        .or_else(discover)
}

fn query(account: &Account) -> Result<Option<Reading>, Failure> {
    static RENEWALS: OnceLock<Renewal> = OnceLock::new();
    let agent = quota_http_agent();
    let renewals = RENEWALS.get_or_init(Default::default);
    let creds = renewals.resolve(account, |token| refresh(&agent, token))?;
    let access_token = creds.access_token.as_deref().ok_or_else(Account::changed)?;
    let email = decode_jwt_email(creds.id_token.as_deref());
    let mut assist = fetch_code_assist_status(&agent, access_token, account.project.as_deref())
        .unwrap_or_default();
    apply_workspace_hint(&mut assist, creds.id_token.as_deref());
    let project = quota_project(&assist, account.project.as_deref(), || {
        discover_project(&agent, access_token)
    });
    let raw = fetch_user_quota_raw(&agent, access_token, project.as_deref());
    let entry = entry_from_quota_raw(&raw, email.as_deref(), &assist);
    if matches!(raw, Ok((403, _))) {
        return Err(Failure::Denied(entry));
    }
    if entry.status == "expired" {
        renewals.invalidate(account.key);
    }
    if entry.status != "ok" {
        return Err(Failure::Entry(entry));
    }
    Ok(Some(Reading {
        entry,
        project,
        period: String::new(),
    }))
}

fn snapshot(reading: &Reading) -> AgentQuotaSnapshot {
    AgentQuotaSnapshot {
        source: "gemini".into(),
        ts: reading.entry.updated_at,
        plan_type: reading.entry.plan_name.clone(),
        login_period: Some(reading.period.clone()),
        windows: reading
            .entry
            .windows
            .iter()
            .filter_map(|w| {
                Some(AgentQuotaWindow {
                    key: w.key.clone(),
                    used_pct: w.used_percent?,
                    reset_at: w.resets_at,
                })
            })
            .collect(),
        label: None,
        plan_name: None,
        balance: None,
        message: None,
        grok_monthly: None,
    }
}

static CACHE: OnceLock<LiveCache<Account>> = OnceLock::new();

pub(crate) fn current_period() -> Option<String> {
    CACHE.get()?.checked_period(|| load(&gemini_home()))
}

pub(super) fn fetch_entries_from(home: &Path) -> Vec<ProviderQuotaEntry> {
    let cache = CACHE.get_or_init(Default::default);
    match cache.get(|| load(home), query) {
        Ok((Some(reading), fresh)) => {
            if cache.checked_period(|| load(home)).as_ref() != Some(&reading.period) {
                return vec![];
            }
            if fresh {
                append_snapshot(&snapshot(&reading));
            }
            vec![reading.entry]
        }
        Err(Failure::Entry(entry) | Failure::Denied(entry)) => vec![entry],
        _ => vec![],
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn workspace_is_only_a_display_hint_and_preserves_paid_names() {
        use base64::Engine;
        let payload =
            base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(r#"{"hd":"example.invalid"}"#);
        let token = format!("demo.{payload}.example");
        for (before, after) in [("Free", "Workspace"), ("Enterprise", "Enterprise")] {
            let mut assist = CodeAssistStatus {
                plan: Some(before.into()),
                unsupported_client: true,
                ..Default::default()
            };
            apply_workspace_hint(&mut assist, Some(&token));
            assert_eq!(assist.plan.as_deref(), Some(after));
            assert!(!assist.unsupported_client);
        }
    }

    fn sample(project: &str) -> Reading {
        let raw = Ok((
            200,
            Some(r#"{"buckets":[{"modelId":"gemini-2.5-pro","remainingFraction":0.25}]}"#.into()),
        ));
        Reading {
            entry: entry_from_quota_raw(
                &raw,
                Some("private@example.invalid"),
                &CodeAssistStatus::default(),
            ),
            project: Some(project.into()),
            period: String::new(),
        }
    }

    #[test]
    fn discovery_only_runs_without_a_returned_or_configured_project() {
        let empty = CodeAssistStatus::default();
        let server = CodeAssistStatus {
            project_id: Some("server-id".into()),
            ..Default::default()
        };
        let skip = || panic!("unexpected project discovery");
        assert_eq!(
            quota_project(&server, Some("profile-id"), skip).as_deref(),
            Some("server-id")
        );
        assert_eq!(
            quota_project(&empty, Some("profile-id"), skip).as_deref(),
            Some("profile-id")
        );
        assert_eq!(
            quota_project(&empty, None, || Some("auto-id".into())).as_deref(),
            Some("auto-id")
        );
    }

    #[test]
    fn local_history_follows_profile_project_login_and_auth_mode() {
        let root = tempfile::tempdir().unwrap();
        let home = root.path();
        let file = home.join("oauth_creds.json");
        let env = home.join(".env");
        let first = r#"{"access_token":"first"}"#;
        std::fs::write(&file, first).unwrap();
        std::fs::write(&env, "GOOGLE_CLOUD_PROJECT=alpha-test").unwrap();
        let cache = LiveCache::<Account>::default();
        let load = || load_with_env(home, None, None);
        let read = || {
            cache
                .get(load, |account| {
                    Ok(Some(sample(account.project.as_deref().unwrap())))
                })
                .ok()
                .unwrap()
                .0
                .unwrap()
        };
        let alpha = read();
        std::fs::write(&env, "GOOGLE_CLOUD_PROJECT=alpha-test\nOTHER=new").unwrap();
        assert_eq!(cache.checked_period(load).as_ref(), Some(&alpha.period));
        std::fs::write(&env, "GOOGLE_CLOUD_PROJECT=beta-test").unwrap();
        assert!(cache.checked_period(load).is_none());
        let beta = read();
        assert_ne!(alpha.period, beta.period);
        assert_eq!(beta.project.as_deref(), Some("beta-test"));
        assert_eq!(std::fs::read_to_string(&file).unwrap(), first);
        std::fs::write(&file, r#"{"access_token":"second"}"#).unwrap();
        assert!(cache.checked_period(load).is_none());
        assert_ne!(read().period, beta.period);
        let settings = home.join("settings.json");
        std::fs::write(
            &settings,
            r#"{"security":{"auth":{"selectedType":"gemini-api-key"}}}"#,
        )
        .unwrap();
        assert!(cache.checked_period(load).is_none());
        std::fs::remove_file(settings).unwrap();
        read();
        std::fs::remove_file(file).unwrap();
        assert!(cache.checked_period(load).is_none());
    }

    #[test]
    fn project_switch_during_request_rejects_late_response() {
        let root = tempfile::tempdir().unwrap();
        let home = root.path();
        std::fs::write(home.join("oauth_creds.json"), r#"{"access_token":"first"}"#).unwrap();
        let cache = LiveCache::<Account>::default();
        let load = || load_with_env(home, None, None);
        assert!(cache
            .get(load, |_| {
                std::fs::write(home.join(".env"), "GOOGLE_CLOUD_PROJECT=another-project").unwrap();
                Ok(Some(sample("auto-project")))
            })
            .is_err());
        assert!(cache.period().is_none());
        std::fs::write(home.join(".env"), "GOOGLE_CLOUD_PROJECT=$secret").unwrap();
        let Err(Failure::Entry(entry)) = cache.get(load, |_| panic!("invalid project")) else {
            panic!("expected local error");
        };
        assert!(!serde_json::to_string(&entry).unwrap().contains("secret"));
    }

    #[test]
    fn renewal_is_read_only_and_bound_to_the_file_that_started_it() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir_all(&root).unwrap();
        let file = root.join("oauth_creds.json");
        let a = r#"{"refresh_token":"first","expiry_date":1}"#;
        let b = r#"{"refresh_token":"second","expiry_date":1}"#;
        std::fs::write(&file, a).unwrap();
        let original = load_with_env(&root, None, None).ok().unwrap();
        let cache = Renewal::default();
        let result = cache
            .resolve(&original, |_| {
                std::fs::write(&file, b).unwrap();
                Ok(RefreshOutcome {
                    access_token: "first-new".into(),
                    expires_in: 600,
                    id_token: None,
                })
            })
            .ok()
            .unwrap();
        assert!(result.refresh_token.is_none());
        assert_eq!(std::fs::read_to_string(&file).unwrap(), b);
        assert!(cache
            .resolve(&original, |_| panic!("expected a cache hit"))
            .is_ok());
        let switched = load_with_env(&root, None, None).ok().unwrap();
        assert!(cache.resolve(&switched, |_| Err(Failure::Missing)).is_err());
        cache.invalidate(original.key);
        assert!(cache.resolve(&original, |_| Err(Failure::Missing)).is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn quota_without_logs_is_private_and_switches_period_on_project_or_login_change() {
        let cache = LiveCache::<Account>::default();
        let key = std::cell::Cell::new(1);
        let load = || {
            Ok(Account {
                key: [key.get(); 32],
                creds: Default::default(),
                project: None,
            })
        };
        let read = |project| {
            cache
                .get(load, |_| Ok(Some(sample(project))))
                .ok()
                .unwrap()
                .0
                .unwrap()
        };
        let first = read("hidden-project");
        let wire = serde_json::to_string(&snapshot(&first)).unwrap();
        assert!(!wire.contains("private") && !wire.contains("hidden-project"));
        assert_eq!(snapshot(&first).windows[0].used_pct, 75.);
        assert_eq!(read("hidden-project").period, first.period);
        cache.expire();
        let second = read("different-project");
        assert_ne!(second.period, first.period);
        cache.expire();
        assert!(cache
            .get(load, |_| Err(failure("error", "offline")))
            .is_err());
        assert_eq!(cache.period().as_ref(), Some(&second.period));
        cache.expire();
        assert!(cache
            .get(load, |_| Err(Failure::Denied(sample("hidden").entry)))
            .is_err());
        assert!(cache.period().is_none());
        key.set(2);
        assert_ne!(read("different-project").period, second.period);
        cache.expire();
        assert!(cache
            .get(load, |_| {
                key.set(3);
                Ok(Some(sample("late")))
            })
            .is_err());
        assert!(cache.period().is_none());
    }
}
