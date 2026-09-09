//! Per-tool approval bridge — and the agent's way to ask the user a question.
//!
//! Claude is launched with `--permission-prompt-tool mcp__octo__approve`
//! pointing at a tiny stdio MCP server (the *sidecar*, written to disk at
//! startup) plus a `--settings` block that routes some tools to "ask". Whenever
//! the agent wants to run such a tool, the sidecar opens a localhost TCP line to
//! this bridge, which surfaces the request to the UI (`approval://request`) and
//! BLOCKS until the user decides (`approval_respond`). The decision is written
//! back and the sidecar returns it to Claude. The sidecar auto-allows nothing —
//! any failure defaults to deny.
//!
//! The same wire carries `AskUserQuestion`: in print mode the CLI has no UI for
//! it, so without a prompt tool the question tool is simply absent and the agent
//! guesses instead of asking. Routing it through the sidecar in BOTH modes
//! (Auto keeps `--dangerously-skip-permissions` for everything else) lets the UI
//! render the questions and hand the answers back as `updatedInput.answers` —
//! exactly what the Agent SDK's `canUseTool` does. Verified live against Claude
//! Code 2.1.263: the answers reach the model and `--dangerously-skip-permissions`
//! does not bypass the prompt tool for a tool listed under `permissions.ask`.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Arc, Mutex};
use std::thread;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter, State};

/// Tools that require approval when approval mode is on (mutating / executing),
/// plus the question tool so the agent can ask instead of guess. Read-only tools
/// (Read/Glob/Grep) stay auto-allowed so review isn't spammed.
pub const ASK_TOOLS: &str =
    r#"{"permissions":{"ask":["Bash","Edit","Write","NotebookEdit","MultiEdit","AskUserQuestion"]}}"#;

/// Auto mode: nothing needs approval, but a question still has to reach the user.
pub const ASK_QUESTIONS_ONLY: &str = r#"{"permissions":{"ask":["AskUserQuestion"]}}"#;

/// The sidecar MCP server (Node, stdio). Forwards every request to the user via
/// the bridge and defaults to deny on any error — never an auto-allow.
const SIDECAR_JS: &str = r#"
const net = require("net");
const PORT = parseInt(process.env.OCTO_PORT, 10);
const SESSION = process.env.OCTO_SESSION || "";
const send = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const TOKEN = process.env.OCTO_TOKEN || "";
function ask(args, cb) {
  let done = false;
  const finish = (d) => { if (!done) { done = true; cb(d); } };
  const sock = net.connect(PORT, "127.0.0.1", () => {
    sock.write(JSON.stringify({ token: TOKEN, session: SESSION, tool_name: args.tool_name, input: args.input || {}, tool_use_id: args.tool_use_id || "" }) + "\n");
  });
  let buf = "";
  sock.on("data", (d) => {
    buf += d.toString();
    const i = buf.indexOf("\n");
    if (i >= 0) { sock.end(); try { finish(JSON.parse(buf.slice(0, i))); } catch { finish({ allow: false, message: "bridge parse error" }); } }
  });
  sock.on("error", () => finish({ allow: false, message: "approval bridge unavailable" }));
}
function handle(m) {
  if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: (m.params && m.params.protocolVersion) || "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "octo", version: "1.0.0" } } });
  else if (m.method === "tools/list") send({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "approve", description: "Ask the OctoShell user to approve or deny a tool call.", inputSchema: { type: "object", additionalProperties: true } }] } });
  else if (m.method === "tools/call") {
    const a = (m.params && m.params.arguments) || {};
    ask(a, (dec) => {
      const reply = dec && dec.allow
        ? { behavior: "allow", updatedInput: (dec.updatedInput != null ? dec.updatedInput : (a.input || {})) }
        : { behavior: "deny", message: (dec && dec.message) || "Denied by the user" };
      send({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: JSON.stringify(reply) }] } });
    });
  } else if (m.id != null && m.method) send({ jsonrpc: "2.0", id: m.id, result: {} });
}
let buf = "";
process.stdin.on("data", (d) => {
  buf += d.toString();
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let m; try { m = JSON.parse(line); } catch { continue; }
    handle(m);
  }
});
"#;

/// Length-aware constant-time byte comparison (no early-exit timing leak).
fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

static COUNTER: AtomicU64 = AtomicU64::new(1);
fn next_id() -> String {
    format!("ap-{}", COUNTER.fetch_add(1, Ordering::Relaxed))
}

struct Decision {
    allow: bool,
    message: Option<String>,
    updated_input: Option<Value>,
}

/// Managed Tauri state: the localhost port, the sidecar path, and the maps of
/// in-flight requests awaiting a UI decision. Cheap to clone (all shared state is
/// Arc-backed) so async callers (acp.rs) can hold an owned handle across awaits.
#[derive(Default, Clone)]
pub struct ApprovalBridge {
    port: Arc<Mutex<u16>>,
    script: Arc<Mutex<Option<String>>>,
    /// Shared secret the sidecar must present on every request. Without it, any
    /// local process could connect to the localhost listener and pop a spoofed
    /// approval prompt in the UI. Generated once at startup, passed to the
    /// sidecar via the OCTO_TOKEN env var.
    token: Arc<Mutex<String>>,
    /// Sidecar (Claude MCP) waiters — resolved on a blocking std thread.
    pending: Arc<Mutex<HashMap<String, Sender<Decision>>>>,
    /// In-process async waiters (ACP permission requests) — resolved via a tokio
    /// oneshot so acp.rs can `.await` the user's decision directly.
    async_pending: Arc<Mutex<HashMap<String, tokio::sync::oneshot::Sender<Decision>>>>,
}

impl ApprovalBridge {
    /// Ask the user to approve/deny a tool the ACP agent wants to run. Emits the
    /// same `approval://request` event the UI already renders, then awaits the
    /// decision (`approval_respond`). A dropped channel (app closing) means deny.
    pub async fn request(
        &self,
        app: &AppHandle,
        session: String,
        tool_name: String,
        input: Value,
    ) -> (bool, Option<Value>) {
        let request_id = next_id();
        let (tx, rx) = tokio::sync::oneshot::channel::<Decision>();
        self.async_pending.lock().unwrap().insert(request_id.clone(), tx);
        let _ = app.emit(
            "approval://request",
            ApprovalEvent {
                id: session,
                request_id,
                tool_name,
                input,
                tool_use_id: String::new(),
            },
        );
        match rx.await {
            Ok(d) => (d.allow, d.updated_input),
            Err(_) => (false, None), // app closed the request
        }
    }
}

/// Generate an unpredictable token for the approval bridge.
///
/// Straight from OS entropy. It used to be built from `RandomState` plus the
/// clock, to avoid a dependency — but `RandomState` is a hash seed, not a CSPRNG,
/// and its guarantee is collision resistance, not unpredictability. This token is
/// the only thing standing between a local process and a spoofed approval prompt
/// on a machine where agents may run with `--dangerously-skip-permissions`, so it
/// should not rest on "probably hard to guess". `getrandom` is already a
/// dependency (the mobile server's access code uses it), so this costs nothing.
fn random_token() -> String {
    let mut buf = [0u8; 16];
    getrandom::fill(&mut buf).expect("OS entropy unavailable");
    buf.iter().map(|b| format!("{b:02x}")).collect()
}

#[derive(Clone, Serialize)]
struct ApprovalEvent {
    id: String, // octoshell session (project) id
    #[serde(rename = "requestId")]
    request_id: String,
    #[serde(rename = "toolName")]
    tool_name: String,
    input: Value,
    #[serde(rename = "toolUseId")]
    tool_use_id: String,
}

#[derive(Deserialize)]
struct WireReq {
    #[serde(default)]
    token: String,
    session: String,
    tool_name: String,
    #[serde(default)]
    input: Value,
    #[serde(default)]
    tool_use_id: String,
}

impl ApprovalBridge {
    /// Write the sidecar to disk and bind the localhost listener. Call once.
    pub fn start(&self, app: AppHandle) {
        let dir = crate::platform::scratch_dir();
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("permission-mcp.cjs");
        if std::fs::write(&path, SIDECAR_JS).is_ok() {
            *self.script.lock().unwrap() = Some(path.to_string_lossy().to_string());
        }

        let token = random_token();
        *self.token.lock().unwrap() = token.clone();

        let listener = match TcpListener::bind("127.0.0.1:0") {
            Ok(l) => l,
            Err(_) => return,
        };
        *self.port.lock().unwrap() = listener.local_addr().map(|a| a.port()).unwrap_or(0);

        let pending = self.pending.clone();
        thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let app = app.clone();
                let pending = pending.clone();
                let token = token.clone();
                thread::spawn(move || handle_conn(app, pending, stream, token));
            }
        });
    }

    pub fn port(&self) -> u16 {
        *self.port.lock().unwrap()
    }
    pub fn script_path(&self) -> Option<String> {
        self.script.lock().unwrap().clone()
    }
    pub fn token(&self) -> String {
        self.token.lock().unwrap().clone()
    }
}

fn handle_conn(
    app: AppHandle,
    pending: Arc<Mutex<HashMap<String, Sender<Decision>>>>,
    stream: TcpStream,
    expected_token: String,
) {
    let mut reader = match stream.try_clone() {
        Ok(s) => BufReader::new(s),
        Err(_) => return,
    };
    let mut line = String::new();
    if reader.read_line(&mut line).is_err() || line.trim().is_empty() {
        return;
    }
    let req: WireReq = match serde_json::from_str(line.trim()) {
        Ok(r) => r,
        Err(_) => return,
    };
    // Reject anything that doesn't present our secret — a local process trying to
    // spoof an approval prompt. Constant-time compare to avoid a timing oracle.
    if !constant_time_eq(req.token.as_bytes(), expected_token.as_bytes()) {
        return;
    }

    let request_id = next_id();
    let (tx, rx) = channel::<Decision>();
    pending.lock().unwrap().insert(request_id.clone(), tx);

    let _ = app.emit(
        "approval://request",
        ApprovalEvent {
            id: req.session,
            request_id: request_id.clone(),
            tool_name: req.tool_name,
            input: req.input,
            tool_use_id: req.tool_use_id,
        },
    );

    // Block until the UI responds; a dropped channel (app closing) means deny.
    let decision = rx.recv().unwrap_or(Decision {
        allow: false,
        message: Some("OctoShell closed the request".into()),
        updated_input: None,
    });
    pending.lock().unwrap().remove(&request_id);

    let reply = if decision.allow {
        serde_json::json!({ "allow": true, "updatedInput": decision.updated_input })
    } else {
        serde_json::json!({ "allow": false, "message": decision.message.unwrap_or_else(|| "Denied".into()) })
    };
    let mut w = stream;
    let _ = writeln!(w, "{reply}");
    let _ = w.flush();
    let _ = w.shutdown(Shutdown::Both);
}

/// The UI's verdict for an in-flight approval request.
#[tauri::command]
pub fn approval_respond(
    bridge: State<'_, ApprovalBridge>,
    request_id: String,
    allow: bool,
    message: Option<String>,
    updated_input: Option<Value>,
) -> Result<(), String> {
    // ACP async waiters first (tokio oneshot), then the sidecar std-mpsc waiters.
    if let Some(tx) = bridge.async_pending.lock().unwrap().remove(&request_id) {
        let _ = tx.send(Decision { allow, message, updated_input });
        return Ok(());
    }
    let tx = bridge.pending.lock().unwrap().remove(&request_id);
    match tx {
        Some(tx) => {
            let _ = tx.send(Decision { allow, message, updated_input });
            Ok(())
        }
        None => Err("unknown or already-resolved approval request".into()),
    }
}
