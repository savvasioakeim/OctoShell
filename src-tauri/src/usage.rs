//! How much of each account's allowance is left: the numbers the Usage pane shows.
//!
//! Two providers, two sources, both the ones the vendors' own tools read:
//!
//! - **Claude** answers `GET https://api.anthropic.com/api/oauth/usage` with the
//!   OAuth token Claude Code stored at login. On macOS that token lives in the
//!   login keychain under `Claude Code-credentials`, suffixed for a non-default
//!   `CLAUDE_CONFIG_DIR` with the first 8 hex chars of the dir's SHA-256
//!   (`/Users/me/.claude-a` → `Claude Code-credentials-fdbac6f9`). Elsewhere it is
//!   `<config dir>/.credentials.json`. The token never leaves this process: the
//!   webview only ever sees percentages and reset times.
//! - **Codex** answers `account/rateLimits/read` on `codex app-server`, the
//!   JSON-RPC server Codex's own IDE extensions talk to, started with the
//!   account's `CODEX_HOME`. The session rollouts also record rate limits, but
//!   they cannot say which account a turn ran on (two homes can share one
//!   `sessions` folder, and on this machine they do), so they are not used.
//!
//! Everything returns a `Usage` rather than an error: an account whose numbers
//! cannot be read is still a row, with the reason in `error`.

use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use sha2::{Digest, Sha256};

/// One limit window.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UsageWindow {
    /// 0-100.
    pub used_percent: f64,
    /// When the window resets, epoch seconds.
    pub resets_at: Option<i64>,
}

#[derive(Serialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    /// The rolling 5-hour window. None when the plan has none.
    pub session: Option<UsageWindow>,
    /// The weekly window.
    pub week: Option<UsageWindow>,
    /// When these numbers were true, epoch ms. For Codex that is the last turn on
    /// the account, which can be hours old; the pane says so.
    pub observed_at: Option<i64>,
    pub error: Option<String>,
    /// The plan the vendor reports ("plus", "pro"), when it does.
    pub plan: Option<String>,
    /// Codex: free "full reset" credits waiting to be used.
    pub free_resets: Option<i64>,
}

pub(crate) fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

fn fail(msg: impl Into<String>) -> Usage {
    Usage { error: Some(msg.into()), ..Default::default() }
}

// ───────────────────────────── Claude ─────────────────────────────

/// The keychain service Claude Code uses for a config dir (`None` = default).
fn claude_keychain_service(config_dir: Option<&str>) -> String {
    match config_dir.filter(|d| !d.is_empty()) {
        None => "Claude Code-credentials".into(),
        Some(dir) => {
            let digest = Sha256::digest(dir.as_bytes());
            let hex: String = digest.iter().take(4).map(|b| format!("{b:02x}")).collect();
            format!("Claude Code-credentials-{hex}")
        }
    }
}

/// `claudeAiOauth.accessToken` out of the stored credentials JSON.
fn access_token_from(json: &str) -> Option<String> {
    let v: serde_json::Value = serde_json::from_str(json).ok()?;
    v.get("claudeAiOauth")?.get("accessToken")?.as_str().map(str::to_owned).filter(|t| !t.is_empty())
}

fn claude_token(config_dir: Option<&str>) -> Result<String, String> {
    #[cfg(target_os = "macos")]
    {
        let service = claude_keychain_service(config_dir);
        let out = std::process::Command::new("security")
            .args(["find-generic-password", "-s", &service, "-w"])
            .output()
            .map_err(|e| format!("could not run `security`: {e}"))?;
        if out.status.success() {
            if let Some(t) = access_token_from(String::from_utf8_lossy(&out.stdout).trim()) {
                return Ok(t);
            }
        }
    }
    let dir = match config_dir.filter(|d| !d.is_empty()) {
        Some(d) => PathBuf::from(d),
        None => crate::platform::home_dir().ok_or("no home directory")?.join(".claude"),
    };
    let raw = std::fs::read_to_string(dir.join(".credentials.json"))
        .map_err(|_| "not logged in (no stored Claude credentials for this profile)".to_string())?;
    access_token_from(&raw).ok_or_else(|| "stored credentials have no OAuth token (an API-key login has no usage limits to show)".into())
}

/// `{ "utilization": 42.0, "resets_at": "2026-09-23T15:00:00Z" }` → a window.
pub(crate) fn claude_window(v: Option<&serde_json::Value>) -> Option<UsageWindow> {
    let v = v?;
    let used = v.get("utilization")?.as_f64()?;
    let resets_at = v
        .get("resets_at")
        .and_then(|r| r.as_str())
        .and_then(|s| chrono_free_parse_rfc3339(s));
    Some(UsageWindow { used_percent: used, resets_at })
}

/// `{ "kind": "session", "percent": 12, "resets_at": "…" }` from `limits[]` → a window.
fn claude_limit_window(l: &serde_json::Value) -> Option<UsageWindow> {
    Some(UsageWindow {
        used_percent: l.get("percent")?.as_f64()?,
        resets_at: l.get("resets_at").and_then(|r| r.as_str()).and_then(chrono_free_parse_rfc3339),
    })
}

/// The 5-hour and weekly windows of a usage response. `limits[]` lists the
/// windows the account actually has: since 2026-10 the $200 plan has no 5-hour
/// window, and then `limits[]` carries no `session` entry and `five_hour` is null.
/// A response without `limits[]` (the older shape) falls back to the buckets alone.
fn claude_windows(v: &serde_json::Value) -> (Option<UsageWindow>, Option<UsageWindow>) {
    let Some(limits) = v.get("limits").and_then(|l| l.as_array()) else {
        return (claude_window(v.get("five_hour")), claude_window(v.get("seven_day")));
    };
    let find = |kind: &str| limits.iter().find(|l| l.get("kind").and_then(|k| k.as_str()) == Some(kind));
    let session = find("session").and_then(|l| claude_window(v.get("five_hour")).or_else(|| claude_limit_window(l)));
    let week = claude_window(v.get("seven_day")).or_else(|| find("weekly_all").and_then(claude_limit_window));
    (session, week)
}

/// Seconds since the epoch for an RFC 3339 timestamp (`2026-09-23T15:00:00.123+00:00`
/// or `…Z`). Hand-rolled to avoid a date crate for one field.
fn chrono_free_parse_rfc3339(s: &str) -> Option<i64> {
    let (date, rest) = s.split_once('T')?;
    let mut d = date.split('-').map(|p| p.parse::<i64>().ok());
    let (y, mo, da) = (d.next()??, d.next()??, d.next()??);
    let time_end = rest.find(|c: char| c == 'Z' || c == '+' || c == '-').unwrap_or(rest.len());
    let (time, zone) = rest.split_at(time_end);
    let mut t = time.split(':');
    let h = t.next()?.parse::<i64>().ok()?;
    let mi = t.next()?.parse::<i64>().ok()?;
    let se = t.next().map(|x| x.split('.').next().unwrap_or("0")).unwrap_or("0").parse::<i64>().ok()?;
    let offset = match zone.chars().next() {
        Some('+') | Some('-') => {
            let sign = if zone.starts_with('-') { -1 } else { 1 };
            let mut z = zone[1..].split(':');
            let zh = z.next()?.parse::<i64>().ok()?;
            let zm = z.next().unwrap_or("0").parse::<i64>().ok()?;
            sign * (zh * 3600 + zm * 60)
        }
        _ => 0,
    };
    // Days from civil (Howard Hinnant's algorithm).
    let y2 = if mo <= 2 { y - 1 } else { y };
    let era = (if y2 >= 0 { y2 } else { y2 - 399 }) / 400;
    let yoe = y2 - era * 400;
    let doy = (153 * (if mo > 2 { mo - 3 } else { mo + 9 }) + 2) / 5 + da - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(days * 86_400 + h * 3600 + mi * 60 + se - offset)
}

/// The plan Claude Code recorded for this login. `.claude.json` holds the account
/// profile the CLI fetched; only `oauthAccount` is read, and it has no tokens, so
/// the credentials and the keychain stay out of it.
fn claude_plan_in(raw: &str) -> Option<String> {
    #[derive(serde::Deserialize)]
    struct File {
        #[serde(rename = "oauthAccount")]
        account: Option<Account>,
    }
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Account {
        organization_rate_limit_tier: Option<String>,
        user_rate_limit_tier: Option<String>,
        organization_type: Option<String>,
        plan_display_name: Option<String>,
    }
    let a = serde_json::from_str::<File>(raw).ok()?.account?;
    // "default_claude_max_20x" names the multiple, which is what sizes the account.
    let tier = a.user_rate_limit_tier.or(a.organization_rate_limit_tier).unwrap_or_default();
    if let Some(at) = tier.find("max_") {
        return Some(tier[at..].replace('_', " "));
    }
    a.organization_type
        .map(|t| t.trim_start_matches("claude_").to_owned())
        .filter(|t| !t.is_empty())
        .or(a.plan_display_name)
}

fn claude_plan(config_dir: Option<&str>) -> Option<String> {
    let file = match config_dir.filter(|d| !d.is_empty()) {
        Some(dir) => std::path::PathBuf::from(dir).join(".claude.json"),
        None => crate::platform::home_dir()?.join(".claude.json"),
    };
    claude_plan_in(&std::fs::read_to_string(file).ok()?)
}

/// Usage plus the plan, which doesn't need the login: it shows even when the
/// usage read fails.
#[tauri::command]
pub async fn claude_usage(config_dir: Option<String>) -> Usage {
    let plan = claude_plan(config_dir.as_deref());
    Usage { plan, ..claude_usage_read(config_dir).await }
}

async fn claude_usage_read(config_dir: Option<String>) -> Usage {
    let token = match claude_token(config_dir.as_deref()) {
        Ok(t) => t,
        Err(e) => return fail(e),
    };
    let resp = reqwest::Client::new()
        .get("https://api.anthropic.com/api/oauth/usage")
        .bearer_auth(token)
        .header("anthropic-beta", "oauth-2025-04-20")
        .timeout(std::time::Duration::from_secs(8))
        .send()
        .await;
    let resp = match resp {
        Ok(r) => r,
        Err(e) => return fail(format!("usage request failed: {e}")),
    };
    let status = resp.status();
    if status.as_u16() == 401 {
        return fail("the stored login has expired; run `claude` once with this profile to refresh it");
    }
    if status.as_u16() == 429 {
        return fail("rate limited by the usage endpoint; will retry later");
    }
    if !status.is_success() {
        return fail(format!("usage endpoint answered {status}"));
    }
    let v: serde_json::Value = match resp.json().await {
        Ok(v) => v,
        Err(e) => return fail(format!("unreadable usage response: {e}")),
    };
    let (session, week) = claude_windows(&v);
    Usage {
        session,
        week,
        observed_at: Some(now_ms()),
        error: None,
        plan: None,
        free_resets: None,
    }
}

// ───────────────────────────── Codex ─────────────────────────────

/// One window from the app-server (`{ usedPercent, windowDurationMins, resetsAt }`),
/// with its length so the caller can tell the 5-hour one from the weekly one:
/// which slot is "primary" depends on the plan (a Pro account reports only the
/// weekly window, as primary).
fn codex_window(v: Option<&serde_json::Value>) -> Option<(UsageWindow, i64)> {
    let v = v.filter(|v| v.is_object())?;
    let w = UsageWindow {
        used_percent: v.get("usedPercent")?.as_f64()?,
        resets_at: v.get("resetsAt").and_then(|r| r.as_i64()),
    };
    Some((w, v.get("windowDurationMins").and_then(|m| m.as_i64()).unwrap_or(0)))
}

/// Sort the reported windows into session (under a day) and week.
fn codex_windows(limits: &serde_json::Value) -> (Option<UsageWindow>, Option<UsageWindow>) {
    let mut session = None;
    let mut week = None;
    for slot in ["primary", "secondary"] {
        if let Some((w, mins)) = codex_window(limits.get(slot)) {
            if mins >= 24 * 60 { week = week.or(Some(w)) } else { session = session.or(Some(w)) }
        }
    }
    (session, week)
}

/// Ask `codex app-server` (as the account in `codex_home`) for its rate limits.
fn codex_rate_limits(codex_home: &str) -> Result<serde_json::Value, String> {
    codex_request(codex_home, "account/rateLimits/read", None, None)
}

/// Ask `codex app-server` (as the account in `codex_home`, started in `cwd` when
/// given) one JSON-RPC `method` with `params`, and return its `result`.
/// Blocking; runs on a worker thread. The server is killed as soon as it has
/// answered, and after 15 s if it never does.
pub(crate) fn codex_request(
    codex_home: &str,
    method: &str,
    params: Option<serde_json::Value>,
    cwd: Option<&Path>,
) -> Result<serde_json::Value, String> {
    use std::io::{BufRead, BufReader, Write};
    use std::process::{Command, Stdio};

    // npm installs `codex` as a `.cmd` shim on Windows, which Command can't
    // start by name; `cmd /c` resolves it the way a terminal would.
    #[cfg(windows)]
    let mut cmd = {
        let mut c = Command::new("cmd");
        c.args(["/c", "codex"]);
        c
    };
    #[cfg(not(windows))]
    let mut cmd = Command::new("codex");
    cmd.arg("app-server")
        .env("CODEX_HOME", codex_home)
        // An API key in the environment would make Codex report that key's
        // limits instead of the account's login (the same reason a shell wrapper
        // unsets these before running `codex`).
        .env_remove("OPENAI_API_KEY")
        .env_remove("CODEX_API_KEY")
        .env_remove("CODEX_ACCESS_TOKEN")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }
    crate::platform::hide_console(&mut cmd);
    let mut child = cmd.spawn().map_err(|e| format!("could not start `codex app-server` (is Codex installed?): {e}"))?;

    let mut call = serde_json::json!({ "jsonrpc": "2.0", "id": 1, "method": method });
    if let Some(p) = params {
        call["params"] = p;
    }
    let requests = format!(
        "{}\n{}\n{call}\n",
        r#"{"jsonrpc":"2.0","id":0,"method":"initialize","params":{"clientInfo":{"name":"octoshell","title":"OctoShell","version":"0.1.0"}}}"#,
        r#"{"jsonrpc":"2.0","method":"initialized"}"#,
    );
    // Held open until we have the answer (closing stdin ends the server), then
    // dropped after the kill below.
    let mut stdin = child.stdin.take();
    if let Some(w) = stdin.as_mut() {
        let _ = w.write_all(requests.as_bytes());
        let _ = w.flush();
    }
    let stdout = child.stdout.take().ok_or("no stdout from codex")?;

    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) else { continue };
            if v.get("id").and_then(|i| i.as_i64()) == Some(1) {
                let _ = tx.send(v);
                return;
            }
        }
    });
    let answer = rx.recv_timeout(std::time::Duration::from_secs(15));
    let _ = child.kill();
    let _ = child.wait();
    drop(stdin);
    let v = answer.map_err(|_| "codex app-server did not answer within 15 s".to_string())?;
    if let Some(e) = v.get("error") {
        let msg = e.get("message").and_then(|m| m.as_str()).unwrap_or("unknown error");
        return Err(format!("Codex: {msg}"));
    }
    v.get("result").cloned().ok_or_else(|| "Codex answered without a result".into())
}

#[tauri::command]
pub async fn codex_usage(codex_home: Option<String>) -> Usage {
    // No folder = the default account, which lives where Codex itself looks.
    let codex_home = match codex_home.filter(|h| !h.is_empty()) {
        Some(h) => h,
        None => match crate::platform::home_dir() {
            Some(h) => h.join(".codex").to_string_lossy().into_owned(),
            None => return fail("no home directory to find the default Codex account in"),
        },
    };
    if !Path::new(&codex_home).is_dir() {
        return fail(format!("no Codex home at {codex_home}"));
    }
    let home = codex_home.clone();
    let result = match tauri::async_runtime::spawn_blocking(move || codex_rate_limits(&home)).await {
        Ok(r) => r,
        Err(e) => return fail(format!("usage read crashed: {e}")),
    };
    let result = match result {
        Ok(r) => r,
        Err(e) => return fail(e),
    };
    let Some(limits) = result.get("rateLimits").filter(|l| l.is_object()) else {
        return fail("Codex reported no rate limits for this account (an API-key login has none)");
    };
    let (session, week) = codex_windows(limits);
    let resets = result
        .pointer("/rateLimitResetCredits/availableCount")
        .and_then(|n| n.as_i64())
        .filter(|n| *n > 0);
    Usage {
        session,
        week,
        observed_at: Some(now_ms()),
        error: None,
        plan: limits.get("planType").and_then(|p| p.as_str()).map(str::to_owned),
        free_resets: resets,
    }
}

/// Codex homes in `home` that hold a login: `.codex` and `.codex-*` with an
/// `auth.json`. A symlink to another home counts once, under the real folder's
/// name (`~/.codex -> ~/.codex-a` is one account, called `.codex-a`).
#[tauri::command]
pub fn list_codex_homes(home: String) -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(&home) else { return Vec::new() };
    let mut found: Vec<(bool, PathBuf, PathBuf)> = Vec::new(); // (is_link, path, canonical)
    for e in entries.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        if name != ".codex" && !name.starts_with(".codex-") {
            continue;
        }
        let path = e.path();
        if !path.join("auth.json").is_file() {
            continue;
        }
        let is_link = std::fs::symlink_metadata(&path).map(|m| m.file_type().is_symlink()).unwrap_or(false);
        let canonical = std::fs::canonicalize(&path).unwrap_or_else(|_| path.clone());
        found.push((is_link, path, canonical));
    }
    // Real folders first, so a symlink loses to the folder it points at.
    found.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    let mut seen = std::collections::HashSet::new();
    found
        .into_iter()
        .filter(|(_, _, c)| seen.insert(c.clone()))
        .map(|(_, p, _)| p.to_string_lossy().into_owned())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claude_plan_comes_from_the_account_profile() {
        let tier = r#"{"primaryApiKey":"x","oauthAccount":{"organizationRateLimitTier":"default_claude_max_20x","userRateLimitTier":null,"organizationType":"claude_max","planDisplayName":"Ultra"}}"#;
        assert_eq!(claude_plan_in(tier).as_deref(), Some("max 20x"));
        let pro = r#"{"oauthAccount":{"organizationRateLimitTier":"default_claude_ai","organizationType":"claude_pro"}}"#;
        assert_eq!(claude_plan_in(pro).as_deref(), Some("pro"));
        let display = r#"{"oauthAccount":{"planDisplayName":"Ultra"}}"#;
        assert_eq!(claude_plan_in(display).as_deref(), Some("Ultra"));
        assert_eq!(claude_plan_in(r#"{"projects":{}}"#), None);
        assert_eq!(claude_plan_in("not json"), None);
    }

    #[test]
    fn keychain_service_matches_claude_code() {
        // Verified against the machine this was written on: these are the real
        // entries Claude Code created for these config dirs.
        assert_eq!(claude_keychain_service(None), "Claude Code-credentials");
        assert_eq!(claude_keychain_service(Some("/Users/me/.claude-a")), "Claude Code-credentials-fdbac6f9");
        assert_eq!(claude_keychain_service(Some("/Users/me/.claude-b")), "Claude Code-credentials-b9452ff3");
    }

    #[test]
    fn rfc3339_parses_with_zone_and_fraction() {
        assert_eq!(chrono_free_parse_rfc3339("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(chrono_free_parse_rfc3339("2026-09-23T15:00:00Z"), Some(1_790_175_600));
        assert_eq!(chrono_free_parse_rfc3339("2026-09-23T18:00:00.512+03:00"), Some(1_790_175_600));
    }

    #[test]
    fn codex_windows_sorted_by_length_not_slot() {
        // A Pro account reports only the weekly window, as `primary`.
        let pro = serde_json::json!({ "primary": { "usedPercent": 68, "windowDurationMins": 10080, "resetsAt": 1790412192 }, "secondary": null });
        let (s, w) = codex_windows(&pro);
        assert!(s.is_none());
        assert_eq!(w, Some(UsageWindow { used_percent: 68.0, resets_at: Some(1_790_412_192) }));
        // A Plus account reports both.
        let plus = serde_json::json!({
            "primary": { "usedPercent": 32, "windowDurationMins": 300, "resetsAt": 1790104453 },
            "secondary": { "usedPercent": 33, "windowDurationMins": 10080, "resetsAt": 1790242813 }
        });
        let (s, w) = codex_windows(&plus);
        assert_eq!(s.unwrap().used_percent, 32.0);
        assert_eq!(w.unwrap().used_percent, 33.0);
    }

    #[test]
    fn claude_window_reads_utilization() {
        let v: serde_json::Value = serde_json::json!({ "utilization": 42.5, "resets_at": "2026-09-23T15:00:00Z" });
        assert_eq!(claude_window(Some(&v)), Some(UsageWindow { used_percent: 42.5, resets_at: Some(1_790_175_600) }));
    }

    #[test]
    fn claude_windows_follow_the_accounts_limits() {
        // A weekly-only account, as the endpoint answered on 2026-10-31 (trimmed).
        let weekly_only = serde_json::json!({
            "five_hour": null,
            "seven_day": { "utilization": 8.0, "resets_at": "2026-11-06T14:00:00.599449+00:00" },
            "limits": [
                { "kind": "weekly_all", "percent": 8, "resets_at": "2026-11-06T14:00:00.599449+00:00" },
                { "kind": "weekly_scoped", "percent": 0, "resets_at": "2026-11-06T14:00:00+00:00", "scope": { "model": { "display_name": "Fable" } } }
            ]
        });
        let (s, w) = claude_windows(&weekly_only);
        assert!(s.is_none());
        assert_eq!(w.unwrap().used_percent, 8.0);

        // An account with a 5-hour window that has no bucket yet still has the window.
        let idle = serde_json::json!({
            "five_hour": null,
            "seven_day": { "utilization": 30.0, "resets_at": "2026-09-23T15:00:00Z" },
            "limits": [{ "kind": "session", "percent": 0, "resets_at": null }, { "kind": "weekly_all", "percent": 30 }]
        });
        let (s, _) = claude_windows(&idle);
        assert_eq!(s, Some(UsageWindow { used_percent: 0.0, resets_at: None }));

        // The older shape, no limits[]: the buckets decide.
        let old = serde_json::json!({ "five_hour": { "utilization": 42.0, "resets_at": "2026-09-23T15:00:00Z" }, "seven_day": null });
        let (s, w) = claude_windows(&old);
        assert_eq!(s.unwrap().used_percent, 42.0);
        assert!(w.is_none());
    }
}

#[cfg(test)]
mod live {
    //! Reads the real accounts on this machine. Ignored by default; run with
    //! `cargo test usage::live -- --ignored --nocapture`.
    use super::*;
    #[test]
    #[ignore]
    fn read_this_machine() {
        let home = std::env::var("HOME").unwrap();
        println!("codex homes: {:?}", list_codex_homes(home.clone()));
        for h in list_codex_homes(home) {
            println!("{h}: {:?}", tauri::async_runtime::block_on(codex_usage(Some(h.clone()))));
        }
    }
}
