//! Managed long-running services (dev servers and the like).
//!
//! Agents must NOT run blocking servers — a `npm run dev` never returns, so the
//! agent's turn hangs forever (and the orchestrator can't move on). And a user
//! juggling five Next apps shouldn't hand-pick ports. So OctoShell owns server
//! processes itself: it gives each its project's port (`PORT` env), captures
//! the combined log stream, detects the actually-bound URL from the output, and
//! ties the process to the kill-on-close [`crate::jobctl`] job so it can't be
//! orphaned. Review mode and a future "Services" panel drive this.
//!
//! Events emitted (all carry the caller-chosen service `id`):
//!   * `service://ready` — `{ id, port, url }` once a bound port is known
//!   * `service://log`   — `{ id, line }` for each stdout/stderr line
//!   * `service://exit`  — `{ id, code }` when the process ends

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read};
use std::net::TcpListener;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;

use serde::Serialize;
use tauri::{AppHandle, Emitter, State};

use crate::platform;

/// A running managed service: its process plus the port we assigned it.
struct Service {
    child: Child,
    /// The port we injected. 0 when it started although another program held it.
    port: u16,
    /// The port its log says it bound, 0 until it does.
    detected: Arc<AtomicU16>,
    cwd: String,
}

impl Service {
    /// Whether `port` is this server's. Once its log names a port, only that one:
    /// Vite ignores `PORT` and listens on 5173.
    fn holds(&self, port: u16) -> bool {
        match self.detected.load(Ordering::Relaxed) {
            0 => self.port == port,
            bound => bound == port,
        }
    }
}

/// A folder the way the file system compares it.
fn same_dir(a: &str, b: &str) -> bool {
    let n = |p: &str| {
        let p = p.replace('\\', "/");
        let p = p.trim_end_matches('/');
        if cfg!(target_os = "linux") { p.to_string() } else { p.to_lowercase() }
    };
    n(a) == n(b)
}

/// Thread-safe registry of running services, keyed by a caller-chosen id (one
/// service per id; starting again replaces the old one).
#[derive(Default, Clone)]
pub struct ServiceManager {
    services: Arc<Mutex<HashMap<String, Service>>>,
    /// Held for a whole `start`, so two at once can't both find the port free.
    starting: Arc<Mutex<()>>,
}

#[derive(Clone, Serialize)]
struct ServiceReady {
    id: String,
    port: u16,
    url: String,
    /// The process we spawned and manage — the one `stop` kills. Only the first
    /// announcement carries it; a later port refinement from the log reader has no
    /// handle to the child, so it sends `None` and the UI keeps what it has.
    pid: Option<u32>,
}

#[derive(Clone, Serialize)]
struct ServiceLog {
    id: String,
    line: String,
}

#[derive(Clone, Serialize)]
struct ServiceExit {
    id: String,
    code: i32,
    /// Which run ended: a restart keeps the id.
    pid: u32,
}

/// Why a server did not start. `busy` is set when something else has its port.
#[derive(Clone, Serialize, Debug)]
pub struct StartError {
    message: String,
    busy: Option<Busy>,
}

#[derive(Clone, Serialize, Debug)]
pub struct Busy {
    port: u16,
    /// Who has it, for a person: a server's folder, or a program and its PID.
    by: String,
    /// What to stop to free it. Empty when that is unknown, or OctoShell itself.
    pids: Vec<u32>,
    /// The project names no port, so ours is a guess it may not need.
    guessed: bool,
}

impl From<String> for StartError {
    fn from(message: String) -> Self {
        StartError { message, busy: None }
    }
}

/// What to do about a port that something else has.
#[derive(Default)]
pub struct Consent {
    /// The processes the user agreed to stop, as `Busy` named them.
    stop: Vec<u32>,
    /// Start without the port being free.
    anyway: bool,
}

/// The port a service gets: the project's OWN port, always. `hint` (explicit or
/// from .env), else 3000.
///
/// We deliberately do NOT hunt for a free port. Shifting a busy 3000 to 3001 made
/// every consumer guess which port a server actually landed on — QA opened the
/// wrong URL, a frontend called an API that had moved. A dev server is only useful
/// on the port its project expects. A stale server from the same folder is
/// replaced; anything else on the port stays until the user says to stop it.
fn service_port(hint: Option<u16>) -> u16 {
    hint.filter(|p| *p != 0).unwrap_or(3000)
}

/// Whether nothing listens on `port`. Every local address, because a server on
/// `[::1]` leaves 127.0.0.1 free to bind, and one on 127.0.0.1 leaves 0.0.0.0.
/// Windows lets all four bind beside a Node server, which listens on both kinds
/// of address with one socket, so there the list of listeners is asked too.
fn port_is_free(port: u16) -> bool {
    use std::io::ErrorKind::{AddrNotAvailable, Unsupported};
    if cfg!(windows) && !pids_on_port(port).is_empty() {
        return false;
    }
    ["127.0.0.1", "0.0.0.0", "::1", "::"].iter().all(|a| match TcpListener::bind((*a, port)) {
        Ok(_) => true,
        // No IPv6 on this machine.
        Err(e) => matches!(e.kind(), AddrNotAvailable | Unsupported),
    })
}

/// A socket outlives its process for a moment.
fn wait_until_free(port: u16) -> bool {
    for _ in 0..30 {
        if port_is_free(port) {
            return true;
        }
        thread::sleep(std::time::Duration::from_millis(100));
    }
    port_is_free(port)
}

/// The port a package.json script hard-codes, e.g. `"dev": "next dev -p 3001"`.
///
/// Plenty of projects pin their port in the script rather than in .env, and a CLI
/// flag BEATS the `PORT` env var we inject — so without reading this we'd assume
/// the wrong port: report the wrong URL, and refuse to start over a port this
/// project never wanted. Recognises `-p N`,
/// `--port N`, `--port=N` and a leading `PORT=N`.
fn script_port_hint(cwd: &str, command: &str) -> Option<u16> {
    let c = command.trim();
    let name = if c == "npm start" {
        "start"
    } else {
        c.strip_prefix("npm run ")?.split_whitespace().next()?
    };
    let text = std::fs::read_to_string(Path::new(cwd).join("package.json")).ok()?;
    let json = serde_json::from_str::<serde_json::Value>(&text).ok()?;
    let script = json.get("scripts")?.get(name)?.as_str()?;

    let tokens: Vec<&str> = script.split_whitespace().collect();
    for (i, tok) in tokens.iter().enumerate() {
        let val = if *tok == "-p" || *tok == "--port" {
            tokens.get(i + 1).copied()
        } else if let Some(v) = tok.strip_prefix("--port=") {
            Some(v)
        } else if let Some(v) = tok.strip_prefix("PORT=") {
            Some(v)
        } else {
            None
        };
        if let Some(p) = val.and_then(|v| v.trim().parse::<u16>().ok()).filter(|p| *p != 0) {
            return Some(p);
        }
    }
    None
}

/// The project's own `PORT=` from its .env files. We inject `PORT` into the
/// child's environment, and an injected env var BEATS dotenv (dotenv never
/// overrides existing vars) — so if the project declares a port, we must use it
/// as the allocation hint or we silently override the port the app expects.
fn env_port_hint(cwd: &str) -> Option<u16> {
    for f in [".env.local", ".env.development.local", ".env.development", ".env"] {
        let Ok(text) = std::fs::read_to_string(Path::new(cwd).join(f)) else {
            continue;
        };
        for line in text.lines() {
            let line = line.trim();
            let Some(rest) = line.strip_prefix("PORT") else { continue };
            let Some(v) = rest.trim_start().strip_prefix('=') else { continue };
            let v = v.trim().trim_matches('"').trim_matches('\'');
            if let Ok(p) = v.parse::<u16>() {
                if p > 0 {
                    return Some(p);
                }
            }
        }
    }
    None
}

/// If `command` invokes an npm script the project doesn't have, swap in the best
/// script it DOES have (dev → start → serve → preview). Callers (the
/// orchestrator's review blocks in particular) guess "npm run dev" for every
/// repo; a backend that only defines "start" then dies with `Missing script:
/// "dev"` instead of coming up.
fn fix_npm_script(cwd: &str, command: &str) -> String {
    let c = command.trim();
    let requested = if c == "npm start" {
        Some("start")
    } else if let Some(rest) = c.strip_prefix("npm run ") {
        rest.split_whitespace().next()
    } else {
        None
    };
    let Some(req) = requested else { return command.into() };
    let Ok(text) = std::fs::read_to_string(Path::new(cwd).join("package.json")) else {
        return command.into();
    };
    let Ok(json) = serde_json::from_str::<serde_json::Value>(&text) else {
        return command.into();
    };
    let Some(scripts) = json.get("scripts").and_then(|s| s.as_object()) else {
        return command.into();
    };
    if scripts.contains_key(req) {
        return command.into();
    }
    for cand in ["dev", "start", "serve", "preview"] {
        if scripts.contains_key(cand) {
            return if cand == "start" {
                "npm start".into()
            } else {
                format!("npm run {cand}")
            };
        }
    }
    command.into()
}

/// The dependency-install command for a JS project, chosen by its lockfile
/// (npm / pnpm / yarn / bun). Defaults to `npm install`.
fn install_command(cwd: &str) -> &'static str {
    let dir = Path::new(cwd);
    if dir.join("pnpm-lock.yaml").exists() {
        "pnpm install"
    } else if dir.join("yarn.lock").exists() {
        "yarn install"
    } else if dir.join("bun.lockb").exists() {
        "bun install"
    } else {
        "npm install"
    }
}

/// True when a directory is absent or has no entries. A `git worktree add` leaves
/// an EMPTY `node_modules` in some setups (and a never-installed repo has one too),
/// so a bare `.exists()` check isn't enough — an empty dir still means "install me".
fn dir_missing_or_empty(path: &Path) -> bool {
    match std::fs::read_dir(path) {
        Ok(mut entries) => entries.next().is_none(),
        Err(_) => true, // missing / unreadable
    }
}

/// Wrap a server command so it FIRST installs dependencies when they're missing.
/// A JS project (has `package.json`) with no — or an EMPTY — `node_modules` (the
/// norm for a fresh `git worktree`, which never inherits them) would otherwise
/// crash on its first import (e.g. `ERR_MODULE_NOT_FOUND`). Returns `command`
/// unchanged when there's nothing to guard. We decide here (not with a runtime
/// `if not exist`, which can't tell an empty dir from a populated one) and, when an
/// install is needed, prepend it UNCONDITIONALLY. Its output streams through the
/// same stdout pipe, so the user sees progress.
fn with_install_guard(cwd: &str, command: &str) -> String {
    if cwd.is_empty() {
        return command.into();
    }
    let dir = Path::new(cwd);
    if !dir.join("package.json").exists() || !dir_missing_or_empty(&dir.join("node_modules")) {
        return command.into();
    }
    let install = install_command(cwd);
    #[cfg(windows)]
    {
        format!("echo octoshell: installing dependencies ({install})... && {install} && ( {command} )")
    }
    #[cfg(not(windows))]
    {
        format!("echo 'octoshell: installing dependencies ({install})...'; {install} || exit 1; {command}")
    }
}

/// Pull a bound port out of a typical dev-server log line (e.g.
/// "Local:   http://localhost:5173/"). Lets us report the URL the server ACTUALLY
/// bound — covering frameworks that ignore `PORT` or auto-increment on conflict.
fn parse_port(line: &str) -> Option<u16> {
    let lower = line.to_lowercase();
    for marker in ["localhost:", "127.0.0.1:", "0.0.0.0:"] {
        if let Some(idx) = lower.find(marker) {
            let rest = &line[idx + marker.len()..];
            let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
            if let Ok(p) = digits.parse::<u16>() {
                if p > 0 {
                    return Some(p);
                }
            }
        }
    }
    None
}

/// The process on `port`, when it is not one of our servers.
fn who_has(port: u16, guessed: bool) -> Busy {
    let me = std::process::id();
    let found: Vec<PortInfo> = list_ports().into_iter().filter(|p| p.port == port).collect();
    let by = match found.as_slice() {
        [] => "another program".to_string(),
        some if some.iter().any(|p| p.pid == me) => "OctoShell itself".to_string(),
        some => some.iter().map(|p| format!("{} (PID {})", p.process, p.pid)).collect::<Vec<_>>().join(", "),
    };
    let pids = if found.iter().any(|p| p.pid == me) { vec![] } else { found.iter().map(|p| p.pid).collect() };
    Busy { port, by, pids, guessed }
}

impl From<Busy> for StartError {
    fn from(b: Busy) -> Self {
        StartError { message: format!("Port {} is in use by {}. OctoShell left it running.", b.port, b.by), busy: Some(b) }
    }
}

impl ServiceManager {
    pub fn start(
        &self,
        app: AppHandle,
        id: String,
        cwd: String,
        command: String,
        port_hint: Option<u16>,
        consent: Consent,
    ) -> Result<u16, StartError> {
        let _starting = self.starting.lock().unwrap_or_else(|e| e.into_inner());
        // Repair a guessed npm script against the project's real package.json.
        let fixed = fix_npm_script(&cwd, &command);
        if fixed != command {
            let _ = app.emit(
                "service://log",
                ServiceLog {
                    id: id.clone(),
                    line: format!("octoshell: `{command}` is not in this package's scripts — running `{fixed}` instead"),
                },
            );
        }
        // A fresh worktree (or a never-installed repo) has no node_modules, so the
        // server would crash on its first import. Auto-install first when missing.
        let command = with_install_guard(&cwd, &fixed);

        // Port precedence: an explicit request, then the port the start script
        // pins (a CLI flag overrides our injected PORT, so it wins), then .env,
        // then the 3000 default.
        let hint = port_hint
            .or_else(|| script_port_hint(&cwd, &fixed))
            .or_else(|| env_port_hint(&cwd));
        let port = service_port(hint);
        self.make_room(&app, &id, &cwd, port, hint.is_none(), &consent)?;
        // Started over someone else's port, it does not have it.
        let owned = if consent.anyway && !port_is_free(port) { 0 } else { port };

        // The command is a shell line ("npm run dev"); npm/next are shims, so run
        // it through the platform shell rather than spawning the binary directly.
        #[cfg(windows)]
        let mut cmd = {
            let mut c = Command::new("cmd");
            c.arg("/c").arg(&command);
            c
        };
        #[cfg(not(windows))]
        let mut cmd = {
            let mut c = Command::new("sh");
            c.arg("-c").arg(&command);
            c
        };

        if !cwd.is_empty() {
            cmd.current_dir(&cwd);
        }
        // Inject the assigned port; most node servers honour PORT.
        cmd.env("PORT", port.to_string())
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        // No console window; its own process group so `stop` can end the tree.
        platform::background(&mut cmd);

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("could not start service `{command}`: {e}"))?;
        let pid = child.id();
        // Tie it (and whatever it spawns) to OctoShell's lifetime.
        crate::jobctl::add(pid);
        let stdout = child.stdout.take().ok_or("no stdout pipe".to_string())?;
        let stderr = child.stderr.take().ok_or("no stderr pipe".to_string())?;
        // Shared "detected bound port" (0 = not yet): BOTH stdout and stderr race
        // to parse the first bound-URL line (many dev servers print their banner
        // on stderr), and the first hit across either stream wins.
        let port_detected = Arc::new(AtomicU16::new(0));
        self.services
            .lock()
            .unwrap()
            .insert(id.clone(), Service { child, port: owned, detected: port_detected.clone(), cwd });

        // Announce the injected port immediately so callers (review mode) have a
        // URL to hit; the stdout reader may refine it if the server prints another.
        let _ = app.emit(
            "service://ready",
            ServiceReady {
                id: id.clone(),
                port,
                url: format!("http://localhost:{port}"),
                pid: Some(pid),
            },
        );

        // stderr: stream as logs AND detect the bound port (banner often here).
        spawn_log_reader(
            app.clone(),
            id.clone(),
            Box::new(stderr),
            port_detected.clone(),
            port,
        );
        // stdout: stream logs, refine the bound port, and reap the child on EOF.
        let services = self.services.clone();
        spawn_stdout_reader(app, id, Box::new(stdout), port_detected, port, pid, services);

        Ok(port)
    }

    /// Free `port` for a server in `cwd`: stop our own earlier ones from that
    /// folder, and what the user agreed to. Anything else there is an error that
    /// says who it is, and nothing of theirs is touched.
    fn make_room(&self, app: &AppHandle, id: &str, cwd: &str, port: u16, guessed: bool, consent: &Consent) -> Result<(), StartError> {
        let say = |line: String| {
            let _ = app.emit("service://log", ServiceLog { id: id.to_string(), line });
        };
        let (mut ours, mut theirs) = (Vec::new(), None);
        for (k, s) in self.services.lock().unwrap().iter() {
            let agreed = consent.stop.contains(&s.child.id());
            if k == id || agreed || (same_dir(&s.cwd, cwd) && (s.port == port || s.holds(port))) {
                ours.push((k.clone(), s.cwd.clone()));
            } else if s.holds(port) {
                theirs = Some(Busy { port, by: format!("the server in {}", s.cwd), pids: vec![s.child.id()], guessed });
            }
        }
        // Before anything is stopped, so a refused restart keeps what it had.
        if let Some(busy) = theirs.filter(|_| !consent.anyway) {
            return Err(busy.into());
        }
        let mut freed = !ours.is_empty();
        for (other, dir) in ours {
            if other != id {
                say(format!("octoshell: stopping the server in {dir} — it was serving port {port}"));
            }
            self.stop(&other);
        }
        if !consent.stop.is_empty() {
            // Still there, and still the ones that were named.
            for pid in pids_on_port(port).into_iter().filter(|p| consent.stop.contains(p) && *p != std::process::id()) {
                say(format!("octoshell: stopping pid {pid} — it was using port {port}"));
                platform::kill_tree(pid);
                freed = true;
            }
        }
        if consent.anyway || port_is_free(port) || (freed && wait_until_free(port)) {
            return Ok(());
        }
        Err(who_has(port, guessed).into())
    }

    pub fn stop(&self, id: &str) {
        // Take the entry OUT under the lock and let the guard go BEFORE killing.
        // `if let Some(s) = lock().remove(..)` would hold the lock for the whole
        // body — across kill_tree and wait() — and the service's own stdout reader
        // needs this same lock to reap the process the moment its pipe closes.
        // Held that way, the two block on each other, and when the caller is the
        // UI thread (starting a server over a port a managed one already holds)
        // the window freezes.
        let entry = self.services.lock().unwrap().remove(id);
        if let Some(mut s) = entry {
            // The service runs as `cmd /c <command>` (or `sh -c`), so `child` is the
            // WRAPPER shell — killing only it leaves the real server (node/etc.) alive
            // and still holding its port. Kill the whole process TREE by pid, then
            // reap the handle. (Windows: taskkill /T; Unix: process-group kill.)
            platform::kill_tree(s.child.id());
            let _ = s.child.kill();
            let _ = s.child.wait();
        }
    }
}

/// Try to pull a bound port out of one log line. On the first successful parse
/// across EITHER stream (guarded by the shared `detected` flag), emit
/// `service://ready` with the real port. First hit wins; later lines are ignored.
fn maybe_emit_port(
    line: &str,
    detected: &AtomicU16,
    app: &AppHandle,
    id: &str,
    announced_port: u16,
) {
    if detected.load(Ordering::Relaxed) != 0 {
        return;
    }
    let Some(p) = parse_port(line) else { return }; // parse_port only yields p > 0
    // Claim the win atomically (0 → p) — the other stream may parse the same
    // instant; whoever swaps first owns the detection.
    if detected
        .compare_exchange(0, p, Ordering::Relaxed, Ordering::Relaxed)
        .is_err()
    {
        return;
    }
    if p != announced_port {
        // The server bound a different port than we injected (it ignores PORT or
        // auto-incremented).
        let _ = app.emit(
            "service://ready",
            ServiceReady { id: id.to_string(), port: p, url: format!("http://localhost:{p}"), pid: None },
        );
    }
}

/// A plain log-draining reader (used for stderr): emit each line and share in the
/// port-detection race (banners are often on stderr), but never reap.
fn spawn_log_reader(
    app: AppHandle,
    id: String,
    stream: Box<dyn Read + Send>,
    port_detected: Arc<AtomicU16>,
    announced_port: u16,
) {
    thread::spawn(move || {
        for line in BufReader::new(stream).lines() {
            let Ok(l) = line else { break };
            maybe_emit_port(&l, &port_detected, &app, &id, announced_port);
            if app
                .emit("service://log", ServiceLog { id: id.clone(), line: l })
                .is_err()
            {
                return; // WebView gone
            }
        }
    });
}

/// The stdout reader owns reaping: it streams logs (sharing the port-detection
/// race with stderr), then on EOF removes the child, waits for its exit code,
/// and emits `service://exit`.
fn spawn_stdout_reader(
    app: AppHandle,
    id: String,
    stream: Box<dyn Read + Send>,
    port_detected: Arc<AtomicU16>,
    announced_port: u16,
    pid: u32,
    services: Arc<Mutex<HashMap<String, Service>>>,
) {
    thread::spawn(move || {
        for line in BufReader::new(stream).lines() {
            let Ok(l) = line else { break };
            maybe_emit_port(&l, &port_detected, &app, &id, announced_port);
            if app
                .emit("service://log", ServiceLog { id: id.clone(), line: l })
                .is_err()
            {
                return;
            }
        }
        // stdout closed → process is finishing. Reap it (unless already stopped, or
        // replaced by a restart under the same id).
        // Same rule as `stop`: out of the map first, lock released, then wait.
        let entry = {
            let mut map = services.lock().unwrap();
            if map.get(&id).is_some_and(|s| s.child.id() == pid) { map.remove(&id) } else { None }
        };
        let code = match entry {
            Some(mut s) => s.child.wait().ok().and_then(|st| st.code()).unwrap_or(-1),
            None => -1,
        };
        let _ = app.emit("service://exit", ServiceExit { id, code, pid });
    });
}

// Both of these block: freeing a port shells out to netstat and taskkill, and
// stopping waits for a process tree to die. A SYNCHRONOUS tauri command runs on
// the main thread, so that wait would be paid by the window. `async` puts them
// on the async runtime instead, where a slow kill costs nothing on screen.
#[tauri::command]
pub async fn service_start(
    app: AppHandle,
    manager: State<'_, ServiceManager>,
    id: String,
    cwd: String,
    command: String,
    port: Option<u16>,
    stop: Vec<u32>,
    anyway: bool,
) -> Result<u16, StartError> {
    manager.start(app, id, cwd, command, port, Consent { stop, anyway })
}

#[tauri::command]
pub async fn service_stop(manager: State<'_, ServiceManager>, id: String) -> Result<(), String> {
    manager.stop(&id);
    Ok(())
}

/// One listening TCP port, with the process holding it (best-effort name).
#[derive(Serialize, Clone)]
pub struct PortInfo {
    port: u16,
    pid: u32,
    process: String,
}

/// Run a command with no console window (Windows), capturing stdout.
fn capture(program: &str, args: &[&str]) -> Option<String> {
    platform::capture(program, args)
}

/// Every (port, pid) that listens, from `netstat -ano`. Without `-p tcp`, which
/// leaves out IPv6, where most Node servers listen. A listener is known by its
/// empty far end: the word for its state is in the language of Windows.
#[cfg(windows)]
fn listeners() -> Vec<(u16, u32)> {
    let text = capture("netstat", &["-ano"]).unwrap_or_default();
    let mut out = Vec::new();
    for line in text.lines() {
        // Proto Local Foreign State PID
        let f: Vec<&str> = line.split_whitespace().collect();
        if f.len() < 5 || f[0] != "TCP" || !f[2].ends_with(":0") {
            continue;
        }
        let port = f[1].rsplit(':').next().and_then(|p| p.parse::<u16>().ok());
        if let (Some(port), Ok(pid)) = (port, f[f.len() - 1].parse::<u32>()) {
            if pid != 0 && !out.contains(&(port, pid)) {
                out.push((port, pid));
            }
        }
    }
    out
}

/// PIDs currently LISTENING on `port`.
#[cfg(windows)]
fn pids_on_port(port: u16) -> Vec<u32> {
    listeners().into_iter().filter(|(p, _)| *p == port).map(|(_, pid)| pid).collect()
}

/// PIDs currently LISTENING on `port` (Unix: `lsof`, which macOS ships in
/// `/usr/sbin`). One `-i` filter — several are OR'd together by lsof, which
/// would list every listener on the machine.
#[cfg(not(windows))]
fn pids_on_port(port: u16) -> Vec<u32> {
    let Some(text) = capture("lsof", &["-nP", "-t", &format!("-iTCP:{port}"), "-sTCP:LISTEN"]) else { return vec![] };
    text.lines().filter_map(|l| l.trim().parse::<u32>().ok()).collect()
}

/// Every LISTENING TCP port on the machine, with its owning process. Powers the
/// Ports panel — so the user can see and kill whatever holds a port (e.g. a stale
/// dev server on 3000). Deduped by (port, pid), sorted by port.
#[tauri::command(async)] // asks other programs, so not on the window's thread
pub fn list_ports() -> Vec<PortInfo> {
    #[cfg(windows)]
    {
        // PID → image name, from one tasklist call (CSV, no header).
        let mut names: HashMap<u32, String> = HashMap::new();
        if let Some(tl) = capture("tasklist", &["/fo", "csv", "/nh"]) {
            for line in tl.lines() {
                let cols: Vec<&str> = line.split("\",\"").collect();
                if cols.len() >= 2 {
                    let name = cols[0].trim_matches('"').to_string();
                    if let Ok(pid) = cols[1].trim_matches('"').trim().parse::<u32>() {
                        names.insert(pid, name);
                    }
                }
            }
        }
        let mut out: Vec<PortInfo> = listeners()
            .into_iter()
            .map(|(port, pid)| PortInfo { port, pid, process: names.get(&pid).cloned().unwrap_or_else(|| "?".into()) })
            .collect();
        out.sort_by(|a, b| a.port.cmp(&b.port).then(a.pid.cmp(&b.pid)));
        out
    }
    #[cfg(not(windows))]
    {
        let Some(text) = capture("lsof", &["-nP", "-iTCP", "-sTCP:LISTEN"]) else { return vec![] };
        let mut seen = std::collections::HashSet::new();
        let mut out: Vec<PortInfo> = Vec::new();
        for line in text.lines().skip(1) {
            let f: Vec<&str> = line.split_whitespace().collect();
            if f.len() >= 9 {
                let pid = f[1].parse::<u32>().ok();
                let port = f[8].rsplit(':').next().and_then(|p| p.parse::<u16>().ok());
                if let (Some(pid), Some(port)) = (pid, port) {
                    if seen.insert((port, pid)) {
                        out.push(PortInfo { port, pid, process: f[0].to_string() });
                    }
                }
            }
        }
        out.sort_by(|a, b| a.port.cmp(&b.port).then(a.pid.cmp(&b.pid)));
        out
    }
}

/// Kill those of `pids` that still listen on `port`: the ones the Ports panel
/// showed next to its button. Returns the count killed.
#[tauri::command(async)]
pub fn kill_port(port: u16, pids: Vec<u32>) -> Result<u32, String> {
    let pids: Vec<u32> = pids_on_port(port).into_iter().filter(|p| pids.contains(p)).collect();
    if pids.is_empty() {
        return Ok(0);
    }
    let mut killed = 0;
    for pid in pids {
        if platform::kill_pid(pid) {
            killed += 1;
        }
    }
    Ok(killed)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The Ports panel and `make_room` both rely on the platform's port→pid
    /// lookup (`netstat` on Windows, `lsof` elsewhere). Bind a real socket and
    /// make sure both paths find THIS process on it.
    #[test]
    fn finds_the_process_listening_on_a_port() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().unwrap().port();
        let me = std::process::id();

        assert!(pids_on_port(port).contains(&me), "pids_on_port({port}) missed pid {me}");
        let listed = list_ports();
        assert!(
            listed.iter().any(|p| p.port == port && p.pid == me),
            "list_ports() has no ({port}, {me}) entry: {:?}",
            listed.iter().map(|p| (p.port, p.pid)).collect::<Vec<_>>()
        );
        drop(listener);
    }

    #[test]
    fn a_port_is_busy_whichever_address_holds_it() {
        for addr in ["127.0.0.1:0", "0.0.0.0:0", "[::1]:0", "[::]:0"] {
            let Ok(held) = TcpListener::bind(addr) else { continue }; // no IPv6 here
            let port = held.local_addr().unwrap().port();
            assert!(!port_is_free(port), "{addr} went unseen");
            assert!(pids_on_port(port).contains(&std::process::id()), "{addr} has no owner");
            let busy = who_has(port, false);
            assert!(busy.pids.is_empty(), "OctoShell must not offer to stop itself");
            drop(held);
            assert!(wait_until_free(port), "{addr} did not come free");
        }
    }

    #[test]
    fn a_folder_is_the_same_however_it_is_written() {
        assert!(same_dir("C:\\x\\y", "C:/x/y/"));
        assert!(!same_dir("/repo", "/repo/.octoshell/worktrees/a"));
    }

    #[test]
    fn port_hints_are_read_from_scripts_and_env() {
        let dir = std::env::temp_dir().join(format!("octoshell-port-hints-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("package.json"), r#"{"scripts":{"dev":"next dev -p 3007","start":"node s.js"}}"#).unwrap();
        std::fs::write(dir.join(".env"), "PORT=4321\n").unwrap();
        let cwd = dir.to_string_lossy().to_string();
        assert_eq!(script_port_hint(&cwd, "npm run dev"), Some(3007));
        assert_eq!(script_port_hint(&cwd, "npm start"), None);
        assert_eq!(env_port_hint(&cwd), Some(4321));
        assert_eq!(fix_npm_script(&cwd, "npm run serve"), "npm run dev");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
