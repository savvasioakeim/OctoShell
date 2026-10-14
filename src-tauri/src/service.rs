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
use std::path::{Path, PathBuf};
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
    /// The folder it runs in. A start in another folder (a sibling worktree of
    /// the same project) never stops it; see `launch`.
    cwd: String,
    /// The port the server says it bound (0 until its log shows one). Shared
    /// with its log readers. A server that ignores `PORT` binds somewhere else,
    /// and that port needs the same protection as the injected one.
    bound: Arc<AtomicU16>,
    /// The script shell written for it when its npm script pins a port it was
    /// moved off (see `Repin::NpmShell`). Deleted when the service ends.
    npm_shell: Option<PathBuf>,
}

impl Service {
    fn holds(&self, port: u16) -> bool {
        self.port == port || self.bound.load(Ordering::Relaxed) == port
    }
}

/// Thread-safe registry of running services, keyed by a caller-chosen id (one
/// service per id; starting again replaces the old one).
#[derive(Default, Clone)]
pub struct ServiceManager {
    services: Arc<Mutex<HashMap<String, Service>>>,
    /// Ports handed out but not yet owned by a spawned child, so two concurrent
    /// starts can't both grab the same "free" port between allocation and bind.
    reserved: Arc<Mutex<HashSet<u16>>>,
    /// Held by a start from choosing its port until its service is registered,
    /// so two starts at once can't both read the same port as free.
    starting: Arc<Mutex<()>>,
}

/// What `launch` hands back to `start`: the running child's port, pid, pipes
/// and its shared "bound port" slot.
struct Launched {
    port: u16,
    pid: u32,
    stdout: std::process::ChildStdout,
    stderr: std::process::ChildStderr,
    bound: Arc<AtomicU16>,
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
}

/// The port a service gets: the project's OWN port, always. `hint` (explicit or
/// from .env), else 3000.
///
/// We deliberately do NOT hunt for a free port. Shifting a busy 3000 to 3001 made
/// every consumer guess which port a server actually landed on — QA opened the
/// wrong URL, a frontend called an API that had moved, and the "free" bind-test
/// raced the child's real bind anyway. A dev server is only useful on the port its
/// project expects, so instead of moving ours out of the way we clear the port
/// (see `free_port`): the newest start wins and the stale server dies. The one
/// exception is a server OctoShell runs for another folder, e.g. a sibling
/// worktree of the same project: that one keeps its port and the new start moves
/// up (see `ServiceManager::start`).
fn service_port(hint: Option<u16>) -> u16 {
    hint.filter(|p| *p != 0).unwrap_or(3000)
}

/// Make `port` available by killing whatever still listens on it, and say so.
/// Every kill is announced on the service log — silently taking a port from
/// another process is exactly the kind of invisible action that costs debugging
/// time later. Returns the log lines describing what was stopped.
fn free_port(port: u16) -> Vec<String> {
    let mut notes = Vec::new();
    if TcpListener::bind(("127.0.0.1", port)).is_ok() {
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

/// One folder, however it's spelled: forward slashes, no trailing slash, any
/// case (the same rule as `samePath` in the webview's service store).
fn same_folder(a: &str, b: &str) -> bool {
    let norm = |p: &str| p.replace('\\', "/").trim_end_matches('/').to_lowercase();
    norm(a) == norm(b)
}

/// The port a package.json script hard-codes, e.g. `"dev": "next dev -p 3001"`.
///
/// Plenty of projects pin their port in the script rather than in .env, and a CLI
/// flag BEATS the `PORT` env var we inject — so without reading this we'd assume
/// the wrong port: report the wrong URL, and (worse) "free" a port this project
/// never wanted, killing whatever legitimately owned it. Recognises `-p N`,
/// `--port N`, `--port=N` and `PORT=N` (see `pinned_ports`).
fn script_port_hint(cwd: &str, command: &str) -> Option<u16> {
    let (scripts, name) = npm_scripts(cwd, command)?;
    pinned_ports(scripts.get(&name)?.as_str()?).first().map(|(_, p)| *p)
}

/// The package.json scripts, when `command` runs one of them with npm
/// (`npm start` or `npm run <name>`), and that one's name.
fn npm_scripts(cwd: &str, command: &str) -> Option<(serde_json::Map<String, serde_json::Value>, String)> {
    let c = command.trim();
    let name = if c == "npm start" {
        "start"
    } else {
        c.strip_prefix("npm run ")?.split_whitespace().next()?
    };
    let text = std::fs::read_to_string(Path::new(cwd).join("package.json")).ok()?;
    let json = serde_json::from_str::<serde_json::Value>(&text).ok()?;
    let scripts = json.get("scripts")?.as_object()?.clone();
    scripts.contains_key(name).then(|| (scripts, name.to_string()))
}

/// Every port a command line pins (`-p N`, `--port N`, `--port=N`, `PORT=N`),
/// with the byte range of the number in `line`.
fn pinned_ports(line: &str) -> Vec<(std::ops::Range<usize>, u16)> {
    // Whitespace-separated tokens with their byte offsets.
    let mut tokens: Vec<(usize, &str)> = Vec::new();
    let mut start = None;
    for (i, ch) in line.char_indices() {
        match (ch.is_whitespace(), start) {
            (true, Some(s)) => {
                tokens.push((s, &line[s..i]));
                start = None;
            }
            (false, None) => start = Some(i),
            _ => {}
        }
    }
    if let Some(s) = start {
        tokens.push((s, &line[s..]));
    }
    let mut out = Vec::new();
    for (i, (at, tok)) in tokens.iter().enumerate() {
        let val = if *tok == "-p" || *tok == "--port" {
            tokens.get(i + 1).copied()
        } else if let Some(v) = tok.strip_prefix("--port=") {
            Some((at + "--port=".len(), v))
        } else if let Some(v) = tok.strip_prefix("PORT=") {
            Some((at + "PORT=".len(), v))
        } else {
            None
        };
        if let Some((vat, v)) = val {
            // `PORT="3000"` is a pin too: the number sits inside the quotes.
            let lead = v.len() - v.trim_start_matches(['"', '\'']).len();
            let num = v.trim_matches(['"', '\'']);
            if let Some(p) = num.parse::<u16>().ok().filter(|p| *p != 0) {
                out.push((vat + lead..vat + lead + num.len(), p));
            }
        }
    }
    out
}

/// `line` with every pin of port `from` changed to `to`, or None when it pins
/// none.
fn repin(line: &str, from: u16, to: u16) -> Option<String> {
    let hits: Vec<_> = pinned_ports(line).into_iter().filter(|(_, p)| *p == from).collect();
    if hits.is_empty() {
        return None;
    }
    let mut out = line.to_string();
    for (range, _) in hits.into_iter().rev() {
        out.replace_range(range, &to.to_string());
    }
    Some(out)
}

/// How a start on a moved port gets past a pin of the port it moved off. A pin
/// beats the `PORT` we inject (a CLI flag wins, and `PORT=N` in a script resets
/// it), so the pin itself has to change.
enum Repin {
    /// The command line pins it: run this rewritten line instead.
    Command(String),
    /// An npm script pins it: run the npm command as is, with npm running its
    /// scripts through this shell script (`npm_config_script_shell`). It swaps a
    /// pinned script for the rewritten one, so npm's pre and post scripts, its
    /// environment and any args after `--` stay as they were.
    NpmShell(String),
}

/// None when nothing pins `wanted`, so `PORT` alone moves the server.
fn repin_plan(cwd: &str, command: &str, wanted: u16, port: u16) -> Option<Repin> {
    if let Some(c) = repin(command, wanted, port) {
        return Some(Repin::Command(c));
    }
    let (scripts, _) = npm_scripts(cwd, command)?;
    // Every script that pins it, not only the one asked for: `predev` may run
    // another one. Longest first, so a script that starts with another's whole
    // text matches as itself.
    let mut swaps: Vec<(String, String)> = scripts
        .values()
        .filter_map(|v| v.as_str())
        .filter_map(|body| Some((body.to_string(), repin(body, wanted, port)?)))
        .collect();
    if swaps.is_empty() {
        return None;
    }
    swaps.sort_by(|a, b| b.0.len().cmp(&a.0.len()));
    let quote = |t: &str| format!("'{}'", t.replace('\'', r"'\''"));
    let (mut vars, mut cases) = (String::new(), String::new());
    for (i, (from, to)) in swaps.iter().enumerate() {
        vars.push_str(&format!("O{i}={}\nN{i}={}\n", quote(from), quote(to)));
        // npm appends the args after `--` to the script, hence the prefix match.
        cases.push_str(&format!("    \"$O{i}\"*) set -- -c \"$N{i}${{2#\"$O{i}\"}}\" ;;\n"));
    }
    Some(Repin::NpmShell(format!(
        "#!/bin/sh\n\
         # OctoShell: npm runs this dev server's scripts through this shell, and a\n\
         # script that pins port {wanted} runs with port {port} instead.\n\
         {vars}\
         if [ \"$1\" = \"-c\" ]; then\n  case \"$2\" in\n{cases}  esac\nfi\n\
         exec /bin/sh \"$@\"\n"
    )))
}

/// Write `text` as service `id`'s npm script shell, runnable by this user only.
fn write_npm_shell(id: &str, text: &str) -> std::io::Result<PathBuf> {
    #[cfg(windows)]
    {
        let _ = (id, text);
        Err(std::io::Error::new(
            std::io::ErrorKind::Unsupported,
            "npm on Windows runs scripts through cmd, which this rewrite doesn't cover",
        ))
    }
    #[cfg(not(windows))]
    {
        use std::os::unix::fs::PermissionsExt;
        let dir = platform::scratch_dir().join("npm-shell");
        std::fs::create_dir_all(&dir)?;
        let name: String = id
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() || c == '-' { c } else { '_' })
            .collect();
        let path = dir.join(format!("{name}.sh"));
        std::fs::write(&path, text)?;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700))?;
        Ok(path)
    }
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
    /// The first port above `port`, within [`FOREIGN_SHIFT_MAX`], that is neither
    /// reserved by one of our services nor bound by anything else.
    fn next_free_above(&self, port: u16) -> Option<u16> {
        let reserved = self.reserved.lock().unwrap().clone();
        ((port + 1)..=(port.saturating_add(FOREIGN_SHIFT_MAX)))
            .find(|c| !reserved.contains(c) && TcpListener::bind(("127.0.0.1", *c)).is_ok())
    }

    /// "Never stop a server OctoShell didn't start": if `port` is held by a
    /// process we don't manage, return the next free port above it (skipping our
    /// own reservations) plus the log lines saying so. A free `port` comes back
    /// unchanged. If nothing is free within [`FOREIGN_SHIFT_MAX`], `port` is
    /// returned and the child's bind failure will say the rest.
    fn shift_off_foreign(&self, port: u16) -> (u16, Vec<String>) {
        let mut notes = Vec::new();
        if TcpListener::bind(("127.0.0.1", port)).is_ok() {
            return (port, notes);
        }
        let holders = pids_on_port(port);
        let who = if holders.is_empty() {
            "an unknown process".to_string()
        } else {
            format!("pid {}", holders.iter().map(|p| p.to_string()).collect::<Vec<_>>().join(", "))
        };
        if let Some(candidate) = self.next_free_above(port) {
            notes.push(format!(
                "octoshell: port {port} is held by {who}, which OctoShell did not start — leaving it alone and using port {candidate} instead"
            ));
            return (candidate, notes);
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
        let log = |line: String| {
            let _ = app.emit("service://log", ServiceLog { id: id.clone(), line });
        };
        let Launched { port, pid, stdout, stderr, bound } =
            self.launch(&id, &cwd, &command, port_hint, keep_foreign, &log)?;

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

        // `bound` is the shared "detected bound port" (0 = not yet): BOTH stdout
        // and stderr race to parse the first bound-URL line (many dev servers
        // print their banner on stderr), the first hit across either stream wins,
        // and stdout's reaper reads it back to release the refined port on exit.
        // stderr: stream as logs AND detect the bound port (banner often here).
        spawn_log_reader(
            app.clone(),
            id.clone(),
            Box::new(stderr),
            bound.clone(),
            port,
            self.reserved.clone(),
        );
        // stdout: stream logs, refine the bound port, and reap the child on EOF.
        let services = self.services.clone();
        let reserved = self.reserved.clone();
        spawn_stdout_reader(app, id, Box::new(stdout), bound, port, services, reserved);

        Ok(port)
    }

    /// Everything in `start` up to a registered, running child: pick the port,
    /// clear or step around whatever holds it, and spawn. `log` gets each line
    /// for the service log. Starts run one at a time through here.
    fn launch(
        &self,
        id: &str,
        cwd: &str,
        command: &str,
        port_hint: Option<u16>,
        keep_foreign: bool,
        log: &dyn Fn(String),
    ) -> Result<Launched, String> {
        // From the port choice to the registration below, no other start may
        // look: it would see the port we're about to take as free.
        let _one_at_a_time = self.starting.lock().unwrap();

        // One service per id: replace any existing run.
        self.stop(id);

        // Repair a guessed npm script against the project's real package.json.
        let fixed = fix_npm_script(cwd, command);
        if fixed != command {
            log(format!("octoshell: `{command}` is not in this package's scripts — running `{fixed}` instead"));
        }

        // The project's own port, always — then clear it, so starting a server
        // replaces whatever was on that port instead of drifting to another one.
        // Port precedence: an explicit request, then the port the start script
        // pins (a CLI flag overrides our injected PORT, so it wins), then .env,
        // then the 3000 default.
        let wanted = service_port(
            port_hint
                .or_else(|| script_port_hint(cwd, &fixed))
                .or_else(|| env_port_hint(cwd)),
        );
        let port = wanted;
        // A MANAGED service already on this port in ANOTHER folder (a sibling
        // worktree of the same project, which asks for the same port) keeps
        // running: this start moves to the next free port instead, announced.
        // "On this port" counts the port it bound as well as the one we gave it.
        let sibling: Option<String> = self
            .services
            .lock()
            .unwrap()
            .values()
            .find(|s| s.holds(port) && !same_folder(&s.cwd, cwd))
            .map(|s| s.cwd.clone());
        let shifted = sibling.map(|dir| {
            let (chosen, line) = match self.next_free_above(port) {
                Some(candidate) => (
                    candidate,
                    format!(
                        "octoshell: port {port} is in use by the server OctoShell started in {dir}. Leaving it running and using port {candidate} instead"
                    ),
                ),
                None => (
                    port,
                    format!(
                        "octoshell: port {port} is in use by the server OctoShell started in {dir}, and no free port was found up to {}. The server will likely fail to bind",
                        port.saturating_add(FOREIGN_SHIFT_MAX)
                    ),
                ),
            };
            log(line);
            chosen
        });
        // Retire any MANAGED service already on this port in THIS folder through
        // `stop`, so its bookkeeping (map entry, reservation) is cleaned up rather
        // than leaving a zombie entry pointing at a process free_port would just kill.
        let stale: Vec<String> = self
            .services
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, s)| s.holds(port) && same_folder(&s.cwd, cwd))
            .map(|(k, _)| k.clone())
            .collect();
        for other in stale {
            log(format!("octoshell: stopping `{other}` — it was serving port {port}"));
            self.stop(&other);
        }
        // Whatever else still holds the port is NOT ours. Two policies, the
        // user's choice (Settings → Workspace): the original "newest start wins"
        // (stop it, announced), or "never stop a server OctoShell didn't start"
        // (move to the next free port, announced) — for people whose own dev
        // server is deliberately on that port, e.g. under manual testing, while a
        // worktree that copied the same `.env` asks for it too.
        // A port taken from a sibling is already settled: never free it, since
        // what holds it is the sibling's server.
        let port = if let Some(p) = shifted {
            p
        } else if keep_foreign {
            let (chosen, notes) = self.shift_off_foreign(port);
            notes.into_iter().for_each(log);
            chosen
        } else {
            free_port(port).into_iter().for_each(log);
            port
        };
        self.reserved.lock().unwrap().insert(port);

        // On a moved port, a pin in the command or its npm script would still send
        // the server to the port it was moved off. Rewrite the pin.
        let mut run = fixed.clone();
        let mut npm_shell: Option<PathBuf> = None;
        match if port != wanted { repin_plan(cwd, &fixed, wanted, port) } else { None } {
            Some(Repin::Command(c)) => {
                log(format!("octoshell: `{fixed}` pins port {wanted}, so running `{c}` instead"));
                run = c;
            }
            Some(Repin::NpmShell(text)) => match write_npm_shell(id, &text) {
                Ok(path) => {
                    log(format!("octoshell: `{fixed}` pins port {wanted}, so npm runs it with port {port} instead"));
                    npm_shell = Some(path);
                }
                Err(e) => log(format!(
                    "octoshell: `{fixed}` pins port {wanted} and OctoShell could not move it to {port} ({e}). The server will likely fail to bind"
                )),
            },
            None => {}
        }
        // A fresh worktree (or a never-installed repo) has no node_modules, so the
        // server would crash on its first import. Auto-install first when missing.
        let command = with_install_guard(cwd, &run);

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
            cmd.current_dir(cwd);
        }
        if let Some(path) = &npm_shell {
            cmd.env("npm_config_script_shell", path);
        }
        // Inject the assigned port; most node servers honour PORT.
        cmd.env("PORT", port.to_string())
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        // No console window; its own process group so `stop` can end the tree.
        platform::background(&mut cmd);

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                self.reserved.lock().unwrap().remove(&port);
                if let Some(path) = &npm_shell {
                    let _ = std::fs::remove_file(path);
                }
                return Err(format!("could not start service `{command}`: {e}"));
            }
        };
        let pid = child.id();
        // Tie it (and whatever it spawns) to OctoShell's lifetime.
        crate::jobctl::add(pid);
        let stdout = child.stdout.take().ok_or("no stdout pipe")?;
        let stderr = child.stderr.take().ok_or("no stderr pipe")?;
        let bound = Arc::new(AtomicU16::new(0));
        self.services.lock().unwrap().insert(
            id.to_string(),
            Service { child, port, cwd: cwd.to_string(), bound: bound.clone(), npm_shell },
        );
        // KEEP the reservation for the service's whole lifetime. A node dev server
        // takes a second or two to actually bind, so dropping it here let a second
        // start that fired in that window see the port as "free" and hand it out
        // again — both children then got PORT=3000 and the second died with
        // EADDRINUSE. The reservation is released in `stop` and when the process
        // exits (the reaper in `spawn_stdout_reader`).
        Ok(Launched { port, pid, stdout, stderr, bound })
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
            if let Some(path) = &s.npm_shell {
                let _ = std::fs::remove_file(path);
            }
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
        let entry = services.lock().unwrap().remove(&id);
        let code = match entry {
            Some(mut s) => {
                reserved.lock().unwrap().remove(&s.port);
                if let Some(path) = &s.npm_shell {
                    let _ = std::fs::remove_file(path);
                }
                s.child.wait().ok().and_then(|st| st.code()).unwrap_or(-1)
            }
            None => -1,
        };
        // Also release the refined port, if either stream detected a different one.
        let refined = port_detected.load(Ordering::Relaxed);
        if refined != 0 {
            reserved.lock().unwrap().remove(&refined);
        }
        let _ = app.emit("service://exit", ServiceExit { id, code });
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
    let Some(text) = capture("netstat", &["-ano", "-p", "tcp"]) else { return vec![] };
    let mut pids = Vec::new();
    for line in text.lines() {
        let f: Vec<&str> = line.split_whitespace().collect();
        // Proto Local Foreign State PID
        if f.len() >= 5 && f[3].eq_ignore_ascii_case("LISTENING") {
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
        let Some(text) = capture("netstat", &["-ano", "-p", "tcp"]) else { return vec![] };
        let mut seen: HashSet<(u16, u32)> = HashSet::new();
        let mut out: Vec<PortInfo> = Vec::new();
        for line in text.lines() {
            let f: Vec<&str> = line.split_whitespace().collect();
            if f.len() >= 5 && f[3].eq_ignore_ascii_case("LISTENING") {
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
    fn folders_compare_by_path_not_spelling() {
        assert!(same_folder("/repo/wt-a", "/repo/wt-a/"));
        assert!(same_folder("C:\\Repo\\wt-a", "c:/repo/wt-a"));
        assert!(!same_folder("/repo/wt-a", "/repo/wt-b"));
    }

    /// A sibling worktree's start moves to the first port above the project's
    /// that nothing holds: not one we reserved, not one something else bound.
    #[test]
    fn next_free_port_skips_reserved_and_bound_ports() {
        let mgr = ServiceManager::default();
        // Find a run of four free ports to work in.
        let base = (20000u16..60000)
            .step_by(7)
            .find(|b| (0..4).all(|i| TcpListener::bind(("127.0.0.1", b + i)).is_ok()))
            .expect("four free ports in a row");
        let _held = TcpListener::bind(("127.0.0.1", base + 1)).unwrap();
        mgr.reserved.lock().unwrap().insert(base + 2);
        assert_eq!(mgr.next_free_above(base), Some(base + 3));
    }

    #[test]
    fn a_moved_port_rewrites_every_pin_of_the_old_one() {
        assert_eq!(repin("next dev -p 4617", 4617, 4618).as_deref(), Some("next dev -p 4618"));
        assert_eq!(repin("vite --port 4617 --host", 4617, 4618).as_deref(), Some("vite --port 4618 --host"));
        assert_eq!(repin("astro dev --port=4617", 4617, 4618).as_deref(), Some("astro dev --port=4618"));
        assert_eq!(repin("PORT=4617 node server.js", 4617, 4618).as_deref(), Some("PORT=4618 node server.js"));
        assert_eq!(repin("cross-env PORT=\"4617\" next dev", 4617, 4618).as_deref(), Some("cross-env PORT=\"4618\" next dev"));
        // Only the pin of the port being moved off: another port stays.
        assert_eq!(repin("api -p 9000 && web -p 4617", 4617, 4618).as_deref(), Some("api -p 9000 && web -p 4618"));
        assert_eq!(repin("node server.js", 4617, 4618), None);
        assert_eq!(repin("next dev -p 3000", 4617, 4618), None);
    }

    /// Scratch folders for a test, each with `files` written in it.
    fn scratch(tag: &str, names: &[&str], files: &[(&str, &str)]) -> (std::path::PathBuf, Vec<String>) {
        let root = std::env::temp_dir().join(format!("octoshell-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let dirs = names
            .iter()
            .map(|n| {
                let d = root.join(n);
                std::fs::create_dir_all(d.join("node_modules")).unwrap();
                std::fs::write(d.join("node_modules").join(".keep"), "").unwrap();
                for (f, text) in files {
                    std::fs::write(d.join(f), text).unwrap();
                }
                d.to_string_lossy().to_string()
            })
            .collect();
        (root, dirs)
    }

    /// The first of `n` free ports in a row.
    fn free_run(n: u16) -> u16 {
        (20000u16..60000)
            .step_by(13)
            .find(|b| (0..n).all(|i| TcpListener::bind(("127.0.0.1", b + i)).is_ok()))
            .expect("free ports in a row")
    }

    #[test]
    fn a_pin_is_moved_in_the_command_or_through_npm() {
        let (root, dirs) = scratch(
            "repin-plan",
            &["wt"],
            &[("package.json", r#"{"scripts":{"predev":"node gen.js","dev":"PORT=4617 node server.js","start":"next start -p 4617","serve":"node s.js"}}"#)],
        );
        let cwd = &dirs[0];
        // The command's own pin is rewritten in place.
        assert!(matches!(repin_plan(cwd, "next dev -p 4617", 4617, 4618), Some(Repin::Command(c)) if c == "next dev -p 4618"));
        // An npm script's pin goes through the script shell, for every pinned script.
        let Some(Repin::NpmShell(sh)) = repin_plan(cwd, "npm run dev", 4617, 4618) else { panic!("no npm shell") };
        assert!(sh.contains("='PORT=4617 node server.js'\n") && sh.contains("='PORT=4618 node server.js'\n"), "{sh}");
        assert!(sh.contains("='next start -p 4618'\n"), "{sh}");
        assert!(!sh.contains("gen.js"), "{sh}");
        // Nothing pins 4617 for these: PORT alone moves them.
        assert!(repin_plan(cwd, "node s.js", 4617, 4618).is_none());
        assert!(repin_plan(cwd, "npm run dev", 3000, 3001).is_none());
        let _ = std::fs::remove_dir_all(&root);
    }

    /// Every running service's port, keyed by its folder's last component.
    #[cfg(not(windows))]
    fn ports_by_folder(mgr: &ServiceManager) -> Vec<(String, u16)> {
        let mut v: Vec<_> = mgr
            .services
            .lock()
            .unwrap()
            .values()
            .map(|s| (s.cwd.rsplit('/').next().unwrap().to_string(), s.port))
            .collect();
        v.sort();
        v
    }

    #[cfg(not(windows))]
    fn stop_all(mgr: &ServiceManager) {
        let ids: Vec<String> = mgr.services.lock().unwrap().keys().cloned().collect();
        for id in ids {
            mgr.stop(&id);
        }
    }

    /// Two sibling worktrees starting at the same moment, while a third already
    /// holds the project's port, get two different free ports. `sleep` never
    /// binds, so only the reservation keeps them apart. Without the start lock
    /// the two can read the same port as free (3 of 5 runs failed that way).
    #[cfg(not(windows))]
    #[test]
    fn concurrent_sibling_starts_get_distinct_ports() {
        let base = free_run(4);
        let env = format!("PORT={base}\n");
        let (root, dirs) = scratch("concurrent", &["wt-a", "wt-b", "wt-c"], &[(".env", &env)]);
        let mgr = ServiceManager::default();
        let quiet = |_: String| {};
        let a = mgr.launch("a", &dirs[0], "sleep 30", None, false, &quiet).unwrap();
        assert_eq!(a.port, base);
        for _ in 0..40 {
            let barrier = Arc::new(std::sync::Barrier::new(2));
            let ports: Vec<u16> = ["b", "c"]
                .iter()
                .zip([dirs[1].clone(), dirs[2].clone()])
                .map(|(id, cwd)| {
                    let (mgr, barrier) = (mgr.clone(), barrier.clone());
                    let id = id.to_string();
                    thread::spawn(move || {
                        barrier.wait();
                        mgr.launch(&id, &cwd, "sleep 30", None, false, &|_| {}).unwrap().port
                    })
                })
                .collect::<Vec<_>>()
                .into_iter()
                .map(|h| h.join().unwrap())
                .collect();
            assert_ne!(ports[0], ports[1], "both siblings got port {}", ports[0]);
            assert!(ports.iter().all(|p| (base + 1..=base + 2).contains(p)), "{ports:?}");
            // wt-a was never stopped.
            assert_eq!(ports_by_folder(&mgr)[0], ("wt-a".to_string(), base));
            mgr.stop("b");
            mgr.stop("c");
        }
        stop_all(&mgr);
        let _ = std::fs::remove_dir_all(&root);
    }

    /// A server that ignored PORT and bound another port keeps that port too: a
    /// start in another folder that wants it moves on instead of freeing it.
    #[cfg(not(windows))]
    #[test]
    fn a_siblings_detected_port_is_protected() {
        let base = free_run(4);
        let (root, dirs) = scratch("detected", &["wt-a", "wt-b"], &[]);
        let mgr = ServiceManager::default();
        let a = mgr.launch("a", &dirs[0], "sleep 30", Some(base), false, &|_| {}).unwrap();
        // What maybe_emit_port records when wt-a's log says it bound base + 1.
        a.bound.store(base + 1, Ordering::Relaxed);
        mgr.reserved.lock().unwrap().insert(base + 1);
        let lines = Mutex::new(Vec::new());
        let b = mgr
            .launch("b", &dirs[1], "sleep 30", Some(base + 1), false, &|l| lines.lock().unwrap().push(l))
            .unwrap();
        assert_eq!(b.port, base + 2);
        assert_eq!(ports_by_folder(&mgr), vec![("wt-a".to_string(), base), ("wt-b".to_string(), base + 2)]);
        let lines = lines.into_inner().unwrap();
        assert!(lines.iter().any(|l| l.contains(&format!("port {} is in use by the server OctoShell started in", base + 1))), "{lines:?}");
        stop_all(&mgr);
        let _ = std::fs::remove_dir_all(&root);
    }

    /// A sibling whose npm script pins the port runs on its new port through npm
    /// itself: `predev` runs first and the script gets npm's environment and its
    /// args. The same folder still replaces its own server. Needs npm and node.
    #[cfg(not(windows))]
    #[test]
    fn a_sibling_with_a_pinned_script_runs_on_its_new_port() {
        if Command::new("npm").arg("--version").output().is_err() {
            eprintln!("npm not found, skipping");
            return;
        }
        let base = free_run(4);
        let pkg = format!(
            r#"{{"name":"t25","version":"1.0.0","scripts":{{"predev":"node gen.js","dev":"PORT={base} node check.js"}}}}"#
        );
        let gen = r#"require("fs").writeFileSync("made.json", JSON.stringify(process.env.npm_lifecycle_event))"#;
        let check = r#"console.log("ran", process.env.PORT, require("./made.json"), process.env.npm_lifecycle_event, process.argv.slice(2).join(" "))"#;
        let (root, dirs) = scratch(
            "pinned",
            &["wt-a", "wt-b"],
            &[("package.json", &pkg), ("gen.js", gen), ("check.js", check)],
        );
        let mgr = ServiceManager::default();
        let a = mgr.launch("t25-pinned-a", &dirs[0], "npm run dev", None, false, &|_| {}).unwrap();
        assert_eq!(a.port, base);
        let lines = Mutex::new(Vec::new());
        let mut b = mgr
            .launch("t25-pinned-b", &dirs[1], "npm run dev -- extra", None, false, &|l| lines.lock().unwrap().push(l))
            .unwrap();
        assert_eq!(b.port, base + 1);
        let lines = lines.into_inner().unwrap();
        let want = format!("octoshell: `npm run dev -- extra` pins port {base}, so npm runs it with port {} instead", base + 1);
        assert!(lines.contains(&want), "{lines:?}");
        let mut out = String::new();
        b.stdout.read_to_string(&mut out).unwrap();
        // predev made made.json, and npm ran dev with its own environment and args.
        assert!(out.contains(&format!("ran {} predev dev extra", base + 1)), "{out}");
        let shell = platform::scratch_dir().join("npm-shell").join("t25-pinned-b.sh");
        assert!(shell.exists());
        mgr.stop("t25-pinned-b");
        assert!(!shell.exists(), "the npm shell outlived its service");
        // A second start in wt-a's own folder still replaces wt-a's server.
        let a2 = mgr.launch("t25-pinned-a2", &dirs[0], "sleep 30", Some(base), false, &|_| {}).unwrap();
        assert_eq!(a2.port, base);
        assert!(!mgr.services.lock().unwrap().contains_key("t25-pinned-a"));
        stop_all(&mgr);
        let _ = std::fs::remove_dir_all(&root);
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
