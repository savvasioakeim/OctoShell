//! MCP server status for a tab's live Claude session, behind the tab's MCP chip.
//!
//! The CLI answers `mcp_status`, `mcp_authenticate` and `mcp_reconnect` control
//! requests (see `AgentManager::control_call`). Its `mcp_status` answer carries
//! each server's config, headers and all, so nothing here hands that on: the UI
//! gets a name, a status and an error with every config value taken out.

use std::time::Duration;

use serde::Serialize;
use tauri::State;

use crate::agent::AgentManager;

/// One MCP server of a live session, as the UI may see it.
#[derive(Serialize, Clone)]
pub struct McpServerState {
    pub name: String,
    /// The CLI's own word: `connected`, `failed`, `needs-auth`, `pending`, `disabled`.
    pub status: String,
    pub error: Option<String>,
}

const STATUS_TIMEOUT: Duration = Duration::from_secs(10);
/// A reconnect restarts the server and waits for it, which the CLI bounds by
/// `MCP_TIMEOUT` (30 s by default).
const RECONNECT_TIMEOUT: Duration = Duration::from_secs(60);
/// Discovery plus client registration against the server's auth server.
const AUTH_TIMEOUT: Duration = Duration::from_secs(30);
/// An error longer than this is cut: some servers answer with a whole HTML page.
const ERROR_MAX: usize = 300;

/// Every string value in a server's config, at any depth (url, command, args,
/// headers, env, oauth), plus the URL's query values on their own. Only the
/// top-level `type` is left out: it's the CLI's own transport word (`http`,
/// `stdio`), and hiding it would blank every "http" in the text. A `type` key
/// anywhere deeper (a header, an env var) is a value like any other. There's no
/// length floor, so a short PIN goes too, at the cost of a garbled error when a
/// value is very short.
fn secrets(config: &serde_json::Value) -> Vec<String> {
    fn leaves(v: &serde_json::Value, out: &mut Vec<String>) {
        match v {
            serde_json::Value::String(s) => out.push(s.clone()),
            serde_json::Value::Array(a) => a.iter().for_each(|x| leaves(x, out)),
            serde_json::Value::Object(o) => o.values().for_each(|x| leaves(x, out)),
            _ => {}
        }
    }
    let mut out = Vec::new();
    if let Some(top) = config.as_object() {
        top.iter().filter(|(k, _)| *k != "type").for_each(|(_, x)| leaves(x, &mut out));
    }
    if let Some(query) = config["url"].as_str().and_then(|u| u.split_once('?')).map(|(_, q)| q) {
        out.extend(query.split('&').filter_map(|kv| kv.split_once('=')).map(|(_, v)| v.to_string()));
    }
    out.retain(|s| !s.is_empty());
    out
}

/// Replace every occurrence of every secret with `[redacted]`, in one pass, so a
/// short secret can't match inside a `[redacted]` an earlier one left behind.
/// Overlapping or touching matches collapse into one `[redacted]`.
fn hide_secrets(text: &str, secrets: &[String]) -> String {
    let mut hidden = vec![false; text.len()];
    for s in secrets {
        for (i, m) in text.match_indices(s.as_str()) {
            hidden[i..i + m.len()].iter_mut().for_each(|h| *h = true);
        }
    }
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < text.len() {
        if hidden[i] {
            while i < text.len() && hidden[i] {
                i += 1;
            }
            out.push_str("[redacted]");
        } else {
            let j = (i..text.len()).find(|&j| hidden[j]).unwrap_or(text.len());
            out.push_str(&text[i..j]);
            i = j;
        }
    }
    out
}

/// Replace each `marker` (case-insensitive) and what follows it up to the next
/// space, quote, `&` or `,` with `[redacted]`: `Bearer abc` and `token=abc` both
/// become just `[redacted]`. A `name=` marker takes the whole name with it, so
/// `access_token=abc` goes too.
fn scrub_after(text: &str, marker: &str) -> String {
    let lower = text.to_ascii_lowercase();
    let mut out = String::with_capacity(text.len());
    let mut last = 0;
    let mut from = 0;
    while let Some(i) = lower[from..].find(marker).map(|i| i + from) {
        let start = i + marker.len();
        let end = text[start..]
            .find(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | '&' | ','))
            .map_or(text.len(), |j| start + j);
        let begin = if marker.ends_with('=') {
            text[last..i]
                .char_indices()
                .rev()
                .find(|(_, c)| !(c.is_ascii_alphanumeric() || matches!(c, '_' | '-')))
                .map_or(last, |(j, c)| last + j + c.len_utf8())
        } else {
            i
        };
        out.push_str(&text[last..begin]);
        out.push_str("[redacted]");
        last = end;
        from = end.max(start);
    }
    out.push_str(&text[last..]);
    out
}

/// An error as the UI may show it: every config secret and anything shaped like
/// a credential taken out, and cut to `ERROR_MAX`.
pub(crate) fn redact(text: &str, secrets: &[String]) -> String {
    let mut t = hide_secrets(text, secrets);
    for marker in ["bearer ", "basic ", "token=", "key=", "secret=", "password=", "code="] {
        t = scrub_after(&t, marker);
    }
    let t = t.trim();
    if t.len() <= ERROR_MAX {
        return t.to_string();
    }
    let cut = (0..=ERROR_MAX).rev().find(|&i| t.is_char_boundary(i)).unwrap_or(0);
    format!("{}…", t[..cut].trim_end())
}

/// The servers in an `mcp_status` answer, config dropped and errors redacted.
fn states(status: &serde_json::Value) -> Vec<McpServerState> {
    status["mcpServers"]
        .as_array()
        .map(|servers| {
            servers
                .iter()
                .map(|s| McpServerState {
                    name: s["name"].as_str().unwrap_or_default().to_string(),
                    status: s["status"].as_str().unwrap_or("unknown").to_string(),
                    error: s["error"].as_str().map(|e| redact(e, &secrets(&s["config"]))),
                })
                .collect()
        })
        .unwrap_or_default()
}

/// What a debug test build keeps for `stream_tail`, so a verifier can see what
/// OctoShell asked and what it showed, never the raw answer.
#[cfg(all(debug_assertions, test_bridge))]
fn record(id: &str, request: &str, shown: serde_json::Value) {
    let line = serde_json::json!({ "type": "octo_mcp", "request": request, "shown": shown });
    crate::testbridge::record(id, &line.to_string());
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())?
}

/// The MCP servers of the tab's live session. `not-live` when it has none yet
/// (no message sent) or any more (closed, reaped while idle).
#[tauri::command]
pub async fn agent_mcp_status(manager: State<'_, AgentManager>, id: String) -> Result<Vec<McpServerState>, String> {
    let manager = manager.inner().clone();
    blocking(move || {
        let status = manager.control_call(&id, serde_json::json!({ "subtype": "mcp_status" }), STATUS_TIMEOUT)?;
        let shown = states(&status);
        #[cfg(all(debug_assertions, test_bridge))]
        record(&id, "mcp_status", serde_json::to_value(&shown).unwrap_or_default());
        Ok(shown)
    })
    .await
}

/// A failed request's error, redacted with that server's config as the session
/// holds it now. When the config can't be had (the session is gone, or doesn't
/// list the server), the CLI's text could hold anything, so `fallback` replaces it.
fn redact_for(manager: &AgentManager, id: &str, server: &str, error: &str, fallback: &str) -> String {
    let config = manager
        .control_call(id, serde_json::json!({ "subtype": "mcp_status" }), STATUS_TIMEOUT)
        .ok()
        .and_then(|s| s["mcpServers"].as_array()?.iter().find(|x| x["name"] == server).map(|x| x["config"].clone()));
    match config {
        Some(c) => redact(error, &secrets(&c)),
        None => fallback.to_string(),
    }
}

/// Restart one server. A failure comes back redacted with that server's config.
#[tauri::command]
pub async fn agent_mcp_reconnect(manager: State<'_, AgentManager>, id: String, server: String) -> Result<(), String> {
    let manager = manager.inner().clone();
    blocking(move || {
        let request = serde_json::json!({ "subtype": "mcp_reconnect", "serverName": server });
        let result = manager
            .control_call(&id, request, RECONNECT_TIMEOUT)
            .map(|_| ())
            .map_err(|e| redact_for(&manager, &id, &server, &e, "Reconnecting failed."));
        #[cfg(all(debug_assertions, test_bridge))]
        record(&id, "mcp_reconnect", serde_json::json!({ "server": server, "error": result.as_ref().err() }));
        result
    })
    .await
}

/// Start the server's OAuth login and open its page in the default browser. The
/// CLI waits for the browser's redirect on a localhost port and keeps the token
/// itself; `agent_mcp_reconnect` afterwards picks it up. `Ok(None)`: no login
/// was needed after all.
#[tauri::command]
pub async fn agent_mcp_authenticate(manager: State<'_, AgentManager>, id: String, server: String) -> Result<Option<String>, String> {
    let manager = manager.inner().clone();
    blocking(move || {
        let request = serde_json::json!({ "subtype": "mcp_authenticate", "serverName": server });
        let answer = manager
            .control_call(&id, request, AUTH_TIMEOUT)
            .map_err(|e| redact_for(&manager, &id, &server, &e, "Couldn't start the login."))?;
        let url = answer["authUrl"]
            .as_str()
            .filter(|u| u.starts_with("https://") || u.starts_with("http://"))
            .map(str::to_string);
        #[cfg(all(debug_assertions, test_bridge))]
        record(&id, "mcp_authenticate", serde_json::json!({ "server": server, "authUrl": url }));
        if let Some(u) = &url {
            open_in_browser(u)?;
        }
        Ok(url)
    })
    .await
}

pub(crate) fn open_in_browser(url: &str) -> Result<(), String> {
    use std::process::Command;
    #[cfg(target_os = "macos")]
    let mut cmd = Command::new("open");
    #[cfg(windows)]
    let mut cmd = Command::new("explorer");
    #[cfg(all(unix, not(target_os = "macos")))]
    let mut cmd = Command::new("xdg-open");
    cmd.arg(url);
    crate::platform::hide_console(&mut cmd);
    cmd.spawn().map(|_| ()).map_err(|e| format!("couldn't open the browser: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn config_never_reaches_the_ui() {
        let status = json!({ "mcpServers": [{
            "name": "partners",
            "status": "failed",
            "error": "HTTP 401 for https://x.test/mcp?api_key=q-secret-1 with Bearer abc.def and header-secret-2",
            "config": {
                "type": "http",
                "url": "https://x.test/mcp?api_key=q-secret-1",
                "headers": { "Authorization": "Bearer abc.def", "X-Key": "header-secret-2" },
            },
        }, {
            "name": "local",
            "status": "connected",
            "config": { "type": "stdio", "command": "node", "env": { "TOKEN": "env-secret-3" } },
        }] });
        let shown = states(&status);
        let text = serde_json::to_string(&shown).unwrap();
        for leak in ["q-secret-1", "abc.def", "header-secret-2", "env-secret-3", "Bearer", "config", "headers"] {
            assert!(!text.contains(leak), "{leak} leaked: {text}");
        }
        assert_eq!(shown[0].status, "failed");
        assert_eq!(shown[1].error, None);
    }

    /// Values with no credential prefix, short ones and ones passed as command
    /// arguments are taken out too.
    #[test]
    fn every_config_value_is_hidden() {
        let config = json!({
            "type": "stdio",
            "command": "node",
            "args": ["server.js", "--api", "argsecret"],
            "env": { "PIN": "ab123" },
        });
        let shown = redact("server.js crashed: PIN ab123 rejected for argsecret over stdio", &secrets(&config));
        assert_eq!(shown, "[redacted] crashed: PIN [redacted] rejected for [redacted] over stdio");
    }

    /// Only the transport word at the top is kept. A header or env var that
    /// happens to be called `type` is hidden like any other value.
    #[test]
    fn a_nested_type_is_hidden() {
        let config = json!({
            "type": "http",
            "url": "https://x.test/mcp",
            "headers": { "type": "hdr-type-secret" },
            "env": { "type": "env-type-secret" },
        });
        let found = secrets(&config);
        assert!(found.contains(&"hdr-type-secret".to_string()), "headers.type missing: {found:?}");
        assert!(found.contains(&"env-type-secret".to_string()), "env.type missing: {found:?}");
        assert!(!found.contains(&"http".to_string()), "the top-level type must stay out");
        let shown = redact("http 401: hdr-type-secret, env-type-secret", &found);
        assert_eq!(shown, "http 401: [redacted], [redacted]");
    }

    /// One pass: a one-letter secret can't eat into the `[redacted]` that another
    /// one left, and touching matches become one.
    #[test]
    fn short_secrets_dont_garble_the_marker() {
        let secrets = vec!["abc".to_string(), "e".to_string(), "c1".to_string()];
        assert_eq!(hide_secrets("x abc1 y", &secrets), "x [redacted] y");
        assert_eq!(hide_secrets("redacted", &secrets), "r[redacted]dact[redacted]d");
    }

    #[test]
    fn credential_shapes_are_scrubbed() {
        assert_eq!(redact("got bearer xyz, then", &[]), "got [redacted], then");
        assert_eq!(redact("url?access_token=abc&x=1", &[]), "url?[redacted]&x=1");
        assert_eq!(redact("a=1&api_key=k", &[]), "a=1&[redacted]");
        assert_eq!(redact("Connection closed", &[]), "Connection closed");
    }

    #[test]
    fn a_long_error_is_cut_on_a_char_boundary() {
        let e = "é".repeat(400);
        let r = redact(&e, &[]);
        assert!(r.ends_with('…') && r.len() <= ERROR_MAX + '…'.len_utf8());
    }
}
