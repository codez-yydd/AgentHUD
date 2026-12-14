//! Only Kimi CLI owns its refresh token. A concurrent renewal can rotate the
//! CLI's saved login even when the other process never writes to its file.
//! See MoonshotAI/kimi-cli src/kimi_cli/auth/oauth.py and CodexBar docs/kimi.md.
use super::{extract_token_from_value, token_usable};
use crate::login_cache::{digest, Key};
use serde_json::Value;
use sha2::{Digest, Sha256};

pub(super) enum KimiCredential {
    Plain(String),
    OAuth {
        access: String,
        expires_ms: i64,
        revision: Key,
    },
    Unavailable,
}

fn expiry_ms(value: &Value) -> Option<i64> {
    // The Python client stores fractional Unix seconds. Other versions use
    // integer seconds or milliseconds. Reject malformed dates before use.
    let t = value.as_f64()?;
    let ms = if t > 1_000_000_000_000. { t } else { t * 1000. };
    (ms > 0. && ms < i64::MAX as f64).then_some(ms as i64)
}

impl KimiCredential {
    pub(super) fn parse(v: &Value) -> Option<Self> {
        let field = |name: &str| {
            v.get(name)?
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
        };
        let access = field("access_token").or_else(|| field("accessToken"));
        let expires = v.get("expires_at").or_else(|| v.get("expiresAt"));
        let refresh = v.get("refresh_token").or_else(|| v.get("refreshToken"));
        if field("revoked_reason_code")
            .or_else(|| field("revokedReasonCode"))
            .is_some()
        {
            return Some(Self::Unavailable);
        }
        let has_lifetime = v.get("expires_in").or_else(|| v.get("expiresIn")).is_some();
        if expires.is_some() || refresh.is_some() || has_lifetime {
            let (Some(access), Some(expires_ms)) = (access, expires.and_then(expiry_ms)) else {
                // Never reinterpret stale OAuth data as an unbounded API key.
                return Some(Self::Unavailable);
            };
            let rotation = refresh.and_then(Value::as_str).unwrap_or_default().trim();
            return Some(Self::OAuth {
                revision: digest(&["oauth", access, rotation]),
                access: access.to_owned(),
                expires_ms,
            });
        }
        extract_token_from_value(v).map(Self::Plain)
    }

    pub(super) fn identity(&self, api_base: &str) -> Key {
        match self {
            Self::Plain(token) => digest(&["cli", api_base, token]),
            Self::OAuth { revision, .. } => Sha256::new()
                .chain_update(revision)
                .chain_update(api_base)
                .finalize()
                .into(),
            Self::Unavailable => digest(&["unavailable", api_base]),
        }
    }

    pub(super) fn token_at(&self, now_ms: i64) -> Result<&str, String> {
        match self {
            Self::Plain(token) => Ok(token),
            Self::OAuth {
                access, expires_ms, ..
            } if token_usable(*expires_ms, now_ms) => Ok(access),
            Self::OAuth { .. } => {
                Err("Kimi Code CLI 登录已过期或即将过期，请运行 kimi 续期后刷新".into())
            }
            Self::Unavailable => Err("Kimi Code CLI 登录不可用，请运行 kimi 检查登录后刷新".into()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn access_lifetime_supports_seconds_milliseconds_and_fractional_seconds() {
        let now = 1_756_000_000_000;
        for date in [
            json!(1756000900),
            json!(1756000900000_i64),
            json!(1756000900.125),
        ] {
            let cred = KimiCredential::parse(&json!({
                "access_token":" access ", "refresh_token":"private", "expires_at":date,
            }))
            .unwrap();
            assert_eq!(cred.token_at(now).unwrap(), "access");
            assert!(cred.token_at(now + 900_000).is_err());
        }
        let short =
            KimiCredential::parse(&json!({"accessToken":"a","expiresAt":1756000060})).unwrap();
        assert_eq!(short.token_at(now - 1).unwrap(), "a");
        assert!(short.token_at(now).is_err());
        for date in [json!(0), json!(-5), json!("123"), json!(1e100), Value::Null] {
            assert!(expiry_ms(&date).is_none());
        }
    }

    #[test]
    fn revoked_or_incomplete_oauth_cannot_fall_through_to_a_plain_token() {
        for value in [
            json!({"access_token":"", "refresh_token":"", "expires_at":0, "token":"old"}),
            json!({"access_token":"private", "refresh_token":"private"}),
            json!({"access_token":"private", "expires_in":900}),
            json!({"accessToken":"private", "refreshToken":"private", "expiresAt":"bad"}),
            json!({"access_token":"private", "revoked_reason_code":"revoked"}),
            json!({"refresh_token":"private", "expires_at":4102444800_i64}),
        ] {
            let err = KimiCredential::parse(&value)
                .unwrap()
                .token_at(1)
                .unwrap_err();
            assert!(err.contains("kimi") && !err.contains("private"));
        }
        for key in ["apiKey", "api_key", "token", "access_token", "accessToken"] {
            let cred = KimiCredential::parse(&json!({(key):" demo "})).unwrap();
            assert_eq!(cred.token_at(i64::MAX).unwrap(), "demo");
        }
    }
}
