//! Pin a request to one credential and one region. Cache keys never leave memory.
use super::*;
pub(super) use crate::login_cache::digest;
use crate::login_cache::{Key, LiveCache, Login};
use crate::provider_credentials::CredentialQuerySnapshot;

pub(super) struct Scoped<T>(pub Key, pub T);

impl<T> Scoped<T> {
    pub(super) fn for_key(&self, key: Key) -> Option<&T> {
        (self.0 == key).then_some(&self.1)
    }
}

pub(super) fn cli_key(credential: &KimiCredential, endpoints: KimiEndpoints) -> Key {
    credential.identity(endpoints.api_base)
}

enum Account {
    Cli(KimiCredential, KimiEndpoints),
    Saved(CredentialQuerySnapshot),
}

#[derive(Clone)]
pub(super) enum Failure {
    Rejected(String),
    Other(String),
}

impl From<String> for Failure {
    fn from(message: String) -> Self {
        Self::Other(message)
    }
}

impl Login for Account {
    type Limits = KimiRateLimits;
    type Error = Failure;

    fn key(&self) -> Key {
        match self {
            Self::Cli(cred, endpoints) => cli_key(cred, *endpoints),
            Self::Saved(s) => crate::provider_credentials::kimi_key(
                &s.id,
                &s.kind,
                s.region.as_deref(),
                &s.secret,
                s.auth_period.as_deref(),
            ),
        }
    }
    fn changed() -> Failure {
        Failure::Other("Kimi 登录或区域已变更，请刷新额度".into())
    }
    fn rejected(error: &Failure) -> bool {
        matches!(error, Failure::Rejected(_))
    }
    fn plan(&self, limits: &KimiRateLimits) -> Option<String> {
        limits.plan_type.clone()
    }
    fn bind(&self, limits: &mut KimiRateLimits, period: String) {
        limits.login_period = Some(period);
    }
}

fn select(
    cli: Result<KimiCredential, String>,
    endpoints: impl FnOnce() -> Result<KimiEndpoints, String>,
    saved: impl FnOnce() -> Result<Vec<CredentialQuerySnapshot>, String>,
) -> Result<Account, Failure> {
    match cli {
        Ok(cred) => {
            cred.token_at(chrono::Utc::now().timestamp_millis())
                .map_err(Failure::Rejected)?;
            Ok(Account::Cli(cred, endpoints()?))
        }
        Err(reason) => {
            // Only an unambiguous saved account may stand in for an absent CLI.
            // Auth and network errors on a known login must never switch accounts.
            let mut entries = saved()?;
            match entries.len() {
                0 => Err(Failure::Other(reason)),
                1 => Ok(Account::Saved(entries.remove(0))),
                _ => Err(Failure::Other(
                    "存在多个 Kimi 账号，请在其他账号中分别查看额度".into(),
                )),
            }
        }
    }
}

fn load() -> Result<Account, Failure> {
    let root = kimi_code_root();
    select(
        scan_cli_credentials(&root),
        || kimi_endpoints(&root),
        || crate::provider_credentials::load_query_snapshots("kimi"),
    )
}

// Follow the live query's CLI-first choice, without opening the system vault,
// refreshing a token or falling back when the CLI region is unreadable.
fn local_key(root: &Path, saved: impl FnOnce() -> Option<Key>) -> Option<Key> {
    match scan_cli_credentials(root) {
        Ok(cred) => {
            cred.token_at(chrono::Utc::now().timestamp_millis()).ok()?;
            Some(cli_key(&cred, kimi_endpoints(root).ok()?))
        }
        Err(_) => saved(),
    }
}

fn query(account: &Account) -> Result<Option<KimiRateLimits>, Failure> {
    match account {
        Account::Cli(cred, endpoints) => fetch_live_rate_limits_uncached(cred, *endpoints),
        Account::Saved(saved) => {
            let Some(entry) = fetch_quota_entries(std::slice::from_ref(saved))
                .into_iter()
                .next()
            else {
                return Ok(None);
            };
            if entry.status == "ok" {
                return Ok(limits_from_quota_entry(&entry));
            }
            let message = entry.message.unwrap_or_else(|| "Kimi 额度查询失败".into());
            Err(if entry.status == "expired" {
                Failure::Rejected(message)
            } else {
                Failure::Other(message)
            })
        }
    }
}

static CACHE: OnceLock<LiveCache<Account>> = OnceLock::new();

pub(super) fn period() -> Option<String> {
    CACHE.get()?.checked_period_key(|| {
        local_key(
            &kimi_code_root(),
            crate::provider_credentials::active_kimi_key,
        )
    })
}

pub(super) fn get() -> Result<(Option<KimiRateLimits>, bool), String> {
    let result = CACHE
        .get_or_init(Default::default)
        .get(load, query)
        .map_err(|e| match e {
            Failure::Rejected(s) | Failure::Other(s) => s,
        })?;
    if let (Some(limits), _) = &result {
        if limits.login_period.is_none() || limits.login_period != period() {
            return Err("Kimi 登录或区域已变更，请刷新额度".into());
        }
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn saved(id: &str, region: &str, secret: &str) -> CredentialQuerySnapshot {
        CredentialQuerySnapshot {
            auth_period: None,
            id: id.into(),
            label: "Demo".into(),
            region: Some(region.into()),
            secret: secret.into(),
            kind: "token".into(),
        }
    }

    fn cli(secret: &str, region: &str) -> Account {
        Account::Cli(
            KimiCredential::Plain(secret.into()),
            endpoints_for_region(region),
        )
    }

    fn usage(pct: f64, plan: &str) -> Result<Option<KimiRateLimits>, Failure> {
        Ok(Some(KimiRateLimits {
            primary_pct: Some(pct),
            plan_type: Some(plan.into()),
            ..Default::default()
        }))
    }

    #[test]
    fn web_rotation_keeps_the_quota_period_but_manual_replacement_does_not() {
        let cache = LiveCache::<Account>::default();
        let account = |period: &str, secret: &str| {
            let mut snapshot = saved("one", "cn", secret);
            snapshot.auth_period = Some(period.into());
            Account::Saved(snapshot)
        };
        let rotated = std::cell::Cell::new(false);
        let load = || Ok(account("first", if rotated.get() { "new" } else { "old" }));
        let (reading, fresh) = cache
            .get(load, |_| {
                rotated.set(true);
                usage(73., "demo")
            })
            .ok()
            .unwrap();
        assert!(fresh);
        let first = reading.unwrap().login_period;
        assert!(first.is_some());
        assert_eq!(cache.checked_period(load), first);
        assert!(
            !cache
                .get(load, |_| panic!("rotating a token invalidated the cache"))
                .ok()
                .unwrap()
                .1
        );
        assert!(cache
            .checked_period(|| Ok(account("replacement", "new")))
            .is_none());
    }

    #[test]
    fn local_login_precedes_saved_and_ambiguous_accounts_remain_separate() {
        let region = || Ok(endpoints_for_region("cn"));
        let login = select(Ok(KimiCredential::Plain("demo".into())), region, || {
            panic!("must not read saved logins")
        });
        assert!(matches!(login, Ok(Account::Cli(..))));
        let one = saved("one", "cn", "demo");
        let two = saved("two", "global", "demo");
        assert!(matches!(
            select(Err("missing".into()), region, || Ok(vec![one.clone()])),
            Ok(Account::Saved(_))
        ));
        assert!(select(Err("missing".into()), region, || Ok(vec![one, two])).is_err());
    }

    #[test]
    fn credential_and_region_pin_success_errors_token_and_plan() {
        let cache = LiveCache::<Account>::default();
        let query = |secret, region, pct, plan| {
            cache
                .get(|| Ok(cli(secret, region)), |_| usage(pct, plan))
                .ok()
                .unwrap()
        };
        let (first, fresh) = query("a", "cn", 15., "demo");
        assert!(fresh);
        let period = first.unwrap().login_period.unwrap();
        let cached = query("a", "cn", 50., "demo");
        assert!(!cached.1);
        assert_eq!(cached.0.unwrap().primary_pct, Some(15.));
        cache.expire();
        assert_eq!(
            query("a", "cn", 20., "demo")
                .0
                .unwrap()
                .login_period
                .as_deref(),
            Some(period.as_str())
        );
        cache.expire();
        assert_ne!(
            query("a", "cn", 30., "new")
                .0
                .unwrap()
                .login_period
                .as_deref(),
            Some(period.as_str())
        );
        assert!(query("a", "global", 40., "new").1);
        assert!(query("b", "global", 50., "new").1);
        assert!(cache
            .get(
                || Ok(cli("bad", "cn")),
                |_| Err(Failure::Rejected("expired".into()))
            )
            .is_err());
        assert!(cache.period().is_none());
        assert!(cache
            .get(|| Ok(cli("bad", "cn")), |_| panic!("negative cache"))
            .is_err());
        assert!(query("b", "cn", 60., "new").1);

        let token = Scoped(Account::Saved(saved("id", "cn", "first")).key(), "result");
        for login in [
            Account::Saved(saved("id", "global", "first")),
            Account::Saved(saved("id", "cn", "other")),
            cli("first", "cn"),
        ] {
            assert!(token.for_key(login.key()).is_none());
        }
    }

    #[test]
    fn local_checks_retire_monthly_history_on_region_switch_rotation_and_logout() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let dir = root.join("credentials");
        std::fs::create_dir(&dir).unwrap();
        let file = dir.join("kimi-code.json");
        let region = root.join("region");
        let original =
            r#"{"access_token":"demo-a","refresh_token":"demo-r","expires_at":4102444800}"#;
        std::fs::write(&file, original).unwrap();
        let cache = LiveCache::<Account>::default();
        let load = || {
            select(
                scan_cli_credentials(root),
                || kimi_endpoints(root),
                || Ok(vec![]),
            )
        };
        let check = || cache.checked_period_key(|| local_key(root, || None));
        let read = || {
            cache
                .get(load, |_| {
                    Ok(Some(KimiRateLimits {
                        monthly_pct: Some(82.),
                        monthly_reset_at: Some(1893456000000),
                        plan_type: Some("demo".into()),
                        ..Default::default()
                    }))
                })
                .ok()
                .unwrap()
                .0
                .unwrap()
        };
        assert!(cache
            .checked_period_key(|| panic!("no prior login"))
            .is_none());
        let cn = read();
        let snapshot = cn.history_snapshot(1);
        assert_eq!(snapshot.windows[0].key, "monthly");
        assert_eq!(snapshot.windows[0].used_pct, 82.);
        assert_eq!(snapshot.windows[0].reset_at, Some(1893456000000));
        assert!(!serde_json::to_string(&snapshot).unwrap().contains("demo-"));
        std::fs::write(&region, "mainland-cn").unwrap();
        assert_eq!(check(), cn.login_period);
        std::fs::write(&region, " global\n").unwrap();
        assert!(check().is_none());
        let global = read();
        assert_ne!(cn.login_period, global.login_period);
        cache.expire();
        assert!(cache
            .get(load, |_| Err(Failure::Other("offline".into())))
            .is_err());
        assert_eq!(check(), global.login_period);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), original);
        std::fs::write(&file, r#"{"apiKey":"other"}"#).unwrap();
        assert!(check().is_none());
        let other = read();
        std::fs::remove_file(&region).unwrap();
        std::fs::create_dir(&region).unwrap();
        assert!(local_key(root, || panic!("region error cannot switch to saved")).is_none());
        assert!(check().is_none());
        std::fs::remove_dir(&region).unwrap();
        assert_ne!(read().login_period, other.login_period);
        std::fs::remove_file(&file).unwrap();
        assert!(check().is_none());
        assert!(!file.exists() && !region.exists());
    }

    #[test]
    fn saved_fallback_stops_when_ambiguous_or_cli_appears() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let cache = LiveCache::<Account>::default();
        let login = || Ok(Account::Saved(saved("one", "global", "value")));
        let saved_key = login().ok().unwrap().key();
        let read = || {
            cache
                .get(login, |_| usage(55., "test"))
                .ok()
                .unwrap()
                .0
                .unwrap()
        };
        let check = |key| cache.checked_period_key(|| local_key(root, || key));
        let first = read();
        assert_eq!(check(Some(saved_key)), first.login_period);
        assert!(check(None).is_none());
        assert_ne!(read().login_period, first.login_period);
        let dir = root.join("credentials");
        std::fs::create_dir(&dir).unwrap();
        std::fs::write(dir.join("kimi-code.json"), r#"{"token":"value"}"#).unwrap();
        assert!(check(Some(saved_key)).is_none());
        assert!(local_key(root, || panic!("CLI wins")).is_some());
    }

    #[test]
    fn late_reply_cannot_replace_a_new_login() {
        let cache = LiveCache::<Account>::default();
        let active = std::cell::Cell::new("a");
        let load = || Ok(cli(active.get(), "cn"));
        let old = cache.get(load, |_| {
            active.set("b");
            assert!(cache.get(load, |_| usage(12., "current")).is_ok());
            usage(98., "previous")
        });
        assert!(old.is_err());
        let (result, fresh) = cache.get(load, |_| panic!("missing cache")).ok().unwrap();
        assert!(!fresh);
        let reading = result.unwrap();
        assert_eq!(reading.primary_pct, Some(12.));
        assert_eq!(reading.plan_type.as_deref(), Some("current"));
        assert_eq!(cache.period(), reading.login_period);
    }

    #[test]
    fn cli_renewal_is_read_only_and_external_replacement_bypasses_the_cache() {
        let root = tempfile::tempdir().unwrap();
        let home = root.path();
        let dir = home.join("credentials");
        std::fs::create_dir(&dir).unwrap();
        let file = dir.join("kimi-code.json");
        let expired = r#"{"access_token":"old","expires_at":1,"refresh_token":"private"}"#;
        std::fs::write(&file, expired).unwrap();
        std::fs::write(dir.join("other.json"), r#"{"token":"unrelated"}"#).unwrap();
        let cache = LiveCache::<Account>::default();
        let load = || {
            select(
                scan_cli_credentials(home),
                || kimi_endpoints(home),
                || panic!("known CLI login must not unlock saved credentials"),
            )
        };
        let denied = || cache.get(load, |_| panic!("no request on stale access"));
        assert!(matches!(denied(), Err(Failure::Rejected(_))));
        assert_eq!(std::fs::read_to_string(&file).unwrap(), expired);
        assert!(local_key(home, || panic!("no fallback")).is_none());
        let fresh = r#"{"access_token":"new","expires_at":4102444800,"refresh_token":"rotated"}"#;
        std::fs::write(&file, fresh).unwrap();
        let result = cache.get(load, |_| usage(24., "demo")).ok().unwrap();
        assert!(result.1);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), fresh);
        for inactive in [
            expired,
            "{",
            r#"{"access_token":"","expires_at":0,"refresh_token":""}"#,
        ] {
            std::fs::write(&file, inactive).unwrap();
            assert!(matches!(denied(), Err(Failure::Rejected(_))));
            assert!(cache.period().is_none());
            assert_eq!(std::fs::read_to_string(&file).unwrap(), inactive);
        }
    }

    #[test]
    fn oauth_key_distinguishes_rotations_regions_and_plain_tokens() {
        let oauth = |access: &str, refresh: &str| {
            KimiCredential::parse(&serde_json::json!({
                "access_token": access, "refresh_token": refresh, "expires_at": 4102444800_i64
            }))
            .unwrap()
        };
        let cn = endpoints_for_region("cn");
        let cached = Scoped(cli_key(&oauth("a", "r"), cn), "demo");
        assert!(cached.for_key(cli_key(&oauth("b", "r"), cn)).is_none());
        assert!(cached.for_key(cli_key(&oauth("a", "s"), cn)).is_none());
        assert!(cached
            .for_key(cli_key(&oauth("a", "r"), endpoints_for_region("global")))
            .is_none());
        assert!(cached.for_key(cli("a", "cn").key()).is_none());
    }
}
