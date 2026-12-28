//! The test bridge: how a script drives a test build of the app.
//!
//! It exists only in a debug build made for a bundle id other than the installed
//! app's (`#[cfg(all(debug_assertions, test_bridge))]` in lib.rs; build.rs sets
//! `test_bridge`), and it checks the id again at run time.
//!
//! A localhost listener on a random port, guarded by a random token, takes one
//! JSON line per connection (`{token, op, args}`) and answers with one JSON
//! line. The endpoint goes to `<cache dir>/test-bridge.json` (`{port, token,
//! pid, bundleId}`), which `scripts/test-bridge/client.mjs` reads. Ops are
//! answered by the page (`testbridge://request` out, `testbridge://response`
//! back, the same ask-and-wait shape as approval.rs), so clicks and keys are
//! dispatched inside it and never move the cursor. `quit` is answered here.
//!
//! Agents running inside the app are never offered any of this.
//!
//! After dimokol's bridge on handover/workflow, cut to what `main` can answer.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Listener};

/// How long the page gets to answer one request.
const ANSWER_TIMEOUT: Duration = Duration::from_secs(30);
/// How long a connection gets to send its one line, and how long that may be.
const READ_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_REQUEST: u64 = 16 * 1024 * 1024;

/// Let `<cache dir>/bin` win over PATH, so a scenario can put a stand-in for an
/// agent CLI there. Once at startup, before any child exists.
pub fn prefer_stubs() {
    let bin = crate::platform::cache_dir().join("bin");
    if crate::platform::app_id() == crate::platform::MAIN_APP_ID || !bin.is_dir() {
        return;
    }
    let path = std::env::var_os("PATH").unwrap_or_default();
    if let Ok(joined) = std::env::join_paths(std::iter::once(bin).chain(std::env::split_paths(&path))) {
        std::env::set_var("PATH", joined);
    }
}

/// The same for a terminal, which on Windows takes PATH from the registry anew. The
/// user's shell profile still runs after this and can change it.
pub fn with_stubs(mut shell: portable_pty::CommandBuilder) -> portable_pty::CommandBuilder {
    if crate::platform::cache_dir().join("bin").is_dir() {
        shell.env("PATH", std::env::var_os("PATH").unwrap_or_default());
    }
    shell
}

struct Bridge {
    token: String,
    seq: AtomicU64,
    pending: Mutex<HashMap<u64, Sender<Value>>>,
    /// Set once the page listens. Before that a request is turned away at once
    /// instead of waiting out [`ANSWER_TIMEOUT`].
    ready: AtomicBool,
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

/// What to do with one request line, decided before anything runs.
#[derive(Debug, PartialEq)]
enum Routed {
    Refuse(String),
    Quit,
    Page { op: String, args: Value },
}

fn route(line: &str, token: &str) -> Routed {
    match serde_json::from_str::<WireReq>(line) {
        Err(e) => Routed::Refuse(format!("bad request: {e}")),
        Ok(r) if !crate::approval::constant_time_eq(r.token.as_bytes(), token.as_bytes()) => {
            Routed::Refuse("bad token".into())
        }
        Ok(r) if r.op == "quit" => Routed::Quit,
        Ok(r) => Routed::Page { op: r.op, args: r.args },
    }
}

/// Start the listener and write the endpoint file. A no-op under the installed
/// app's bundle id.
pub fn start(app: &AppHandle) {
    if crate::platform::app_id() == crate::platform::MAIN_APP_ID {
        return;
    }
    let listener = match TcpListener::bind("127.0.0.1:0") {
        Ok(l) => l,
        Err(e) => return eprintln!("[octoshell] test bridge: no port ({e})"),
    };
    let port = listener.local_addr().map(|a| a.port()).unwrap_or(0);
    let bridge = Arc::new(Bridge {
        token: crate::approval::random_token(),
        seq: AtomicU64::new(1),
        pending: Mutex::default(),
        ready: AtomicBool::new(false),
    });

    let b = bridge.clone();
    app.listen_any("testbridge://ready", move |_| b.ready.store(true, Ordering::Relaxed));
    let b = bridge.clone();
    app.listen_any("testbridge://response", move |event| {
        let Ok(r) = serde_json::from_str::<ResponseEvent>(event.payload()) else { return };
        if let Some(tx) = b.pending.lock().unwrap().remove(&r.id) {
            let _ = tx.send(r.data);
        }
    });

    let endpoint = json!({
        "port": port,
        "token": bridge.token,
        "pid": std::process::id(),
        "bundleId": crate::platform::app_id(),
    });
    let dir = crate::platform::cache_dir();
    let _ = std::fs::create_dir_all(&dir);
    let path = dir.join("test-bridge.json");
    if let Err(e) = write_private(&path, &endpoint.to_string()) {
        return eprintln!("[octoshell] test bridge: could not write {} ({e})", path.display());
    }

    let app = app.clone();
    thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let (app, bridge) = (app.clone(), bridge.clone());
            thread::spawn(move || handle_conn(&app, &bridge, stream));
        }
    });
}

/// The token is a key to the app, so only this user may read it. On Windows the
/// cache dir sits in `%LOCALAPPDATA%`, which other users cannot open.
fn write_private(path: &std::path::Path, contents: &str) -> std::io::Result<()> {
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    opts.open(path)?.write_all(contents.as_bytes())
}

fn handle_conn(app: &AppHandle, b: &Bridge, mut stream: TcpStream) {
    let _ = stream.set_read_timeout(Some(READ_TIMEOUT));
    let mut line = String::new();
    if BufReader::new((&stream).take(MAX_REQUEST)).read_line(&mut line).is_err() {
        return;
    }
    let routed = route(&line, &b.token);
    let quitting = routed == Routed::Quit;
    let reply = match routed {
        Routed::Refuse(error) => json!({ "ok": false, "error": error }),
        Routed::Quit => json!({ "ok": true }),
        Routed::Page { op, args } => ask_page(app, b, op, args),
    };
    let _ = writeln!(stream, "{reply}");
    let _ = stream.flush();
    let _ = stream.shutdown(Shutdown::Both);
    if quitting {
        // The normal way out, so shells, agents and sandboxes are torn down.
        app.exit(0);
    }
}

fn ask_page(app: &AppHandle, b: &Bridge, op: String, args: Value) -> Value {
    if !b.ready.load(Ordering::Relaxed) {
        return json!({ "ok": false, "error": "not ready: the window is still loading" });
    }
    let id = b.seq.fetch_add(1, Ordering::Relaxed);
    let (tx, rx) = channel::<Value>();
    b.pending.lock().unwrap().insert(id, tx);
    let _ = app.emit_to("main", "testbridge://request", RequestEvent { id, op, args });
    let reply = rx
        .recv_timeout(ANSWER_TIMEOUT)
        .unwrap_or_else(|_| json!({ "ok": false, "error": "the window did not answer" }));
    b.pending.lock().unwrap().remove(&id);
    reply
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nothing_runs_without_the_token() {
        for line in [
            r#"{"op":"quit"}"#,
            r#"{"token":"","op":"quit"}"#,
            r#"{"token":"wrong","op":"click"}"#,
        ] {
            assert_eq!(route(line, "right"), Routed::Refuse("bad token".into()), "{line}");
        }
        assert!(matches!(route("not json", "right"), Routed::Refuse(_)));
    }

    #[test]
    fn quit_is_ours_and_the_rest_goes_to_the_page() {
        assert_eq!(route(r#"{"token":"t","op":"quit"}"#, "t"), Routed::Quit);
        assert_eq!(
            route(r#"{"token":"t","op":"click","args":{"name":"Save"}}"#, "t"),
            Routed::Page { op: "click".into(), args: json!({ "name": "Save" }) }
        );
    }
}
