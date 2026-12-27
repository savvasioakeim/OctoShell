//! Agent Client Protocol (ACP) provider — the provider-agnostic path.
//!
//! OctoShell acts as an ACP **client** driving any ACP-speaking agent (Claude via
//! `@agentclientprotocol/claude-agent-acp`, Gemini natively, …) over a spawned
//! subprocess, speaking JSON-RPC. Unlike the bespoke `claude`/`gemini` stream-json
//! integrations in `agent.rs`, one implementation here covers every ACP agent:
//! streaming, sessions, plans and permission requests all ride the protocol.
//!
//! Events reuse the SAME channel as `agent.rs` so the existing frontend listeners
//! consume ACP with zero new wiring — the ShellController dispatches by provider:
//!   * `agent://event` — `{ id, data }` where `data` is one serialized ACP
//!     `SessionUpdate` (JSON, tagged by `sessionUpdate`); `providers.ts::parseAcp`
//!     maps it to feed blocks.
//!   * `agent://done`  — `{ id, code, error }` when the session task ends.
//!
//! Lifecycle: the first `acp_send` for a session spawns a long-lived task that
//! initializes the agent, opens a session, then loops reading prompts off an
//! mpsc channel — so later `acp_send`s for the same id continue the SAME
//! conversation (not a fresh one-shot). `acp_interrupt` ends the turn and `acp_steer` puts a
//! message into it; both keep the conversation. `acp_cancel` drops the sender, ending the
//! loop and closing the connection.
//!
//! STATUS: streaming + multi-prompt session, permission bridging, and client
//! terminal execution are all wired:
//!   * permission requests route through `approval.rs` (same UI flow as native
//!     claude) — the user approves/denies each tool the agent wants to run.
//!   * the client advertises the `terminal` capability and executes the agent's
//!     `terminal/*` commands: on the host by default, or inside the worktree's
//!     Docker container via `SandboxManager` when the global sandbox setting
//!     (`SandboxConfig`) is on — transparent sandboxing of the agent's commands.
//!   * the agent's `plan` updates feed the trace progress bar (see
//!     `providers.ts::parseAcp`).

use std::collections::HashMap;
use std::str::FromStr;
use std::sync::{Arc, Mutex};

use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use agent_client_protocol::schema::ProtocolVersion;
use agent_client_protocol::schema::v1::{
    CancelNotification, ContentBlock, CreateTerminalRequest, CreateTerminalResponse, EnvVariable, InitializeRequest,
    McpServer, McpServerStdio, SessionConfigValueId, SetSessionConfigOptionRequest,
    KillTerminalRequest, KillTerminalResponse, NewSessionRequest, PermissionOptionKind,
    PromptRequest, ReleaseTerminalRequest, ReleaseTerminalResponse, RequestPermissionOutcome,
    RequestPermissionRequest, RequestPermissionResponse, SelectedPermissionOutcome,
    SessionNotification, TerminalExitStatus, TerminalId, TerminalOutputRequest,
    TerminalOutputResponse, TextContent, WaitForTerminalExitRequest, WaitForTerminalExitResponse,
};
use agent_client_protocol::schema::v1::{SessionConfigKind, SessionConfigOption};
use agent_client_protocol::{AcpAgent, Agent, ConnectionTo, JsonRpcNotification, UntypedMessage};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::io::AsyncReadExt;
use tokio::sync::{mpsc, oneshot, watch, Notify};

use crate::approval::ApprovalBridge;
use crate::docker::{SandboxConfig, SandboxManager, SandboxOptions};
use crate::platform;

/// Base image for sandboxed ACP terminal commands. `node:20` carries a POSIX
/// shell plus node/npm — the common case; swap per-project later if needed.
const SANDBOX_IMAGE: &str = "node:20";

/// Docker named volume that holds the sandboxed adapter's `$HOME` — the one-time
/// Claude login (`.claude`/`.claude.json`) plus the npm/npx cache. Shared across
/// EVERY sandboxed session/worktree, so the user logs in once, not per worktree.
const SANDBOX_HOME_VOLUME: &str = "octoshell-claude-home";

/// The shared `docker run` prefix for running an agent wholesale inside a
/// container: non-root, resource-capped, labelled for orphan cleanup, with the
/// shared login/$HOME volume and the worktree bind-mounted at `/app`. Used by
/// the ACP whole-adapter sandbox here AND by agent.rs for the native claude
/// provider — keep the hardening in ONE place.
pub fn docker_run_prefix(worktree: &str) -> Vec<String> {
    // Docker Desktop accepts forward-slash Windows paths; normalise so the drive
    // colon is unambiguous in the `src:dst` mount spec.
    let wt = worktree.replace('\\', "/");
    let mut a: Vec<String> = [
        "run", "-i", "--rm",
        // Non-root: claude-code refuses --dangerously-skip-permissions as root,
        // and it's safer hardening regardless.
        "--user", "node", "-e", "HOME=/home/node",
        // Host-isolation guardrails (mirror docker.rs).
        "--memory=2g", "--pids-limit=512", "--cap-drop=ALL",
        "--security-opt", "no-new-privileges",
        // Label so a crash/hot-reload orphan can be swept by cleanup_orphans.
        "--label", &format!("{}=1", crate::docker::sandbox_label()),
        // Shared $HOME volume: one-time login + npm cache, reused across worktrees.
        "-v", &format!("{SANDBOX_HOME_VOLUME}:/home/node"),
        // The worktree — the only host path the agent can touch.
        "-v", &format!("{wt}:/app"),
        "-w", "/app",
    ]
    .into_iter()
    .map(String::from)
    .collect();

    // Forward an API key only if we actually have one (empty would look invalid
    // to claude-code); `-e NAME` without `=value` passes our env value through
    // without exposing it in the argv/process list.
    if std::env::var("ANTHROPIC_API_KEY").map(|v| !v.is_empty()).unwrap_or(false) {
        a.push("-e".into());
        a.push("ANTHROPIC_API_KEY".into());
    }
    a
}

/// True if `s` is a leading `NAME=value` env assignment (valid identifier before
/// the `=`), matching how ACP parses env-var prefixes.
fn is_env_assign(s: &str) -> bool {
    match s.split_once('=') {
        Some((name, _)) if !name.is_empty() => {
            let mut chars = name.chars();
            let first = chars.next().unwrap();
            (first.is_ascii_alphabetic() || first == '_')
                && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
        }
        _ => false,
    }
}

/// Build the `docker run` argv that launches an ACP adapter inside a container,
/// wrapping the WHOLE agent so every command it runs is contained. Returns an
/// argv (not a string) so worktree paths with spaces can't break the split.
///
/// `inner` is the adapter's Linux command, optionally with leading `NAME=value`
/// env prefixes (e.g. `ANTHROPIC_MODEL=sonnet npx -y …`); those become container
/// `-e` vars. Auth: the shared home volume carries the one-time Claude login, and
/// if OctoShell itself has `ANTHROPIC_API_KEY` set we forward it (API-key mode —
/// Claude Code prefers it when present). The worktree is bind-mounted at `/app`.
fn docker_launch_args(image: &str, inner: &str, worktree: &str) -> Vec<String> {
    // `AcpAgent::from_args` wants the full argv including the program itself.
    let mut a = vec!["docker".to_string()];
    a.extend(docker_run_prefix(worktree));

    // Split leading env assignments out of `inner` into container `-e` vars; the
    // remainder is the command run via `sh -c`.
    let tokens: Vec<&str> = inner.split_whitespace().collect();
    let split = tokens.iter().position(|t| !is_env_assign(t)).unwrap_or(tokens.len());
    for e in &tokens[..split] {
        a.push("-e".into());
        a.push((*e).to_string());
    }
    a.push(image.to_string());
    a.push("sh".into());
    a.push("-c".into());
    a.push(tokens[split..].join(" "));
    a
}

// ───────────────────────────── client terminals ─────────────────────────────
// ACP lets the CLIENT execute the agent's shell commands (terminal/create →
// output/wait/kill/release). By default we run them on the host and buffer their
// output. When the global sandbox setting (SandboxConfig) is ON, terminal/create
// instead routes the command through the docker SandboxManager — the #3↔#10
// synergy — for transparent sandboxing of the agent's own commands.

static TERM_COUNTER: AtomicU64 = AtomicU64::new(1);

/// One running (or finished) client-side terminal.
#[derive(Clone)]
struct Terminal {
    output: Arc<Mutex<String>>,
    truncated: Arc<Mutex<bool>>,
    /// Exit code once the process ends (None while running).
    exit: Arc<Mutex<Option<Option<i32>>>>,
    /// Notified when the process exits (so wait_for_exit can await it).
    done: Arc<Notify>,
    pid: Option<u32>,
    /// Creation order, used to evict the oldest released terminals.
    seq: u64,
    /// Released by the agent: kept only so its output can still be displayed.
    released: Arc<AtomicBool>,
}

type Terminals = Arc<Mutex<HashMap<String, Terminal>>>;

/// Splice client-terminal output into a session update before it reaches the UI.
///
/// When the agent runs a command through `terminal/*`, the tool_call update it
/// sends back carries only `{"type":"terminal","terminalId":…}` — a *reference*.
/// WE own that terminal's output, so the frontend had nothing to render: every
/// terminal tool showed up as an empty block, and a failing command was an empty
/// RED block with no way to see what went wrong. Resolve the reference here, into
/// `output` (and `exitCode`) alongside the id. Recursive: the reference can sit
/// anywhere in the update's content array.
fn inject_terminal_output(v: &mut serde_json::Value, terminals: &Terminals) {
    match v {
        serde_json::Value::Object(map) => {
            if let Some(tid) = map.get("terminalId").and_then(|t| t.as_str()).map(str::to_string) {
                let found = terminals.lock().unwrap().get(&tid).cloned();
                if let Some(t) = found {
                    let mut out = t.output.lock().unwrap().clone();
                    if *t.truncated.lock().unwrap() {
                        out.insert_str(0, "[earlier output truncated]\n");
                    }
                    map.insert("output".into(), serde_json::Value::String(out));
                    // `exit` is None while running; Some(None) means "ended, no code".
                    if let Some(code) = *t.exit.lock().unwrap() {
                        map.insert(
                            "exitCode".into(),
                            code.map(|c| serde_json::Value::from(c)).unwrap_or(serde_json::Value::Null),
                        );
                    }
                }
            }
            for (_, val) in map.iter_mut() {
                inject_terminal_output(val, terminals);
            }
        }
        serde_json::Value::Array(items) => {
            for val in items {
                inject_terminal_output(val, terminals);
            }
        }
        _ => {}
    }
}

/// The byte cap applied when the agent doesn't ask for one. Without it a chatty
/// command (a watch-mode build, a test suite printing progress) grows the buffer
/// for as long as it runs, and we hold that output for the rest of the session.
const DEFAULT_OUTPUT_BYTE_LIMIT: u64 = 1 << 20; // 1 MiB

/// How many released terminals keep their output. A terminal that was shown in a
/// tool call SHOULD keep displaying its output after release, so we can't drop it
/// on release; this bounds what that costs us.
const RETAINED_RELEASED_TERMINALS: usize = 32;

/// Append `text`, dropping from the FRONT to stay inside `limit`.
///
/// The spec is explicit about the direction: the client truncates from the
/// beginning of the output, and the cut must land on a character boundary. We used
/// to do the opposite and stop reading once the limit was reached, which kept the
/// startup banner and threw away the error the command actually exited with.
fn push_bounded(buf: &Arc<Mutex<String>>, truncated: &Arc<Mutex<bool>>, limit: u64, text: &str) {
    let mut b = buf.lock().unwrap();
    b.push_str(text);
    let lim = limit as usize;
    if b.len() <= lim {
        return;
    }
    // Drop whole characters until it fits: cutting mid-character would leave an
    // invalid string, which the response is required not to contain.
    let want = b.len() - lim;
    let at = b.char_indices().map(|(i, _)| i).find(|i| *i >= want).unwrap_or(b.len());
    b.drain(..at);
    *truncated.lock().unwrap() = true;
}

/// Decode as much of `pending` as forms valid UTF-8, leaving a trailing partial
/// character in the buffer for the next read.
///
/// `from_utf8_lossy` per read looks equivalent and is not: a character split
/// across two reads (any Greek letter, any emoji a test runner prints) came out as
/// a replacement character.
fn decode_utf8_prefix(pending: &mut Vec<u8>) -> String {
    match std::str::from_utf8(pending) {
        Ok(s) => {
            let out = s.to_string();
            pending.clear();
            out
        }
        Err(e) => {
            let good = e.valid_up_to();
            let mut out = String::from_utf8_lossy(&pending[..good]).to_string();
            match e.error_len() {
                // Genuinely invalid bytes: emit one replacement and step past them.
                Some(bad) => {
                    out.push(char::REPLACEMENT_CHARACTER);
                    pending.drain(..good + bad);
                }
                // Truncated character: keep the tail for the next read.
                None => {
                    pending.drain(..good);
                }
            }
            out
        }
    }
}

/// Drain a child stream into the shared output buffer, honouring the byte limit.
fn spawn_reader<R>(stream: Option<R>, buf: Arc<Mutex<String>>, truncated: Arc<Mutex<bool>>, limit: u64)
where
    R: AsyncReadExt + Unpin + Send + 'static,
{
    let Some(mut r) = stream else { return };
    tokio::spawn(async move {
        let mut chunk = [0u8; 4096];
        let mut pending: Vec<u8> = Vec::new();
        loop {
            match r.read(&mut chunk).await {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    pending.extend_from_slice(&chunk[..n]);
                    let text = decode_utf8_prefix(&mut pending);
                    if !text.is_empty() {
                        push_bounded(&buf, &truncated, limit, &text);
                    }
                }
            }
        }
    });
}

/// Spawn a terminal for the agent, register it, and return its id. Output streams
/// into the buffer; a waiter task records the exit code and notifies waiters —
/// ALWAYS (even on spawn failure) so `wait_for_exit` can never hang.
fn create_terminal(req: &CreateTerminalRequest, terminals: &Terminals) -> String {
    let seq = TERM_COUNTER.fetch_add(1, Ordering::Relaxed);
    let id = format!("term-{seq}");
    let output = Arc::new(Mutex::new(String::new()));
    let truncated = Arc::new(Mutex::new(false));
    let exit: Arc<Mutex<Option<Option<i32>>>> = Arc::new(Mutex::new(None));
    let done = Arc::new(Notify::new());
    let limit = req.output_byte_limit.unwrap_or(DEFAULT_OUTPUT_BYTE_LIMIT);

    let mut cmd = tokio::process::Command::new(&req.command);
    cmd.args(&req.args);
    for e in &req.env {
        cmd.env(&e.name, &e.value);
    }
    if let Some(cwd) = &req.cwd {
        cmd.current_dir(cwd);
    }
    cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW (tokio Command inherent)
    // Its own process group, so `kill` ends whatever the command spawned too.
    platform::own_process_group_tokio(&mut cmd);

    let pid = match cmd.spawn() {
        Ok(mut child) => {
            let pid = child.id();
            // Into the kill-on-close job like every other spawn: a tool the ACP
            // agent starts here is otherwise the one process tree that outlives
            // OctoShell (Windows doesn't kill children with their parent).
            if let Some(p) = pid {
                crate::jobctl::add(p);
            }
            spawn_reader(child.stdout.take(), output.clone(), truncated.clone(), limit);
            spawn_reader(child.stderr.take(), output.clone(), truncated.clone(), limit);
            let exit_w = exit.clone();
            let done_w = done.clone();
            tokio::spawn(async move {
                let code = child.wait().await.ok().and_then(|s| s.code());
                *exit_w.lock().unwrap() = Some(code);
                done_w.notify_waiters();
            });
            pid
        }
        Err(e) => {
            output.lock().unwrap().push_str(&format!("failed to start terminal: {e}"));
            *exit.lock().unwrap() = Some(Some(-1));
            done.notify_waiters();
            None
        }
    };

    terminals
        .lock()
        .unwrap()
        .insert(
            id.clone(),
            Terminal { output, truncated, exit, done, pid, seq, released: Arc::new(AtomicBool::new(false)) },
        );
    id
}

/// Like [`create_terminal`], but runs the command inside the worktree's Docker
/// sandbox container (via [`SandboxManager::exec_capture`]) instead of on the
/// host — used when the global sandbox setting is on. Returns immediately with
/// the terminal id; a spawned task streams the container's combined output into
/// the buffer and records the exit code, ALWAYS notifying `done` so
/// `wait_for_exit` can't hang. Docker execs have no host pid, so `kill` is a
/// no-op for these (the container is torn down when the session/tab closes).
fn create_terminal_sandboxed(
    req: &CreateTerminalRequest,
    terminals: &Terminals,
    mgr: &SandboxManager,
    session_worktree: &str,
) -> String {
    let seq = TERM_COUNTER.fetch_add(1, Ordering::Relaxed);
    let id = format!("term-{seq}");
    let output = Arc::new(Mutex::new(String::new()));
    let truncated = Arc::new(Mutex::new(false));
    let exit: Arc<Mutex<Option<Option<i32>>>> = Arc::new(Mutex::new(None));
    let done = Arc::new(Notify::new());
    let limit = req.output_byte_limit.unwrap_or(DEFAULT_OUTPUT_BYTE_LIMIT);

    // The agent sends command + args separately; the sandbox runs a single shell
    // line (`sh -c`), so join them. Prefer the request's cwd, else the session's.
    let mut parts = vec![req.command.clone()];
    parts.extend(req.args.iter().cloned());
    let cmdline = parts.join(" ");
    let worktree = req
        .cwd
        .as_ref()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|| session_worktree.to_string());

    terminals.lock().unwrap().insert(
        id.clone(),
        Terminal {
            output: output.clone(),
            truncated: truncated.clone(),
            exit: exit.clone(),
            done: done.clone(),
            pid: None,
            seq,
            released: Arc::new(AtomicBool::new(false)),
        },
    );

    let mgr = mgr.clone();
    let out_cb = output.clone();
    let trunc_cb = truncated.clone();
    tokio::spawn(async move {
        let on_chunk = move |chunk: &str, _stderr: bool| {
            push_bounded(&out_cb, &trunc_cb, limit, chunk);
        };
        let code = mgr
            .exec_capture(worktree, cmdline, SANDBOX_IMAGE.to_string(), SandboxOptions::default(), on_chunk)
            .await;
        let final_code = match code {
            Ok(c) => Some(c as i32),
            Err(e) => {
                output.lock().unwrap().push_str(&format!("\nsandbox error: {e}"));
                Some(-1)
            }
        };
        *exit.lock().unwrap() = Some(final_code);
        done.notify_waiters();
    });
    id
}

/// Build the ACP exit status from a captured code (None = killed/unknown).
fn exit_status(code: Option<i32>) -> TerminalExitStatus {
    let st = TerminalExitStatus::new();
    match code {
        Some(c) if c >= 0 => st.exit_code(c as u32),
        _ => st,
    }
}

/// Kill a terminal's process tree (best-effort).
fn kill_pid(pid: Option<u32>) {
    if let Some(pid) = pid {
        platform::kill_tree(pid);
    }
}

#[derive(Clone, Serialize)]
struct AcpEvent {
    id: String,
    data: String, // one serialized ACP SessionUpdate (JSON)
}

#[derive(Clone, Serialize)]
struct AcpDone {
    id: String,
    code: i32,
    error: Option<String>,
}

/// codex-acp's own request for a message in the middle of a turn. An agent that has it
/// says so in `initialize`, under `_meta.steering`.
const STEERING_METHOD: &str = "_session/steering";

/// How long a turn has to end after `session/cancel`. One that does not listen is ended
/// with its session, which loses the conversation.
const INTERRUPT_GRACE: std::time::Duration = std::time::Duration::from_secs(8);

/// What is asked of the turn in flight.
enum TurnAsk {
    /// A message for it. Answers whether the turn has it.
    Steer(String, oneshot::Sender<Result<bool, String>>),
    Interrupt,
}

/// One live ACP session: its prompt channel plus whether its adapter was
/// launched inside the Docker sandbox (so a toggle flip can respawn it).
struct AcpSession {
    tx: mpsc::UnboundedSender<Prompt>,
    /// A prompt was sent whose end the UI has not heard of.
    owed: Arc<AtomicBool>,
    asks: mpsc::UnboundedSender<TurnAsk>,
    sandboxed: bool,
    /// Cancel switch for the turn IN FLIGHT. Dropping `tx` only unblocks the
    /// prompt loop between turns — while a prompt is being awaited the loop is
    /// parked on the agent's response, not on `rx`, so `cancel` couldn't interrupt
    /// it. A `watch<bool>` flipped to true aborts the in-flight prompt immediately
    /// (it retains its value, so there's no notify race).
    cancel: watch::Sender<bool>,
    /// When true, tool-permission requests are auto-approved (⚡ Auto) instead of
    /// prompting the user (🛡 Approve). Shared with the session's permission handler
    /// and updated on each `acp_send`, so the toggle applies mid-session.
    auto_approve: Arc<AtomicBool>,
}

/// Thread-safe registry of live ACP sessions, keyed by the caller-chosen session
/// id.
#[derive(Default, Clone)]
pub struct AcpManager {
    sessions: Arc<Mutex<HashMap<String, AcpSession>>>,
    /// In-flight one-shot orchestrator turns, keyed by request id, each holding a
    /// cancel trigger so the Stop button can abort them (see `acp_oneshot`).
    oneshots: Arc<Mutex<HashMap<String, oneshot::Sender<()>>>>,
}

impl AcpManager {
    /// Send `prompt` to session `id`. Spawns the session task on first use (with
    /// `command` as the agent's launch command line, e.g.
    /// `npx @agentclientprotocol/claude-agent-acp`); subsequent calls reuse the
    /// running task so the conversation continues — UNLESS the sandbox setting
    /// changed since it was spawned: the session is long-lived, so a host-spawned
    /// adapter would silently keep running on the host after the user turns the
    /// sandbox ON (and vice versa). On mismatch, drop the old session and respawn.
    #[allow(clippy::too_many_arguments)]
    pub fn send(
        &self,
        app: AppHandle,
        id: String,
        prompt: String,
        cwd: String,
        command: String,
        sandbox_image: Option<String>,
        sandbox_command: Option<String>,
        auto_approve: bool,
        session_config: Vec<(String, String)>,
    ) {
        let want_sandbox = app.state::<SandboxConfig>().enabled()
            && sandbox_image.is_some()
            && sandbox_command.is_some();
        // Existing session in the right mode → just queue the prompt (and refresh
        // the approval mode, so toggling ⚡Auto/🛡Approve takes effect next turn).
        {
            let mut sessions = self.sessions.lock().unwrap();
            if let Some(s) = sessions.get(&id) {
                if s.sandboxed == want_sandbox {
                    s.auto_approve.store(auto_approve, Ordering::Relaxed);
                    s.owed.store(true, Ordering::Relaxed);
                    let _ = s.tx.send(Prompt { text: prompt, config: session_config });
                    return;
                }
                // Mode changed: dropping the sender ends the old session's loop.
                sessions.remove(&id);
            }
        }

        let (tx, rx) = mpsc::unbounded_channel::<Prompt>();
        let (cancel_tx, cancel_rx) = watch::channel(false);
        let (asks_tx, asks_rx) = mpsc::unbounded_channel();
        let auto_approve_flag = Arc::new(AtomicBool::new(auto_approve));
        let owed = Arc::new(AtomicBool::new(true));
        // Seed the first prompt before anyone else can observe the session.
        let _ = tx.send(Prompt { text: prompt, config: session_config });
        self.sessions.lock().unwrap().insert(
            id.clone(),
            AcpSession {
                tx: tx.clone(),
                owed: owed.clone(),
                asks: asks_tx,
                sandboxed: want_sandbox,
                cancel: cancel_tx,
                auto_approve: auto_approve_flag.clone(),
            },
        );

        let sessions = self.sessions.clone();
        let my_tx = tx;
        tauri::async_runtime::spawn(async move {
            let err = run_session(app.clone(), id.clone(), cwd, command, sandbox_image, sandbox_command, rx, asks_rx, cancel_rx, auto_approve_flag, owed.clone())
                .await
                .err()
                .map(|e| e.to_string());
            // Only clean up OUR entry: a sandbox-toggle respawn may have already
            // replaced it with a fresh session — that one must not be torn down,
            // and OUR `done` must stay silent (the new session owns the in-flight
            // turn; an early done would flip the UI to idle mid-turn).
            let superseded = {
                let mut s = sessions.lock().unwrap();
                match s.get(&id) {
                    Some(e) if e.tx.same_channel(&my_tx) => {
                        s.remove(&id);
                        false
                    }
                    Some(_) => true,   // replaced by a respawn
                    None => false,     // cancelled / normal teardown
                }
            };
            // One ended between turns has nothing to report, and a `done` for it could be
            // taken for the end of a turn that another session is starting.
            if !superseded && (err.is_some() || owed.load(Ordering::Relaxed)) {
                let code = if err.is_some() { 1 } else { 0 };
                let _ = app.emit("agent://done", AcpDone { id, code, error: err });
            }
        });
    }

    /// End a session: dropping the sender makes the prompt loop see the channel
    /// close, return, and tear down the connection. Also aborts a one-shot
    /// orchestrator turn registered under the same id (firing its cancel trigger).
    pub fn cancel(&self, id: &str) {
        // Flip the cancel switch FIRST (aborts the in-flight prompt), then drop the
        // session. Removing it alone wouldn't interrupt a turn already awaiting the
        // agent's response — the loop isn't on `rx` then.
        if let Some(s) = self.sessions.lock().unwrap().remove(id) {
            let _ = s.cancel.send(true);
        }
        if let Some(tx) = self.oneshots.lock().unwrap().remove(id) {
            let _ = tx.send(());
        }
    }

    /// Ask something of the turn in flight. False when there is no session.
    fn ask(&self, id: &str, ask: TurnAsk) -> bool {
        self.sessions.lock().unwrap().get(id).is_some_and(|s| s.asks.send(ask).is_ok())
    }

    fn register_oneshot(&self, id: String, tx: oneshot::Sender<()>) {
        self.oneshots.lock().unwrap().insert(id, tx);
    }
    fn clear_oneshot(&self, id: &str) {
        self.oneshots.lock().unwrap().remove(id);
    }
}

type BoxError = Box<dyn std::error::Error + Send + Sync>;

/// Normalise a session cwd to an absolute path. The ACP adapters (claude, codex)
/// reject "." or any relative path with `cwd must be an absolute path`, and an
/// empty cwd reaches us whenever a project is dispatched to before its shell has
/// reported one (e.g. a just-created worktree). An empty one gets
/// `platform::neutral_dir` rather than failing the turn, and never the app's own
/// working directory, which is `/` for a Dock launch on macOS.
fn absolute_start_dir(cwd: &str) -> String {
    let raw = cwd.trim();
    let here = || {
        crate::platform::neutral_dir()
            .or_else(|| std::env::current_dir().ok())
            .map(|d| d.to_string_lossy().to_string())
            .unwrap_or_else(|| ".".to_string())
    };
    if raw.is_empty() || raw == "." {
        here()
    } else if std::path::Path::new(raw).is_absolute() {
        raw.to_string()
    } else {
        std::env::current_dir()
            .map(|d| d.join(raw).to_string_lossy().to_string())
            .unwrap_or_else(|_| raw.to_string())
    }
}

/// Drive one ACP session end to end: spawn the agent, initialize, open a session,
/// then loop feeding prompts from `rx` until the channel closes.
async fn run_session(
    app: AppHandle,
    id: String,
    cwd: String,
    command: String,
    sandbox_image: Option<String>,
    sandbox_command: Option<String>,
    mut rx: mpsc::UnboundedReceiver<Prompt>,
    mut asks: mpsc::UnboundedReceiver<TurnAsk>,
    mut cancel_rx: watch::Receiver<bool>,
    auto_approve: Arc<AtomicBool>,
    owed: Arc<AtomicBool>,
) -> Result<(), BoxError> {
    let start_dir = absolute_start_dir(&cwd);

    // Sandbox routing. When the global flag is on AND the provider supports it
    // (image+command supplied), run the WHOLE adapter inside Docker — every
    // command the agent runs is then contained, regardless of whether it uses the
    // client terminal capability. Otherwise launch the adapter on the host.
    let sandbox_cfg = app.state::<SandboxConfig>().inner().clone();
    let sandbox_mgr = app.state::<SandboxManager>().inner().clone();
    let sandboxed = sandbox_cfg.enabled() && sandbox_image.is_some() && sandbox_command.is_some();
    let agent = if sandboxed {
        let image = sandbox_image.as_ref().unwrap();
        let inner = sandbox_command.as_ref().unwrap();
        let args = docker_launch_args(image, inner, &start_dir);
        AcpAgent::from_args(args)?
    } else {
        AcpAgent::from_str(&command)?
    };
    // Inside the container the worktree is bind-mounted at /app; the host path
    // doesn't exist there, so the ACP session cwd must be the in-container path.
    let session_cwd = if sandboxed { "/app".to_string() } else { start_dir.clone() };

    // Clones for the per-connection handler closures (each closure moves its own).
    let app_notif = app.clone();
    let id_notif = id.clone();
    // Permission handler: route the agent's tool-approval requests through the
    // shared ApprovalBridge (same UI flow as the native claude path).
    let app_perm = app.clone();
    let id_perm = id.clone();
    let bridge = app.state::<ApprovalBridge>().inner().clone();
    // The dev-server tools, same sidecar and bridge as the native claude path.
    // Not in a sandbox: the sidecar is a host path the container cannot run.
    let services_mcp: Vec<McpServer> = match bridge.services_script_path().filter(|_| !sandboxed) {
        Some(script) => {
            let mut srv = McpServerStdio::new("octo_services", "node");
            srv.args = vec![script];
            srv.env = vec![
                EnvVariable::new("OCTO_PORT", bridge.port().to_string()),
                EnvVariable::new("OCTO_SESSION", id.clone()),
                EnvVariable::new("OCTO_TOKEN", bridge.token()),
            ];
            vec![McpServer::Stdio(srv)]
        }
        None => Vec::new(),
    };
    let auto_perm = auto_approve.clone();
    // Client-terminal registry, shared across the terminal/* handlers.
    let terminals: Terminals = Arc::new(Mutex::new(HashMap::new()));
    let term_create = terminals.clone();
    let term_out = terminals.clone();
    let term_wait = terminals.clone();
    let term_kill = terminals.clone();
    let term_rel = terminals.clone();
    let term_notif = terminals.clone();
    // The worktree used for sandboxed terminal commands (the session's cwd).
    let term_worktree = start_dir.clone();
    // Per-TURN completion signal. An ACP session is long-lived across turns, so
    // the prompt loop keeps running after each turn finishes — we must tell the UI
    // "this turn ended" ourselves, or the agent stays stuck in `running` forever
    // (and the review pass, which fires on turn-end, never runs). We emit
    // `agent://done` after every completed prompt; the session stays alive for the
    // next one. (Cancel/error/teardown still emit their own done in the spawn.)
    let app_turn = app.clone();
    let id_turn = id.clone();
    let app_quota = app.clone();
    let id_quota = id.clone();

    agent_client_protocol::Client
        .builder()
        .on_receive_notification(
            async move |n: SessionNotification, _cx| {
                // Forward every session update to the UI as serialized JSON; the
                // frontend maps `sessionUpdate` variants to feed blocks.
                if let Ok(mut v) = serde_json::to_value(&n.update) {
                    // Terminal tool calls reference output we hold; inline it so the
                    // feed can show the command's real output (and failures).
                    inject_terminal_output(&mut v, &term_notif);
                    if let Ok(data) = serde_json::to_string(&v) {
                        let _ = app_notif.emit("agent://event", AcpEvent { id: id_notif.clone(), data });
                    }
                }
                Ok(())
            },
            agent_client_protocol::on_receive_notification!(),
        )
        .on_receive_notification(
            async move |n: QuotaUpdate, _cx| {
                emit_update(&app_quota, &id_quota, serde_json::json!({ "sessionUpdate": "quota", "pools": n.pools }));
                Ok(())
            },
            agent_client_protocol::on_receive_notification!(),
        )
        .on_receive_request(
            async move |req: RequestPermissionRequest, responder, _conn| {
                // Ask the user (via the ApprovalBridge → approval://request UI),
                // then map their yes/no onto the agent's offered options.
                let input = serde_json::to_value(&req.tool_call).unwrap_or(serde_json::Value::Null);
                // Best-effort human label from the tool_call payload.
                let tool_name = input
                    .get("title")
                    .and_then(|v| v.as_str())
                    .or_else(|| input.get("fields").and_then(|f| f.get("title")).and_then(|v| v.as_str()))
                    .unwrap_or("tool")
                    .to_string();
                // ⚡ Auto mode: approve without prompting. 🛡 Approve mode: ask the
                // user via the ApprovalBridge (approval://request UI) as before.
                let allow = if auto_perm.load(Ordering::Relaxed) {
                    true
                } else {
                    bridge.request(&app_perm, id_perm.clone(), tool_name, input).await.0
                };
                let allow_opt = req
                    .options
                    .iter()
                    .find(|o| {
                        matches!(
                            o.kind,
                            PermissionOptionKind::AllowOnce | PermissionOptionKind::AllowAlways
                        )
                    })
                    .or_else(|| req.options.first())
                    .map(|o| o.option_id.clone());
                let reject_opt = req
                    .options
                    .iter()
                    .find(|o| {
                        matches!(
                            o.kind,
                            PermissionOptionKind::RejectOnce | PermissionOptionKind::RejectAlways
                        )
                    })
                    .map(|o| o.option_id.clone());
                let outcome = match if allow { allow_opt } else { reject_opt } {
                    Some(oid) => {
                        RequestPermissionOutcome::Selected(SelectedPermissionOutcome::new(oid))
                    }
                    None => RequestPermissionOutcome::Cancelled,
                };
                responder.respond(RequestPermissionResponse::new(outcome))
            },
            agent_client_protocol::on_receive_request!(),
        )
        // ── terminal/* : the agent asks us to run its shell commands ──
        .on_receive_request(
            async move |req: CreateTerminalRequest, responder, _conn| {
                // Route through Docker when the global sandbox flag is on, else
                // run on the host. Either way returns a terminal id immediately.
                let id = if sandbox_cfg.enabled() {
                    create_terminal_sandboxed(&req, &term_create, &sandbox_mgr, &term_worktree)
                } else {
                    create_terminal(&req, &term_create)
                };
                responder.respond(CreateTerminalResponse::new(TerminalId::new(id)))
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |req: TerminalOutputRequest, responder, _conn| {
                let key = req.terminal_id.0.to_string();
                let t = term_out.lock().unwrap().get(&key).cloned();
                let resp = match t {
                    Some(t) => {
                        let out = t.output.lock().unwrap().clone();
                        let trunc = *t.truncated.lock().unwrap();
                        let mut r = TerminalOutputResponse::new(out, trunc);
                        if let Some(code) = t.exit.lock().unwrap().clone() {
                            r = r.exit_status(exit_status(code));
                        }
                        r
                    }
                    None => TerminalOutputResponse::new(String::new(), false),
                };
                responder.respond(resp)
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |req: WaitForTerminalExitRequest, responder, _conn| {
                let key = req.terminal_id.0.to_string();
                let t = term_wait.lock().unwrap().get(&key).cloned();
                let status = match t {
                    Some(t) => loop {
                        // Register interest BEFORE checking, so a notify between
                        // the check and the await can't be missed.
                        let notified = t.done.notified();
                        if let Some(code) = t.exit.lock().unwrap().clone() {
                            break exit_status(code);
                        }
                        notified.await;
                    },
                    None => TerminalExitStatus::new(),
                };
                responder.respond(WaitForTerminalExitResponse::new(status))
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |req: KillTerminalRequest, responder, _conn| {
                let pid = term_kill.lock().unwrap().get(&req.terminal_id.0.to_string()).and_then(|t| t.pid);
                kill_pid(pid);
                responder.respond(KillTerminalResponse::new())
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |req: ReleaseTerminalRequest, responder, _conn| {
                // Don't drop the entry: a terminal that was embedded in a tool call
                // SHOULD keep displaying its output after release, and WE are the ones
                // holding that output (see inject_terminal_output). Mark it instead,
                // and evict the oldest released ones so a long session with many
                // commands doesn't keep every buffer alive.
                let key = req.terminal_id.0.to_string();
                let pid = {
                    let mut map = term_rel.lock().unwrap();
                    let pid = match map.get(&key) {
                        Some(t) => {
                            t.released.store(true, Ordering::Relaxed);
                            t.pid
                        }
                        None => None,
                    };
                    let mut released: Vec<(u64, String)> = map
                        .iter()
                        .filter(|(_, t)| t.released.load(Ordering::Relaxed))
                        .map(|(k, t)| (t.seq, k.clone()))
                        .collect();
                    if released.len() > RETAINED_RELEASED_TERMINALS {
                        released.sort_unstable();
                        let drop_n = released.len() - RETAINED_RELEASED_TERMINALS;
                        for (_, k) in released.into_iter().take(drop_n) {
                            map.remove(&k);
                        }
                    }
                    pid
                };
                kill_pid(pid);
                responder.respond(ReleaseTerminalResponse::new())
            },
            agent_client_protocol::on_receive_request!(),
        )
        .connect_with(agent, move |conn: ConnectionTo<Agent>| async move {
            // Advertise the terminal capability so the agent routes its shell
            // commands to us (create/output/wait/kill/release above).
            let mut init = InitializeRequest::new(ProtocolVersion::V1);
            init.client_capabilities.terminal = true;
            let init = conn.send_request(init).block_task().await?;
            let steers = init.meta.as_ref().and_then(|m| m.get("steering")?.get("supported")?.as_bool()) == Some(true);
            let mut new_session = NewSessionRequest::new(session_cwd);
            new_session.mcp_servers = services_mcp;
            let session = conn
                .send_request(new_session)
                .block_task()
                .await?;
            let session_id = session.session_id;
            let defaults = selected(session.config_options.as_deref().unwrap_or_default());
            let mut config: HashMap<String, String> = HashMap::new();

            // What is used of the plan. From then on Codex says so by itself.
            if init.agent_info.as_ref().is_some_and(|a| a.name.contains("codex")) {
                let sent = conn.send_request(UntypedMessage::new("quota/status", serde_json::json!({}))?);
                let (app, id) = (app_turn.clone(), id_turn.clone());
                tauri::async_runtime::spawn(async move {
                    if let Ok(v) = sent.block_task().await {
                        emit_update(&app, &id, serde_json::json!({ "sessionUpdate": "quota", "pools": v["pools"] }));
                    }
                });
            }

            // Long-lived: process prompts as they arrive. The loop ends when the
            // channel closes (app exit / respawn) OR the cancel switch flips — the
            // latter aborts even a prompt that's mid-flight, instead of waiting out the
            // current turn.
            'session: loop {
                let prompt = tokio::select! {
                    // A prompt that waits starts before what was asked of its turn.
                    biased;
                    _ = cancel_rx.wait_for(|c| *c) => break,
                    maybe = rx.recv() => match maybe {
                        Some(p) => p,
                        None => break,
                    },
                    Some(ask) = asks.recv() => {
                        // The turn it was for has ended.
                        if let TurnAsk::Steer(_, answer) = ask {
                            let _ = answer.send(Ok(false));
                        }
                        continue;
                    }
                };
                // Options the adapter takes on the session rather than on its command
                // line (Codex: `model`, `reasoning_effort`). One task can have its own, in
                // the same conversation. A rejected one is not fatal: the agent runs on
                // what it had.
                for (key, value) in config_changes(&config, &prompt.config, &defaults) {
                    let req = SetSessionConfigOptionRequest::new(
                        session_id.clone(),
                        key.clone(),
                        SessionConfigValueId::new(value.clone()),
                    );
                    if let Err(e) = conn.send_request(req).block_task().await {
                        eprintln!("acp: session option {key}={value} rejected: {e}");
                    }
                }
                config = prompt.config.into_iter().collect();
                let send = conn
                    .send_request(PromptRequest::new(
                        session_id.clone(),
                        vec![ContentBlock::Text(TextContent::new(prompt.text))],
                    ))
                    .block_task();
                tokio::pin!(send);
                let mut give_up: Option<tokio::time::Instant> = None;
                loop {
                    tokio::select! {
                        _ = cancel_rx.wait_for(|c| *c) => break 'session,
                        _ = tokio::time::sleep_until(give_up.unwrap_or_else(tokio::time::Instant::now)), if give_up.is_some() => break 'session,
                        res = &mut send => {
                            if let Err(e) = &res {
                                if i32::from(e.code) != QUOTA_EXCEEDED {
                                    res?;
                                    break;
                                }
                                // The plan is used up, which ends the turn and not the
                                // conversation: it goes on when there is room again.
                                let at = e.data.as_ref().and_then(|d| d.get("resetsAt")).cloned();
                                emit_update(&app_turn, &id_turn, serde_json::json!({ "sessionUpdate": "quota_refused", "resetsAt": at }));
                                owed.store(false, Ordering::Relaxed);
                                let _ = app_turn.emit(
                                    "agent://done",
                                    AcpDone { id: id_turn.clone(), code: 1, error: Some(e.message.clone()) },
                                );
                                break;
                            }
                            // Turn finished cleanly, or was interrupted — flip the UI to
                            // idle and let the review pass kick in. The session stays alive
                            // for the next prompt (a fresh `acp_send` reuses it).
                            owed.store(false, Ordering::Relaxed);
                            let _ = app_turn.emit(
                                "agent://done",
                                AcpDone { id: id_turn.clone(), code: 0, error: None },
                            );
                            break;
                        }
                        Some(ask) = asks.recv() => match ask {
                            TurnAsk::Interrupt if give_up.is_none() => {
                                conn.send_notification(CancelNotification::new(session_id.clone()))?;
                                give_up = Some(tokio::time::Instant::now() + INTERRUPT_GRACE);
                            }
                            TurnAsk::Interrupt => {}
                            TurnAsk::Steer(_, answer) if !steers => {
                                let _ = answer.send(Err("this agent takes no message in the middle of a turn".into()));
                            }
                            TurnAsk::Steer(text, answer) => {
                                // Without `promptRequired` it would answer a turn that has
                                // just ended by starting one that nothing here waits for.
                                let request = UntypedMessage::new(STEERING_METHOD, serde_json::json!({
                                    "sessionId": session_id,
                                    "prompt": [{ "type": "text", "text": text }],
                                    "_meta": { "steering": { "idleBehavior": "promptRequired" } },
                                }))?;
                                // Sent from here, so that several arrive in order.
                                let sent = conn.send_request(request);
                                tauri::async_runtime::spawn(async move {
                                    let _ = answer.send(match sent.block_task().await {
                                        Ok(v) => steered(&v),
                                        Err(e) => Err(e.to_string()),
                                    });
                                });
                            }
                        },
                    }
                }
            }
            Ok(())
        })
        .await?;
    Ok(())
}

/// A prompt, with the session options it is to run with.
struct Prompt {
    text: String,
    config: Vec<(String, String)>,
}

/// The error of a turn the plan had no room for.
const QUOTA_EXCEEDED: i32 = -32003;

/// What is used of the plan, as codex-acp reports it when it changes.
#[derive(Debug, Clone, Serialize, Deserialize, JsonRpcNotification)]
#[notification(method = "quota/status_update")]
struct QuotaUpdate {
    #[serde(default)]
    pools: serde_json::Value,
}

/// Tell the UI something of ours, the way it hears the agent's own updates.
fn emit_update(app: &AppHandle, id: &str, update: serde_json::Value) {
    let _ = app.emit("agent://event", AcpEvent { id: id.to_string(), data: update.to_string() });
}

/// The value each of a session's options has.
fn selected(options: &[SessionConfigOption]) -> HashMap<String, String> {
    options
        .iter()
        .filter_map(|o| match &o.kind {
            SessionConfigKind::Select(s) => Some((o.id.to_string(), s.current_value.to_string())),
            _ => None,
        })
        .collect()
}

/// The options to set before a prompt that wants `want`, on a session that has `have` on
/// top of its `defaults`. One it no longer wants goes back to its default.
fn config_changes(
    have: &HashMap<String, String>,
    want: &[(String, String)],
    defaults: &HashMap<String, String>,
) -> Vec<(String, String)> {
    let gone = have.keys().filter(|k| !want.iter().any(|(w, _)| w == *k));
    gone.filter_map(|k| Some((k.clone(), defaults.get(k)?.clone())))
        .chain(want.iter().filter(|(k, v)| have.get(k) != Some(v)).cloned())
        .collect()
}

/// Whether the turn has the message, from the adapter's answer.
fn steered(answer: &serde_json::Value) -> Result<bool, String> {
    match answer.get("outcome").and_then(|o| o.as_str()) {
        Some("injected") => Ok(true),
        Some("promptRequired") => Ok(false),
        other => Err(format!("the agent did not take the message ({})", other.unwrap_or("no answer"))),
    }
}

/// One-shot ACP turn for the ORCHESTRATOR (a pure planner). Unlike [`run_session`]
/// this doesn't stream to the UI, keep a live session, or advertise the terminal
/// capability — it spawns the adapter, opens a session, sends ONE prompt, collects
/// the assistant's text, and tears down. This lets any ACP agent back the
/// orchestrator (which only needs text back, then OctoShell parses its
/// `octo-actions` block). A 3-minute timeout guards against an agent that hangs
/// waiting on an unhandled tool-permission request.
pub async fn run_oneshot(
    command: String,
    cwd: String,
    prompt: String,
    cancel: oneshot::Receiver<()>,
) -> Result<String, BoxError> {
    // The ACP session cwd MUST be absolute (the claude/codex adapters reject "."
    // or any relative path). The one-shot planner does no file ops, so a
    // relative/empty cwd resolves the same way a session's does.
    let start_dir = absolute_start_dir(&cwd);
    let agent = AcpAgent::from_str(&command)?;

    // Accumulate assistant text from `agent_message_chunk` notifications. We parse
    // the serialized update the same way the frontend does (sessionUpdate variant).
    let buf: Arc<Mutex<String>> = Arc::new(Mutex::new(String::new()));
    let buf_n = buf.clone();

    let drive = agent_client_protocol::Client
        .builder()
        .on_receive_notification(
            async move |n: SessionNotification, _cx| {
                if let Ok(val) = serde_json::to_value(&n.update) {
                    if val.get("sessionUpdate").and_then(|v| v.as_str()) == Some("agent_message_chunk") {
                        if let Some(t) = val
                            .get("content")
                            .and_then(|c| c.get("text"))
                            .and_then(|v| v.as_str())
                        {
                            buf_n.lock().unwrap().push_str(t);
                        }
                    }
                }
                Ok(())
            },
            agent_client_protocol::on_receive_notification!(),
        )
        .connect_with(agent, move |conn: ConnectionTo<Agent>| async move {
            // No terminal capability advertised: a planner runs no tools.
            conn.send_request(InitializeRequest::new(ProtocolVersion::V1))
                .block_task()
                .await?;
            let session = conn
                .send_request(NewSessionRequest::new(start_dir))
                .block_task()
                .await?;
            conn.send_request(PromptRequest::new(
                session.session_id,
                vec![ContentBlock::Text(TextContent::new(prompt))],
            ))
            .block_task()
            .await?;
            Ok(())
        });

    // Race the turn against the 180s timeout AND the Stop trigger; either ends it
    // (dropping `drive` tears down the connection/subprocess).
    tokio::select! {
        res = tokio::time::timeout(std::time::Duration::from_secs(180), drive) => match res {
            Ok(r) => r?,
            Err(_) => return Err("the ACP orchestrator turn timed out (180s)".into()),
        },
        _ = cancel => return Err("cancelled".into()),
    }
    let out = buf.lock().unwrap().clone();
    Ok(out)
}

/// Command entry: run a one-shot ACP orchestrator turn and return its text.
/// Registered under `request_id` so `acp_cancel(request_id)` (fired by the Stop
/// button) can abort it mid-flight.
#[tauri::command]
pub async fn acp_oneshot(
    manager: State<'_, AcpManager>,
    request_id: String,
    command: String,
    cwd: String,
    prompt: String,
) -> Result<String, String> {
    let (tx, rx) = oneshot::channel::<()>();
    manager.register_oneshot(request_id.clone(), tx);
    let result = run_oneshot(command, cwd, prompt, rx).await;
    manager.clear_oneshot(&request_id);
    result.map_err(|e| e.to_string())
}

#[tauri::command]
pub fn acp_send(
    app: AppHandle,
    manager: State<'_, AcpManager>,
    id: String,
    prompt: String,
    cwd: String,
    command: String,
    sandbox_image: Option<String>,
    sandbox_command: Option<String>,
    auto_approve: bool,
    // `[[key, value], …]` this prompt is to run with (see run_session).
    session_config: Option<Vec<(String, String)>>,
) -> Result<(), String> {
    manager.send(app, id, prompt, cwd, command, sandbox_image, sandbox_command, auto_approve, session_config.unwrap_or_default());
    Ok(())
}

/// Put a message into the turn in flight. False when there is none, so it can go as the
/// next prompt; an error when this agent can't.
#[tauri::command]
pub async fn acp_steer(manager: State<'_, AcpManager>, id: String, prompt: String) -> Result<bool, String> {
    let (tx, rx) = oneshot::channel();
    if !manager.ask(&id, TurnAsk::Steer(prompt, tx)) {
        return Ok(false);
    }
    rx.await.map_err(|_| "the session ended".to_string())?
}

/// End the turn in flight and keep the conversation.
#[tauri::command]
pub fn acp_interrupt(manager: State<'_, AcpManager>, id: String) {
    manager.ask(&id, TurnAsk::Interrupt);
}

#[tauri::command]
pub fn acp_cancel(manager: State<'_, AcpManager>, id: String) -> Result<(), String> {
    manager.cancel(&id);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn buf() -> (Arc<Mutex<String>>, Arc<Mutex<bool>>) {
        (Arc::new(Mutex::new(String::new())), Arc::new(Mutex::new(false)))
    }

    /// Over the limit, the OLDEST output goes. A command that prints a banner and
    /// then fails must leave the failure visible, not the banner.
    #[test]
    fn a_message_counts_as_read_only_when_the_agent_says_so() {
        let answer = |o: &str| steered(&serde_json::json!({ "outcome": o }));
        assert_eq!(answer("injected"), Ok(true));
        assert_eq!(answer("promptRequired"), Ok(false));
        assert!(answer("failed").is_err() && answer("startedNewTurn").is_err());
        assert!(steered(&serde_json::Value::Null).is_err());
    }

    #[test]
    fn truncates_from_the_front() {
        let (b, t) = buf();
        push_bounded(&b, &t, 10, "0123456789");
        assert_eq!(*b.lock().unwrap(), "0123456789");
        assert!(!*t.lock().unwrap());

        push_bounded(&b, &t, 10, "ERROR: no");
        assert_eq!(*b.lock().unwrap(), "9ERROR: no");
        assert!(*t.lock().unwrap());
    }

    #[test]
    fn session_options_follow_each_prompt() {
        let pairs = |p: &[(&str, &str)]| p.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect::<Vec<_>>();
        let map = |p: &[(&str, &str)]| pairs(p).into_iter().collect::<HashMap<_, _>>();
        let defaults = map(&[("model", "big"), ("effort", "low")]);
        let changes = |have: &[(&str, &str)], want: &[(&str, &str)]| config_changes(&map(have), &pairs(want), &defaults);
        assert_eq!(changes(&[], &[("model", "small")]), pairs(&[("model", "small")]));
        assert_eq!(changes(&[("model", "small")], &[("model", "small")]), pairs(&[]));
        assert_eq!(changes(&[("model", "small")], &[("effort", "high")]), pairs(&[("model", "big"), ("effort", "high")]));
        // One whose default is unknown is left as it is.
        assert_eq!(changes(&[("speed", "fast")], &[]), pairs(&[]));
    }

    /// The cut lands on a character boundary, so the retained output stays valid
    /// even when that means keeping fewer bytes than the limit allows.
    #[test]
    fn truncation_keeps_characters_whole() {
        let (b, t) = buf();
        // Six 2-byte characters, then one more: the oldest must go whole.
        push_bounded(&b, &t, 12, "αβγδεζ");
        push_bounded(&b, &t, 12, "η");
        let out = b.lock().unwrap().clone();
        assert_eq!(out, "βγδεζη");
        assert_eq!(out.len(), 12);
    }

    /// A character split across two reads survives: the tail waits for the rest
    /// instead of becoming a replacement character.
    #[test]
    fn decodes_characters_split_across_reads() {
        let bytes = "ναι".as_bytes().to_vec();
        let mut pending = Vec::new();
        let mut out = String::new();
        // Feed one byte at a time, the worst case for a multi-byte character.
        for byte in bytes {
            pending.push(byte);
            out.push_str(&decode_utf8_prefix(&mut pending));
        }
        assert_eq!(out, "ναι");
        assert!(pending.is_empty());
    }

    /// Bytes that are not UTF-8 at all still move the buffer forward, one
    /// replacement character each, rather than parking there for ever.
    #[test]
    fn decodes_past_invalid_bytes() {
        let mut pending = vec![b'a', 0xFF, b'b'];
        let out = decode_utf8_prefix(&mut pending);
        assert_eq!(out, "a\u{FFFD}");
        assert_eq!(pending, vec![b'b']);
    }
}
