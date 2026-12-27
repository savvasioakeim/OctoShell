//! AI backend for the assistant sidebar.
//!
//! Two transports, chosen at call time:
//!   1. **API** — if `ANTHROPIC_API_KEY` is set, call the Anthropic Messages
//!      API directly (key stays server-side, never in the WebView).
//!   2. **CLI fallback** — otherwise shell out to the locally installed
//!      `claude` (Claude Code) in headless print mode, reusing whatever account
//!      the user is already logged into. No key required.

use std::collections::HashMap;
use std::io::Read;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;

use serde::{Deserialize, Serialize};
use tauri::State;

use crate::platform;

const MODEL: &str = "claude-sonnet-5";
const API_URL: &str = "https://api.anthropic.com/v1/messages";
/// Output cap for the sidebar's API transport. 1024 silently truncated longer
/// answers mid-sentence; 8192 covers realistic assistant replies. (The CLI
/// transport has no such cap — this only affected the `ANTHROPIC_API_KEY` path.)
const MAX_TOKENS: u32 = 8192;

#[cfg(windows)]
const CLAUDE_BIN: &str = "claude.exe";
#[cfg(not(windows))]
const CLAUDE_BIN: &str = "claude";

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct ChatMessage {
    pub role: String,
    pub content: String,
}

/// One reply. Only the `claude` CLI fills in the rest: `session_id` names the
/// conversation it kept, so the next message can go on with it instead of sending
/// the whole chat again (src/ai/conversation.ts).
#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatReply {
    pub reply: String,
    pub session_id: Option<String>,
    /// What the conversation holds by now.
    pub context_tokens: Option<u64>,
    /// How much it can hold.
    pub context_window: Option<u64>,
    /// How long the service keeps it cached. Once that has passed, going on costs
    /// more than starting over.
    pub cache_secs: Option<u64>,
    /// The CLI's own events, for src/agents/slash.ts to read: what it started with,
    /// and what it answered to a command such as /context.
    pub init: Option<serde_json::Value>,
    pub report: Option<serde_json::Value>,
    pub limits: Option<serde_json::Value>,
    pub compacted: bool,
}

impl From<String> for ChatReply {
    fn from(reply: String) -> Self {
        Self { reply, ..Self::default() }
    }
}

/// Read what `claude --print --output-format stream-json` answered. Without a result
/// in it (Gemini, an older CLI) the text is the reply itself.
fn parse_reply(out: &str) -> Result<ChatReply, String> {
    let out = out.trim();
    let (mut v, mut init, mut report, mut limits, mut compacted) = (serde_json::Value::Null, None, None, None, false);
    for e in out.lines().filter_map(|l| serde_json::from_str::<serde_json::Value>(l).ok()) {
        match (e["type"].as_str(), e["subtype"].as_str()) {
            (Some("system"), Some("init")) => init = Some(e),
            (Some("system"), Some("compact_boundary")) => compacted = true,
            (Some("assistant"), _) if e["local_command_run"].is_object() => report = Some(e),
            (Some("rate_limit_event"), _) => limits = Some(e["rate_limit_info"].clone()),
            (Some("result"), _) => v = e,
            _ => {}
        }
    }
    if v.is_null() {
        return Ok(out.to_string().into());
    }
    let Some(reply) = v["result"].as_str() else {
        // It can name what went wrong without a result.
        return Err(v["errors"][0].as_str().unwrap_or("it ended without an answer").to_string());
    };
    if v["is_error"] == true {
        return Err(reply.trim().to_string());
    }
    let usage = &v["usage"];
    // `usage` adds up every request of the turn. The last one is what is held now.
    let last = usage["iterations"].as_array().and_then(|a| a.last()).unwrap_or(usage);
    let tokens = ["input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens", "output_tokens"]
        .iter()
        .filter_map(|k| last[k].as_u64())
        .sum();
    let an_hour = usage["cache_creation"]["ephemeral_1h_input_tokens"].as_u64() > Some(0);
    Ok(ChatReply {
        reply: reply.trim().to_string(),
        session_id: v["session_id"].as_str().map(String::from),
        context_tokens: Some(tokens),
        context_window: v["modelUsage"].as_object().and_then(|m| m.values().filter_map(|u| u["contextWindow"].as_u64()).max()),
        cache_secs: Some(if an_hour { 3600 } else { 300 }),
        init,
        report,
        limits,
        compacted,
    })
}

/// Thread-safe registry of in-flight orchestrator CLI turns, keyed by a caller-
/// chosen request id, so a running turn can be cancelled (its `claude` child
/// killed) the same way an agent turn can.
#[derive(Default, Clone)]
pub struct AiManager {
    runs: Arc<Mutex<HashMap<String, Child>>>,
}

impl AiManager {
    pub fn cancel(&self, id: &str) {
        if let Some(mut child) = self.runs.lock().unwrap().remove(id) {
            platform::kill_tree(child.id());
            let _ = child.kill();
        }
    }
}

/// Entry point invoked from the frontend. Picks API when a key exists,
/// otherwise the `claude` CLI fallback.
///
/// `model` selects the assistant's model (a CLI alias like "opus"/"sonnet", or a
/// full id for the API). `config_dir` selects a Claude Code *profile*: its value
/// becomes `CLAUDE_CONFIG_DIR` for the spawned `claude`, so a chosen account's
/// login is used. A selected profile forces the CLI transport (an env API key
/// must not silently override the account the user picked).
#[tauri::command]
pub async fn ai_chat(
    manager: State<'_, AiManager>,
    request_id: String,
    provider: Option<String>,
    messages: Vec<ChatMessage>,
    system: Option<String>,
    model: Option<String>,
    config_dir: Option<String>,
    base_url: Option<String>,
    num_ctx: Option<u64>,
    temperature: Option<f64>,
    // MCP server names the orchestrator may use (from Settings). Empty/None =
    // planner-only (no MCP servers loaded, the safe default).
    allowed_mcp: Option<Vec<String>>,
    // The open tabs' working directories. Only used to resolve MCP config: a
    // server's authenticated definition is usually project-scoped, so without
    // these we'd load the bare user-level one and fail to connect.
    cwds: Option<Vec<String>>,
    // MCP servers contributed by enabled mods, as `{name: {command,args,env}}`.
    // Merged with the ones from the user's Claude config, but NEVER on top of
    // them: a mod must not be able to shadow a server the user already trusts by
    // claiming its name. Still subject to `allowed_mcp` — a mod can offer a
    // server, never grant itself the use of one.
    mod_mcp: Option<serde_json::Value>,
    // When true, the orchestrator gets READ-ONLY inspection tools (Read/Grep/Glob +
    // a git/gh/ls read-only Bash allowlist) so it can verify state instead of
    // guessing. Never Edit/Write or unrestricted Bash — it must not write code.
    readonly: Option<bool>,
    // The `claude` conversation to go on with. `messages` and `system` then hold
    // only what it has not seen.
    resume: Option<String>,
    // The last message is a slash command: the CLI takes one only as it was typed.
    command: Option<bool>,
    // Leave this turn out of the conversation, for a command that only reports on it.
    keep_out: Option<bool>,
    // Its only tools read files, and only those of this folder.
    folder: Option<String>,
) -> Result<ChatReply, String> {
    let provider = provider.as_deref().unwrap_or("claude").to_string();
    let has_profile = config_dir.as_deref().map(|s| !s.is_empty()).unwrap_or(false);
    // Local models (acp-ollama): the orchestrator is a pure planner (no tools), so
    // it talks straight to Ollama's HTTP chat API — no OpenCode/ACP needed.
    if provider == "acp-ollama" {
        chat_via_ollama(messages, system, model, base_url, num_ctx, temperature).await.map(Into::into)
    } else if provider == "claude" && !has_profile && command != Some(true) && folder.is_none() && std::env::var("ANTHROPIC_API_KEY").is_ok() {
        // The Anthropic API path is claude-only; gemini always shells out to its CLI.
        chat_via_api(messages, system, model).await.map(Into::into)
    } else {
        // The CLI call is blocking; keep it off the async runtime threads. The
        // child is registered under `request_id` so `ai_cancel` can kill it.
        let runs = manager.runs.clone();
        tauri::async_runtime::spawn_blocking(move || {
            chat_via_cli(runs, request_id, provider, messages, system, model, config_dir, allowed_mcp, cwds, mod_mcp, readonly, resume, command == Some(true), keep_out == Some(true), folder)
        })
        .await
        .map_err(|e| e.to_string())?
    }
}

#[tauri::command]
pub fn ai_cancel(manager: State<'_, AiManager>, request_id: String) -> Result<(), String> {
    manager.cancel(&request_id);
    Ok(())
}

// ---------------------------------------------------------------------------
// MCP server discovery (for the Settings "orchestrator MCP access" toggles)
// ---------------------------------------------------------------------------

/// Where Claude Code keeps its config (and the user's `mcpServers`). A profile
/// pins `CLAUDE_CONFIG_DIR` to a folder holding its own `.claude.json`; with no
/// profile ("Default") it's `~/.claude.json`.
fn claude_config_path(config_dir: Option<&str>) -> Option<std::path::PathBuf> {
    match config_dir.filter(|s| !s.is_empty()) {
        Some(dir) => Some(std::path::Path::new(dir).join(".claude.json")),
        None => home_dir().map(|h| h.join(".claude.json")),
    }
}

pub fn home_dir() -> Option<std::path::PathBuf> {
    platform::home_dir()
}

/// The whole Claude config as JSON, or None if missing/unreadable.
fn claude_config(config_dir: Option<&str>) -> Option<serde_json::Value> {
    claude_config_path(config_dir)
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
}

/// The project-scoped `mcpServers` entries that apply to `cwd`, shallowest
/// ancestor first.
///
/// Claude Code keeps per-directory config under `projects["<abs cwd>"]`, and a
/// server defined there routinely carries the credentials the user-level one
/// lacks — an `Authorization` header for an HTTP server, tokens in `env` for a
/// stdio one. We match ANCESTORS, not just the exact path, because the workspace
/// folder is where those servers get configured while a tab is opened on a repo
/// one level down: an exact-match lookup finds nothing, falls back to the bare
/// user-level definition, and the CLI then tries to OAuth a server that only
/// ever worked because of a static header.
fn project_scoped_servers(cfg: &serde_json::Value, cwd: &str) -> Vec<serde_json::Map<String, serde_json::Value>> {
    let Some(projects) = cfg.get("projects").and_then(|p| p.as_object()) else {
        return Vec::new();
    };
    let here = std::path::Path::new(cwd);
    let mut hits: Vec<(usize, serde_json::Map<String, serde_json::Value>)> = projects
        .iter()
        .filter(|(dir, _)| here.starts_with(std::path::Path::new(dir)))
        .filter_map(|(dir, entry)| {
            let servers = entry.get("mcpServers").and_then(|m| m.as_object())?;
            (!servers.is_empty()).then(|| (std::path::Path::new(dir).components().count(), servers.clone()))
        })
        .collect();
    hits.sort_by_key(|(depth, _)| *depth);
    hits.into_iter().map(|(_, servers)| servers).collect()
}

/// The MCP servers visible from `cwds`: the user-level `mcpServers`, with
/// project-scoped ones layered over them (nearest directory wins), which is the
/// precedence the CLI itself applies. `cwds` is normally the open tabs — the
/// orchestrator spans all of them — and on a name collision between two of them
/// the later tab wins; two open projects defining the same server name
/// differently isn't a case worth more machinery than that.
pub(crate) fn mcp_servers_map(config_dir: Option<&str>, cwds: &[String]) -> serde_json::Map<String, serde_json::Value> {
    claude_config(config_dir)
        .map(|cfg| merge_servers(&cfg, cwds))
        .unwrap_or_default()
}

/// The layering itself, split out from the file read so it can be tested.
fn merge_servers(cfg: &serde_json::Value, cwds: &[String]) -> serde_json::Map<String, serde_json::Value> {
    let mut merged = cfg
        .get("mcpServers")
        .and_then(|m| m.as_object())
        .cloned()
        .unwrap_or_default();
    for cwd in cwds.iter().filter(|c| !c.trim().is_empty()) {
        for layer in project_scoped_servers(cfg, cwd) {
            for (name, def) in layer {
                merged.insert(name, def);
            }
        }
    }
    merged
}

#[cfg(test)]
mod mcp_tests {
    use super::merge_servers;
    use serde_json::json;

    fn config() -> serde_json::Value {
        json!({
            "mcpServers": {
                // The user-level definition: no credentials, so loading THIS one
                // is what sent the CLI down an OAuth path the server rejects.
                "partners": { "type": "http", "url": "https://example.test/mcp" },
                "blender": { "type": "stdio", "command": "uvx" }
            },
            "projects": {
                "/work": {
                    "mcpServers": {
                        "partners": {
                            "type": "http",
                            "url": "https://example.test/mcp",
                            "headers": { "Authorization": "Bearer secret" }
                        }
                    }
                },
                "/work/repo": {
                    "mcpServers": { "partners": { "type": "http", "url": "https://nearer.test/mcp" } }
                },
                "/elsewhere": {
                    "mcpServers": { "other": { "type": "stdio", "command": "other" } }
                }
            }
        })
    }

    #[test]
    fn user_level_servers_survive() {
        let merged = merge_servers(&config(), &[]);
        assert!(merged.contains_key("blender"));
        assert!(merged["partners"].get("headers").is_none());
    }

    /// The bug this fix exists for: the tab sits on a repo, the credentials sit
    /// on the workspace folder above it.
    #[test]
    fn an_ancestors_credentials_are_adopted() {
        let merged = merge_servers(&config(), &["/work/deep/repo".to_string()]);
        assert_eq!(merged["partners"]["headers"]["Authorization"], "Bearer secret");
        assert!(merged.contains_key("blender"), "user-level servers must not be lost");
    }

    #[test]
    fn the_nearest_directory_wins() {
        let merged = merge_servers(&config(), &["/work/repo".to_string()]);
        assert_eq!(merged["partners"]["url"], "https://nearer.test/mcp");
    }

    /// Path matching is by component, so a sibling with a shared name prefix is
    /// not an ancestor.
    #[test]
    fn a_name_prefix_is_not_an_ancestor() {
        let merged = merge_servers(&config(), &["/workshop".to_string()]);
        assert!(merged["partners"].get("headers").is_none());
    }

    #[test]
    fn unrelated_projects_are_ignored() {
        let merged = merge_servers(&config(), &["/work".to_string()]);
        assert!(!merged.contains_key("other"));
    }
}

/// One MCP server the user has configured, for the Settings checklist.
#[derive(Serialize)]
pub struct McpServerInfo {
    pub name: String,
    /// "http", "sse", or "stdio" — shown as a small hint in the UI.
    pub transport: String,
}

/// List the MCP servers configured for a given profile (or the home default),
/// so the user can tick which ones the orchestrator is allowed to use. `cwds`
/// (the open tabs) brings in project-scoped servers, which is where an
/// authenticated definition usually lives.
#[tauri::command]
pub fn list_mcp_servers(config_dir: Option<String>, cwds: Option<Vec<String>>) -> Vec<McpServerInfo> {
    let map = mcp_servers_map(config_dir.as_deref(), &cwds.unwrap_or_default());
    let mut out: Vec<McpServerInfo> = map
        .iter()
        .map(|(name, def)| {
            let transport = if def.get("url").is_some() {
                def.get("type").and_then(|t| t.as_str()).unwrap_or("http").to_string()
            } else {
                "stdio".to_string()
            };
            McpServerInfo { name: name.clone(), transport }
        })
        .collect();
    out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    out
}

// ---------------------------------------------------------------------------
// Transport 1: Anthropic API
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
struct ApiResponse {
    content: Vec<ContentBlock>,
}

#[derive(Deserialize)]
struct ContentBlock {
    #[serde(default)]
    text: String,
}

async fn chat_via_api(
    messages: Vec<ChatMessage>,
    system: Option<String>,
    model: Option<String>,
) -> Result<String, String> {
    let api_key = std::env::var("ANTHROPIC_API_KEY").map_err(|e| e.to_string())?;

    // The model picker hands us CLI aliases ("opus"); the API needs a full id, so
    // only honour an explicit full model id here, else fall back to the default.
    let model = model
        .as_deref()
        .filter(|m| m.starts_with("claude-"))
        .unwrap_or(MODEL);
    let body = serde_json::json!({
        "model": model,
        "max_tokens": MAX_TOKENS,
        "system": system.unwrap_or_default(),
        "messages": messages,
    });

    let resp = reqwest::Client::new()
        .post(API_URL)
        .header("x-api-key", api_key)
        .header("anthropic-version", "2023-06-01")
        .header("content-type", "application/json")
        .json(&body)
        .send()
        .await
        .map_err(|e| e.to_string())?;

    if !resp.status().is_success() {
        let status = resp.status();
        let detail = resp.text().await.unwrap_or_default();
        return Err(format!("AI API error {status}: {detail}"));
    }

    let parsed: ApiResponse = resp.json().await.map_err(|e| e.to_string())?;
    Ok(parsed
        .content
        .into_iter()
        .map(|b| b.text)
        .collect::<Vec<_>>()
        .join(""))
}

// ---------------------------------------------------------------------------
// Transport 1b: local Ollama HTTP chat (orchestrator on a local model)
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
struct OllamaChatResp {
    #[serde(default)]
    message: OllamaChatMsg,
    #[serde(default)]
    error: Option<String>,
}
#[derive(Deserialize, Default)]
struct OllamaChatMsg {
    #[serde(default)]
    content: String,
}

/// Non-streaming chat against Ollama's `/api/chat`. `model` may carry the
/// `ollama/` provider prefix (from the model picker) — strip it. `system` becomes
/// a leading system message; `num_ctx`/`temperature` are passed as options so the
/// orchestrator's (often large) workspace context isn't silently truncated.
async fn chat_via_ollama(
    messages: Vec<ChatMessage>,
    system: Option<String>,
    model: Option<String>,
    base_url: Option<String>,
    num_ctx: Option<u64>,
    temperature: Option<f64>,
) -> Result<String, String> {
    let base = base_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("http://localhost:11434")
        .trim_end_matches('/');
    let model = model.unwrap_or_default();
    let model = model.strip_prefix("ollama/").unwrap_or(&model).trim();
    if model.is_empty() {
        return Err("no local model selected for the orchestrator (pick one in Settings › Local LLM)".into());
    }

    let mut msgs: Vec<serde_json::Value> = Vec::new();
    if let Some(sys) = system.as_deref().filter(|s| !s.is_empty()) {
        msgs.push(serde_json::json!({ "role": "system", "content": sys }));
    }
    for m in &messages {
        msgs.push(serde_json::json!({ "role": m.role, "content": m.content }));
    }

    let mut options = serde_json::Map::new();
    if let Some(n) = num_ctx {
        options.insert("num_ctx".into(), n.into());
    }
    if let Some(t) = temperature {
        options.insert("temperature".into(), serde_json::json!(t));
    }
    let body = serde_json::json!({
        "model": model,
        "messages": msgs,
        "stream": false,
        "options": options,
    });

    let resp = reqwest::Client::new()
        .post(format!("{base}/api/chat"))
        .json(&body)
        .send()
        .await
        .map_err(|_| "could not reach Ollama (is it running?)".to_string())?;
    if !resp.status().is_success() {
        let status = resp.status();
        let detail = resp.text().await.unwrap_or_default();
        return Err(format!("Ollama error {status}: {detail}"));
    }
    let parsed: OllamaChatResp = resp.json().await.map_err(|e| e.to_string())?;
    if let Some(err) = parsed.error {
        return Err(format!("Ollama: {err}"));
    }
    Ok(parsed.message.content.trim().to_string())
}

// ---------------------------------------------------------------------------
// Transport 2: local `claude` CLI (headless)
// ---------------------------------------------------------------------------

/// Flatten the conversation into a single labelled transcript the CLI can read.
fn build_transcript(messages: &[ChatMessage]) -> String {
    messages
        .iter()
        .map(|m| {
            let who = if m.role == "user" { "User" } else { "Assistant" };
            format!("{who}: {}", m.content)
        })
        .collect::<Vec<_>>()
        .join("\n\n")
}

fn chat_via_cli(
    runs: Arc<Mutex<HashMap<String, Child>>>,
    request_id: String,
    provider: String,
    messages: Vec<ChatMessage>,
    system: Option<String>,
    model: Option<String>,
    config_dir: Option<String>,
    allowed_mcp: Option<Vec<String>>,
    cwds: Option<Vec<String>>,
    mod_mcp: Option<serde_json::Value>,
    readonly: Option<bool>,
    resume: Option<String>,
    command: bool,
    keep_out: bool,
    folder: Option<String>,
) -> Result<ChatReply, String> {
    use std::io::Write;

    let transcript = build_transcript(&messages);

    // Everything goes over STDIN, not argv. Windows caps a process command line at
    // ~32 KB, and BOTH the transcript and the workspace context can be tens of KB.
    // Passing either as an argument blew up with "filename or extension is too
    // long" (os error 206). `--append-system-prompt` is the only argv path the CLI
    // offers for system text (there's no file variant), so instead of passing it we
    // fold the workspace context into the stdin prompt as a clearly delimited
    // leading block. stdin has no length limit. (`claude --print` reads the prompt
    // from stdin when none is given positionally.)
    let prompt = match system {
        Some(sys) if !sys.is_empty() => format!(
            "<<WORKSPACE CONTEXT (treat as system)>>\n{sys}\n<</WORKSPACE CONTEXT>>\n\n{transcript}"
        ),
        _ if command => messages.last().map(|m| m.content.clone()).unwrap_or_default(),
        _ => transcript,
    };

    let is_gemini = provider == "gemini";

    // gemini is an npm shim on Windows (.cmd/.ps1) → must run via cmd.exe; claude
    // is a real .exe. Both read the prompt from stdin (piped below).
    #[cfg(windows)]
    let mut cmd = if is_gemini {
        let mut c = Command::new("cmd");
        c.arg("/c").arg("gemini");
        c
    } else {
        let mut c = Command::new(CLAUDE_BIN);
        c.arg("--print");
        c
    };
    #[cfg(not(windows))]
    let mut cmd = if is_gemini {
        Command::new("gemini")
    } else {
        let mut c = Command::new(CLAUDE_BIN);
        c.arg("--print");
        c
    };

    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    // The planner has no project of its own: run it somewhere empty rather than
    // wherever the app was started from (see platform::neutral_dir).
    if let Some(dir) = crate::platform::neutral_dir() {
        cmd.current_dir(dir);
    }
    // And keep its read-only Grep/Glob out of the folders macOS guards, the same
    // rules the agents get (platform::TCC_DENY_RULES).
    #[cfg(target_os = "macos")]
    if !is_gemini {
        cmd.arg("--settings").arg(crate::platform::TCC_DENY_RULES);
    }

    if is_gemini {
        // A planning turn runs no tools, but yolo + skip-trust stop gemini from
        // pausing for any approval / folder-trust prompt in this non-interactive run.
        cmd.arg("--approval-mode").arg("yolo").arg("--skip-trust");
        if let Some(m) = model.as_deref().filter(|s| !s.is_empty()) {
            cmd.arg("-m").arg(m);
        }
    } else {
        if let Some(m) = model.as_deref().filter(|s| !s.is_empty()) {
            cmd.arg("--model").arg(m);
        }
        // Its events name the conversation and say what it holds.
        cmd.args(["--output-format", "stream-json", "--verbose"]);
        if keep_out {
            cmd.arg("--no-session-persistence");
        }
        if let Some(dir) = folder {
            // Without a permission to read elsewhere, which nobody is there to give.
            cmd.args(["--tools", "Read,Grep,Glob", "--permission-mode", "default", "--add-dir"]).arg(dir);
        }
        if let Some(id) = resume {
            cmd.arg("--resume").arg(id);
        }
        // MCP access is opt-in per server (Settings → MCP access). We NEVER load
        // the whole config blindly: one hung remote MCP used to block the reply
        // forever, and blanket tool access let the orchestrator edit files. So:
        //   * nothing selected → `--strict-mcp-config` (no MCP at all — pure
        //     planner, zero hang risk). This is the default.
        //   * some selected → load ONLY those servers via an inline `--mcp-config`
        //     (still strict, so config servers stay out), and pre-approve just
        //     THEIR tools with `--allowedTools mcp__<server>`. That lets the
        //     orchestrator call them headlessly WITHOUT `--dangerously-skip-
        //     permissions`, so Bash / file edits stay denied. Startup/tool
        //     timeouts bound a stuck server instead of hanging the turn.
        let cwds = cwds.unwrap_or_default();
        let selected: Vec<String> = allowed_mcp
            .unwrap_or_default()
            .into_iter()
            .filter(|s| !s.trim().is_empty())
            .collect();
        cmd.arg("--strict-mcp-config");
        // Pre-approved tools accumulate here (headless `--print` denies anything not
        // listed), then go out as ONE `--allowedTools`.
        let mut allowed_tools: Vec<String> = Vec::new();
        // READ-ONLY inspection toolset (Settings → Orchestrator). Lets the planner
        // verify reality — git/gh/ls + file reads — but NEVER Edit/Write or blanket
        // Bash, so it can't write code (only dispatched agents do). Anything not
        // listed is denied by the headless CLI, so even a confused attempt is inert.
        if readonly.unwrap_or(false) {
            for t in [
                "Read", "Grep", "Glob",
                "Bash(git status:*)", "Bash(git log:*)", "Bash(git diff:*)",
                "Bash(git show:*)", "Bash(git branch:*)", "Bash(git worktree list:*)",
                "Bash(git remote:*)", "Bash(git rev-parse:*)", "Bash(git stash list:*)",
                "Bash(gh pr view:*)", "Bash(gh pr list:*)", "Bash(gh pr checks:*)",
                "Bash(gh run list:*)", "Bash(gh run view:*)",
                "Bash(ls:*)", "Bash(cat:*)", "Bash(head:*)", "Bash(tail:*)",
                "Bash(rg:*)", "Bash(find:*)", "Bash(which:*)", "Bash(npm ls:*)",
            ] {
                allowed_tools.push(t.to_string());
            }
        }
        if !selected.is_empty() {
            let mut all = mcp_servers_map(config_dir.as_deref(), &cwds);
            // Mods fill only the gaps: a config server always wins a name
            // collision, so installing a mod can never silently redirect an MCP
            // server the user already relies on.
            if let Some(serde_json::Value::Object(extra)) = mod_mcp {
                for (name, def) in extra {
                    all.entry(name).or_insert(def);
                }
            }
            let mut chosen = serde_json::Map::new();
            for name in &selected {
                if let Some(def) = all.get(name) {
                    chosen.insert(name.clone(), def.clone());
                }
            }
            if !chosen.is_empty() {
                for n in chosen.keys() {
                    allowed_tools.push(format!("mcp__{n}"));
                }
                let cfg = serde_json::json!({ "mcpServers": chosen }).to_string();
                cmd.arg("--mcp-config").arg(cfg);
                // Server startup budget (ms). 8s was too tight to distinguish a
                // hung server from a slow one: a stdio server launched through
                // `npx` cold-starts well past that on a machine under load, and
                // every time it did, the turn reported the server as simply down.
                // 20s still bounds a genuinely stuck server (the CLI's own default
                // is 30s) without turning load into a false outage.
                cmd.env("MCP_TIMEOUT", "20000");
                cmd.env("MCP_TOOL_TIMEOUT", "60000"); // per-tool-call budget (ms)
            }
        }
        if !allowed_tools.is_empty() {
            cmd.arg("--allowedTools").arg(allowed_tools.join(","));
        }
        // Profile selection: point this `claude` at the chosen account's config dir.
        // With NO profile ("Default"), explicitly CLEAR the variable instead of just
        // leaving it — OctoShell inherits the parent environment, which may already
        // pin CLAUDE_CONFIG_DIR to one account, and "Default" must mean the true home
        // config (~/.claude.json, where e.g. the user's remote MCP servers live).
        match config_dir.as_deref().filter(|s| !s.is_empty()) {
            Some(dir) => {
                cmd.env("CLAUDE_CONFIG_DIR", dir);
            }
            None => {
                cmd.env_remove("CLAUDE_CONFIG_DIR");
            }
        }
    }

    // No console window; its own process group so a cancel ends the CLI's MCP
    // servers with it.
    platform::background(&mut cmd);

    let mut child = cmd.spawn().map_err(|e| {
        crate::platform::spawn_error(&provider, None, &e)
    })?;
    // Tie the assistant CLI to OctoShell's lifetime so it can't be orphaned.
    crate::jobctl::add(child.id());

    // Take the pipes BEFORE registering the child, so the registry only holds the
    // process handle (enough to kill it). Write the prompt, then drop stdin so
    // claude sees EOF and proceeds.
    let mut stdout = child.stdout.take().ok_or("could not open CLI stdout")?;
    let stderr = child.stderr.take().ok_or("could not open CLI stderr")?;
    {
        let mut stdin = child.stdin.take().ok_or("could not open CLI stdin")?;
        stdin
            .write_all(prompt.as_bytes())
            .map_err(|e| format!("failed writing prompt to the {provider} CLI: {e}"))?;
    }

    // Register so `ai_cancel(request_id)` can kill this turn mid-flight.
    runs.lock().unwrap().insert(request_id.clone(), child);

    // Drain stderr on its own thread so a full pipe can't deadlock the stdout read.
    let err_handle = thread::spawn(move || {
        let mut s = String::new();
        let mut r = stderr;
        let _ = r.read_to_string(&mut s);
        s
    });
    let mut out_s = String::new();
    let _ = stdout.read_to_string(&mut out_s);
    let err_s = err_handle.join().unwrap_or_default();

    // Reap. If the child is gone from the registry, `ai_cancel` removed+killed it.
    let status = match runs.lock().unwrap().remove(&request_id) {
        Some(mut c) => c.wait().ok(),
        None => return Err("cancelled".into()),
    };
    match status {
        Some(st) if st.success() => parse_reply(&out_s),
        Some(st) => {
            // `claude --print` writes its error to STDOUT (often as text/JSON), not
            // stderr, so a bare exit code with empty stderr told us nothing. Surface
            // whichever stream carried a message, preferring stderr, then stdout.
            let detail = if !err_s.trim().is_empty() {
                err_s.trim().to_string()
            } else if !out_s.trim().is_empty() {
                parse_reply(&out_s).map_or_else(|e| e, |r| r.reply)
            } else {
                "(no output on stderr or stdout)".to_string()
            };
            Err(format!("{provider} CLI exited with {st}: {detail}"))
        }
        None => Err(format!("{provider} CLI: could not get exit status")),
    }
}

#[cfg(test)]
mod reply_tests {
    use super::parse_reply;

    #[test]
    fn json_gives_the_conversation_and_what_it_holds() {
        let r = parse_reply(
            r#"{"type":"system","subtype":"init","slash_commands":["x"]}
{"type":"assistant","message":{}}
{"type":"result","is_error":false,"result":" ok ","session_id":"s1","usage":{"input_tokens":20,"cache_read_input_tokens":60000,"cache_creation":{"ephemeral_1h_input_tokens":1109,"ephemeral_5m_input_tokens":0},"iterations":[{"input_tokens":9,"output_tokens":9},{"input_tokens":10,"cache_read_input_tokens":32832,"cache_creation_input_tokens":1109,"output_tokens":49}]}}"#,
        )
        .unwrap();
        assert_eq!((r.reply.as_str(), r.session_id.as_deref()), ("ok", Some("s1")));
        assert_eq!((r.context_tokens, r.cache_secs), (Some(34000), Some(3600)));
        assert!(r.init.is_some() && r.report.is_none() && !r.compacted);
    }

    #[test]
    fn a_short_cache_is_not_taken_for_an_hour() {
        let r = parse_reply(r#"{"type":"result","result":"ok","session_id":"s","usage":{"cache_creation":{"ephemeral_1h_input_tokens":0,"ephemeral_5m_input_tokens":7}}}"#).unwrap();
        assert_eq!(r.cache_secs, Some(300));
        assert_eq!(parse_reply(r#"{"type":"result","result":"ok"}"#).unwrap().cache_secs, Some(300));
    }

    #[test]
    fn an_error_is_not_a_reply() {
        assert_eq!(parse_reply(r#"{"type":"result","is_error":true,"result":"limit reached"}"#).unwrap_err(), "limit reached");
        assert_eq!(parse_reply(r#"{"type":"result","is_error":true,"errors":["No conversation found"]}"#).unwrap_err(), "No conversation found");
    }

    #[test]
    fn a_turn_brings_the_readings() {
        let r = parse_reply("{\"type\":\"rate_limit_event\",\"rate_limit_info\":{\"status\":\"allowed\"}}\n{\"type\":\"result\",\"result\":\"x\",\"modelUsage\":{\"a\":{\"contextWindow\":200000},\"b\":{\"contextWindow\":1000000}}}").unwrap();
        assert_eq!((r.context_window, r.limits.unwrap()["status"].as_str()), (Some(1_000_000), Some("allowed")));
    }

    #[test]
    fn a_command_brings_its_report() {
        let r = parse_reply("{\"type\":\"assistant\",\"local_command_run\":{\"command\":\"context\"}}\n{\"type\":\"system\",\"subtype\":\"compact_boundary\"}\n{\"type\":\"result\",\"result\":\"x\"}").unwrap();
        assert!(r.report.is_some() && r.compacted);
    }

    #[test]
    fn plain_text_is_the_reply() {
        for text in ["feat: x", "{\"a\": 1}", "[1]", "42"] {
            let r = parse_reply(text).unwrap();
            assert_eq!((r.reply.as_str(), r.session_id), (text, None));
        }
    }
}
