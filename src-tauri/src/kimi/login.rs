//! Pin a request to one credential and one region. Cache keys never leave memory.
use super::*;
use crate::login_cache::{Key, LiveCache, Login};
use crate::provider_credentials::CredentialQuerySnapshot;
use sha2::{Digest, Sha256};

pub(super) fn digest(fields: &[&str]) -> Key {
    let mut hash = Sha256::new();
    for field in fields {
        hash.update((field.len() as u64).to_be_bytes());
        hash.update(field.as_bytes());
    }
    hash.finalize().into()
}

pub(super) struct Scoped<T>(pub Key, pub T);

impl<T> Scoped<T> {
    pub(super) fn for_key(&self, key: Key) -> Option<&T> {
        (self.0 == key).then_some(&self.1)
    }
}

pub(super) fn cli_key(credential: &KimiCredential, endpoints: KimiEndpoints) -> Key {
    match credential {
        KimiCredential::Plain(token) => digest(&["cli", endpoints.api_base, token]),
        KimiCredential::OAuth(oauth) => digest(&[
            "oauth",
            endpoints.api_base,
            &oauth.refresh_token,
            &oauth.access_token,
        ]),
    }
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
            Self::Saved(s) => digest(&[
                "saved",
                &s.id,
                &s.kind,
                s.region.as_deref().unwrap_or("cn"),
                &s.secret,
            ]),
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
    endpoints: KimiEndpoints,
    saved: impl FnOnce() -> Result<Vec<CredentialQuerySnapshot>, String>,
) -> Result<Account, Failure> {
    match cli {
        Ok(cred) => Ok(Account::Cli(cred, endpoints)),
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
    select(scan_cli_credentials(), kimi_endpoints(), || {
        crate::provider_credentials::load_query_snapshots("kimi")
    })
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
    CACHE.get().and_then(LiveCache::period)
}

pub(super) fn get() -> Result<(Option<KimiRateLimits>, bool), String> {
    CACHE
        .get_or_init(Default::default)
        .get(load, query)
        .map_err(|e| match e {
            Failure::Rejected(s) | Failure::Other(s) => s,
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn saved(id: &str, region: &str, secret: &str) -> CredentialQuerySnapshot {
        CredentialQuerySnapshot {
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
    fn local_login_precedes_saved_and_ambiguous_accounts_remain_separate() {
        let region = endpoints_for_region("cn");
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
    fn oauth_key_distinguishes_rotations_regions_and_plain_tokens() {
        let oauth = |access: &str, refresh: &str| {
            KimiCredential::OAuth(KimiOAuthCredential {
                access_token: access.into(),
                refresh_token: refresh.into(),
                expires_at_ms: 0,
            })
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
