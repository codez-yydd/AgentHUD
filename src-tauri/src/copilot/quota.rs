//! Explicit, read-only account query via the installed Copilot CLI.
//! Wire contract: github/copilot-sdk, account.getQuota over stdio JSON-RPC.
//! No session is created. Raw responses, status messages and login identifiers
//! never leave this module. Local session statistics are independent.
use super::login;
use crate::login_cache::Key;
use serde::Serialize;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{
    AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader,
};
use tokio::process::Command;

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum QuotaError {
    NotInstalled,
    StartFailed,
    SignIn,
    Unsupported,
    Unavailable,
    Changed,
    Timeout,
    Busy,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Snapshot {
    sampled_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    login_period: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    plan: Option<Plan>,
    #[serde(skip_serializing_if = "Option::is_none")]
    usage_based: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    credits_used: Option<f64>,
    meters: Vec<Meter>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Meter {
    // Only fixed, recognized keys are ever returned.
    key: &'static str,
    unlimited: bool,
    remaining_pct: Option<f64>,
    used: Option<f64>,
    total: Option<f64>,
    overage: Option<f64>,
    usage_after_limit: Option<bool>,
    overage_allowed: Option<bool>,
    resets_at: Option<i64>,
    reset_date: Option<String>,
}

fn meter(key: &'static str, value: &Value) -> Option<Meter> {
    let count = |name: &str| {
        value
            .get(name)?
            .as_f64()
            .filter(|n| n.is_finite() && *n >= 0.0)
    };
    let unlimited = value["isUnlimitedEntitlement"].as_bool() == Some(true)
        || value["entitlementRequests"].as_f64() == Some(-1.0);
    let overage = count("overage").filter(|n| *n > 0.0);
    let used = count("usedRequests").filter(|n| *n > 0.0 || overage.is_none());
    let total = count("entitlementRequests").filter(|n| !unlimited && *n > 0.0);
    let remaining_pct = if unlimited || value["entitlementRequests"].as_f64() == Some(0.0) {
        None
    } else {
        count("remainingPercentage")
            .filter(|n| *n <= 100.0)
            .or_else(|| {
                used.zip(total)
                    .map(|(used, total)| (100.0 - used / total * 100.0).max(0.0))
            })
    };
    // Do not display a full allowance alongside an explicit overage.
    let remaining_pct = remaining_pct.filter(|p| !(overage.is_some() && *p == 100.0));
    if !unlimited && remaining_pct.is_none() && used.is_none() && overage.is_none() {
        return None;
    }
    let resets_at = value["resetDate"]
        .as_str()
        .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
        .map(|d| d.timestamp_millis())
        .filter(|t| *t > 0);
    // A calendar date alone does not establish a reset time or timezone.
    let reset_date = value["resetDate"]
        .as_str()
        .filter(|s| s.len() == 10)
        .and_then(|s| chrono::NaiveDate::parse_from_str(s, "%Y-%m-%d").ok())
        .map(|d| d.to_string());
    Some(Meter {
        key,
        unlimited,
        remaining_pct,
        used,
        total,
        overage,
        usage_after_limit: value["usageAllowedWithExhaustedQuota"].as_bool(),
        overage_allowed: value["overageAllowedWithExhaustedQuota"].as_bool(),
        resets_at,
        reset_date,
    })
}

fn parse(result: &Value) -> Result<Snapshot, QuotaError> {
    let snapshots = result["quotaSnapshots"]
        .as_object()
        .ok_or(QuotaError::Unsupported)?;
    let meters: Vec<_> = ["premium_interactions", "chat", "completions"]
        .into_iter()
        .filter_map(|key| meter(key, snapshots.get(key)?))
        .collect();
    // A verified seat can have an explicit credit count without request meters.
    // Check for an empty result only after the optional account metadata.
    Ok(Snapshot {
        sampled_at: crate::provider_quota::now_ms(),
        login_period: None,
        plan: None,
        usage_based: None,
        credits_used: None,
        meters,
    })
}

// account.getCurrentAuth may include a credential-free CopilotUserResponse.
// Do not export raw plan strings, organization names, analytics IDs, or cached balances.
#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
enum Plan {
    Free,
    Individual,
    Pro,
    ProPlus,
    Max,
    Student,
    Business,
    Enterprise,
}

fn parse_plan(user: &Value) -> Option<Plan> {
    enum PaidSku {
        Pro,
        ProPlus,
        Max,
        Business,
        Enterprise,
    }

    let sku = user["access_type_sku"].as_str();
    match sku {
        Some("free_limited_copilot") => return Some(Plan::Free),
        Some("free_educational_quota") => return Some(Plan::Student),
        Some("no_access") => return None,
        _ => {}
    }
    if user["can_signup_for_limited"].as_bool() == Some(true) {
        return None;
    }
    // Known paid SKU pairs follow VS Code's SIMULATED_PLANS entitlement table.
    let paid_sku = match sku {
        Some("monthly_subscriber_quota") => Some(PaidSku::Pro),
        Some("plus_monthly_subscriber_quota") => Some(PaidSku::ProPlus),
        Some("max_monthly_subscriber_quota") => Some(PaidSku::Max),
        Some("copilot_for_business_seat_quota") => Some(PaidSku::Business),
        Some("copilot_enterprise_seat_quota") => Some(PaidSku::Enterprise),
        _ => None,
    };
    let plan = user["copilot_plan"].as_str();
    if matches!(plan, Some("free")) {
        return Some(Plan::Free);
    }
    if matches!(plan, Some("individual_edu")) {
        return Some(Plan::Student);
    }
    match (plan, paid_sku) {
        (Some("individual"), None) => Some(Plan::Individual),
        (Some("individual"), Some(PaidSku::Pro)) => Some(Plan::Pro),
        (Some("individual_pro"), None) => Some(Plan::ProPlus),
        (Some("individual_pro"), Some(PaidSku::ProPlus)) => Some(Plan::ProPlus),
        (Some("individual_max"), None) => Some(Plan::Max),
        (Some("individual_max"), Some(PaidSku::Max)) => Some(Plan::Max),
        (Some("business"), None) => Some(Plan::Business),
        (Some("business"), Some(PaidSku::Business)) => Some(Plan::Business),
        (Some("enterprise"), None) => Some(Plan::Enterprise),
        (Some("enterprise"), Some(PaidSku::Enterprise)) => Some(Plan::Enterprise),
        (
            Some("individual" | "individual_pro" | "individual_max"),
            Some(PaidSku::Pro | PaidSku::ProPlus | PaidSku::Max),
        ) => Some(Plan::Individual),
        _ => None,
    }
}

// The raw user snapshot may contain numeric strings. Never coerce a blank,
// a boolean or an invalid counter into a zero usage report.
fn counter(value: &Value) -> Option<f64> {
    let value = value.as_f64().or_else(|| {
        let raw = value.as_str()?.trim();
        if raw.len() > 32 || !raw.bytes().all(|b| b.is_ascii_digit() || b == b'.') {
            return None;
        }
        raw.parse::<f64>().ok()
    })?;
    (0.0..=9_007_199_254_740_991.0)
        .contains(&value)
        .then_some(value)
}

impl Snapshot {
    fn require_usage(self) -> Result<Self, QuotaError> {
        if self.meters.is_empty() && self.credits_used.is_none() {
            return Err(QuotaError::Unavailable);
        }
        Ok(self)
    }

    // Only accept an explicit account counter from the same authenticated
    // identity. Multiple buckets can describe one pool. The SDK's request
    // entitlement, session cost and overage are never a credit denominator.
    // An explicit false from either billing flag suppresses the counter while
    // usage_based retains account-level priority in apply_user.
    fn seat_credits(
        &self,
        premium: &Value,
        account_billing: Option<bool>,
        premium_billing: Option<bool>,
    ) -> Option<f64> {
        let used = counter(&premium["credits_used"])?;
        let billed = account_billing.or(premium_billing);
        if account_billing == Some(false)
            || premium_billing == Some(false)
            || (billed.is_none() && used == 0.0)
        {
            return None;
        }
        let live = self.meters.iter().find(|m| m.key == "premium_interactions");
        if used == 0.0
            && (counter(&premium["overage_count"]).is_some_and(|n| n > 0.0)
                || live.is_some_and(|m| m.overage.is_some()))
        {
            return None;
        }
        // The optional auth metadata can lag behind the live quota RPC.
        if !premium["quota_reset_at"].is_null() && premium["quota_reset_at"] != 0 {
            let reset = premium["quota_reset_at"].as_i64()?;
            if reset <= self.sampled_at / 1000
                || live
                    .and_then(|m| m.resets_at)
                    .is_some_and(|ms| ms / 1000 != reset)
            {
                return None;
            }
        }
        Some(used)
    }

    fn apply_user(&mut self, user: &Value) {
        self.plan = parse_plan(user);
        let premium = &user["quota_snapshots"]["premium_interactions"];
        let account_billing = user["token_based_billing"].as_bool();
        let premium_billing = premium["token_based_billing"].as_bool();
        self.usage_based = account_billing.or(premium_billing);
        self.credits_used = self.seat_credits(premium, account_billing, premium_billing);
    }

    fn attach_identity(&mut self, status: &Value, identity: &Value) -> Result<(), QuotaError> {
        let (Some(login), Some(host)) = (status["login"].as_str(), status["host"].as_str()) else {
            return Ok(());
        };
        let user = &identity["copilotUser"];
        let Some(other_host) = identity["host"].as_str() else {
            return Ok(());
        };
        // Some CLI versions return a base URL, others a bare host.
        if login::host(host) != login::host(other_host) {
            return Err(QuotaError::Changed);
        }
        let mut matched = false;
        for name in [identity["login"].as_str(), user["login"].as_str()]
            .into_iter()
            .flatten()
        {
            if !name.eq_ignore_ascii_case(login) {
                return Err(QuotaError::Changed);
            }
            matched = true;
        }
        if matched && !login.trim().is_empty() && !host.trim().is_empty() {
            self.apply_user(user);
        }
        Ok(())
    }
}

fn executable(path: &Path) -> bool {
    if !path.is_absolute() {
        return false;
    }
    let Ok(meta) = path.metadata() else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o111 == 0 {
            return false;
        }
    }
    meta.is_file()
}

fn cli_path() -> Option<PathBuf> {
    if let Some(path) = std::env::var_os("COPILOT_CLI_PATH").filter(|s| !s.is_empty()) {
        let path = PathBuf::from(path);
        return executable(&path).then_some(path);
    }
    let name = if cfg!(windows) {
        "copilot.exe"
    } else {
        "copilot"
    };
    let mut dirs: Vec<_> = std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
        .filter(|dir| dir.is_absolute())
        .collect();
    if let Some(home) = dirs::home_dir() {
        dirs.push(home.join(".local/bin"));
        dirs.push(home.join(".volta/bin"));
    }
    #[cfg(unix)]
    dirs.extend(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"].map(PathBuf::from));
    #[cfg(windows)]
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        dirs.push(PathBuf::from(local).join("Microsoft/WinGet/Links"));
    }
    for dir in dirs {
        let binary = dir.join(name);
        if executable(&binary) {
            return Some(binary);
        }
        #[cfg(windows)]
        {
            // npm's Windows shim is a .cmd. Run its native dependency without a shell.
            let arch = if cfg!(target_arch = "aarch64") {
                "arm64"
            } else {
                "x64"
            };
            for base in ["node_modules", "node_modules/@github/copilot/node_modules"] {
                let native = dir
                    .join(base)
                    .join(format!("@github/copilot-win32-{arch}/copilot.exe"));
                if executable(&native) {
                    return Some(native);
                }
            }
        }
    }
    None
}

pub(crate) fn installed() -> bool {
    cli_path().is_some()
}

const MAX_FRAME: usize = 256 * 1024;

// SDK stdio uses Content-Length measured in UTF-8 bytes. Bound the header,
// payload and number of unsolicited notifications while waiting for a reply.
async fn read_frame(input: &mut (impl AsyncBufRead + Unpin)) -> Result<Value, QuotaError> {
    let mut length = None;
    let mut header = (&mut *input).take(4096);
    loop {
        let mut line = String::new();
        header
            .read_line(&mut line)
            .await
            .map_err(|_| QuotaError::Unavailable)?;
        if !line.ends_with('\n') {
            return Err(QuotaError::Unsupported);
        }
        if line.trim().is_empty() {
            break;
        }
        if let Some((key, value)) = line.split_once(':') {
            if key.eq_ignore_ascii_case("Content-Length") {
                if length.is_some() {
                    return Err(QuotaError::Unsupported);
                }
                length = Some(
                    value
                        .trim()
                        .parse::<usize>()
                        .map_err(|_| QuotaError::Unsupported)?,
                );
            }
        }
    }
    let size = length
        .filter(|n| (1..=MAX_FRAME).contains(n))
        .ok_or(QuotaError::Unsupported)?;
    let mut bytes = vec![0; size];
    input
        .read_exact(&mut bytes)
        .await
        .map_err(|_| QuotaError::Unavailable)?;
    serde_json::from_slice(&bytes).map_err(|_| QuotaError::Unsupported)
}

struct Rpc<R, W> {
    input: R,
    output: W,
    sequence: u32,
    watching_account: bool,
}

impl<R: AsyncBufRead + Unpin, W: AsyncWrite + Unpin> Rpc<R, W> {
    async fn call(&mut self, method: &str) -> Result<Value, QuotaError> {
        self.sequence += 1;
        let msg =
            json!({"jsonrpc":"2.0", "method":method,"id":self.sequence,"params":{}}).to_string();
        let frame = format!("Content-Length: {}\r\n\r\n{msg}", msg.len());
        self.output
            .write_all(frame.as_bytes())
            .await
            .map_err(|_| QuotaError::Unavailable)?;
        self.output
            .flush()
            .await
            .map_err(|_| QuotaError::Unavailable)?;
        for _ in 0..32 {
            let reply = read_frame(&mut self.input).await?;
            if reply["jsonrpc"] != "2.0" {
                return Err(QuotaError::Unsupported);
            }
            if reply.get("method").is_some() {
                if self.watching_account && reply["method"] == "account.authChanged" {
                    return Err(QuotaError::Changed);
                }
                continue;
            }
            if reply["id"] != self.sequence {
                continue;
            }
            if let Some(error) = reply.get("error") {
                return Err(match error["code"].as_i64() {
                    Some(-32601) => QuotaError::Unsupported,
                    Some(401 | 403) => QuotaError::SignIn,
                    _ => QuotaError::Unavailable,
                });
            }
            return reply.get("result").cloned().ok_or(QuotaError::Unsupported);
        }
        Err(QuotaError::Unavailable)
    }

    async fn verified_quota(&mut self) -> Result<(Snapshot, Value), QuotaError> {
        match self.call("connect").await {
            Err(QuotaError::Unsupported) => {
                self.call("ping").await?;
            }
            Ok(reply) if reply["ok"] == false => return Err(QuotaError::Unsupported),
            other => {
                other?;
            }
        }
        let auth = self.call("auth.getStatus").await?;
        match auth["isAuthenticated"].as_bool() {
            Some(true) => (),
            Some(false) => return Err(QuotaError::SignIn),
            None => return Err(QuotaError::Unsupported),
        }
        self.watching_account = true;
        let result = self.call("account.getQuota").await?;
        let after = self.call("auth.getStatus").await?;
        if after["isAuthenticated"] != true
            || auth["host"] != after["host"]
            || auth["login"] != after["login"]
        {
            return Err(QuotaError::Changed);
        }
        Ok((parse(&result)?, auth))
    }

    async fn quota(&mut self) -> Result<(Snapshot, Option<Key>), QuotaError> {
        let (mut snapshot, auth) =
            tokio::time::timeout(Duration::from_secs(15), self.verified_quota())
                .await
                .map_err(|_| QuotaError::Timeout)??;
        // This optional SDK method is absent on older CLIs. Run it last so a
        // timeout cannot leave a partial frame before the mandatory identity check.
        if auth["host"].is_string() && auth["login"].is_string() {
            match tokio::time::timeout(
                Duration::from_millis(1200),
                self.call("account.getCurrentAuth"),
            )
            .await
            {
                Ok(Ok(info)) => snapshot.attach_identity(&auth, &info["authInfo"])?,
                Ok(Err(QuotaError::Changed)) => return Err(QuotaError::Changed),
                _ => {}
            }
        }
        let account = auth["host"]
            .as_str()
            .zip(auth["login"].as_str())
            .and_then(|(host, name)| login::account(host, name));
        Ok((snapshot.require_usage()?, account))
    }
}

async fn query(mut command: Command) -> Result<(Snapshot, Option<Key>), QuotaError> {
    let cwd = tempfile::tempdir().map_err(|_| QuotaError::StartFailed)?;
    command
        .args([
            "--headless",
            "--no-auto-update",
            "--stdio",
            "--no-auto-login",
        ])
        .current_dir(cwd.path())
        .env("COPILOT_DISABLE_TELEMETRY", "1")
        .env_remove("GH_ENTERPRISE_TOKEN")
        .env_remove("GITHUB_ENTERPRISE_TOKEN")
        .env_remove("GH_TOKEN")
        .env_remove("GITHUB_TOKEN")
        .env_remove("COPILOT_GITHUB_TOKEN")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x0800_0000);
    let mut child = command.spawn().map_err(|_| QuotaError::StartFailed)?;
    let mut rpc = Rpc {
        input: BufReader::new(child.stdout.take().ok_or(QuotaError::StartFailed)?),
        output: child.stdin.take().ok_or(QuotaError::StartFailed)?,
        sequence: 0,
        watching_account: false,
    };
    let result = rpc.quota().await;
    drop(rpc);
    if tokio::time::timeout(Duration::from_millis(500), child.wait())
        .await
        .is_err()
    {
        let _ = child.kill().await;
    }
    result
}

#[tauri::command]
pub(crate) async fn get_copilot_quota() -> Result<Snapshot, QuotaError> {
    static BUSY: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _guard = BUSY.try_lock().map_err(|_| QuotaError::Busy)?;
    let path = cli_path().ok_or(QuotaError::NotInstalled)?;
    let mut command = Command::new(path);
    // The CLI runs in a temporary directory. Resolve a relative override
    // against the same directory as the local session importer.
    if let Some(root) = super::config_root().filter(|p| p.is_relative()) {
        command.env(
            "COPILOT_HOME",
            std::path::absolute(root).map_err(|_| QuotaError::StartFailed)?,
        );
    }
    let before = login::current();
    match query(command).await {
        Ok((mut snapshot, account)) => {
            snapshot.login_period = login::bind(before, account)?;
            Ok(snapshot)
        }
        Err(error) => {
            if matches!(error, QuotaError::Changed | QuotaError::SignIn) {
                login::clear();
            }
            Err(error)
        }
    }
}

/// Local ownership check only. Never start Copilot or look up a credential.
#[tauri::command]
pub(crate) async fn get_copilot_quota_period() -> Option<String> {
    tauri::async_runtime::spawn_blocking(login::checked_period)
        .await
        .ok()
        .flatten()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn community_quota_samples() {
        for case in crate::quota_samples::cases(include_str!("../../fixtures/quota/copilot.json")) {
            let mut snap = parse(&case.input).unwrap();
            if let Some(user) = case.input.get("copilotUser") {
                snap.attach_identity(
                    &json!({"host":"github.com","login":"demo"}),
                    &json!({"host":"github.com","login":"demo","copilotUser":user}),
                )
                .unwrap();
                assert_eq!(snap.usage_based, user["token_based_billing"].as_bool());
            }
            assert_eq!(
                serde_json::to_value(&snap.plan).unwrap().as_str(),
                case.plan.as_deref()
            );
            let snap = snap.require_usage().unwrap();
            assert_eq!(snap.credits_used, case.credits_used);
            case.check_values(
                snap.meters
                    .iter()
                    .filter_map(|m| Some((m.key, 100.0 - m.remaining_pct?, m.resets_at))),
                None,
            );
        }
    }

    #[test]
    fn credit_counters_are_scoped_to_one_verified_premium_snapshot() {
        let auth = json!({"host":"github.com","login":"demo"});
        let mut snapshot = parse(&json!({"quotaSnapshots":{"premium_interactions":{
            "remainingPercentage":60, "entitlementRequests":100, "usedRequests":40,
            "resetDate":"2030-01-01T00:00:00Z"
        }}}))
        .unwrap();
        snapshot.sampled_at = 1893455990000;
        let user = json!({"quota_snapshots":{
            "premium_interactions":{"credits_used":"12.75","token_based_billing":true,"quota_reset_at":1893456000},
            "chat":{"credits_used":12.75},"completions":{"credits_used":12.75}
        }});
        let mut info = json!({"host":"github.com","copilotUser":user});
        snapshot.attach_identity(&auth, &info).unwrap();
        assert_eq!(snapshot.credits_used, None);
        info["login"] = json!("demo");
        snapshot.attach_identity(&auth, &info).unwrap();
        assert_eq!(snapshot.credits_used, Some(12.75));
        assert_eq!(snapshot.usage_based, Some(true));
        assert_eq!(snapshot.meters[0].remaining_pct, Some(60.0));
        assert_eq!(snapshot.meters[0].used, Some(40.0));
        assert_eq!(snapshot.meters[0].total, Some(100.0));
        for reset in [1893455980, 1893457000] {
            info["copilotUser"]["quota_snapshots"]["premium_interactions"]["quota_reset_at"] =
                json!(reset);
            snapshot.attach_identity(&auth, &info).unwrap();
            assert_eq!(snapshot.credits_used, None);
        }
        info["copilotUser"]["quota_snapshots"]["premium_interactions"] =
            json!({"token_based_billing":false,"credits_used":12});
        snapshot.attach_identity(&auth, &info).unwrap();
        assert_eq!(snapshot.credits_used, None);
    }

    #[test]
    fn conflicting_billing_flags_hide_credits_and_keep_account_priority() {
        let mut snapshot = parse(&json!({"quotaSnapshots":{
            "premium_interactions":{
                "remainingPercentage":60, "entitlementRequests":100, "usedRequests":40,
                "resetDate":"2030-01-01T00:00:00Z"
            },
            "chat":{"remainingPercentage":48}
        }}))
        .unwrap();
        let meters = serde_json::to_value(&snapshot.meters).unwrap();

        for (account, detail, expected_usage_based) in
            [(true, false, Some(true)), (false, true, Some(false))]
        {
            for used in [0.0, 12.75] {
                snapshot.apply_user(&json!({
                    "token_based_billing":account,
                    "quota_snapshots":{"premium_interactions":{
                        "token_based_billing":detail, "credits_used":used
                    }}
                }));
                assert_eq!(snapshot.usage_based, expected_usage_based);
                assert_eq!(snapshot.credits_used, None);
                let wire = serde_json::to_value(&snapshot).unwrap();
                assert!(wire.get("creditsUsed").is_none());
                assert_eq!(wire["meters"], meters);
            }
        }

        for (account, detail) in [(Some(true), None), (None, Some(true))] {
            for (used, expected) in [(0.0, Some(0.0)), (7.5, Some(7.5))] {
                let mut premium = json!({"credits_used":used});
                if let Some(flag) = detail {
                    premium["token_based_billing"] = json!(flag);
                }
                let mut user = json!({"quota_snapshots":{"premium_interactions":premium}});
                if let Some(flag) = account {
                    user["token_based_billing"] = json!(flag);
                }
                snapshot.apply_user(&user);
                assert_eq!(snapshot.usage_based, Some(true));
                assert_eq!(snapshot.credits_used, expected);
                let wire = serde_json::to_value(&snapshot).unwrap();
                assert_eq!(wire["creditsUsed"], json!(expected.unwrap()));
                assert_eq!(wire["meters"], meters);
            }
        }
    }

    #[test]
    fn missing_or_invalid_credits_never_create_a_zero_or_hide_request_meters() {
        let mut snapshot =
            parse(&json!({"quotaSnapshots":{"chat":{"remainingPercentage":48}}})).unwrap();
        for value in [
            json!(-1),
            json!(true),
            json!(null),
            json!(""),
            json!(" "),
            json!("NaN"),
            json!("1e8"),
            json!("$12"),
            json!(9007199254740992u64),
        ] {
            snapshot.apply_user(&json!({"token_based_billing":true,"quota_snapshots":{
                "premium_interactions":{"credits_used":value},
                "chat":{"credits_used":25}
            }}));
            assert_eq!(snapshot.credits_used, None);
            assert_eq!(snapshot.meters[0].remaining_pct, Some(48.0));
        }
        snapshot.apply_user(&json!({"token_based_billing":true,"quota_snapshots":{
            "premium_interactions":{"entitlement":100,"quota_remaining":80},
            "completions":{"credits_used":20}
        }}));
        assert!(snapshot.credits_used.is_none());
        assert!(serde_json::to_value(&snapshot)
            .unwrap()
            .get("creditsUsed")
            .is_none());
    }

    #[test]
    fn distinguishes_unlimited_partial_and_unknown() {
        let snap = parse(&json!({"quotaSnapshots":{
            "chat":{"isUnlimitedEntitlement":true,"entitlementRequests":20,"remainingPercentage":0},
            "premium_interactions":{"usedRequests":0,"entitlementRequests":0,"remainingPercentage":100,"overage":2},
            "completions":{"usedRequests":12,"resetDate":"invalid"},
            "unknown":{"remainingPercentage":75}
        }})).unwrap();
        assert_eq!(snap.meters.len(), 3);
        assert!(snap
            .meters
            .iter()
            .all(|m| m.remaining_pct.is_none() && m.total.is_none() && m.resets_at.is_none()));
        assert_eq!(snap.meters[0].overage, Some(2.0));
        assert_eq!(snap.meters[0].used, None);
        assert!(snap.meters[1].unlimited);
        assert_eq!(snap.meters[2].used, Some(12.0));
        let sentinel = meter("chat", &json!({"entitlementRequests":-1})).unwrap();
        assert!(sentinel.unlimited);
        assert_eq!(parse(&json!({"quotaSnapshots":{"chat":{"remainingPercentage":101,"usedRequests":-1},"unknown":{}}})).unwrap().require_usage().unwrap_err(),QuotaError::Unavailable);
        assert_eq!(parse(&json!({})).unwrap_err(), QuotaError::Unsupported);
    }

    #[test]
    fn separates_usage_permission_from_additional_requests_and_preserves_date_precision() {
        let row = meter(
            "chat",
            &json!({
                "remainingPercentage":0, "usageAllowedWithExhaustedQuota":true,
                "overageAllowedWithExhaustedQuota":false, "resetDate":"2030-01-01"
            }),
        )
        .unwrap();
        assert_eq!(row.usage_after_limit, Some(true));
        assert_eq!(row.overage_allowed, Some(false));
        assert_eq!(row.resets_at, None);
        assert_eq!(row.reset_date.as_deref(), Some("2030-01-01"));
        let unknown = meter(
            "chat",
            &json!({"remainingPercentage":0,"resetDate":"2030-02-30"}),
        )
        .unwrap();
        assert_eq!(unknown.reset_date, None);
        assert_eq!(unknown.usage_after_limit, None);
        assert_eq!(unknown.overage_allowed, None);
    }

    #[test]
    fn prefers_reported_percentage_and_keeps_zero() {
        for pct in [0.0, 12.5, 100.0] {
            let row = meter(
                "chat",
                &json!({"remainingPercentage":pct,"usedRequests":1,"entitlementRequests":10}),
            )
            .unwrap();
            assert_eq!(row.remaining_pct, Some(pct));
        }
    }

    fn run<T>(future: impl std::future::Future<Output = T>) -> T {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(future)
    }

    fn reply(id: u32, result: Value) -> Value {
        json!({"id":id,"result":result})
    }

    fn script(messages: Vec<Value>) -> Rpc<std::io::Cursor<Vec<u8>>, Vec<u8>> {
        let mut input = Vec::new();
        for mut message in messages {
            message["jsonrpc"] = json!("2.0");
            let body = message.to_string();
            input.extend(format!("Content-Length: {}\r\n\r\n{body}", body.len()).as_bytes());
        }
        Rpc {
            input: std::io::Cursor::new(input),
            output: Vec::new(),
            sequence: 0,
            watching_account: false,
        }
    }

    #[test]
    fn quota_only_protocol_and_redaction() {
        let auth = json!({"isAuthenticated":true,"login":"隐藏","host":"private"});
        let mut rpc = script(vec![
            json!({"method":"account.authChanged"}),
            reply(1, json!({"ok":true})),
            reply(2, auth.clone()),
            reply(
                3,
                json!({"quotaSnapshots":{"chat":{"remainingPercentage":30,"secret":"hidden"}}}),
            ),
            reply(4, auth),
            reply(
                5,
                json!({"authInfo":{"host":"private","login":"隐藏","copilotUser":{
                    "copilot_plan":"business","token_based_billing":true,"analytics_tracking_id":"secret",
                    "organization_login_list":["secret"],"quota_snapshots":{"chat":{"percent_remaining":99}}
                }}}),
            ),
        ]);
        let (snapshot, account) = run(rpc.quota()).unwrap();
        assert_eq!(account, login::account("private", "隐藏"));
        let snap = serde_json::to_value(snapshot).unwrap();
        assert!(snap["sampledAt"].as_i64().unwrap() > 0);
        assert_eq!(
            snap["meters"],
            json!([{"key":"chat","unlimited":false,"remainingPct":30.0,"used":null,"total":null,"overage":null,"usageAfterLimit":null,"overageAllowed":null,"resetsAt":null,"resetDate":null}])
        );
        assert_eq!(snap["plan"], "business");
        assert_eq!(snap["usageBased"], true);
        assert_eq!(snap.as_object().unwrap().len(), 4);
        let mut wire = rpc.output.as_slice();
        for (i, method) in [
            "connect",
            "auth.getStatus",
            "account.getQuota",
            "auth.getStatus",
            "account.getCurrentAuth",
        ]
        .iter()
        .enumerate()
        {
            assert_eq!(
                run(read_frame(&mut wire)).unwrap(),
                json!({"jsonrpc":"2.0","id":i+1,"method":method,"params":{}})
            );
        }
        assert!(wire.is_empty());
    }

    #[test]
    fn scopes_plan_to_verified_identity() {
        let mut snapshot =
            parse(&json!({"quotaSnapshots":{"chat":{"remainingPercentage":42}}})).unwrap();
        let status = json!({"host":"https://team.example/","login":"alice"});
        let mut identity =
            json!({"host":"team.example","login":"ALICE","copilotUser":{"login":"alice"}});
        for (plan, expected) in [
            ("individual_pro", Some(Plan::ProPlus)),
            ("private-label", None),
        ] {
            identity["copilotUser"]["copilot_plan"] = json!(plan);
            snapshot.attach_identity(&status, &identity).unwrap();
            assert_eq!(snapshot.plan, expected);
        }
        assert!(!serde_json::to_string(&snapshot)
            .unwrap()
            .contains("private-label"));
        for other in [
            json!({"host":"other.example","login":"alice"}),
            json!({"host":"team.example","login":"bob"}),
            json!({"host":"team.example","login":"alice","copilotUser":{"login":"bob"}}),
        ] {
            assert_eq!(
                snapshot.attach_identity(&status, &other),
                Err(QuotaError::Changed)
            );
        }
        snapshot
            .attach_identity(
                &status,
                &json!({"host":"team.example","copilotUser":{"copilot_plan":"business"}}),
            )
            .unwrap();
        assert_eq!(snapshot.plan, None);
    }

    #[test]
    fn malformed_or_unknown_plan_identifiers_are_not_echoed() {
        for (user, expected) in [
            (json!({"copilot_plan":"private-label-secret"}), None),
            (
                json!({"copilot_plan":"individual","access_type_sku":"private-sku-secret"}),
                Some(Plan::Individual),
            ),
            (json!({"access_type_sku":"private-sku-secret"}), None),
            (json!({"copilot_plan":1}), None),
            (
                json!({"copilot_plan":"individual","access_type_sku":false}),
                Some(Plan::Individual),
            ),
            (json!({}), None),
        ] {
            let mut snapshot =
                parse(&json!({"quotaSnapshots":{"chat":{"remainingPercentage":42}}})).unwrap();
            snapshot.apply_user(&user);
            assert_eq!(snapshot.plan, expected, "input: {user}");
            let wire = serde_json::to_string(&snapshot).unwrap();
            assert!(!wire.contains("private-label-secret"));
            assert!(!wire.contains("private-sku-secret"));
        }
    }

    #[test]
    fn paid_sku_pairs_match_or_conflict_conservatively() {
        let lookup = |plan: &str, sku: &str| {
            parse_plan(&json!({"copilot_plan": plan, "access_type_sku": sku}))
        };
        let personal_plans = ["individual", "individual_pro", "individual_max"];
        let personal_skus = [
            "monthly_subscriber_quota",
            "plus_monthly_subscriber_quota",
            "max_monthly_subscriber_quota",
        ];
        let expected_personal = [
            [
                Some(Plan::Pro),
                Some(Plan::Individual),
                Some(Plan::Individual),
            ],
            [
                Some(Plan::Individual),
                Some(Plan::ProPlus),
                Some(Plan::Individual),
            ],
            [
                Some(Plan::Individual),
                Some(Plan::Individual),
                Some(Plan::Max),
            ],
        ];
        for (plan, expected) in personal_plans.into_iter().zip(expected_personal) {
            for (sku, expected) in personal_skus.into_iter().zip(expected) {
                assert_eq!(lookup(plan, sku), expected, "{plan} with {sku}");
            }
        }

        for (plan, sku, expected) in [
            (
                "business",
                "copilot_for_business_seat_quota",
                Some(Plan::Business),
            ),
            (
                "enterprise",
                "copilot_enterprise_seat_quota",
                Some(Plan::Enterprise),
            ),
        ] {
            assert_eq!(lookup(plan, sku), expected, "{plan} with {sku}");
        }

        for plan in personal_plans {
            for sku in [
                "copilot_for_business_seat_quota",
                "copilot_enterprise_seat_quota",
            ] {
                assert_eq!(lookup(plan, sku), None, "{plan} with {sku}");
            }
        }
        for plan in ["business", "enterprise"] {
            for sku in personal_skus {
                assert_eq!(lookup(plan, sku), None, "{plan} with {sku}");
            }
        }
        for (plan, sku) in [
            ("business", "copilot_enterprise_seat_quota"),
            ("enterprise", "copilot_for_business_seat_quota"),
        ] {
            assert_eq!(lookup(plan, sku), None, "{plan} with {sku}");
        }
        for sku in [
            "monthly_subscriber_quota",
            "plus_monthly_subscriber_quota",
            "max_monthly_subscriber_quota",
            "copilot_for_business_seat_quota",
            "copilot_enterprise_seat_quota",
        ] {
            let user = json!({"access_type_sku": sku});
            assert_eq!(parse_plan(&user), None, "missing plan with {sku}");
        }
    }

    #[test]
    fn free_and_signup_markers_take_precedence() {
        for (user, expected) in [
            (
                json!({
                    "copilot_plan":"individual_pro",
                    "access_type_sku":"free_limited_copilot",
                    "can_signup_for_limited":true
                }),
                Some(Plan::Free),
            ),
            (
                json!({
                    "copilot_plan":"individual_max",
                    "access_type_sku":"free_educational_quota",
                    "can_signup_for_limited":true
                }),
                Some(Plan::Student),
            ),
            (
                json!({
                    "copilot_plan":"enterprise",
                    "access_type_sku":"no_access",
                    "can_signup_for_limited":false
                }),
                None,
            ),
            (
                json!({"copilot_plan":"business","can_signup_for_limited":true}),
                None,
            ),
            (
                json!({
                    "copilot_plan":"free",
                    "access_type_sku":"monthly_subscriber_quota"
                }),
                Some(Plan::Free),
            ),
        ] {
            let mut snapshot =
                parse(&json!({"quotaSnapshots":{"chat":{"remainingPercentage":42}}})).unwrap();
            snapshot.apply_user(&user);
            assert_eq!(snapshot.plan, expected, "input: {user}");
        }
    }

    #[test]
    fn legacy_fields_do_not_infer_or_override_verified_plan() {
        for (user, expected) in [
            (
                json!({"copilot_plan":"free","chat_enabled":true}),
                Some(Plan::Free),
            ),
            (
                json!({"copilot_plan":"individual","chat_enabled":false}),
                Some(Plan::Individual),
            ),
            (
                json!({"copilot_plan":"business","can_upgrade_plan":true}),
                Some(Plan::Business),
            ),
            (
                json!({
                    "copilot_plan":"enterprise",
                    "quota_snapshots":{"premium_interactions":{"unlimited":true}}
                }),
                Some(Plan::Enterprise),
            ),
            (
                json!({
                    "chat_enabled":true,
                    "can_upgrade_plan":true,
                    "quota_snapshots":{"chat":{"credits_used":0}},
                    "token_based_billing":true
                }),
                None,
            ),
        ] {
            assert_eq!(parse_plan(&user), expected, "input: {user}");
        }
    }

    #[test]
    fn refreshes_plan_and_rejects_mismatched_identity() {
        let mut snapshot =
            parse(&json!({"quotaSnapshots":{"chat":{"remainingPercentage":42}}})).unwrap();
        let status = json!({"host":"github.com","login":"alice"});
        let identity = |login: &str, user: Value| json!({"host":"github.com","login":login,"copilotUser":user});

        snapshot
            .attach_identity(
                &status,
                &identity("alice", json!({"copilot_plan":"individual_pro"})),
            )
            .unwrap();
        assert_eq!(snapshot.plan, Some(Plan::ProPlus));

        snapshot
            .attach_identity(&status, &identity("alice", json!({})))
            .unwrap();
        assert_eq!(snapshot.plan, None);

        snapshot
            .attach_identity(
                &status,
                &identity("alice", json!({"copilot_plan":"enterprise"})),
            )
            .unwrap();
        assert_eq!(snapshot.plan, Some(Plan::Enterprise));

        let other_status = json!({"host":"github.com","login":"bob"});
        assert_eq!(
            snapshot.attach_identity(
                &other_status,
                &identity("alice", json!({"copilot_plan":"individual_max"})),
            ),
            Err(QuotaError::Changed)
        );
        assert_eq!(snapshot.plan, Some(Plan::Enterprise));
    }

    #[test]
    fn credits_without_request_meters_require_verified_metadata() {
        let auth = json!({"isAuthenticated":true,"login":"demo","host":"github.com"});
        for (login, expected) in [("demo", Ok(0.25)), ("different", Err(QuotaError::Changed))] {
            let mut rpc = script(vec![
                reply(1, json!({})),
                reply(2, auth.clone()),
                reply(3, json!({"quotaSnapshots":{}})),
                reply(4, auth.clone()),
                reply(
                    5,
                    json!({"authInfo":{"host":"github.com","login":login,"copilotUser":{
                        "token_based_billing":true,
                        "quota_snapshots":{"premium_interactions":{"credits_used":0.25,"unrelated":"secret"}}
                    }}}),
                ),
            ]);
            let result = run(rpc.quota()).map(|(snapshot, _)| {
                let wire = serde_json::to_value(&snapshot).unwrap();
                assert_eq!(wire["creditsUsed"], 0.25);
                assert!(!wire.to_string().contains("secret"));
                assert!(snapshot.meters.is_empty());
                snapshot.credits_used.unwrap()
            });
            assert_eq!(result, expected);
        }
        let mut rpc = script(vec![
            reply(1, json!({})),
            reply(2, auth.clone()),
            reply(3, json!({"quotaSnapshots":{}})),
            reply(4, auth),
            json!({"id":5,"error":{"code":-32601}}),
        ]);
        assert_eq!(run(rpc.quota()).unwrap_err(), QuotaError::Unavailable);
    }

    #[test]
    fn optional_metadata_does_not_replace_live_quota() {
        let auth = json!({"isAuthenticated":true,"login":"alice","host":"github.com"});
        for last in [
            json!({"id":5,"error":{"code":-32601}}),
            reply(5, json!({"authInfo":null})),
            reply(
                5,
                json!({"authInfo":{"host":"github.com","login":"alice","copilotUser":{
                    "copilot_plan":"private-label","token_based_billing":"invalid","organization_list":[{"name":"private"}]
                }}}),
            ),
        ] {
            let mut rpc = script(vec![
                reply(1, json!({})),
                reply(2, auth.clone()),
                reply(
                    3,
                    json!({"quotaSnapshots":{"chat":{"remainingPercentage":70}}}),
                ),
                reply(4, auth.clone()),
                last,
            ]);
            let (snapshot, _) = run(rpc.quota()).unwrap();
            assert_eq!(snapshot.meters[0].remaining_pct, Some(70.0));
            assert_eq!(snapshot.plan, None);
            assert_eq!(snapshot.usage_based, None);
        }
    }

    #[test]
    fn rejects_account_change_during_optional_lookup() {
        let auth = json!({"isAuthenticated":true,"login":"alice","host":"github.com"});
        for last in [
            json!({"method":"account.authChanged"}),
            reply(5, json!({"authInfo":{"host":"github.com","login":"bob"}})),
        ] {
            let mut rpc = script(vec![
                reply(1, json!({})),
                reply(2, auth.clone()),
                reply(
                    3,
                    json!({"quotaSnapshots":{"chat":{"remainingPercentage":70}}}),
                ),
                reply(4, auth.clone()),
                last,
            ]);
            assert_eq!(run(rpc.quota()).unwrap_err(), QuotaError::Changed);
        }
    }

    #[test]
    fn stops_on_sign_out_and_old_cli() {
        let mut rpc = script(vec![
            reply(1, json!({})),
            reply(2, json!({"isAuthenticated":false})),
        ]);
        assert_eq!(run(rpc.quota()).unwrap_err(), QuotaError::SignIn);
        assert_eq!(rpc.sequence, 2);
        let mut legacy = script(vec![
            json!({"id":1,"error":{"code":-32601}}),
            reply(2, json!({})),
            reply(3, json!({"isAuthenticated":true})),
            json!({"id":4,"error":{"code":-32601,"message":"private"}}),
        ]);
        assert_eq!(run(legacy.quota()).unwrap_err(), QuotaError::Unsupported);
        assert_eq!(legacy.sequence, 4);
    }

    #[test]
    fn rejects_account_change_during_read() {
        for last in [
            reply(4, json!({"isAuthenticated":true,"login":"b"})),
            json!({"method":"account.authChanged"}),
        ] {
            let mut rpc = script(vec![
                reply(1, json!({})),
                reply(2, json!({"isAuthenticated":true,"login":"a"})),
                reply(
                    3,
                    json!({"quotaSnapshots":{"chat":{"remainingPercentage":75}}}),
                ),
                last,
            ]);
            assert_eq!(run(rpc.quota()).unwrap_err(), QuotaError::Changed);
        }
    }

    #[test]
    fn rejects_malformed_and_unbounded_frames() {
        for bad in [
            "Content-Length: 262145\r\n\r\n",
            "Content-Length: 2\nContent-Length: 2\n\n{}",
            "Content-Length: 5\n\n{}",
            "garbage\n\n",
            &"x".repeat(5000),
        ] {
            assert!(run(read_frame(&mut bad.as_bytes())).is_err());
        }
        let mut rpc = script(vec![json!({"method":"event"}); 33]);
        assert_eq!(run(rpc.quota()).unwrap_err(), QuotaError::Unavailable);
    }

    #[test]
    #[ignore = "requires an explicit AGENTHUD_TEST_COPILOT binary and an isolated signed-out environment"]
    fn isolated_cli_reports_signed_out() {
        let mut command = Command::new(std::env::var_os("AGENTHUD_TEST_COPILOT").unwrap());
        let home = tempfile::tempdir().unwrap();
        command
            .env_clear()
            .env("HOME", home.path())
            .env("COPILOT_HOME", home.path().join(".copilot"))
            .env("XDG_CONFIG_HOME", home.path().join(".config"))
            .env("CI", "true")
            .env("PATH", "/usr/bin:/bin")
            .env("COPILOT_DISABLE_TELEMETRY", "1");
        assert_eq!(run(query(command)).unwrap_err(), QuotaError::SignIn);
    }
}
