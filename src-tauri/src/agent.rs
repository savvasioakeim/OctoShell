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

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::approval::ApprovalBridge;
use crate::platform;

#[cfg(windows)]
const CLAUDE_BIN: &str = "claude.exe";
#[cfg(not(windows))]
const CLAUDE_BIN: &str = "claude";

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

/// Thread-safe registry of in-flight agent runs, keyed by session id, so a run
/// can be cancelled and a new turn replaces any stale one.
#[derive(Default, Clone)]
pub struct AgentManager {
    runs: Arc<Mutex<HashMap<String, Child>>>,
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
        services_script: Option<String>,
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
            let mut servers = if sandboxed {
                serde_json::Map::new()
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
            if !servers.is_empty() {
                args.push("--mcp-config".into());
                args.push(serde_json::json!({ "mcpServers": servers }).to_string());
            }
            if !settings.is_empty() {
                args.push("--settings".into());
                args.push(serde_json::Value::Object(settings).to_string());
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
        thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                match line {
                    Ok(l) if l.trim().is_empty() => continue,
                    Ok(l) => {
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
            let _ = app.emit("agent://done", AgentDone { id, code, error });
        });

        Ok(())
    }

    pub fn cancel(&self, id: &str) -> Result<(), String> {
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
) -> Result<(), String> {
    manager.send(
        app, id, prompt, cwd, resume, model, provider,
        approval.unwrap_or(false), bridge.port(), bridge.script_path(), bridge.token(), config_dir,
        effort, skills_off.unwrap_or_default(),
        // Default ON: a new client that does not send the flag still gets the
        // protection, which is the safe way round for a permission guard.
        guard_protected_folders.unwrap_or(true),
        bridge.services_script_path(),
    )
}

#[tauri::command]
pub fn agent_cancel(manager: State<'_, AgentManager>, id: String) -> Result<(), String> {
    manager.cancel(&id)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The CLI takes `--settings` once, so the skill overrides and the approval
    /// allow-list have to survive being folded into the same object. A shallow
    /// insert used to drop whichever `permissions` block arrived first, which lost
    /// the allow-list silently — the turn ran, just without asking anything.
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
