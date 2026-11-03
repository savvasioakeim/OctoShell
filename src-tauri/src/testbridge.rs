//! The test bridge: how the unattended run's verifier drives the "OctoShell
//! Test" build. Only in a debug build made for a bundle id other than the
//! installed app's (the module is `#[cfg(all(debug_assertions, test_bridge))]`
//! in lib.rs, and build.rs sets `test_bridge`), and at run time only when the
//! bundle id isn't the installed app's either.
//!
//! A localhost listener on a random port, guarded by a random token, takes one
//! JSON line per connection (`{token, op, args}`) and answers with one JSON line.
//! The endpoint goes to `<cache dir>/test-bridge.json` (`{port, token, pid,
//! bundleId}`), which `scripts/test-bridge/mcp.mjs` reads. Most ops are answered
//! by the webview (`testbridge://request` out, `testbridge://response` back, the
//! same ask-and-wait shape as `services://request` in approval.rs), so clicks and
//! keys are dispatched inside the page and never move the cursor or take focus.
//! `stream_tail` is answered here, from every stdout line an agent CLI printed,
//! including the replays of our own messages that agent.rs doesn't forward. So
//! is `pty_tail`: what went into each shell tab's PTY and what pty.rs parsed
//! back out of it (output, command end, ready, cwd), to tell a shell that never
//! answered from a webview that never heard.
//!
//! `run_script` is answered here too: it hands a page expression to the
//! webview's native eval, which the page's CSP (`script-src 'self'`) doesn't
//! govern, and the page keeps the result for `script_result` to collect. It is
//! how a layout checker (a layout checker's script) runs inside
//! the app.
//!
//! None of this is offered to agents inside the app: it isn't in `octo_services`.

use std::collections::{HashMap, VecDeque};
use std::io::{BufRead, BufReader, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Mutex, OnceLock};
use std::thread;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Listener, Manager};

/// Lines kept per tab for `stream_tail`, and the longest single line kept.
const TAIL_LINES: usize = 2000;
const TAIL_LINE_CAP: usize = 20_000;

/// How long the webview gets to answer one request.
const ANSWER_TIMEOUT: Duration = Duration::from_secs(30);

struct Bridge {
    token: String,
    pending: Mutex<HashMap<u64, Sender<Value>>>,
    /// Per tab (agent session id): `(seq, line)`, oldest first.
    tails: Mutex<HashMap<String, VecDeque<(u64, String)>>>,
}

/// Set once by [`start`]. Until then (and always in the installed app) nothing
/// is recorded.
static BRIDGE: OnceLock<Bridge> = OnceLock::new();
static SEQ: AtomicU64 = AtomicU64::new(1);
/// Set once the webview listens (`testbridge://ready`). Before that a request
/// is turned away at once instead of waiting out [`ANSWER_TIMEOUT`]. Cleared
/// again (`testbridge://unready`) while the page reloads for `load_storage`.
static READY: AtomicBool = AtomicBool::new(false);

/// Where the endpoint is written: this build's own cache dir (see
/// `platform::cache_dir`), so `~/Library/Caches/OctoShell-com.octoshell.test/`
/// for the test build.
pub fn endpoint_path() -> std::path::PathBuf {
    crate::platform::cache_dir().join("test-bridge.json")
}

#[derive(Deserialize)]
struct WireReq {
    #[serde(default)]
    token: String,
    op: String,
    #[serde(default)]
    args: Value,
}

#[derive(Clone, Serialize)]
struct RequestEvent {
    id: u64,
    op: String,
    args: Value,
}

#[derive(Deserialize)]
struct ResponseEvent {
    id: u64,
    data: Value,
}

/// Start the listener and write the endpoint file. A no-op in the installed
/// app's bundle id, so a debug build of the real app never opens a port.
pub fn start(app: &AppHandle) {
    let identifier = app.config().identifier.clone();
    if identifier == crate::platform::MAIN_APP_ID {
        return;
    }
    let listener = match TcpListener::bind("127.0.0.1:0") {
        Ok(l) => l,
        Err(e) => {
            eprintln!("[octoshell] test bridge: no port ({e})");
            return;
        }
    };
    let port = listener.local_addr().map(|a| a.port()).unwrap_or(0);
    let mut buf = [0u8; 16];
    getrandom::fill(&mut buf).expect("OS entropy unavailable");
    let token: String = buf.iter().map(|b| format!("{b:02x}")).collect();
    put_stub_bin_first();
    if BRIDGE
        .set(Bridge { token: token.clone(), pending: Mutex::default(), tails: Mutex::default() })
        .is_err()
    {
        return;
    }

    app.listen_any("testbridge://ready", |_| READY.store(true, Ordering::Relaxed));
    app.listen_any("testbridge://unready", |_| READY.store(false, Ordering::Relaxed));
    app.listen_any("testbridge://response", |event| {
        let Ok(r) = serde_json::from_str::<ResponseEvent>(event.payload()) else { return };
        if let Some(tx) = BRIDGE.get().and_then(|b| b.pending.lock().unwrap().remove(&r.id)) {
            let _ = tx.send(r.data);
        }
    });

    let endpoint = json!({ "port": port, "token": token, "pid": std::process::id(), "bundleId": identifier });
    let path = endpoint_path();
    let _ = std::fs::create_dir_all(crate::platform::cache_dir());
    if let Err(e) = write_private(&path, &endpoint.to_string()) {
        eprintln!("[octoshell] test bridge: could not write {} ({e})", path.display());
    }

    let app = app.clone();
    thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let app = app.clone();
            thread::spawn(move || handle_conn(&app, stream));
        }
    });
}

/// Where a test puts stand-ins for the CLIs the app runs, such as a `gh` that
/// answers `gh pr list` for a throwaway repo with no GitHub remote.
fn stub_bin_dir() -> std::path::PathBuf {
    crate::platform::cache_dir().join("bin")
}

/// Put [`stub_bin_dir`] at the front of PATH, so every script the app runs
/// through `sh -c` finds a stub there before the real tool. An empty or missing
/// folder changes nothing. Shells in a tab run the user's login files, which
/// set PATH again, so this reaches the app's own scripts, not what a tab types.
fn put_stub_bin_first() {
    let dir = stub_bin_dir();
    let mut entries = vec![dir.clone()];
    if let Some(cur) = std::env::var_os("PATH") {
        entries.extend(std::env::split_paths(&cur).filter(|p| *p != dir));
    }
    if let Ok(joined) = std::env::join_paths(entries) {
        std::env::set_var("PATH", joined);
    }
}

/// The token is a key to the app, so only this user may read it.
fn write_private(path: &std::path::Path, contents: &str) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        let mut f = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(path)?;
        f.write_all(contents.as_bytes())
    }
    #[cfg(not(unix))]
    std::fs::write(path, contents)
}

/// Keep one stdout line of a tab's agent CLI for `stream_tail`. Called for every
/// line agent.rs and acp.rs read, before they decide what to forward.
pub fn record(id: &str, line: &str) {
    if let Some(b) = BRIDGE.get() {
        keep(b, id, line);
    }
}

/// The `stream_tail` key for the `claude` turns of `ai_chat` (the orchestrator,
/// and Strategy Mode and macros, which share that path).
pub const ORCHESTRATOR: &str = "orchestrator";

/// Keep one event of a tab's shell for `pty_tail` (see pty.rs). Kept apart from
/// the agent's lines under a `pty:` key.
pub fn record_pty(id: &str, line: &str) {
    if let Some(b) = BRIDGE.get() {
        keep(b, &format!("{PTY}{id}"), line);
    }
}

const PTY: &str = "pty:";

fn keep(b: &Bridge, id: &str, line: &str) {
    let mut kept = line.to_string();
    if kept.len() > TAIL_LINE_CAP {
        let cut = (0..=TAIL_LINE_CAP).rev().find(|&i| kept.is_char_boundary(i)).unwrap_or(0);
        kept.truncate(cut);
        kept.push('…');
    }
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    let mut tails = b.tails.lock().unwrap();
    let tail = tails.entry(id.to_string()).or_default();
    if tail.len() == TAIL_LINES {
        tail.pop_front();
    }
    tail.push_back((seq, kept));
}

fn handle_conn(app: &AppHandle, stream: TcpStream) {
    let Some(b) = BRIDGE.get() else { return };
    let mut line = String::new();
    if BufReader::new(&stream).read_line(&mut line).is_err() {
        return;
    }
    let reply = match serde_json::from_str::<WireReq>(&line) {
        Err(e) => json!({ "ok": false, "error": format!("bad request: {e}") }),
        Ok(req) if !constant_time_eq(req.token.as_bytes(), b.token.as_bytes()) => {
            json!({ "ok": false, "error": "bad token" })
        }
        Ok(req) if req.op == "stream_tail" => tail(b, &req.args, ""),
        Ok(req) if req.op == "pty_tail" => tail(b, &req.args, PTY),
        Ok(req) if req.op == "run_script" => run_script(app, &req.args),
        Ok(req) => ask_webview(app, b, req.op, req.args),
    };
    let mut w = stream;
    let _ = writeln!(w, "{reply}");
    let _ = w.flush();
    let _ = w.shutdown(Shutdown::Both);
}

/// `{tab, lines?, since_seq?}`: the last `lines` (default 20) lines kept for the
/// tab under `prefix` (its agent's stdout, or `pty:` for its shell), each with
/// its `seq`, optionally only those after `since_seq`.
fn tail(b: &Bridge, args: &Value, prefix: &str) -> Value {
    let Some(tab) = args["tab"].as_str() else {
        return json!({ "ok": false, "error": "needs the tab id" });
    };
    let key = format!("{prefix}{tab}");
    let lines = args["lines"].as_u64().unwrap_or(20).clamp(1, TAIL_LINES as u64) as usize;
    let since = args["since_seq"].as_u64().unwrap_or(0);
    let tails = b.tails.lock().unwrap();
    let picked: Vec<Value> = tails
        .get(&key)
        .map(|t| {
            let after: Vec<&(u64, String)> = t.iter().filter(|(s, _)| *s > since).collect();
            after[after.len().saturating_sub(lines)..]
                .iter()
                .map(|(s, l)| json!({ "seq": s, "line": l }))
                .collect()
        })
        .unwrap_or_default();
    json!({ "ok": true, "tab": tab, "lines": picked })
}

/// Hand a request to the webview and wait for its answer. `args.window` names
/// another window that runs the bridge (the QA window, `qa`); every window hears
/// the request and only that one answers. One that isn't open fails at once.
fn ask_webview(app: &AppHandle, b: &Bridge, op: String, args: Value) -> Value {
    if !READY.load(Ordering::Relaxed) {
        return json!({ "ok": false, "error": "not ready: the window is still loading" });
    }
    if let Some(label) = args["window"].as_str().filter(|l| *l != "main") {
        if app.get_webview_window(label).is_none() {
            return json!({ "ok": false, "error": format!("the {label} window isn't open") });
        }
    }
    let id = SEQ.fetch_add(1, Ordering::Relaxed);
    let (tx, rx) = channel::<Value>();
    b.pending.lock().unwrap().insert(id, tx);
    let _ = app.emit("testbridge://request", RequestEvent { id, op, args });
    let reply = rx
        .recv_timeout(ANSWER_TIMEOUT)
        .unwrap_or_else(|_| json!({ "ok": false, "error": "the window did not answer (still loading?)" }));
    b.pending.lock().unwrap().remove(&id);
    reply
}

/// `{source, window?}`: evaluate the expression `source` in the window's page
/// (main by default) through the webview's native eval. The page CSP blocks
/// `eval` and `new Function` but not this. The value, as JSON, lands in
/// `window.__octotest_result` (a thrown error as `{"error": ...}`); poll it with
/// `script_result`. Answers as soon as the script is handed over.
fn run_script(app: &AppHandle, args: &Value) -> Value {
    let Some(source) = args["source"].as_str().filter(|s| !s.trim().is_empty()) else {
        return json!({ "ok": false, "error": "needs the script source" });
    };
    let label = args["window"].as_str().unwrap_or("main");
    let Some(win) = app.get_webview_window(label) else {
        return json!({ "ok": false, "error": format!("the {label} window isn't open") });
    };
    match win.eval(wrap_script(source)) {
        Ok(()) => json!({ "ok": true, "started": true }),
        Err(e) => json!({ "ok": false, "error": format!("eval failed: {e}") }),
    }
}

/// The page-side wrapper `run_script` evaluates: clear the last result, then
/// keep this one as JSON, or the error it threw. The source goes on its own
/// lines so a trailing `//` comment in it can't swallow the closing brackets.
fn wrap_script(source: &str) -> String {
    format!(
        "window.__octotest_result = undefined;\ntry {{ window.__octotest_result = JSON.stringify((\n{source}\n)) ?? \"null\"; }} \
         catch (e) {{ window.__octotest_result = JSON.stringify({{ error: String(e) }}); }}"
    )
}

/// Length-aware constant-time byte comparison, as in approval.rs.
fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |d, (x, y)| d | (x ^ y)) == 0
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bridge() -> Bridge {
        Bridge { token: String::new(), pending: Mutex::default(), tails: Mutex::default() }
    }

    /// The tail is per tab, newest last, and `since_seq` leaves out what a
    /// caller has already seen.
    #[test]
    fn run_script_wraps_the_source_as_one_expression() {
        let w = wrap_script("1 + 1 // a trailing comment");
        assert!(w.starts_with("window.__octotest_result = undefined;"));
        assert!(w.contains("JSON.stringify((\n1 + 1 // a trailing comment\n))"));
        assert!(w.contains("catch (e)"));
    }

    #[test]
    fn stream_tail_keeps_each_tabs_last_lines() {
        let b = bridge();
        keep(&b, "a", "one");
        keep(&b, "b", "other tab");
        keep(&b, "a", "two");
        keep(&b, "a", "three");
        let r = tail(&b, &json!({ "tab": "a", "lines": 2 }), "");
        let lines: Vec<&str> = r["lines"].as_array().unwrap().iter().map(|l| l["line"].as_str().unwrap()).collect();
        assert_eq!(lines, ["two", "three"]);
        let two = r["lines"][0]["seq"].as_u64().unwrap();
        let r = tail(&b, &json!({ "tab": "a", "since_seq": two }), "");
        assert_eq!(r["lines"].as_array().unwrap().len(), 1);
        assert_eq!(tail(&b, &json!({ "tab": "c" }), "")["lines"], json!([]));
        assert_eq!(tail(&b, &json!({}), "")["ok"], json!(false));
        // A tab's shell events stay out of its agent's stream, and back.
        keep(&b, "pty:a", "end 0");
        assert_eq!(tail(&b, &json!({ "tab": "a", "lines": 1 }), "")["lines"][0]["line"], json!("three"));
        assert_eq!(tail(&b, &json!({ "tab": "a" }), PTY)["lines"][0]["line"], json!("end 0"));
    }

    /// A huge line is cut on a character boundary, not dropped.
    #[test]
    fn a_long_line_is_cut_not_dropped() {
        let b = bridge();
        keep(&b, "a", &"é".repeat(TAIL_LINE_CAP));
        let r = tail(&b, &json!({ "tab": "a" }), "");
        let line = r["lines"][0]["line"].as_str().unwrap();
        assert!(line.len() <= TAIL_LINE_CAP + '…'.len_utf8() && line.ends_with('…'));
    }
}
