//! AI backend for the assistant sidebar.
//!
//! Two transports, chosen at call time:
//!   1. **API** — if `ANTHROPIC_API_KEY` is set, call the Anthropic Messages
//!      API directly (key stays server-side, never in the WebView).
//!   2. **CLI fallback** — otherwise shell out to the locally installed
//!      `claude` (Claude Code) in headless print mode, reusing whatever account
//!      the user is already logged into. No key required.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State};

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

/// One orchestrator reply. `session_id` is set only by the native `claude` CLI:
/// it names the conversation the CLI persisted, so the NEXT turn can `--resume`
/// it and send just what is new instead of the whole chat plus the whole
/// workspace context again (see `chat_via_cli`). The other transports are
/// stateless and return `None`.
#[derive(Debug, Clone, Serialize)]
pub struct ChatReply {
    pub reply: String,
    #[serde(rename = "sessionId")]
    pub session_id: Option<String>,
    /// How big that conversation's context was on the turn's LAST request
    /// (input + cache read + cache write). The `usage` totals are a sum over
    /// every request in the turn, so a turn with five tool calls would read five
    /// times too large; the last entry of `usage.iterations` is the one request
    /// that says how full the window is. Lets the caller hand off to a fresh
    /// conversation before it gets expensive.
    #[serde(rename = "contextTokens")]
    pub context_tokens: Option<u64>,
}

impl ChatReply {
    fn stateless(reply: String) -> Self {
        ChatReply { reply, session_id: None, context_tokens: None }
    }
}

/// Prompt size of the last request in a `claude --print --output-format json`
/// result, from `usage.iterations`. None when the CLI doesn't report it.
fn last_request_tokens(v: &serde_json::Value) -> Option<u64> {
    let last = v.get("usage")?.get("iterations")?.as_array()?.last()?;
    let n = |k: &str| last.get(k).and_then(|x| x.as_u64()).unwrap_or(0);
    let total = n("input_tokens") + n("cache_read_input_tokens") + n("cache_creation_input_tokens");
    (total > 0).then_some(total)
}

/// `claude --print --output-format json` prints one JSON object with the answer
/// under `result` and the conversation under `session_id`. Anything else (an
/// older CLI, gemini's plain text) is taken verbatim.
///
/// A result flagged `is_error` (a usage limit, "Not logged in") is an error even
/// when the CLI exits 0: returned as a reply it would read as the orchestrator's
/// answer, and the caller could not tell it needs to pause rather than go on.
fn parse_cli_reply(provider: &str, out: &str) -> Result<ChatReply, String> {
    if provider == "claude" {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(out.trim()) {
            if let Some(r) = v.get("result").and_then(|r| r.as_str()) {
                if v.get("is_error").and_then(|e| e.as_bool()).unwrap_or(false) {
                    return Err(format!("claude CLI: {}", r.trim()));
                }
                return Ok(ChatReply {
                    reply: r.trim().to_string(),
                    session_id: v.get("session_id").and_then(|s| s.as_str()).map(String::from),
                    context_tokens: last_request_tokens(&v),
                });
            }
        }
    }
    Ok(ChatReply::stateless(out.trim().to_string()))
}

/// The text blocks of an `assistant` stream line, joined, or None when it has
/// none (a tool call, thinking).
fn assistant_text(v: &serde_json::Value) -> Option<String> {
    let text: Vec<&str> = v["message"]["content"]
        .as_array()?
        .iter()
        .filter(|b| b["type"] == "text")
        .filter_map(|b| b["text"].as_str())
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .collect();
    (!text.is_empty()).then(|| text.join("\n\n"))
}

/// Which texts of a claude orchestrator turn go out as replies of their own
/// before the turn's final `result`.
///
/// A message read "now" (Ctrl+Enter, Send now) first ends the running step
/// with a `result` that has no answer, then the CLI starts again from the
/// message(s). The answer is the next text, which the final `result` (only the
/// last text) would drop. A message queued with Enter is read at a step inside
/// the turn, and the final `result` covers it.
#[derive(Default)]
struct MidTurnReplies {
    /// A step ended with no answer while messages still waited.
    cut_short: bool,
    /// The next text answers messages read after such a cut.
    answer_next: bool,
    /// The text last sent since the previous `result`, so a `result`
    /// repeating it isn't sent twice.
    last_sent: Option<String>,
}

impl MidTurnReplies {
    /// The CLI echoed a message typed during the turn. Several can be read
    /// after one cut, in one echo or one each: any of them keeps the flag.
    fn on_read(&mut self) {
        self.answer_next |= self.cut_short;
        self.cut_short = false;
    }

    /// An `assistant` line: its text, when it answers messages read now.
    fn on_assistant(&mut self, v: &serde_json::Value) -> Option<String> {
        if !self.answer_next {
            return None;
        }
        let reply = assistant_text(v)?;
        self.answer_next = false;
        self.last_sent = Some(reply.clone());
        Some(reply)
    }

    /// A `result` while messages still wait: its text, unless it repeats the
    /// one just sent. One with no answer is a step cut short.
    fn on_early_result(&mut self, v: &serde_json::Value) -> Option<String> {
        match early_reply(v) {
            Some(reply) if self.last_sent.as_deref() != Some(reply.as_str()) => Some(reply),
            Some(_) => None,
            None => {
                self.cut_short = true;
                None
            }
        }
    }

    /// After any `result`.
    fn on_result(&mut self) {
        self.last_sent = None;
    }
}

/// The text of a `result` that came in while a message typed meanwhile still
/// waits. An interrupted step (Send now, or a message sent to be read now) ends
/// with an error or with no text, and is no answer to show.
fn early_reply(v: &serde_json::Value) -> Option<String> {
    let text = v["result"].as_str()?.trim();
    (v["is_error"].as_bool() != Some(true) && !text.is_empty()).then(|| text.to_string())
}

#[cfg(test)]
mod reply_tests {
    use super::{early_reply, parse_cli_reply};

    #[test]
    fn two_messages_read_after_a_cut_still_get_their_reply() {
        let mut r = super::MidTurnReplies::default();
        let cut = serde_json::json!({ "type": "result", "subtype": "success", "result": "" });
        assert_eq!(r.on_early_result(&cut), None);
        r.on_result();
        r.on_read();
        r.on_read();
        let tool = serde_json::json!({ "type": "assistant", "message": { "content": [{ "type": "tool_use", "name": "Bash" }] } });
        assert_eq!(r.on_assistant(&tool), None);
        let answer = serde_json::json!({ "type": "assistant", "message": { "content": [{ "type": "text", "text": "CHARLIE" }] } });
        assert_eq!(r.on_assistant(&answer).as_deref(), Some("CHARLIE"));
        // The next text is narration again, and a result repeating the reply isn't sent twice.
        let more = serde_json::json!({ "type": "assistant", "message": { "content": [{ "type": "text", "text": "Now listing" }] } });
        assert_eq!(r.on_assistant(&more), None);
        let repeat = serde_json::json!({ "type": "result", "subtype": "success", "result": "CHARLIE" });
        assert_eq!(r.on_early_result(&repeat), None);
    }

    #[test]
    fn a_message_queued_with_enter_gets_no_early_reply() {
        let mut r = super::MidTurnReplies::default();
        r.on_read();
        let narration = serde_json::json!({ "type": "assistant", "message": { "content": [{ "type": "text", "text": "Checking" }] } });
        assert_eq!(r.on_assistant(&narration), None);
    }

    #[test]
    fn assistant_text_joins_text_blocks_only() {
        let v = serde_json::json!({ "type": "assistant", "message": { "content": [
            { "type": "thinking", "thinking": "hmm" }, { "type": "text", "text": " CHARLIE " }, { "type": "tool_use", "name": "Bash" } ] } });
        assert_eq!(super::assistant_text(&v).as_deref(), Some("CHARLIE"));
        let tool_only = serde_json::json!({ "type": "assistant", "message": { "content": [{ "type": "tool_use", "name": "Bash" }] } });
        assert_eq!(super::assistant_text(&tool_only), None);
    }

    #[test]
    fn an_interrupted_step_is_no_early_reply() {
        let answered = serde_json::json!({ "type": "result", "is_error": false, "result": " FIRST-DONE " });
        assert_eq!(early_reply(&answered).as_deref(), Some("FIRST-DONE"));
        let read_now = serde_json::json!({ "type": "result", "is_error": false, "result": "" });
        assert_eq!(early_reply(&read_now), None);
        let interrupted = serde_json::json!({ "type": "result", "subtype": "error_during_execution", "is_error": true });
        assert_eq!(early_reply(&interrupted), None);
    }

    #[test]
    fn context_is_the_last_request_not_the_turn_sum() {
        let out = r#"{"result":"hi","session_id":"s1","is_error":false,
            "usage":{"input_tokens":17,"cache_read_input_tokens":40948,"cache_creation_input_tokens":14103,
            "iterations":[{"input_tokens":8,"cache_read_input_tokens":27259,"cache_creation_input_tokens":533}]}}"#;
        let r = parse_cli_reply("claude", out).unwrap();
        assert_eq!(r.reply, "hi");
        assert_eq!(r.session_id.as_deref(), Some("s1"));
        assert_eq!(r.context_tokens, Some(27800));
    }

    #[test]
    fn an_error_result_is_an_error_even_on_exit_zero() {
        let out = r#"{"result":"You've hit your limit · resets 3pm","session_id":"s1","is_error":true}"#;
        let e = parse_cli_reply("claude", out).unwrap_err();
        assert!(e.contains("hit your limit"));
    }

    #[test]
    fn plain_text_is_taken_verbatim() {
        let r = parse_cli_reply("gemini", " hello \n").unwrap();
        assert_eq!(r.reply, "hello");
        assert!(r.context_tokens.is_none());
    }
}

/// Thread-safe registry of in-flight orchestrator CLI turns, keyed by a caller-
/// chosen request id, so a running turn can be cancelled (its `claude` child
/// killed) the same way an agent turn can.
#[derive(Default, Clone)]
pub struct AiManager {
    runs: Arc<Mutex<HashMap<String, Child>>>,
    /// The open stdin of each running `claude` turn, by request id, so a message
    /// typed meanwhile joins that turn (`ai_steer`) instead of starting a second
    /// process.
    inputs: Arc<Mutex<HashMap<String, Arc<Mutex<TurnInput>>>>>,
}

/// A running orchestrator turn's way in. `stdin` goes to None once the turn's
/// last `result` is in: the CLI then sees EOF and exits, and a message that
/// arrives after that has to start a turn of its own.
struct TurnInput {
    stdin: Option<ChildStdin>,
    /// Messages written that the CLI hasn't echoed back yet, in the order they
    /// were written, with their text. A `result` while any are left is not the
    /// end: the CLI answers them next. Send now queues them again from here.
    pending: Vec<crate::agent::Queued>,
    /// The uuid of the turn's own prompt. Send now never sends it again, and
    /// nothing typed meanwhile is read ahead of it.
    opening: String,
}

impl TurnInput {
    /// The CLI hasn't read the turn's own prompt yet (it is still starting).
    fn task_unread(&self) -> bool {
        self.pending.iter().any(|q| q.uuid == self.opening)
    }

    /// The CLI echoed message `uuid`: drop it from `pending` and return the
    /// uuid the window knows it by. None when it wasn't one of ours (or was
    /// already taken, or is the echo of a message Send now withdrew).
    fn take_pending(&mut self, uuid: &str) -> Option<String> {
        let at = self.pending.iter().position(|q| q.uuid == uuid)?;
        Some(self.pending.remove(at).shown)
    }

    fn write(&mut self, value: serde_json::Value) -> Result<(), String> {
        let stdin = self.stdin.as_mut().ok_or("the turn is over")?;
        let mut line = value.to_string();
        line.push('\n');
        stdin.write_all(line.as_bytes()).and_then(|_| stdin.flush()).map_err(|e| e.to_string())
    }
}

impl AiManager {
    pub fn cancel(&self, id: &str) {
        self.inputs.lock().unwrap().remove(id);
        if let Some(mut child) = self.runs.lock().unwrap().remove(id) {
            platform::kill_tree(child.id());
            let _ = child.kill();
        }
    }

    fn input(&self, id: &str) -> Option<Arc<Mutex<TurnInput>>> {
        self.inputs.lock().unwrap().get(id).cloned()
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
    app: AppHandle,
    manager: State<'_, AiManager>,
    request_id: String,
    provider: Option<String>,
    messages: Vec<ChatMessage>,
    system: Option<String>,
    model: Option<String>,
    effort: Option<String>,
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
    // The `claude` CLI conversation to continue (from a previous reply's
    // `sessionId`). With it, `messages` should carry only the new turn and
    // `system` only what changed: the earlier context is already in that
    // conversation, and cached. None = start a fresh conversation.
    resume: Option<String>,
    // Allow WebSearch/WebFetch for this call (the model-guide research run).
    // Everything else stays as `readonly` and the MCP selection say.
    web: Option<bool>,
) -> Result<ChatReply, String> {
    let web = web.unwrap_or(false);
    let provider = provider.as_deref().unwrap_or("claude").to_string();
    // Local models (acp-ollama): the orchestrator is a pure planner (no tools), so
    // it talks straight to Ollama's HTTP chat API — no OpenCode/ACP needed.
    if provider == "acp-ollama" {
        chat_via_ollama(messages, system, model, base_url, num_ctx, temperature)
            .await
            .map(ChatReply::stateless)
    } else if uses_api(&provider, config_dir.as_deref(), web) {
        // The Anthropic API path is claude-only; gemini always shells out to its CLI.
        chat_via_api(messages, system, model).await.map(ChatReply::stateless)
    } else {
        // The CLI call is blocking; keep it off the async runtime threads. The
        // child is registered under `request_id` so `ai_cancel` can kill it.
        let manager = manager.inner().clone();
        tauri::async_runtime::spawn_blocking(move || {
            chat_via_cli(app, manager, request_id, provider, messages, system, model, effort, config_dir, allowed_mcp, cwds, mod_mcp, readonly, resume, web)
        })
        .await
        .map_err(|e| e.to_string())?
    }
}

/// Whether `ai_chat` sends this turn to the Anthropic API instead of a CLI:
/// claude with a key in the environment and no profile picked.
fn uses_api(provider: &str, config_dir: Option<&str>, web: bool) -> bool {
    let has_profile = config_dir.is_some_and(|s| !s.is_empty());
    provider == "claude" && !has_profile && !web && std::env::var("ANTHROPIC_API_KEY").is_ok()
}

/// Whether an orchestrator turn with these settings can take a message while
/// it runs (`ai_steer`). Only the `claude` CLI can; the API, gemini, Ollama and
/// the ACP one-shot can't, so a message typed meanwhile takes the turn over.
#[tauri::command]
pub fn ai_live_input(provider: String, config_dir: Option<String>) -> bool {
    provider == "claude" && !uses_api(&provider, config_dir.as_deref(), false)
}

#[tauri::command]
pub fn ai_cancel(manager: State<'_, AiManager>, request_id: String) -> Result<(), String> {
    manager.cancel(&request_id);
    Ok(())
}

/// A message typed while an orchestrator turn runs. `Ok(true)`: it went into
/// that turn, and the CLI reads it at its next step, or at once with `now`.
/// `Ok(false)`: no `claude` turn is open under that id (it just ended, or this
/// transport can't take input mid-turn), so the caller sends it as the next turn.
#[tauri::command]
pub fn ai_steer(manager: State<'_, AiManager>, request_id: String, prompt: String, uuid: String, now: Option<bool>) -> Result<bool, String> {
    let Some(input) = manager.input(&request_id) else { return Ok(false) };
    let mut input = input.lock().unwrap();
    if input.stdin.is_none() {
        return Ok(false);
    }
    // Before the CLI has read the task, "now" would put this ahead of it.
    let now = now.unwrap_or(false) && !input.task_unread();
    input.pending.push(crate::agent::Queued::new(&uuid, &prompt));
    for line in crate::agent::steer_lines(&uuid, &prompt, now) {
        input.write(line)?;
    }
    Ok(true)
}

/// Send now on a queued message: have the CLI read the queue at once and keep
/// the earlier work (see `agent::read_now`).
#[tauri::command]
pub fn ai_send_now(manager: State<'_, AiManager>, request_id: String) -> bool {
    let Some(input) = manager.input(&request_id) else { return false };
    let mut input = input.lock().unwrap();
    // No step runs before the task is read, and the queue is read at the first.
    if input.task_unread() {
        return true;
    }
    let lines = crate::agent::read_now(&mut input.pending);
    lines.into_iter().all(|line| input.write(line).is_ok())
}

#[derive(Clone, Serialize)]
struct AiDelivered {
    #[serde(rename = "requestId")]
    request_id: String,
    uuid: String,
}

/// An answer the CLI gave before the turn's last one: it finished a message
/// while another typed meanwhile was still waiting.
#[derive(Clone, Serialize)]
struct AiReply {
    #[serde(rename = "requestId")]
    request_id: String,
    reply: String,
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

/// The user's home directory, without pulling in the `dirs` crate: `USERPROFILE`
/// on Windows, `HOME` elsewhere. Lives in `platform` so every caller agrees.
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
    let cwds: Vec<&String> = cwds.iter().filter(|c| !c.trim().is_empty()).collect();
    for cwd in &cwds {
        for layer in project_scoped_servers(cfg, cwd) {
            for (name, def) in layer {
                merged.insert(name, def);
            }
        }
    }
    // A server switched off for a project (`/mcp` → disable, kept as the
    // project's `disabledMcpServers`) stays off there: passing it inline
    // through `--mcp-config` would start it anyway. The orchestrator spans
    // every open tab, so it drops one only when all of them have it off.
    if !cwds.is_empty() {
        merged.retain(|name, _| !cwds.iter().all(|cwd| disabled_servers(cfg, cwd).contains(name.as_str())));
    }
    merged
}

/// The servers turned off for `cwd` or a folder above it (`disabledMcpServers`).
fn disabled_servers<'a>(cfg: &'a serde_json::Value, cwd: &str) -> std::collections::HashSet<&'a str> {
    let here = std::path::Path::new(cwd);
    cfg.get("projects")
        .and_then(|p| p.as_object())
        .into_iter()
        .flatten()
        .filter(|(dir, _)| here.starts_with(std::path::Path::new(dir)))
        .filter_map(|(_, e)| e.get("disabledMcpServers").and_then(|d| d.as_array()))
        .flatten()
        .filter_map(|n| n.as_str())
        .collect()
}

/// Every MCP server an agent in `cwd` could use: the user's, the project-scoped
/// ones (nearest folder wins), and the `.mcp.json` files from `cwd` up, minus
/// any switched off for the project. What a tab picks from (Settings, MCP
/// servers for agents, and the tab's MCP chip).
pub(crate) fn available_mcp_servers(config_dir: Option<&str>, cwd: &str) -> serde_json::Map<String, serde_json::Value> {
    let mut all = mcp_servers_map(config_dir, &[cwd.to_string()]);
    for (name, def) in project_mcp_servers_map(config_dir, cwd) {
        all.entry(name).or_insert(def);
    }
    all
}

/// One server a tab can pick, as the UI may see it: no command, no headers.
#[derive(Serialize)]
pub struct McpChoice {
    pub name: String,
    /// "stdio" (a local process) or "http"/"sse" (nothing runs locally).
    pub kind: String,
}

#[tauri::command]
pub fn agent_mcp_catalog(cwd: String, config_dir: Option<String>, strict_project: Option<bool>) -> Vec<McpChoice> {
    // The same set a session loads from (agent.rs `picked_servers`).
    let all = if strict_project.unwrap_or(false) {
        project_mcp_servers_map(config_dir.as_deref(), &cwd)
    } else {
        available_mcp_servers(config_dir.as_deref(), &cwd)
    };
    let mut out: Vec<McpChoice> = all
        .into_iter()
        .map(|(name, def)| McpChoice {
            name,
            kind: def.get("type").and_then(|t| t.as_str()).unwrap_or("stdio").to_string(),
        })
        .collect();
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

/// The MCP servers the project at `cwd` lists itself, for an agent started with
/// `--strict-mcp-config` (Settings → Project Scripts, "Load only the MCP servers
/// this project lists"). That flag makes the CLI skip every server it would
/// find on its own, so this hands back what it should still load: the
/// `.mcp.json` files from `cwd` up, and the project-scoped entries of the Claude
/// config over them (the CLI's own precedence). The user-level `mcpServers` are
/// left out, and so are plugins' servers, which the CLI never gets from here.
pub(crate) fn project_mcp_servers_map(config_dir: Option<&str>, cwd: &str) -> serde_json::Map<String, serde_json::Value> {
    use crate::idle_compact::{config_paths, read_json};
    if cwd.trim().is_empty() {
        return serde_json::Map::new();
    }
    let here = std::path::Path::new(cwd);
    // The CLI reads every `.mcp.json` from the cwd up; root first, so the
    // nearest file wins a name clash.
    let mut mcp_files: Vec<serde_json::Value> = here.ancestors().filter_map(|d| read_json(&d.join(".mcp.json"))).collect();
    mcp_files.reverse();
    let mut settings = Vec::new();
    if let Some((user, _)) = config_paths(config_dir) {
        settings.extend(read_json(&user));
    }
    settings.extend(read_json(&here.join(".claude").join("settings.json")));
    settings.extend(read_json(&here.join(".claude").join("settings.local.json")));
    merge_project_servers(&claude_config(config_dir).unwrap_or_default(), cwd, &mcp_files, &settings)
}

/// The layering for [`project_mcp_servers_map`], split from the file reads so
/// it can be tested. `mcp_files` are the `.mcp.json` files, root first. A server
/// named in any `disabledMcpjsonServers` (a settings file, or the config's entry
/// for `cwd` or a folder above it) stays off: inlining a server through
/// `--mcp-config` skips the CLI's own check, so this one has to make it.
fn merge_project_servers(
    cfg: &serde_json::Value,
    cwd: &str,
    mcp_files: &[serde_json::Value],
    settings: &[serde_json::Value],
) -> serde_json::Map<String, serde_json::Value> {
    let here = std::path::Path::new(cwd);
    let entries = cfg
        .get("projects")
        .and_then(|p| p.as_object())
        .into_iter()
        .flatten()
        .filter(|(dir, _)| here.starts_with(std::path::Path::new(dir)))
        .map(|(_, entry)| entry);
    let off: std::collections::HashSet<&str> = settings
        .iter()
        .chain(entries)
        .filter_map(|v| v.get("disabledMcpjsonServers").and_then(|d| d.as_array()))
        .flatten()
        .filter_map(|n| n.as_str())
        .collect();
    let mut merged = serde_json::Map::new();
    for file in mcp_files {
        for (name, def) in file.get("mcpServers").and_then(|m| m.as_object()).into_iter().flatten() {
            if !off.contains(name.as_str()) {
                merged.insert(name.clone(), def.clone());
            }
        }
    }
    for layer in project_scoped_servers(cfg, cwd) {
        for (name, def) in layer {
            merged.insert(name, def);
        }
    }
    merged
}

#[cfg(test)]
mod project_mcp_tests {
    use super::merge_project_servers;
    use serde_json::json;

    fn config() -> serde_json::Value {
        json!({
            "mcpServers": { "slack": { "type": "http", "url": "https://slack.test/mcp" } },
            "projects": {
                "/work/repo": {
                    "mcpServers": { "local": { "command": "local" } },
                    "disabledMcpjsonServers": ["switched-off"]
                },
                "/elsewhere": { "mcpServers": { "other": { "command": "other" } } }
            }
        })
    }

    fn mcp_json() -> serde_json::Value {
        json!({ "mcpServers": { "listed": { "command": "listed" }, "switched-off": { "command": "off" } } })
    }

    #[test]
    fn only_the_projects_own_servers() {
        let merged = merge_project_servers(&config(), "/work/repo", &[mcp_json()], &[]);
        let mut names: Vec<&str> = merged.keys().map(String::as_str).collect();
        names.sort();
        assert_eq!(names, ["listed", "local"], "user-level and other projects' servers stay out");
    }

    #[test]
    fn a_settings_file_switches_a_listed_server_off() {
        let settings = json!({ "disabledMcpjsonServers": ["listed"] });
        let merged = merge_project_servers(&json!({}), "/work/repo", &[mcp_json()], &[settings]);
        assert!(!merged.contains_key("listed"));
        assert!(merged.contains_key("switched-off"), "only the named server goes");
    }

    #[test]
    fn the_nearest_file_and_then_the_config_win() {
        let outer = json!({ "mcpServers": { "listed": { "command": "outer" }, "local": { "command": "file" } } });
        let inner = json!({ "mcpServers": { "listed": { "command": "inner" } } });
        let merged = merge_project_servers(&config(), "/work/repo", &[outer, inner], &[]);
        assert_eq!(merged["listed"]["command"], "inner");
        assert_eq!(merged["local"]["command"], "local");
    }

    #[test]
    fn nothing_listed_is_nothing_loaded() {
        assert!(merge_project_servers(&config(), "/somewhere", &[], &[]).is_empty());
    }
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
    fn a_server_switched_off_for_a_project_stays_off_there() {
        let mut cfg = config();
        cfg["projects"]["/work"]["disabledMcpServers"] = json!(["blender"]);
        assert!(!merge_servers(&cfg, &["/work/repo".to_string()]).contains_key("blender"));
        // The orchestrator over two tabs keeps it while one of them still has it on.
        assert!(merge_servers(&cfg, &["/work/repo".to_string(), "/elsewhere".to_string()]).contains_key("blender"));
        assert!(merge_servers(&cfg, &[]).contains_key("blender"));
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
    app: AppHandle,
    manager: AiManager,
    request_id: String,
    provider: String,
    messages: Vec<ChatMessage>,
    system: Option<String>,
    model: Option<String>,
    effort: Option<String>,
    config_dir: Option<String>,
    allowed_mcp: Option<Vec<String>>,
    cwds: Option<Vec<String>>,
    mod_mcp: Option<serde_json::Value>,
    readonly: Option<bool>,
    resume: Option<String>,
    web: bool,
) -> Result<ChatReply, String> {
    let runs = manager.runs.clone();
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
        if let Some(e) = effort.as_deref().filter(|s| !s.is_empty()) {
            cmd.arg("--effort").arg(e);
        }
        // The result line carries the CLI's session id next to the answer, which
        // is what lets the next turn resume this conversation instead of
        // replaying it. A resumed turn still gets its prompt over stdin like a
        // fresh one. Stream-json both ways keeps stdin open for the whole turn,
        // so a message typed meanwhile joins it (`ai_steer`); the CLI echoes each
        // message as it reads it, which is how we know it did.
        cmd.args([
            "--input-format", "stream-json",
            "--output-format", "stream-json",
            "--verbose",
            "--replay-user-messages",
        ]);
        if let Some(r) = resume.as_deref().filter(|s| !s.is_empty()) {
            cmd.arg("--resume").arg(r);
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
        if web {
            allowed_tools.push("WebSearch".into());
            allowed_tools.push("WebFetch".into());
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

    // A fresh CLI, never a nested child of whatever session launched OctoShell.
    platform::scrub_nested_session_env(&mut cmd);
    // No console window; its own process group so a cancel ends the CLI's MCP
    // servers with it.
    platform::background(&mut cmd);

    let mut child = cmd.spawn().map_err(|e| {
        crate::platform::spawn_error(&provider, None, &e)
    })?;
    // Tie the assistant CLI to OctoShell's lifetime so it can't be orphaned.
    crate::jobctl::add(child.id());

    // Take the pipes BEFORE registering the child, so the registry only holds the
    // process handle (enough to kill it). gemini gets the prompt and EOF at once.
    // claude gets it as the turn's first message and keeps stdin open until its
    // last answer, for the messages typed meanwhile.
    let stdout = child.stdout.take().ok_or("could not open CLI stdout")?;
    let stderr = child.stderr.take().ok_or("could not open CLI stderr")?;
    let mut stdin = child.stdin.take().ok_or("could not open CLI stdin")?;
    let input = if is_gemini {
        stdin
            .write_all(prompt.as_bytes())
            .map_err(|e| format!("failed writing prompt to the {provider} CLI: {e}"))?;
        drop(stdin);
        None
    } else {
        let uuid = crate::agent::new_uuid();
        let mut input = TurnInput { stdin: Some(stdin), pending: vec![crate::agent::Queued::new(&uuid, &prompt)], opening: uuid.clone() };
        input
            .write(crate::agent::user_message(&uuid, &prompt, false))
            .map_err(|e| format!("failed writing prompt to the {provider} CLI: {e}"))?;
        let input = Arc::new(Mutex::new(input));
        manager.inputs.lock().unwrap().insert(request_id.clone(), input.clone());
        Some(input)
    };

    // Register so `ai_cancel(request_id)` can kill this turn mid-flight.
    runs.lock().unwrap().insert(request_id.clone(), child);

    // Drain stderr on its own thread so a full pipe can't deadlock the stdout read.
    let err_handle = thread::spawn(move || {
        let mut s = String::new();
        let mut r = stderr;
        let _ = r.read_to_string(&mut s);
        s
    });
    // gemini: the whole output is the answer. claude: the turn's last `result`
    // line is, and everything before it is progress.
    let mut out_s = String::new();
    let mut last_result: Option<String> = None;
    // Any `result` seen, for when the CLI exits without a final one.
    let mut any_result: Option<String> = None;
    let mut replies = MidTurnReplies::default();
    for line in BufReader::new(stdout).lines() {
        let Ok(l) = line else { break };
        let Some(input) = &input else {
            out_s.push_str(&l);
            out_s.push('\n');
            continue;
        };
        if l.trim().is_empty() {
            continue;
        }
        #[cfg(all(debug_assertions, test_bridge))]
        crate::testbridge::record(crate::testbridge::ORCHESTRATOR, &l);
        let Ok(v) = serde_json::from_str::<serde_json::Value>(&l) else {
            out_s.push_str(&l);
            out_s.push('\n');
            continue;
        };
        match v["type"].as_str() {
            Some("user") if v["isReplay"].as_bool() == Some(true) => {
                let uuid = v["uuid"].as_str().unwrap_or_default();
                let mut input = input.lock().unwrap();
                if let Some(shown) = input.take_pending(uuid) {
                    if uuid != input.opening {
                        replies.on_read();
                    }
                    let _ = app.emit("ai://delivered", AiDelivered { request_id: request_id.clone(), uuid: shown });
                }
            }
            Some("assistant") => {
                if let Some(reply) = replies.on_assistant(&v) {
                    let _ = app.emit("ai://reply", AiReply { request_id: request_id.clone(), reply });
                }
            }
            Some("result") => {
                let mut input = input.lock().unwrap();
                any_result = Some(l.clone());
                if input.pending.is_empty() {
                    // The last answer: close stdin so the CLI exits.
                    input.stdin = None;
                    last_result = Some(l);
                } else if let Some(reply) = replies.on_early_result(&v) {
                    let _ = app.emit("ai://reply", AiReply { request_id: request_id.clone(), reply });
                }
                replies.on_result();
            }
            _ => {}
        }
    }
    manager.inputs.lock().unwrap().remove(&request_id);
    let err_s = err_handle.join().unwrap_or_default();

    // Reap. If the child is gone from the registry, `ai_cancel` removed+killed it.
    let status = match runs.lock().unwrap().remove(&request_id) {
        Some(mut c) => c.wait().ok(),
        None => return Err("cancelled".into()),
    };
    if let Some(r) = last_result.or(any_result) {
        out_s = r;
    }
    match status {
        Some(st) if st.success() => parse_cli_reply(&provider, &out_s),
        Some(st) => {
            // `claude --print` writes its error to STDOUT (often as text/JSON), not
            // stderr, so a bare exit code with empty stderr told us nothing. Surface
            // whichever stream carried a message, preferring stderr, then stdout.
            let detail = if !err_s.trim().is_empty() {
                err_s.trim().to_string()
            } else if !out_s.trim().is_empty() {
                out_s.trim().to_string()
            } else {
                "(no output on stderr or stdout)".to_string()
            };
            Err(format!("{provider} CLI exited with {st}: {detail}"))
        }
        None => Err(format!("{provider} CLI: could not get exit status")),
    }
}
