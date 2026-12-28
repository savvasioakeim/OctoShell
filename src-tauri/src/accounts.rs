//! Whether an agent has an account to work with, for the first steps. Only the
//! yes or no leaves here: the CLI's answer also names the person and their plan.

use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::Duration;

use crate::platform;

#[derive(serde::Serialize)]
pub struct Accounts {
    /// "in", "out", "missing", or "unknown" when the CLI gave no answer, as an old one.
    claude: &'static str,
    codex: bool,
}

#[tauri::command(async)]
pub fn agent_accounts(claude_dir: Option<String>, codex_dir: Option<String>) -> Accounts {
    let codex_dir = codex_dir
        .filter(|d| !d.is_empty())
        .map(PathBuf::from)
        .or_else(|| platform::home_dir().map(|h| h.join(".codex")));
    Accounts {
        claude: claude(claude_dir),
        // Where Codex keeps its login. Asking its CLI means a download through npx.
        codex: codex_dir.is_some_and(|d| d.join("auth.json").is_file()),
    }
}

fn claude(config_dir: Option<String>) -> &'static str {
    if !platform::which_cmd("claude") {
        return "missing";
    }
    match ask_claude(config_dir) {
        Some(true) => "in",
        Some(false) => "out",
        None => "unknown",
    }
}

fn ask_claude(config_dir: Option<String>) -> Option<bool> {
    let mut cmd = Command::new(crate::agent::CLAUDE_BIN);
    cmd.args(["auth", "status", "--json"]).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
    match config_dir.filter(|d| !d.is_empty()) {
        Some(d) => cmd.env("CLAUDE_CONFIG_DIR", d),
        None => cmd.env_remove("CLAUDE_CONFIG_DIR"),
    };
    if let Some(dir) = platform::neutral_dir() {
        cmd.current_dir(dir);
    }
    platform::background(&mut cmd);
    let mut child = cmd.spawn().ok()?;
    let mut out = child.stdout.take()?;
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut text = String::new();
        let _ = std::io::Read::read_to_string(&mut out, &mut text);
        let _ = tx.send(text);
    });
    let text = rx.recv_timeout(Duration::from_secs(20)).ok();
    if text.is_none() {
        platform::kill_tree(child.id());
    }
    let _ = child.wait();
    signed_in(&text?)
}

fn signed_in(answer: &str) -> Option<bool> {
    serde_json::from_str::<serde_json::Value>(answer.trim()).ok()?["loggedIn"].as_bool()
}

#[cfg(test)]
mod tests {
    use super::signed_in;

    #[test]
    fn only_a_clear_answer_counts() {
        assert_eq!(signed_in("{\n  \"loggedIn\": true,\n  \"authMethod\": \"claude.ai\"\n}\n"), Some(true));
        assert_eq!(signed_in(r#"{"loggedIn": false}"#), Some(false));
        assert_eq!(signed_in("error: unknown command 'status'"), None);
        assert_eq!(signed_in("{}"), None);
    }
}
