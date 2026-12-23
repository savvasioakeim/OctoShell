//! Agent runner — drives the local `claude` (Claude Code) CLI in headless
//! streaming mode and forwards its newline-delimited JSON events to the UI, so
//! OctoShell can render each assistant message and each tool call/result as its
//! own semantic block instead of one opaque TUI session.
//!
//! Each turn spawns `claude --print <prompt> --output-format stream-json` and a
//! dedicated thread reads stdout line by line, emitting:
//!
//!   * `agent://event` — `{ id, data }` where `data` is one raw JSON line
//!   * `agent://done`  — `{ id, code, error }` when the process exits
//!
//! Parsing of the JSON is intentionally left to the frontend (flexible, and the
//! schema lives in one place). Conversation continuity across turns is handled
//! by passing the previous `session_id` back in via `--resume`.
//!
//! Native claude on the host is the exception: it runs as ONE long-lived process
//! per tab (`--input-format stream-json`), the way the terminal CLI does. That is
//! what lets a message typed while the agent works reach it at its next step
//! (`agent_steer`), Stop end the turn without killing the session (an `interrupt`
//! control request), and a model or effort change apply without a restart. A
//! turn ends on the CLI's `result` line rather than on process exit, so the
//! frontend still sees one `agent://done` per turn. See `Live`.

use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::approval::ApprovalBridge;
use crate::platform;

#[cfg(windows)]
pub(crate) const CLAUDE_BIN: &str = "claude.exe";
#[cfg(not(windows))]
pub(crate) const CLAUDE_BIN: &str = "claude";

/// Fold one of `approval`'s `--settings` JSON constants into the settings map we
/// hand the CLI. Both halves are objects and the CLI accepts `--settings` only
/// once, so the approval allow-list and the skill overrides have to be merged
/// rather than passed as two flags. A malformed constant is skipped, not fatal:
/// losing an allow-list entry is better than losing the whole turn.
fn merge_settings(settings: &mut serde_json::Map<String, serde_json::Value>, json: &str) {
    let Ok(serde_json::Value::Object(extra)) = serde_json::from_str::<serde_json::Value>(json) else {
        return;
    };
    for (key, value) in extra {
        match (settings.get_mut(&key), value) {
            // Both halves carry a `permissions` object (an allow-list and a deny
            // list, say). A plain insert would drop one of them, so nest one level.
            (Some(serde_json::Value::Object(into)), serde_json::Value::Object(from)) => {
                into.extend(from);
            }
            (_, value) => {
                settings.insert(key, value);
            }
        }
    }
}

/// `--add-dir <path>` for each extra folder the project gives its Claude agents
/// (Settings → Project scripts). A leading `~` is the home folder, and a relative
/// entry is taken from the tab's folder `cwd` (so `..` is the folder above the
/// repo), resolved here so the existence check and claude see the same folder.
/// Blank entries and folders that don't exist right now are left out rather
/// than failing the spawn: a folder that's gone shouldn't cost the user their turn.
fn add_dir_args(dirs: &[String], home: Option<&std::path::Path>, cwd: &std::path::Path) -> Vec<String> {
    let mut args = Vec::new();
    for dir in dirs.iter().map(|d| d.trim()).filter(|d| !d.is_empty()) {
        let path = if dir == "~" {
            home.map(|h| h.to_path_buf())
        } else if let Some(rest) = dir.strip_prefix("~/").or_else(|| dir.strip_prefix("~\\")) {
            home.map(|h| h.join(rest))
        } else {
            let p = std::path::PathBuf::from(dir);
            Some(if p.is_absolute() { p } else { cwd.join(p) })
        };
        if let Some(p) = path.map(|p| fold_dots(&p)).filter(|p| p.is_dir()) {
            args.push("--add-dir".into());
            args.push(p.to_string_lossy().into_owned());
        }
    }
    args
}

/// `p` with its `.` and `..` parts folded away by name, so `/a/repo/..` reads
/// `/a`. Unlike `canonicalize` it leaves symlinks and Windows drive prefixes
/// as the user wrote them.
fn fold_dots(p: &std::path::Path) -> std::path::PathBuf {
    use std::path::Component;
    let mut out = std::path::PathBuf::new();
    for c in p.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    out.push(c);
                }
            }
            other => out.push(other),
        }
    }
    out
}

/// Thread-safe registry of in-flight agent runs, keyed by session id, so a run
/// can be cancelled and a new turn replaces any stale one.
#[derive(Default, Clone)]
pub struct AgentManager {
    runs: Arc<Mutex<HashMap<String, Child>>>,
    /// Long-lived native claude sessions, one per tab (see the module doc).
    live: Arc<Mutex<HashMap<String, Live>>>,
    reaper_started: Arc<AtomicBool>,
    /// The reaper's thread, woken when a session starts so it can wait for that
    /// session's deadline. With no session it sleeps without a timeout.
    reaper: Arc<Mutex<Option<thread::Thread>>>,
}

/// An idle live session is shut down after this long, to give back its RAM (the
/// CLI plus its MCP servers). It costs no tokens: the prompt cache lives on the
/// API side, so the next message resumes the same session (`--resume`) and reads
/// the same cached prefix it would have read from a process kept alive. After an
/// hour that cache has expired anyway, so keeping the process saves nothing.
/// A session with background tasks still running is never reaped.
const LIVE_IDLE: Duration = Duration::from_secs(60 * 60);
/// How much longer a session idle for `idle` may live, or None when it's due.
fn idle_left(idle: Option<Duration>) -> Option<Duration> {
    let idle = idle?;
    LIVE_IDLE.checked_sub(idle).filter(|d| !d.is_zero())
}

/// How long Stop waits for the CLI to end the turn on its own before killing it.
const INTERRUPT_GRACE: Duration = Duration::from_secs(8);

static LIVE_GEN: AtomicU64 = AtomicU64::new(1);

/// One long-lived `claude --input-format stream-json` process.
struct Live {
    child: Child,
    stdin: Arc<Mutex<ChildStdin>>,
    /// Everything that needs a new process when it changes: cwd, profile, the
    /// launch flags (approval mode, skills, MCP set). Model and effort are not in
    /// it, they are switched live.
    key: String,
    model: Option<String>,
    effort: Option<String>,
    /// Tells a reader thread whose process was replaced not to touch the new one.
    gen: u64,
    state: Arc<Mutex<LiveState>>,
    /// The MCP servers OctoShell manages for this session, when the tab picks
    /// its own (None: the CLI loads its whole config, as before). Changed live
    /// with `mcp_set_servers`, so a pick never restarts the session.
    mcp: Option<McpManaged>,
}

/// What a session with OctoShell-managed MCP servers needs to change them.
#[derive(Clone)]
struct McpManaged {
    servers: serde_json::Map<String, serde_json::Value>,
    /// OctoShell's own two (they carry this session's bridge token), always kept.
    octo: serde_json::Map<String, serde_json::Value>,
    cwd: String,
    config_dir: Option<String>,
    strict_project: bool,
}

impl McpManaged {
    /// The full set for `names`: the picked servers plus OctoShell's own.
    fn with(&self, names: &[String]) -> serde_json::Map<String, serde_json::Value> {
        let mut out = picked_servers(self.config_dir.as_deref(), &self.cwd, self.strict_project, names);
        out.extend(self.octo.clone());
        out
    }
}

/// The servers named in `names` that an agent in `cwd` can use.
fn picked_servers(config_dir: Option<&str>, cwd: &str, strict_project: bool, names: &[String]) -> serde_json::Map<String, serde_json::Value> {
    let all = if strict_project {
        crate::ai::project_mcp_servers_map(config_dir, cwd)
    } else {
        crate::ai::available_mcp_servers(config_dir, cwd)
    };
    all.into_iter().filter(|(n, _)| names.iter().any(|x| x == n)).collect()
}

#[derive(Default)]
struct LiveState {
    /// Between the first message of a turn and its `result`.
    in_turn: bool,
    /// Messages written to stdin that the CLI hasn't picked up yet (by uuid; the
    /// CLI echoes each one as it takes it, `--replay-user-messages`). A `result`
    /// while any are left is not the end: the CLI starts another turn for them.
    /// Kept in the order they were written, with their text, so Send now can
    /// queue them again as "read now" in that same order.
    pending: Vec<Queued>,
    /// The uuid of the message that opened the current turn. Send now never
    /// sends it again: it is the task, not a message typed into it.
    opening: Option<String>,
    background_tasks: usize,
    last_event: Option<Instant>,
    /// Control requests waiting for their `control_response`, by request id
    /// (`control_call`). The answer goes back to the caller, not to the UI.
    replies: HashMap<String, mpsc::Sender<serde_json::Value>>,
    /// Every `control_call` request id whose answer hasn't come back yet, kept
    /// apart from `replies` so an answer that arrives after its caller gave up is
    /// still held back: it can carry MCP config (headers, env).
    unanswered: HashSet<String>,
}

/// A message written to the CLI that it hasn't echoed back yet.
#[derive(Clone)]
pub(crate) struct Queued {
    /// The uuid it was last written under.
    pub(crate) uuid: String,
    pub(crate) prompt: String,
    /// The uuid the window knows it by. Send now writes a message again under a
    /// new uuid, because the CLI drops a second message under a uuid it has
    /// already seen, and the window still hears about it under this one.
    pub(crate) shown: String,
}

impl Queued {
    pub(crate) fn new(uuid: &str, prompt: &str) -> Self {
        Self { uuid: uuid.to_string(), prompt: prompt.to_string(), shown: uuid.to_string() }
    }
}

/// What the model reads first in a message sent to be read now. The running
/// step is stopped for it, which the model otherwise reads as the user
/// rejecting that step, and it would drop its task.
const READ_NOW_NOTE: &str = "[Sent to be read now. Your running step was stopped only so you'd see this at once: the notice that the tool use was rejected or interrupted doesn't mean the user declined it. Answer the message below, then carry on with your earlier task without asking, and run the stopped step again if it's still needed.]";

/// Read now: the lines that have the CLI read `queued` at once while keeping
/// the earlier work. Each message is withdrawn (`cancel_async_message`), an
/// `interrupt` stops the running step, and the messages are written again
/// under fresh uuids, the first one with [`READ_NOW_NOTE`]. The interrupt goes
/// first so it can't stop the turn that answers them, and its error `result`
/// arrives while they are still pending, so it never ends the turn. A "now"
/// message alone waits for a running command to end, and the CLI drops a
/// second message under a uuid it has already seen. Updates `queued` to the
/// new uuids.
pub(crate) fn read_now(queued: &mut [Queued]) -> Vec<serde_json::Value> {
    if queued.is_empty() {
        return Vec::new();
    }
    let mut lines: Vec<serde_json::Value> = queued
        .iter()
        .map(|q| control(serde_json::json!({ "subtype": "cancel_async_message", "message_uuid": q.uuid })))
        .collect();
    lines.push(control(serde_json::json!({ "subtype": "interrupt" })));
    for (i, q) in queued.iter_mut().enumerate() {
        q.uuid = new_uuid();
        let text = if i == 0 { format!("{READ_NOW_NOTE}\n\n{}", q.prompt) } else { q.prompt.clone() };
        lines.push(user_message(&q.uuid, &text, true));
    }
    lines
}

/// Ctrl+Enter with text: the lines that send `prompt` to be read now (see
/// [`read_now`]: the interrupt first), or queue it for the next step when
/// `now` is false.
pub(crate) fn steer_lines(uuid: &str, prompt: &str, now: bool) -> Vec<serde_json::Value> {
    if !now {
        return vec![user_message(uuid, prompt, false)];
    }
    vec![
        control(serde_json::json!({ "subtype": "interrupt" })),
        user_message(uuid, &format!("{READ_NOW_NOTE}\n\n{prompt}"), true),
    ]
}

/// The answer to one of our `control_call`s, as (its waiter if any, the response).
type Reply = (Option<mpsc::Sender<serde_json::Value>>, serde_json::Value);

impl LiveState {
    /// The CLI took message `uuid`: drop it from `pending` and return the uuid
    /// the window knows it by. None when it wasn't one of ours (or was already
    /// taken, or is the echo of a message Send now withdrew).
    fn take_pending(&mut self, uuid: &str) -> Option<String> {
        let at = self.pending.iter().position(|q| q.uuid == uuid)?;
        Some(self.pending.remove(at).shown)
    }

    /// The CLI hasn't read the message that opened the turn yet.
    fn task_unread(&self) -> bool {
        self.opening.as_ref().is_some_and(|o| self.pending.iter().any(|q| q.uuid == *o))
    }

    /// Claim a `control_response` line for `control_call`: `Some` when we sent
    /// the request, whether or not its caller is still waiting.
    fn take_reply(&mut self, line: &serde_json::Value) -> Option<Reply> {
        let rid = line["response"]["request_id"].as_str()?;
        self.unanswered.remove(rid).then(|| (self.replies.remove(rid), line["response"].clone()))
    }
}

impl Live {
    fn write(&self, value: serde_json::Value) -> Result<(), String> {
        let mut line = value.to_string();
        line.push('\n');
        let mut stdin = self.stdin.lock().unwrap();
        stdin.write_all(line.as_bytes()).and_then(|_| stdin.flush()).map_err(|e| e.to_string())
    }
}

pub(crate) fn user_message(uuid: &str, prompt: &str, now: bool) -> serde_json::Value {
    let mut m = serde_json::json!({
        "type": "user",
        "uuid": uuid,
        "message": { "role": "user", "content": [{ "type": "text", "text": prompt }] },
    });
    // "now" makes the CLI end the current step and answer this at once.
    if now {
        m["priority"] = serde_json::json!("now");
    }
    m
}

pub(crate) fn control(request: serde_json::Value) -> serde_json::Value {
    let n = LIVE_GEN.fetch_add(1, Ordering::Relaxed);
    serde_json::json!({ "type": "control_request", "request_id": format!("octo-{n}"), "request": request })
}

pub(crate) fn new_uuid() -> String {
    let mut b = [0u8; 16];
    getrandom::fill(&mut b).expect("OS entropy unavailable");
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let h: String = b.iter().map(|x| format!("{x:02x}")).collect();
    format!("{}-{}-{}-{}-{}", &h[0..8], &h[8..12], &h[12..16], &h[16..20], &h[20..32])
}

#[derive(Clone, Serialize)]
struct AgentDelivered {
    id: String,
    uuid: String,
}

#[derive(Clone, Serialize)]
struct AgentTurn {
    id: String,
}

#[derive(Clone, Serialize)]
struct AgentEvent {
    id: String,
    data: String, // one raw JSON line from claude's stream-json output
}

#[derive(Clone, Serialize)]
struct AgentDone {
    id: String,
    code: i32,
    error: Option<String>,
    /// Background tasks (shells, subagents) still running as the turn ends.
    background: usize,
}

impl AgentManager {
    pub fn send(
        &self,
        app: AppHandle,
        id: String,
        prompt: String,
        cwd: String,
        resume: Option<String>,
        model: Option<String>,
        provider: Option<String>,
        approval: bool,
        approval_port: u16,
        approval_script: Option<String>,
        approval_token: String,
        config_dir: Option<String>,
        effort: Option<String>,
        skills_off: Vec<String>,
        guard_protected_folders: bool,
        context_settings: Option<String>,
        strict_mcp: bool,
        add_dirs: Vec<String>,
        services_script: Option<String>,
        uuid: Option<String>,
        mcp_only: Option<Vec<String>>,
    ) -> Result<(), String> {
        // One active turn per session: replace any in-flight run.
        // The whole tree: `kill()` alone ended the CLI and left its MCP sidecar and
        // any shell it had started running, one set per replaced turn.
        if let Some(mut old) = self.runs.lock().unwrap().remove(&id) {
            kill_tree(&old);
            let _ = old.kill();
        }

        // Only the macOS build consults this (the TCC deny rules below); saying so
        // keeps the Windows build warning-free without renaming the parameter.
        #[cfg(not(target_os = "macos"))]
        let _ = guard_protected_folders;

        let provider = provider.as_deref().unwrap_or("claude").to_string();
        let resumed = resume.as_deref().map(|r| !r.is_empty()).unwrap_or(false);

        // Sandbox (native claude only): when the global flag is on, run the WHOLE
        // claude-code CLI inside a Docker container (same hardening + shared login
        // volume as the ACP whole-adapter path). Approval mode is forced off in
        // the container — the MCP approval sidecar is a host script talking to a
        // host-loopback TCP bridge, neither of which exists inside — and the
        // sandbox itself is the containment story there.
        let sandbox_enabled = app.state::<crate::docker::SandboxConfig>().enabled();
        let sandboxed = provider == "claude" && sandbox_enabled && !cwd.is_empty();
        let approval = approval && !sandboxed;
        // Native claude on the host runs as a long-lived session (module doc).
        // Gemini and the Docker sandbox keep one process per turn.
        let live_mode = provider == "claude" && !sandboxed;
        if !live_mode {
            self.close(&id);
        }

        // Per-provider argument list (the binary is chosen below). Both stream
        // newline-delimited JSON and run tools autonomously (yolo / skip-perms).
        let mut args: Vec<String> = Vec::new();
        if provider == "gemini" {
            args.extend([
                "-p".into(), prompt.clone(),
                "-o".into(), "stream-json".into(),
                "--approval-mode".into(), "yolo".into(),
                "--skip-trust".into(),
            ]);
            if let Some(m) = &model { args.push("-m".into()); args.push(m.clone()); }
            // gemini --resume takes "latest"/index (per project dir), not an id.
            if resumed { args.push("--resume".into()); args.push("latest".into()); }
        } else {
            // The prompt goes in on stdin, not argv (see `prompt_on_stdin` below).
            args.push("--print".into());
            if sandboxed {
                args.push(prompt.clone());
            }
            args.extend([
                "--output-format".into(), "stream-json".into(),
                "--verbose".into(),
                "--include-partial-messages".into(), // token-by-token streaming
                // Eagerly load the full built-in tool set (incl. TodoWrite) rather
                // than the deferred/tool-search subset, so the agent can report its
                // task plan via TodoWrite — which drives our trace progress bar.
                "--tools".into(), "default".into(),
            ]);
            // Extra folders the project gives its agents (Settings → Project
            // scripts), so skills kept in a folder above the repo still load.
            // Host paths: a sandboxed run can't see them.
            if !sandboxed {
                args.extend(add_dir_args(&add_dirs, crate::platform::home_dir().as_deref(), std::path::Path::new(&cwd)));
            }
            // `--settings` carries two unrelated things, so it is assembled
            // once here and emitted once below: the skills the user switched off
            // in Settings (`skillOverrides` is a per-skill listing override, so
            // "off" keeps the skill installed but stops it being offered to the
            // model), and the approval allow-list the mode below picks.
            let mut settings = serde_json::Map::new();
            if !skills_off.is_empty() {
                settings.insert(
                    "skillOverrides".into(),
                    serde_json::Value::Object(
                        skills_off.iter().map(|n| (n.clone(), serde_json::json!("off"))).collect(),
                    ),
                );
            }
            #[cfg(target_os = "macos")]
            if guard_protected_folders {
                merge_settings(&mut settings, platform::TCC_DENY_RULES);
            }
            // Settings → Context strategy: when the conversation compacts
            // (`autoCompactWindow`, `idleCompaction`, the idle minimum).
            if let Some(json) = &context_settings {
                merge_settings(&mut settings, json);
            }
            // The permission sidecar is attached in BOTH modes: it is how the
            // agent's questions (AskUserQuestion) reach the user. Approve mode
            // additionally routes sensitive tools through it; Auto mode keeps
            // running everything else unprompted. The sidecar is a host script
            // talking to a host-loopback bridge, so a sandboxed run has neither.
            //
            // The other MCP servers this agent should see are resolved the same
            // ancestor-aware way the orchestrator resolves them (ai.rs).
            //
            // The CLI keys project-scoped servers by EXACT cwd, and an agent runs
            // in a worktree, a directory that has no entry of its own. So it fell
            // back to the bare user-level definition and got a DCR 404 from a
            // server that only ever worked because of the Authorization header
            // configured on the workspace folder above it. Passing the resolved
            // set in fixes that, and an inline definition also wins over the
            // config file's copy of the same name.
            //
            // Sandboxed runs get nothing: these are host definitions (local stdio
            // commands, host paths), and the container can reach neither them nor
            // the approval sidecar.
            //
            // A project set to "Load only the MCP servers this project lists"
            // (Settings → Project Scripts) runs with `--strict-mcp-config`, so the
            // CLI loads no server on its own and only the project's servers, plus
            // OctoShell's own two below, are passed in. A sandboxed run keeps its
            // container's own config, as before.
            // A tab that picks its own servers (Settings, MCP servers for agents)
            // gets only those, plus OctoShell's own two below.
            let managed = mcp_only.is_some() && !sandboxed;
            let mut servers = if sandboxed {
                serde_json::Map::new()
            } else if let Some(names) = mcp_only.as_deref() {
                args.push("--strict-mcp-config".into());
                picked_servers(config_dir.as_deref(), &cwd, strict_mcp, names)
            } else if strict_mcp {
                args.push("--strict-mcp-config".into());
                crate::ai::project_mcp_servers_map(config_dir.as_deref(), &cwd)
            } else {
                crate::ai::mcp_servers_map(config_dir.as_deref(), std::slice::from_ref(&cwd))
            };
            let octo_env = serde_json::json!({
                "OCTO_PORT": approval_port.to_string(),
                "OCTO_SESSION": id.clone(),
                "OCTO_TOKEN": approval_token.clone(),
            });
            // The dev-server tools ride along on every host run: an agent that can
            // ask OctoShell to start a server has no reason to reach for a Bash
            // `npm run dev &` that never returns.
            if let Some(script) = services_script.as_ref().filter(|_| !sandboxed) {
                servers.insert(
                    "octo_services".into(),
                    serde_json::json!({ "command": "node", "args": [script], "env": octo_env.clone() }),
                );
            }
            match approval_script.as_deref().filter(|_| !sandboxed) {
                Some(script) => {
                    servers.insert(
                        "octo".into(),
                        serde_json::json!({ "command": "node", "args": [script], "env": octo_env }),
                    );
                    args.extend([
                        "--permission-prompt-tool".into(), "mcp__octo__approve".into(),
                    ]);
                    if approval {
                        args.extend([
                            "--permission-mode".into(), "default".into(),
                        ]);
                        merge_settings(&mut settings, crate::approval::ASK_TOOLS);
                    } else {
                        args.extend([
                            "--dangerously-skip-permissions".into(),
                        ]);
                        merge_settings(&mut settings, crate::approval::ASK_QUESTIONS_ONLY);
                    }
                    // Asking before an agent may LIST or START a managed server would
                    // prompt for the one route we want agents to take instead of Bash.
                    if let Some(serde_json::Value::Object(perms)) = settings.get_mut("permissions") {
                        perms.insert("allow".into(), serde_json::json!(["mcp__octo_services"]));
                    }
                }
                None => args.push("--dangerously-skip-permissions".into()),
            }
            let managed = managed.then(|| McpManaged {
                octo: servers
                    .iter()
                    .filter(|(k, _)| k.as_str() == "octo" || k.as_str() == "octo_services")
                    .map(|(k, v)| (k.clone(), v.clone()))
                    .collect(),
                servers: servers.clone(),
                cwd: cwd.clone(),
                config_dir: config_dir.clone(),
                strict_project: strict_mcp,
            });
            if !servers.is_empty() {
                args.push("--mcp-config".into());
                args.push(serde_json::json!({ "mcpServers": servers }).to_string());
            }
            if !settings.is_empty() {
                args.push("--settings".into());
                args.push(serde_json::Value::Object(settings).to_string());
            }
            if live_mode {
                return self.send_live(app, id, prompt, cwd, resume, model, effort, config_dir, args, uuid, managed);
            }
            if let Some(r) = &resume { args.push("--resume".into()); args.push(r.clone()); }
            if let Some(m) = &model { args.push("--model".into()); args.push(m.clone()); }
            // How hard the model is asked to think. The CLI ignores an unknown
            // value with a warning rather than failing, but we still only ever
            // send one it accepts (see EFFORT_LEVELS on the TypeScript side).
            if let Some(e) = &effort { args.push("--effort".into()); args.push(e.clone()); }
        }

        // Sandboxed: `docker run … node:22 npx claude-code <args>` — every arg is
        // its own argv element, so the prompt never goes through a shell. The
        // worktree is mounted at /app (the container's cwd); the shared volume
        // carries the one-time sandbox login. On the host: gemini is an npm shim
        // (.cmd/.ps1) on Windows → cmd.exe; claude is a real .exe.
        #[cfg(windows)]
        let mut cmd = if sandboxed {
            let mut c = Command::new("docker");
            c.args(crate::acp::docker_run_prefix(&cwd));
            c.args(["node:22", "npx", "-y", "@anthropic-ai/claude-code@latest"]);
            c.args(&args);
            c
        } else if provider == "gemini" {
            let mut c = Command::new("cmd");
            c.arg("/c").arg("gemini").args(&args);
            c
        } else {
            let mut c = Command::new(CLAUDE_BIN);
            c.args(&args);
            c
        };
        #[cfg(not(windows))]
        let mut cmd = if sandboxed {
            let mut c = Command::new("docker");
            c.args(crate::acp::docker_run_prefix(&cwd));
            c.args(["node:22", "npx", "-y", "@anthropic-ai/claude-code@latest"]);
            c.args(&args);
            c
        } else {
            let mut c = Command::new(if provider == "gemini" { "gemini" } else { CLAUDE_BIN });
            c.args(&args);
            c
        };

        if !cwd.is_empty() {
            cmd.current_dir(&cwd);
        } else if let Some(dir) = platform::neutral_dir() {
            cmd.current_dir(dir);
        }
        // Profile selection (claude): point this agent at the chosen account's
        // config dir. With none, CLEAR the var so we don't inherit whatever account
        // OctoShell's own environment happens to pin (the default home config is
        // used instead) — the same rule as the orchestrator in ai.rs. A sandboxed
        // run ignores profiles: config dirs are host paths, and the container's
        // identity is the shared volume's own login.
        match config_dir.as_deref().filter(|s| !s.is_empty() && !sandboxed) {
            Some(dir) => {
                cmd.env("CLAUDE_CONFIG_DIR", dir);
            }
            None => {
                cmd.env_remove("CLAUDE_CONFIG_DIR");
            }
        }
        // A fresh agent, never a nested child of whatever session launched OctoShell.
        platform::scrub_nested_session_env(&mut cmd);
        // Native claude on the host reads its prompt from stdin. On argv a 9k-char
        // brief showed up in every `ps` and `pgrep -fl jest` an agent ran (278
        // calls in one epic, each returning the whole brief as tool output) and was
        // readable by any local process. The sandbox keeps argv: `docker run`
        // would need -i to forward stdin, and the container sees no host `ps`.
        let prompt_on_stdin = provider != "gemini" && !sandboxed;
        cmd.stdin(if prompt_on_stdin { Stdio::piped() } else { Stdio::null() })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        // No console window; its own process group so `cancel` can end the
        // agent together with its MCP sidecar and any Bash it spawned.
        platform::background(&mut cmd);

        let mut child = cmd.spawn().map_err(|e| {
            platform::spawn_error(if provider == "gemini" { "gemini" } else { CLAUDE_BIN }, Some(&cwd), &e)
        })?;
        // Tie the agent (and its MCP sidecar / sub-processes, which inherit job
        // membership) to OctoShell's lifetime so it can't outlive a crash.
        crate::jobctl::add(child.id());
        let pgid = child.id();
        if prompt_on_stdin {
            // Write and close: EOF is what tells the CLI the prompt is complete.
            // A write error means the CLI already died; its exit code reports that.
            // On its own thread: a brief larger than the pipe buffer must not block
            // this call while nothing is draining the CLI's stdout yet.
            if let Some(mut stdin) = child.stdin.take() {
                let text = prompt.clone();
                thread::spawn(move || {
                    use std::io::Write;
                    let _ = stdin.write_all(text.as_bytes());
                });
            }
        }
        let stdout = child.stdout.take().ok_or("no stdout pipe")?;
        let stderr = child.stderr.take().ok_or("no stderr pipe")?;
        self.runs.lock().unwrap().insert(id.clone(), child);

        // Drain stderr on its own thread so a full pipe can't deadlock stdout.
        let err_buf = Arc::new(Mutex::new(String::new()));
        {
            let err_buf = err_buf.clone();
            thread::spawn(move || {
                let mut s = String::new();
                let _ = BufReader::new(stderr).read_to_string(&mut s);
                *err_buf.lock().unwrap() = s;
            });
        }

        let runs = self.runs.clone();
        // Tool-result images leave the stream here, before the webview sees them.
        let mut spill = crate::images::SpillCtx::new(crate::images::tab_dir(&app, &id));
        thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                match line {
                    Ok(l) if l.trim().is_empty() => continue,
                    Ok(mut l) => {
                        // Only lines that can name a Read or carry an image are
                        // parsed; the rest go through untouched, as before.
                        if crate::images::line_may_carry_image(&l) {
                            if let Ok(mut v) = serde_json::from_str::<serde_json::Value>(&l) {
                                if crate::images::spill_claude_line(&l, &mut v, &mut spill) {
                                    if let Ok(s) = serde_json::to_string(&v) {
                                        l = s;
                                    }
                                }
                            }
                        }
                        #[cfg(all(debug_assertions, test_bridge))]
                        crate::testbridge::record(&id, &l);
                        if app
                            .emit("agent://event", AgentEvent { id: id.clone(), data: l })
                            .is_err()
                        {
                            return; // WebView gone
                        }
                    }
                    Err(_) => break,
                }
            }

            // stdout closed → the process is finishing. Reap it (unless it was
            // cancelled, in which case it's already been removed).
            let child_opt = runs.lock().unwrap().remove(&id);
            let code = match child_opt {
                Some(mut c) => c.wait().ok().and_then(|s| s.code()).unwrap_or(-1),
                None => -1,
            };
            // The turn is over; nothing it started in the background may outlive it.
            platform::kill_group(pgid);
            let error = {
                let e = err_buf.lock().unwrap().clone();
                let e = e.trim().to_string();
                if e.is_empty() {
                    None
                } else {
                    Some(e)
                }
            };
            let _ = app.emit("agent://done", AgentDone { id, code, error, background: 0 });
        });

        Ok(())
    }

    /// Start a turn on this tab's live session, reusing the running process when
    /// nothing that needs a restart changed, else (re)spawning it with `--resume`.
    #[allow(clippy::too_many_arguments)]
    fn send_live(
        &self,
        app: AppHandle,
        id: String,
        prompt: String,
        cwd: String,
        resume: Option<String>,
        model: Option<String>,
        effort: Option<String>,
        config_dir: Option<String>,
        base_args: Vec<String>,
        uuid: Option<String>,
        managed: Option<McpManaged>,
    ) -> Result<(), String> {
        // A managed MCP set is changed live, so it isn't part of what restarts
        // the session; whether the set is managed at all still is.
        let key_args: Vec<&str> = base_args
            .iter()
            .enumerate()
            .map(|(i, a)| {
                if managed.is_some() && i > 0 && base_args[i - 1] == "--mcp-config" { "managed" } else { a.as_str() }
            })
            .collect();
        let key = [
            cwd.as_str(),
            config_dir.as_deref().unwrap_or(""),
            &key_args.join("\u{1}"),
            // Going back to "Default" can't be done live; a restart does it.
            if model.is_some() { "m" } else { "-" },
            if effort.is_some() { "e" } else { "-" },
        ]
        .join("\u{2}");
        let uuid = uuid.unwrap_or_else(new_uuid);

        {
            let mut map = self.live.lock().unwrap();
            if let Some(l) = map.get_mut(&id) {
                let idle = !l.state.lock().unwrap().in_turn;
                let alive = l.child.try_wait().ok().flatten().is_none();
                if l.key == key && idle && alive {
                    let mut ok = true;
                    if let Some(m) = &managed {
                        if l.mcp.as_ref().map(|c| &c.servers) != Some(&m.servers) {
                            ok &= l
                                .write(control(serde_json::json!({ "subtype": "mcp_set_servers", "servers": m.servers })))
                                .is_ok();
                            l.mcp = Some(m.clone());
                        }
                    }
                    if l.model != model {
                        if let Some(m) = &model {
                            ok &= l.write(control(serde_json::json!({ "subtype": "set_model", "model": m }))).is_ok();
                        }
                        l.model = model.clone();
                    }
                    if ok && l.effort != effort {
                        if let Some(e) = &effort {
                            ok &= l
                                .write(control(serde_json::json!({
                                    "subtype": "apply_flag_settings",
                                    "settings": { "effortLevel": e },
                                })))
                                .is_ok();
                        }
                        l.effort = effort.clone();
                    }
                    if ok {
                        {
                            let mut st = l.state.lock().unwrap();
                            st.in_turn = true;
                            st.pending.push(Queued::new(&uuid, &prompt));
                            st.opening = Some(uuid.clone());
                            st.last_event = Some(Instant::now());
                        }
                        if l.write(user_message(&uuid, &prompt, false)).is_ok() {
                            return Ok(());
                        }
                    }
                    // A failed write means the process is going away: start a new one.
                }
            }
            if let Some(old) = map.remove(&id) {
                kill_live(old);
            }
        }

        let mut args = base_args;
        args.extend([
            "--input-format".into(), "stream-json".into(),
            // The CLI echoes each message as it picks it up: that is how we know a
            // message typed mid-turn has reached the agent, and when a turn is over.
            "--replay-user-messages".into(),
        ]);
        if let Some(r) = &resume { args.push("--resume".into()); args.push(r.clone()); }
        if let Some(m) = &model { args.push("--model".into()); args.push(m.clone()); }
        if let Some(e) = &effort { args.push("--effort".into()); args.push(e.clone()); }

        let mut cmd = Command::new(CLAUDE_BIN);
        cmd.args(&args);
        if !cwd.is_empty() {
            cmd.current_dir(&cwd);
        } else if let Some(dir) = platform::neutral_dir() {
            cmd.current_dir(dir);
        }
        match config_dir.as_deref().filter(|s| !s.is_empty()) {
            Some(dir) => {
                cmd.env("CLAUDE_CONFIG_DIR", dir);
            }
            None => {
                cmd.env_remove("CLAUDE_CONFIG_DIR");
            }
        }
        platform::scrub_nested_session_env(&mut cmd);
        cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        platform::background(&mut cmd);

        let mut child = cmd.spawn().map_err(|e| platform::spawn_error(CLAUDE_BIN, Some(&cwd), &e))?;
        crate::jobctl::add(child.id());
        let pgid = child.id();
        let stdin = Arc::new(Mutex::new(child.stdin.take().ok_or("no stdin pipe")?));
        let stdout = child.stdout.take().ok_or("no stdout pipe")?;
        let stderr = child.stderr.take().ok_or("no stderr pipe")?;
        let state = Arc::new(Mutex::new(LiveState {
            in_turn: true,
            pending: vec![Queued::new(&uuid, &prompt)],
            opening: Some(uuid.clone()),
            background_tasks: 0,
            last_event: Some(Instant::now()),
            replies: HashMap::new(),
            unanswered: HashSet::new(),
        }));
        let gen = LIVE_GEN.fetch_add(1, Ordering::Relaxed);
        let live = Live { child, stdin, key, model, effort, gen, state: state.clone(), mcp: managed };
        // Written from here, not from a thread: stdin stays open, and the pipe is
        // drained by the CLI itself, so a long brief can't wedge this call.
        if let Err(e) = live.write(user_message(&uuid, &prompt, false)) {
            kill_live(live);
            return Err(format!("couldn't reach the agent: {e}"));
        }
        self.live.lock().unwrap().insert(id.clone(), live);
        self.start_reaper();

        // A long-lived process writes to stderr over hours: keep only the tail.
        let err_buf = Arc::new(Mutex::new(String::new()));
        {
            let err_buf = err_buf.clone();
            thread::spawn(move || {
                for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                    let mut b = err_buf.lock().unwrap();
                    b.push_str(&line);
                    b.push('\n');
                    if b.len() > 16_384 {
                        let cut = b.len() - 8_192;
                        let cut = (cut..b.len()).find(|&i| b.is_char_boundary(i)).unwrap_or(b.len());
                        b.drain(..cut);
                    }
                }
            });
        }

        let lives = self.live.clone();
        // Tool-result images leave the stream here, before the webview or a test
        // recording sees them. One per process: it remembers which call read
        // which file until that call's result arrives.
        let mut spill = crate::images::SpillCtx::new(crate::images::tab_dir(&app, &id));
        thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                let Ok(mut l) = line else { break };
                if l.trim().is_empty() {
                    continue;
                }
                let mut v: Option<serde_json::Value> = serde_json::from_str(&l).ok();
                if let Some(v) = v.as_mut() {
                    if crate::images::spill_claude_line(&l, v, &mut spill) {
                        if let Ok(s) = serde_json::to_string(v) {
                            l = s;
                        }
                    }
                }
                let mut forward = true;
                let mut turn_start = false;
                let mut delivered = None;
                let mut done = None;
                let mut reply = None;
                if let Some(v) = &v {
                    let mut st = state.lock().unwrap();
                    st.last_event = Some(Instant::now());
                    match (v["type"].as_str(), v["subtype"].as_str()) {
                        // The answer to one of our `control_call`s, on time or late.
                        // It can carry MCP config (headers, env), so it never
                        // reaches the UI or the test bridge raw; the caller, if
                        // still waiting, redacts it.
                        (Some("control_response"), _) => {
                            reply = st.take_reply(v);
                            forward = reply.is_none();
                        }
                        // Our own message coming back. The frontend already shows it.
                        (Some("user"), _) if v["isReplay"].as_bool() == Some(true) => {
                            forward = false;
                            if let Some(u) = v["uuid"].as_str() {
                                if let Some(shown) = st.take_pending(u) {
                                    delivered = Some(shown);
                                }
                            }
                        }
                        // A turn the CLI started on its own (a background task
                        // finished, say) while we thought it was idle.
                        (Some("system"), Some("init")) if !st.in_turn => {
                            st.in_turn = true;
                            turn_start = true;
                        }
                        (Some("system"), Some("background_tasks_changed")) => {
                            st.background_tasks = v["tasks"].as_array().map(|a| a.len()).unwrap_or(0);
                        }
                        (Some("result"), _) if st.pending.is_empty() => {
                            st.in_turn = false;
                            done = Some((if v["is_error"].as_bool() == Some(true) { 1 } else { 0 }, st.background_tasks));
                        }
                        _ => {}
                    }
                }
                #[cfg(all(debug_assertions, test_bridge))]
                if reply.is_none() {
                    crate::testbridge::record(&id, &l);
                }
                if let Some((Some(tx), response)) = reply {
                    let _ = tx.send(response);
                }
                if turn_start {
                    let _ = app.emit("agent://turn", AgentTurn { id: id.clone() });
                }
                if let Some(uuid) = delivered {
                    let _ = app.emit("agent://delivered", AgentDelivered { id: id.clone(), uuid });
                }
                if forward && app.emit("agent://event", AgentEvent { id: id.clone(), data: l }).is_err() {
                    return; // WebView gone
                }
                if let Some((code, background)) = done {
                    let _ = app.emit("agent://done", AgentDone { id: id.clone(), code, error: None, background });
                }
            }

            // The process ended: crashed, failed to start (a stale --resume), or was
            // shut down. Only a turn in flight needs reporting.
            let was_in_turn = std::mem::take(&mut state.lock().unwrap().in_turn);
            // Nothing will answer a pending control request now: end its wait.
            state.lock().unwrap().replies.clear();
            let child = {
                let mut map = lives.lock().unwrap();
                if map.get(&id).map(|l| l.gen) == Some(gen) { map.remove(&id).map(|l| l.child) } else { None }
            };
            let code = match child {
                Some(mut c) => c.wait().ok().and_then(|s| s.code()).unwrap_or(-1),
                None => -1,
            };
            platform::kill_group(pgid);
            if was_in_turn {
                let e = err_buf.lock().unwrap().trim().to_string();
                let error = if e.is_empty() { None } else { Some(e) };
                let _ = app.emit("agent://done", AgentDone { id, code, error, background: 0 });
            }
        });
        Ok(())
    }

    /// A message typed while the agent works. `Ok(true)`: it went into the running
    /// turn (the CLI takes it at its next step, or at once with `now`).
    /// `Ok(false)`: no turn is running, send it normally. `Err`: this tab has no
    /// live session (another provider, the sandbox), use the old take-over.
    pub fn steer(&self, id: &str, prompt: &str, uuid: &str, now: bool) -> Result<bool, String> {
        let map = self.live.lock().unwrap();
        let Some(l) = map.get(id) else { return Err("not-live".into()) };
        let now = {
            let mut st = l.state.lock().unwrap();
            if !st.in_turn {
                return Ok(false);
            }
            // Before the CLI has read the task, "now" would put this ahead of it.
            let task_unread = st.task_unread();
            st.pending.push(Queued::new(uuid, prompt));
            now && !task_unread
        };
        for line in steer_lines(uuid, prompt, now) {
            l.write(line)?;
        }
        Ok(true)
    }

    /// Send now: have the agent read its queued messages at once and carry on
    /// with its earlier work afterwards (see [`read_now`]).
    pub fn send_now(&self, id: &str) -> bool {
        let map = self.live.lock().unwrap();
        let Some(l) = map.get(id) else { return false };
        let lines = {
            let mut st = l.state.lock().unwrap();
            if !st.in_turn {
                return true;
            }
            // The task itself hasn't been read yet (the CLI is still starting):
            // no step runs to cut short, and a "now" message would be read
            // before the task. The queue is read at the first step anyway.
            if st.task_unread() {
                return true;
            }
            read_now(&mut st.pending)
        };
        lines.into_iter().all(|line| l.write(line).is_ok())
    }

    /// Send a control request to this tab's live session and wait for its
    /// `control_response`: `Ok` with the response body on success, `Err` with the
    /// CLI's error, or `not-live` when the tab has no live session. Blocks, so
    /// call it off the main thread.
    /// Change a live session's MCP servers to `names` (plus OctoShell's own)
    /// without restarting it. Ok(None) when the tab has no live session or
    /// doesn't pick its own servers: its next turn starts with the new set.
    pub fn set_mcp(&self, id: &str, names: &[String]) -> Result<Option<serde_json::Value>, String> {
        let next = {
            let map = self.live.lock().unwrap();
            match map.get(id).and_then(|l| l.mcp.clone()) {
                Some(m) => McpManaged { servers: m.with(names), ..m },
                None => return Ok(None),
            }
        };
        let mut got = self.control_call(
            id,
            serde_json::json!({ "subtype": "mcp_set_servers", "servers": next.servers }),
            Duration::from_secs(60),
        )?;
        // A name that isn't configured for this folder can't start: say so,
        // rather than let the caller read silence as success.
        for n in names.iter().filter(|n| !next.servers.contains_key(n.as_str())) {
            if let Some(errors) = got.get_mut("errors").and_then(|e| e.as_object_mut()) {
                errors.insert(n.clone(), serde_json::json!("not configured for this project"));
            } else if let Some(obj) = got.as_object_mut() {
                obj.insert("errors".into(), serde_json::json!({ n.clone(): "not configured for this project" }));
            }
        }
        if let Some(l) = self.live.lock().unwrap().get_mut(id) {
            l.mcp = Some(next);
        }
        Ok(Some(got))
    }

    pub(crate) fn control_call(&self, id: &str, request: serde_json::Value, timeout: Duration) -> Result<serde_json::Value, String> {
        let msg = control(request);
        let rid = msg["request_id"].as_str().unwrap_or_default().to_string();
        let (tx, rx) = mpsc::channel();
        let state = {
            let map = self.live.lock().unwrap();
            let Some(l) = map.get(id) else { return Err("not-live".into()) };
            {
                let mut st = l.state.lock().unwrap();
                st.replies.insert(rid.clone(), tx);
                st.unanswered.insert(rid.clone());
            }
            if let Err(e) = l.write(msg) {
                let mut st = l.state.lock().unwrap();
                st.replies.remove(&rid);
                st.unanswered.remove(&rid);
                return Err(e);
            }
            l.state.clone()
        };
        // The reader drops the sender when the process ends, which ends the wait
        // early. On a timeout the id stays in `unanswered`, so a late answer is
        // still held back.
        let got = rx.recv_timeout(timeout);
        state.lock().unwrap().replies.remove(&rid);
        let response = got.map_err(|_| "the agent didn't answer".to_string())?;
        match response["subtype"].as_str() {
            Some("success") => Ok(response["response"].clone()),
            _ => Err(response["error"].as_str().unwrap_or("the request failed").to_string()),
        }
    }

    /// End the running turn but keep the session. `drop_queued` (Stop) also
    /// withdraws messages the agent hasn't read yet; without it (Send now) they
    /// start the next turn straight away.
    fn interrupt(&self, id: &str, drop_queued: bool) -> bool {
        let (gen, stdin, state) = {
            let map = self.live.lock().unwrap();
            let Some(l) = map.get(id) else { return false };
            (l.gen, l.stdin.clone(), l.state.clone())
        };
        let write = |v: serde_json::Value| {
            let mut line = v.to_string();
            line.push('\n');
            let mut w = stdin.lock().unwrap();
            let _ = w.write_all(line.as_bytes()).and_then(|_| w.flush());
        };
        {
            let mut st = state.lock().unwrap();
            if !st.in_turn {
                return true;
            }
            if drop_queued {
                for q in st.pending.drain(..) {
                    write(control(serde_json::json!({ "subtype": "cancel_async_message", "message_uuid": q.uuid })));
                }
            }
        }
        write(control(serde_json::json!({ "subtype": "interrupt" })));
        if drop_queued {
            // A CLI that doesn't stop (a hung tool, say) is killed after a grace
            // period; the reader then reports the turn as ended.
            let lives = self.live.clone();
            let id = id.to_string();
            thread::spawn(move || {
                thread::sleep(INTERRUPT_GRACE);
                let mut map = lives.lock().unwrap();
                let stuck = map.get(&id).is_some_and(|l| l.gen == gen && l.state.lock().unwrap().in_turn);
                if stuck {
                    if let Some(l) = map.remove(&id) {
                        platform::kill_tree(l.child.id());
                        let mut c = l.child;
                        let _ = c.kill();
                        thread::spawn(move || {
                            let _ = c.wait();
                        });
                    }
                }
            });
        }
        true
    }

    /// Shut this tab's live session down (tab closed, provider switched).
    pub fn close(&self, id: &str) {
        if let Some(l) = self.live.lock().unwrap().remove(id) {
            kill_live(l);
        }
    }

    /// Shut idle sessions down to give their RAM back (see `LIVE_IDLE`). The
    /// thread sleeps until the earliest session could be idle long enough, and
    /// without a timeout while there is none, so an idle app wakes nothing.
    fn start_reaper(&self) {
        if self.reaper_started.swap(true, Ordering::SeqCst) {
            if let Some(t) = self.reaper.lock().unwrap().as_ref() {
                t.unpark();
            }
            return;
        }
        let lives = self.live.clone();
        let handle = thread::spawn(move || loop {
            let next = {
                let mut map = lives.lock().unwrap();
                let mut next: Option<Duration> = None;
                let mut idle = Vec::new();
                for (k, l) in map.iter() {
                    let st = l.state.lock().unwrap();
                    if st.in_turn || st.background_tasks > 0 {
                        // Its turn or task ending stamps `last_event`; look again then.
                        next = Some(next.map_or(LIVE_IDLE, |n| n.min(LIVE_IDLE)));
                        continue;
                    }
                    match idle_left(st.last_event.map(|t| t.elapsed())) {
                        None => idle.push(k.clone()),
                        Some(left) => next = Some(next.map_or(left, |n| n.min(left))),
                    }
                }
                for id in idle {
                    if let Some(l) = map.remove(&id) {
                        kill_live(l);
                    }
                }
                next
            };
            match next {
                Some(d) => thread::park_timeout(d),
                None => thread::park(),
            }
        });
        *self.reaper.lock().unwrap() = Some(handle.thread().clone());
    }

    pub fn cancel(&self, id: &str) -> Result<(), String> {
        self.interrupt(id, true);
        if let Some(mut child) = self.runs.lock().unwrap().remove(id) {
            // `child.kill()` only terminates the agent CLI itself, not its
            // descendants (the Node MCP sidecar, any Bash the agent spawned).
            // Those would linger until app exit (the Job Object finally reaps
            // them). Kill the whole tree now so repeated cancels don't pile up.
            kill_tree(&child);
            let _ = child.kill();
        }
        Ok(())
    }
}

/// Kill a live session that is being replaced or shut down. Its reader thread
/// sees the pipe close and, with `in_turn` cleared, reports nothing.
fn kill_live(l: Live) {
    l.state.lock().unwrap().in_turn = false;
    platform::kill_tree(l.child.id());
    let mut c = l.child;
    let _ = c.kill();
    thread::spawn(move || {
        let _ = c.wait();
    });
}

/// Terminate a child process AND its descendants (`taskkill /T` on Windows, a
/// process-group signal elsewhere — see `platform::kill_tree`).
fn kill_tree(child: &Child) {
    platform::kill_tree(child.id());
}

#[tauri::command]
pub fn agent_send(
    app: AppHandle,
    manager: State<'_, AgentManager>,
    bridge: State<'_, ApprovalBridge>,
    id: String,
    prompt: String,
    cwd: String,
    resume: Option<String>,
    model: Option<String>,
    provider: Option<String>,
    approval: Option<bool>,
    config_dir: Option<String>,
    effort: Option<String>,
    skills_off: Option<Vec<String>>,
    guard_protected_folders: Option<bool>,
    context_settings: Option<String>,
    strict_mcp: Option<bool>,
    add_dirs: Option<Vec<String>>,
    uuid: Option<String>,
    mcp_only: Option<Vec<String>>,
) -> Result<(), String> {
    manager.send(
        app, id, prompt, cwd, resume, model, provider,
        approval.unwrap_or(false), bridge.port(), bridge.script_path(), bridge.token(), config_dir,
        effort, skills_off.unwrap_or_default(),
        // Default ON: a new client that does not send the flag still gets the
        // protection, which is the safe way round for a permission guard.
        guard_protected_folders.unwrap_or(true),
        context_settings,
        strict_mcp.unwrap_or(false),
        add_dirs.unwrap_or_default(),
        bridge.services_script_path(),
        uuid,
        mcp_only,
    )
}

/// Change a tab's MCP servers now (see `AgentManager::set_mcp`). Answers what
/// the CLI added, removed and couldn't start, or null when the change waits for
/// the tab's next turn.
#[tauri::command]
pub async fn agent_mcp_set(manager: State<'_, AgentManager>, id: String, names: Vec<String>) -> Result<Option<serde_json::Value>, String> {
    let m = manager.inner().clone();
    tauri::async_runtime::spawn_blocking(move || m.set_mcp(&id, &names))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn agent_steer(
    manager: State<'_, AgentManager>,
    id: String,
    prompt: String,
    uuid: String,
    now: Option<bool>,
) -> Result<bool, String> {
    manager.steer(&id, &prompt, &uuid, now.unwrap_or(false))
}

/// Send now: end the current step so the queued message is read at once.
#[tauri::command]
pub fn agent_send_now(manager: State<'_, AgentManager>, id: String) -> bool {
    manager.send_now(&id)
}

#[tauri::command]
pub fn agent_close(manager: State<'_, AgentManager>, id: String) {
    manager.close(&id);
}

#[tauri::command]
pub fn agent_cancel(manager: State<'_, AgentManager>, id: String) -> Result<(), String> {
    manager.cancel(&id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_idle_session_lives_out_its_hour_then_is_due() {
        assert_eq!(idle_left(None), None, "never used: due now");
        assert_eq!(idle_left(Some(Duration::from_secs(60))), Some(LIVE_IDLE - Duration::from_secs(60)));
        assert_eq!(idle_left(Some(LIVE_IDLE)), None);
        assert_eq!(idle_left(Some(LIVE_IDLE * 2)), None);
    }

    #[test]
    fn read_now_writes_each_message_again_under_a_new_uuid_then_interrupts() {
        let mut q = vec![Queued::new("a", "first"), Queued::new("b", "second")];
        let lines = read_now(&mut q);
        assert_eq!(lines.len(), 5);
        assert_eq!(lines[0]["request"]["subtype"], "cancel_async_message");
        assert_eq!(lines[0]["request"]["message_uuid"], "a");
        assert_eq!(lines[1]["request"]["message_uuid"], "b");
        // The interrupt goes before the messages, so it can't stop their turn.
        assert_eq!(lines[2]["request"]["subtype"], "interrupt");
        // The CLI drops a second message under a uuid it has seen: a new one.
        assert_ne!(q[0].uuid, "a");
        assert_eq!(lines[3]["uuid"], q[0].uuid.as_str());
        assert_eq!(lines[3]["priority"], "now");
        // The first carries the note that keeps the earlier work going.
        assert!(lines[3]["message"]["content"][0]["text"].as_str().unwrap().starts_with("[Sent to be read now."));
        assert_eq!(lines[4]["message"]["content"][0]["text"], "second");
        // The window still knows them by their first uuid, in order.
        assert_eq!((q[0].shown.as_str(), q[1].shown.as_str()), ("a", "b"));
    }

    /// The CLI takes `--settings` once, so the skill overrides and the approval
    /// allow-list have to survive being folded into the same object. A shallow
    /// insert used to drop whichever `permissions` block arrived first, which lost
    /// the allow-list silently — the turn ran, just without asking anything.
    /// A control answer that lands after its caller timed out still carries the
    /// servers' config, so it must be held back like one that came on time.
    #[test]
    fn a_late_control_answer_is_still_held_back() {
        let mut st = LiveState::default();
        let (tx, rx) = mpsc::channel();
        st.replies.insert("octo-7".into(), tx);
        st.unanswered.insert("octo-7".into());
        st.unanswered.insert("octo-8".into()); // its caller timed out: no waiter left
        let on_time = serde_json::json!({ "type": "control_response", "response": { "request_id": "octo-7", "subtype": "success" } });
        let late = serde_json::json!({ "type": "control_response", "response": { "request_id": "octo-8", "subtype": "success" } });
        let theirs = serde_json::json!({ "type": "control_response", "response": { "request_id": "octo-9", "subtype": "success" } });
        let (waiter, _) = st.take_reply(&on_time).expect("ours");
        waiter.unwrap().send(serde_json::json!(1)).unwrap();
        assert_eq!(rx.recv().unwrap(), 1);
        let (waiter, _) = st.take_reply(&late).expect("a late answer is still ours");
        assert!(waiter.is_none());
        assert!(st.take_reply(&theirs).is_none(), "an answer we never asked for is passed on");
        assert!(st.unanswered.is_empty());
    }

    #[test]
    fn add_dir_args_expands_home_and_skips_blank_and_missing_folders() {
        let home = std::env::temp_dir().join(format!("octo-add-dir-{}", std::process::id()));
        let umbrella = home.join("umbrella");
        let other = home.join("other");
        std::fs::create_dir_all(&umbrella).unwrap();
        std::fs::create_dir_all(&other).unwrap();
        let dirs = vec![
            "  ~/umbrella  ".to_string(),
            "".to_string(),
            "   ".to_string(),
            home.join("not-there").to_string_lossy().into_owned(),
            other.to_string_lossy().into_owned(),
        ];
        let args = add_dir_args(&dirs, Some(&home), &home);
        assert_eq!(
            args,
            vec![
                "--add-dir".to_string(),
                umbrella.to_string_lossy().into_owned(),
                "--add-dir".to_string(),
                other.to_string_lossy().into_owned(),
            ]
        );
        // Without a home folder a `~` path can't be resolved, so it's skipped.
        assert!(add_dir_args(&["~/umbrella".to_string()], None, &home).is_empty());
        // A relative entry is the tab's folder's business, not OctoShell's own
        // working folder (`/` from the Dock): `..` from a repo is the folder above it.
        let repo = umbrella.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        assert_eq!(
            add_dir_args(&["..".to_string(), "../../other".to_string()], Some(&home), &repo),
            vec![
                "--add-dir".to_string(),
                umbrella.to_string_lossy().into_owned(),
                "--add-dir".to_string(),
                other.to_string_lossy().into_owned(),
            ]
        );
        // `~\` is how a Windows user writes a home path.
        assert_eq!(add_dir_args(&["~\\umbrella".to_string()], Some(&home), &repo).len(), 2);
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn merge_settings_keeps_both_permissions_blocks() {
        let mut settings = serde_json::Map::new();
        settings.insert("skillOverrides".into(), serde_json::json!({ "foo": "off" }));
        merge_settings(&mut settings, r#"{"permissions":{"deny":["Read(~/Music/**)"]}}"#);
        merge_settings(&mut settings, crate::approval::ASK_TOOLS);

        let perms = settings["permissions"].as_object().expect("permissions object");
        assert!(perms.contains_key("deny"), "deny list was dropped: {perms:?}");
        assert!(perms.contains_key("ask"), "ask list was dropped: {perms:?}");
        assert_eq!(settings["skillOverrides"]["foo"], "off");
    }

    /// A constant that fails to parse must not take the rest of the settings with
    /// it: losing one allow-list entry beats losing the whole turn.
    #[test]
    fn merge_settings_ignores_malformed_json() {
        let mut settings = serde_json::Map::new();
        settings.insert("keep".into(), serde_json::json!(1));
        merge_settings(&mut settings, "{not json");
        assert_eq!(settings["keep"], 1);
    }

    /// The deny rules name the folders macOS actually guards, and must NOT name
    /// the ones people keep projects in.
    #[cfg(target_os = "macos")]
    #[test]
    fn tcc_deny_rules_are_valid_and_spare_project_folders() {
        let v: serde_json::Value =
            serde_json::from_str(platform::TCC_DENY_RULES).expect("TCC_DENY_RULES is valid JSON");
        let deny = v["permissions"]["deny"].as_array().expect("deny array");
        assert!(deny.iter().any(|r| r.as_str().unwrap().contains("Library/Containers")));
        for folder in ["Desktop", "Documents", "Downloads"] {
            assert!(
                !deny.iter().any(|r| r.as_str().unwrap().contains(folder)),
                "{folder} must stay readable — projects live there"
            );
        }
    }
}
