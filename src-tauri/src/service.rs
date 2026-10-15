//! Managed long-running services (dev servers and the like).
//!
//! Agents must NOT run blocking servers — a `npm run dev` never returns, so the
//! agent's turn hangs forever (and the orchestrator can't move on). And a user
//! juggling five Next apps shouldn't hand-pick ports. So OctoShell owns server
//! processes itself: it allocates a free port, injects it (`PORT` env), captures
//! the combined log stream, detects the actually-bound URL from the output, and
//! ties the process to the kill-on-close [`crate::jobctl`] job so it can't be
//! orphaned. Review mode and a future "Services" panel drive this.
//!
//! Events emitted (all carry the caller-chosen service `id`):
//!   * `service://ready` — `{ id, port, url }` once a bound port is known
//!   * `service://log`   — `{ id, line }` for each stdout/stderr line
//!   * `service://exit`  — `{ id, code }` when the process ends

use std::collections::{HashMap, HashSet};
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
    /// The port we injected/reserved for this service (released on stop/exit).
    port: u16,
    /// The port the log shows it actually bound, 0 until one shows up.
    detected: Arc<AtomicU16>,
    /// The checkout it runs in (see `checkout_root`). A start for the same port
    /// from another checkout (a second worktree of the project) is refused
    /// instead of stopping this one.
    root: String,
}

impl Service {
    /// Whether it holds `port`. Until the log shows a bound port it holds the
    /// one we injected. Once it shows another (Vite moving to 5173), the injected
    /// one only counts while something still listens there: the parsed port can
    /// be a wrong guess, such as a database URL printed first.
    fn holds(&self, port: u16) -> bool {
        match self.detected.load(Ordering::Relaxed) {
            0 => self.port == port,
            p if p == port => true,
            _ => self.port == port && !port_is_free(port),
        }
    }
}

/// The git checkout a folder belongs to (its worktree's top level), so a
/// server started from a subfolder counts as the same checkout. A folder
/// outside git stands for itself.
fn checkout_root(cwd: &str) -> String {
    if cwd.is_empty() {
        return String::new();
    }
    capture("git", &["-C", cwd, "rev-parse", "--show-toplevel"])
        .map(|o| o.trim().to_string())
        .filter(|o| !o.is_empty())
        .unwrap_or_else(|| cwd.to_string())
}

/// A folder path compared the way the file system does: separators, a trailing
/// slash and (macOS, Windows) case don't count.
fn same_dir(a: &str, b: &str) -> bool {
    let n = |p: &str| {
        let p = p.replace('\\', "/");
        let p = p.trim_end_matches('/');
        if cfg!(target_os = "linux") { p.to_string() } else { p.to_lowercase() }
    };
    n(a) == n(b)
}

/// The error `start` returns when another folder's managed server holds the
/// port: `port-busy:<port>:<its id>:<message>`. The window reads the id to offer
/// stopping that one.
fn port_busy_error(port: u16, other_id: &str, other_cwd: &str) -> String {
    format!(
        "port-busy:{port}:{other_id}:octoshell: port {port} is in use by the server running in {other_cwd}. OctoShell left it running. Stop that one in the Services panel first, or use it."
    )
}

/// Thread-safe registry of running services, keyed by a caller-chosen id (one
/// service per id; starting again replaces the old one).
#[derive(Default, Clone)]
pub struct ServiceManager {
    services: Arc<Mutex<HashMap<String, Service>>>,
    /// Ports handed out but not yet owned by a spawned child, so two concurrent
    /// starts can't both grab the same "free" port between allocation and bind.
    reserved: Arc<Mutex<HashSet<u16>>>,
    /// Held for a whole `start`, so two starts (two worktrees' agents at once)
    /// can't both pass the port check before either is in the map.
    start_lock: Arc<Mutex<()>>,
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
    /// The process that ended, so the window can ignore the exit of a run that
    /// a restart under the same id has already replaced.
    pid: u32,
}

/// The port a service gets: the project's OWN port, always. `hint` (explicit or
/// from .env), else 3000.
///
/// We deliberately do NOT hunt for a free port. Shifting a busy 3000 to 3001 made
/// every consumer guess which port a server actually landed on — QA opened the
/// wrong URL, a frontend called an API that had moved, and the "free" bind-test
/// raced the child's real bind anyway. A dev server is only useful on the port its
/// project expects, so instead of moving ours out of the way we clear the port
/// (see `free_port`): the newest start wins and the stale server dies.
fn service_port(hint: Option<u16>) -> u16 {
    hint.filter(|p| *p != 0).unwrap_or(3000)
}

/// Whether nothing listens on `port`, on any local address. Binding 127.0.0.1
/// alone isn't enough: on macOS that bind succeeds while another process
/// listens on IPv6 `*:port`, which is where most Node servers listen.
fn port_is_free(port: u16) -> bool {
    use std::net::{Ipv4Addr, Ipv6Addr};
    let v4 = [Ipv4Addr::LOCALHOST, Ipv4Addr::UNSPECIFIED];
    let v6 = [Ipv6Addr::LOCALHOST, Ipv6Addr::UNSPECIFIED];
    // Any refusal counts as taken (Windows reports a reserved or exclusive port
    // as PermissionDenied), except an address this machine doesn't have.
    let in_use = |r: std::io::Result<TcpListener>| {
        matches!(r, Err(e) if !matches!(e.kind(), std::io::ErrorKind::AddrNotAvailable | std::io::ErrorKind::Unsupported))
    };
    !v4.iter().any(|a| in_use(TcpListener::bind((*a, port)))) && !v6.iter().any(|a| in_use(TcpListener::bind((*a, port))))
}

/// Who listens on `port`, for a log line: "pid 123, 456" or "an unknown process".
fn holders_of(port: u16) -> String {
    let holders = pids_on_port(port);
    if holders.is_empty() {
        "an unknown process".to_string()
    } else {
        format!("pid {}", holders.iter().map(|p| p.to_string()).collect::<Vec<_>>().join(", "))
    }
}

/// Make `port` available by killing whatever still listens on it, and say so.
/// Every kill is announced on the service log — silently taking a port from
/// another process is exactly the kind of invisible action that costs debugging
/// time later. Returns the log lines describing what was stopped.
fn free_port(port: u16) -> Vec<String> {
    let mut notes = Vec::new();
    if port_is_free(port) {
        return notes; // already free
    }
    for pid in pids_on_port(port) {
        // The whole tree: a `npm run dev` holds the port via a grandchild.
        platform::kill_tree(pid);
        let killed = !pids_on_port(port).contains(&pid);
        notes.push(if killed {
            format!("octoshell: port {port} was in use by pid {pid} — stopped it to free the port")
        } else {
            format!("octoshell: port {port} is in use by pid {pid} and could NOT be freed — the server will likely fail to bind")
        });
    }
    if notes.is_empty() {
        notes.push(format!(
            "octoshell: port {port} looks busy but no owning process was found — the server may fail to bind"
        ));
    }
    notes
}

/// The port a package.json script hard-codes, e.g. `"dev": "next dev -p 3001"`.
///
/// Plenty of projects pin their port in the script rather than in .env, and a CLI
/// flag BEATS the `PORT` env var we inject — so without reading this we'd assume
/// the wrong port: report the wrong URL, and (worse) "free" a port this project
/// never wanted, killing whatever legitimately owned it. Recognises `-p N`,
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

/// How far above the project's own port to look for a free one before giving up
/// and letting the bind fail loudly. Small on purpose: a server ten ports away
/// from where its project expects it is a server nobody will find.
const FOREIGN_SHIFT_MAX: u16 = 10;

impl ServiceManager {
    /// "Never stop a server OctoShell didn't start": if `port` is held by a
    /// process we don't manage, return the next free port above it (skipping our
    /// own reservations) plus the log lines saying so. A free `port` comes back
    /// unchanged. If nothing is free within [`FOREIGN_SHIFT_MAX`], `port` is
    /// returned and the child's bind failure will say the rest.
    fn shift_off_foreign(&self, port: u16) -> (u16, Vec<String>) {
        let mut notes = Vec::new();
        if port_is_free(port) {
            return (port, notes);
        }
        let who = holders_of(port);
        let reserved = self.reserved.lock().unwrap().clone();
        for candidate in (port + 1)..=(port.saturating_add(FOREIGN_SHIFT_MAX)) {
            if reserved.contains(&candidate) {
                continue;
            }
            if port_is_free(candidate) {
                notes.push(format!(
                    "octoshell: port {port} is held by {who}, which OctoShell did not start — leaving it alone and using port {candidate} instead"
                ));
                return (candidate, notes);
            }
        }
        notes.push(format!(
            "octoshell: port {port} is held by {who} and no free port was found up to {} — the server will likely fail to bind",
            port.saturating_add(FOREIGN_SHIFT_MAX)
        ));
        (port, notes)
    }

    pub fn start(
        &self,
        app: AppHandle,
        id: String,
        cwd: String,
        command: String,
        port_hint: Option<u16>,
        keep_foreign: bool,
    ) -> Result<u16, String> {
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

        // The project's own port, always — then clear it, so starting a server
        // replaces whatever was on that port instead of drifting to another one.
        // Port precedence: an explicit request, then the port the start script
        // pins (a CLI flag overrides our injected PORT, so it wins), then .env,
        // then the 3000 default.
        let port = service_port(
            port_hint
                .or_else(|| script_port_hint(&cwd, &fixed))
                .or_else(|| env_port_hint(&cwd)),
        );
        // A managed server from another checkout on this port is another
        // worktree's (or project's) work: starting this one must not kill it. Say
        // who holds the port and leave both alone. Checked before this id's own
        // run is stopped, so a refused restart keeps the server it had.
        let _starting = self.start_lock.lock().unwrap_or_else(|e| e.into_inner());
        let root = checkout_root(&cwd);
        if let Some((other, other_root)) = self
            .services
            .lock()
            .unwrap()
            .iter()
            .find(|(k, s)| **k != id && s.holds(port) && !same_dir(&s.root, &root))
            .map(|(k, s)| (k.clone(), s.root.clone()))
        {
            return Err(port_busy_error(port, &other, &other_root));
        }
        // One service per id: replace any existing run.
        self.stop(&id);
        // Retire any MANAGED service already on this port through `stop`, so its
        // bookkeeping (map entry, reservation) is cleaned up rather than leaving a
        // zombie entry pointing at a process free_port would just kill.
        let stale: Vec<String> = self
            .services
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, s)| s.holds(port))
            .map(|(k, _)| k.clone())
            .collect();
        for other in stale {
            let _ = app.emit(
                "service://log",
                ServiceLog {
                    id: id.clone(),
                    line: format!("octoshell: stopping `{other}` — it was serving port {port}"),
                },
            );
            self.stop(&other);
        }
        // Whatever else still holds the port is NOT ours. Two policies, the
        // user's choice (Settings → Workspace): the original "newest start wins"
        // (stop it, announced), or "never stop a server OctoShell didn't start"
        // (move to the next free port, announced) — for people whose own dev
        // server is deliberately on that port, e.g. under manual testing, while a
        // worktree that copied the same `.env` asks for it too.
        // A port the start script pins (`next dev -p 3000`) can't move: the flag
        // beats the PORT we inject, so a shifted server would still bind the
        // held port and die. Say so instead of starting it.
        let pinned = port_hint.is_none() && script_port_hint(&cwd, &fixed) == Some(port);
        // Our own run under this id was just stopped: give its socket a moment
        // to close, or a restart would be refused over our own process.
        let free_soon = || {
            let until = std::time::Instant::now() + std::time::Duration::from_secs(1);
            while !port_is_free(port) {
                if std::time::Instant::now() >= until {
                    return false;
                }
                thread::sleep(std::time::Duration::from_millis(100));
            }
            true
        };
        if keep_foreign && pinned && !free_soon() {
            return Err(format!(
                "octoshell: port {port} is set in the start script and is held by {}, which OctoShell didn't start. OctoShell left it running. Stop that process (the Ports panel can), or change the port in the script.",
                holders_of(port)
            ));
        }
        let port = if keep_foreign {
            let (chosen, notes) = self.shift_off_foreign(port);
            for line in notes {
                let _ = app.emit("service://log", ServiceLog { id: id.clone(), line });
            }
            chosen
        } else {
            for line in free_port(port) {
                let _ = app.emit("service://log", ServiceLog { id: id.clone(), line });
            }
            port
        };
        self.reserved.lock().unwrap().insert(port);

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

        // Shared "detected bound port" (0 = not yet): BOTH stdout and stderr race
        // to parse the first bound-URL line (many dev servers print their banner
        // on stderr), the first hit across either stream wins, and stdout's
        // reaper reads it back to release the refined port on exit. The map
        // entry keeps it too, for the port checks above.
        let port_detected = Arc::new(AtomicU16::new(0));
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("could not start service `{command}`: {e}"))?;
        let pid = child.id();
        // Tie it (and whatever it spawns) to OctoShell's lifetime.
        crate::jobctl::add(pid);
        let stdout = child.stdout.take().ok_or("no stdout pipe")?;
        let stderr = child.stderr.take().ok_or("no stderr pipe")?;
        self.services
            .lock()
            .unwrap()
            .insert(id.clone(), Service { child, port, detected: port_detected.clone(), root });
        // KEEP the reservation for the service's whole lifetime. A node dev server
        // takes a second or two to actually bind, so dropping it here let a second
        // start that fired in that window see the port as "free" and hand it out
        // again — both children then got PORT=3000 and the second died with
        // EADDRINUSE. The reservation is released in `stop` and when the process
        // exits (the reaper below).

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
            self.reserved.clone(),
        );
        // stdout: stream logs, refine the bound port, and reap the child on EOF.
        let services = self.services.clone();
        let reserved = self.reserved.clone();
        spawn_stdout_reader(app, id, Box::new(stdout), port_detected, port, pid, services, reserved);

        Ok(port)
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
            self.reserved.lock().unwrap().remove(&s.port);
        }
    }
}

/// Try to pull a bound port out of one log line. On the first successful parse
/// across EITHER stream (guarded by the shared `detected` flag), reserve the
/// real port and emit `service://ready`. First hit wins; later lines are ignored.
fn maybe_emit_port(
    line: &str,
    detected: &AtomicU16,
    reserved: &Mutex<HashSet<u16>>,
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
        // auto-incremented). Reserve the real one too so we never hand it out.
        reserved.lock().unwrap().insert(p);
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
    reserved: Arc<Mutex<HashSet<u16>>>,
) {
    thread::spawn(move || {
        for line in BufReader::new(stream).lines() {
            let Ok(l) = line else { break };
            maybe_emit_port(&l, &port_detected, &reserved, &app, &id, announced_port);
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
    reserved: Arc<Mutex<HashSet<u16>>>,
) {
    thread::spawn(move || {
        for line in BufReader::new(stream).lines() {
            let Ok(l) = line else { break };
            maybe_emit_port(&l, &port_detected, &reserved, &app, &id, announced_port);
            if app
                .emit("service://log", ServiceLog { id: id.clone(), line: l })
                .is_err()
            {
                return;
            }
        }
        // stdout closed → process is finishing. Reap it (unless already stopped)
        // and release every port it held (the injected one and any refined one).
        // Same rule as `stop`: out of the map first, lock released, then wait.
        // Only this run's own entry: a restart may already have put a new one
        // under the same id.
        let entry = {
            let mut map = services.lock().unwrap();
            if map.get(&id).is_some_and(|s| s.child.id() == pid) {
                map.remove(&id)
            } else {
                None
            }
        };
        let code = match entry {
            Some(mut s) => {
                reserved.lock().unwrap().remove(&s.port);
                s.child.wait().ok().and_then(|st| st.code()).unwrap_or(-1)
            }
            None => -1,
        };
        // Also release the refined port, if either stream detected a different one.
        let refined = port_detected.load(Ordering::Relaxed);
        if refined != 0 {
            reserved.lock().unwrap().remove(&refined);
        }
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
    keep_foreign: Option<bool>,
) -> Result<u16, String> {
    manager.start(app, id, cwd, command, port, keep_foreign.unwrap_or(false))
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

/// PIDs currently LISTENING on `port` (Windows: parsed from `netstat -ano`).
#[cfg(windows)]
fn pids_on_port(port: u16) -> Vec<u32> {
    // No `-p tcp`: that lists IPv4 only, and most Node servers listen on IPv6.
    let Some(text) = capture("netstat", &["-ano"]) else { return vec![] };
    let mut pids = Vec::new();
    for line in text.lines() {
        let f: Vec<&str> = line.split_whitespace().collect();
        // Proto Local Foreign State PID
        if f.len() >= 5 && f[0].starts_with("TCP") && f[3].eq_ignore_ascii_case("LISTENING") {
            if f[1].rsplit(':').next().and_then(|p| p.parse::<u16>().ok()) == Some(port) {
                if let Ok(pid) = f[4].parse::<u32>() {
                    if pid != 0 && !pids.contains(&pid) {
                        pids.push(pid);
                    }
                }
            }
        }
    }
    pids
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
#[tauri::command]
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
        let Some(text) = capture("netstat", &["-ano"]) else { return vec![] };
        let mut seen: HashSet<(u16, u32)> = HashSet::new();
        let mut out: Vec<PortInfo> = Vec::new();
        for line in text.lines() {
            let f: Vec<&str> = line.split_whitespace().collect();
            if f.len() >= 5 && f[0].starts_with("TCP") && f[3].eq_ignore_ascii_case("LISTENING") {
                let port = f[1].rsplit(':').next().and_then(|p| p.parse::<u16>().ok());
                let pid = f[4].parse::<u32>().ok();
                if let (Some(port), Some(pid)) = (port, pid) {
                    if pid != 0 && seen.insert((port, pid)) {
                        let process = names.get(&pid).cloned().unwrap_or_else(|| "?".into());
                        out.push(PortInfo { port, pid, process });
                    }
                }
            }
        }
        out.sort_by(|a, b| a.port.cmp(&b.port).then(a.pid.cmp(&b.pid)));
        out
    }
    #[cfg(not(windows))]
    {
        let Some(text) = capture("lsof", &["-nP", "-iTCP", "-sTCP:LISTEN"]) else { return vec![] };
        let mut seen: HashSet<(u16, u32)> = HashSet::new();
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

/// Kill whatever process is LISTENING on `port` (all of them). Used by the Ports
/// panel's per-port kill button. Returns the count killed.
#[tauri::command]
pub fn kill_port(port: u16) -> Result<u32, String> {
    let pids = pids_on_port(port);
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

    #[test]
    fn a_port_held_on_ipv6_only_is_not_free() {
        let held = TcpListener::bind(("::", 0)).expect("bind ipv6");
        let port = held.local_addr().unwrap().port();
        // 127.0.0.1 alone still binds here on macOS; the check must not stop there.
        assert!(!port_is_free(port));
        drop(held);
    }

    #[test]
    fn same_dir_ignores_separators_and_trailing_slash() {
        assert!(same_dir("/a/b", "/a/b/"));
        assert!(same_dir("C:\\x\\y", "C:/x/y"));
        assert!(!same_dir("/repo", "/repo/.octoshell/worktrees/feat"));
    }

    #[test]
    fn a_subfolder_belongs_to_its_checkout() {
        let dir = env!("CARGO_MANIFEST_DIR");
        let root = checkout_root(dir);
        assert!(same_dir(&checkout_root(&format!("{dir}/src")), &root));
        assert!(!same_dir(&root, dir), "src-tauri should resolve to the repo root");
    }

    #[test]
    fn port_busy_error_carries_port_and_holder() {
        let e = port_busy_error(3000, "svc-1", "/repo/wt");
        let mut parts = e.splitn(4, ':');
        assert_eq!(parts.next(), Some("port-busy"));
        assert_eq!(parts.next(), Some("3000"));
        assert_eq!(parts.next(), Some("svc-1"));
        assert!(parts.next().unwrap().contains("/repo/wt"));
    }

    /// The Ports panel and `free_port` both rely on the platform's port→pid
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
