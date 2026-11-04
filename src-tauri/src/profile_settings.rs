//! The Hooks and settings tab: reads and writes a profile's own config files,
//! with a timestamped backup beside the file before every write, and asks each
//! CLI for its hooks the way its own `/hooks` menu lists them.
//!
//! - **Claude**: `settings.json` in `CLAUDE_CONFIG_DIR` (or `~/.claude`). The hook
//!   list comes from the CLI's `get_hooks_listing` control request.
//! - **Codex**: `hooks.json` in `CODEX_HOME` (or `~/.codex`). The hook list comes
//!   from `hooks/list` on `codex app-server`.
//! - **Both**: `octoshell-disabled-hooks.json` beside them. Neither CLI has a
//!   per-hook off switch in its file, so a hook turned off in OctoShell moves
//!   there, in the same shape as the `hooks` key, and turning it on moves it back.
//!
//! The webview decides what to write (and shows the diff first); this side only
//! takes whole files, refuses anything that isn't a JSON object, and refuses a
//! write when the file changed since the webview read it.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use serde::Serialize;
use serde_json::Value;

pub const DISABLED_FILE: &str = "octoshell-disabled-hooks.json";

/// How many backups of one file stay beside it. Settings can be saved often, and
/// each copy is the whole file.
const KEEP_BACKUPS: usize = 20;

/// Where a profile keeps its config: the profile's folder, or the CLI's own
/// default in the home folder for the Default profile.
fn profile_dir(kind: &str, config_dir: Option<&str>) -> Result<PathBuf, String> {
    if let Some(dir) = config_dir.filter(|d| !d.is_empty()) {
        return Ok(PathBuf::from(dir));
    }
    let home = crate::platform::home_dir().ok_or("no home folder")?;
    match kind {
        "claude" => Ok(home.join(".claude")),
        "codex" => Ok(home.join(".codex")),
        _ => Err(format!("unknown profile kind {kind}")),
    }
}

/// The only files this module touches, so the webview can't name any other path.
fn file_path(kind: &str, config_dir: Option<&str>, name: &str) -> Result<PathBuf, String> {
    let allowed = match kind {
        "claude" => name == "settings.json" || name == DISABLED_FILE,
        "codex" => name == "hooks.json" || name == DISABLED_FILE,
        _ => false,
    };
    if !allowed {
        return Err(format!("{name} isn't a file this editor writes for a {kind} profile"));
    }
    Ok(profile_dir(kind, config_dir)?.join(name))
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ProfileFile {
    pub path: String,
    /// None when the file doesn't exist yet.
    pub text: Option<String>,
}

#[tauri::command]
pub fn profile_file_read(kind: String, config_dir: Option<String>, name: String) -> Result<ProfileFile, String> {
    let path = file_path(&kind, config_dir.as_deref(), &name)?;
    let text = match std::fs::read_to_string(&path) {
        Ok(t) => Some(t),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(format!("couldn't read {}: {e}", path.display())),
    };
    Ok(ProfileFile { path: path.to_string_lossy().into_owned(), text })
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Saved {
    pub path: String,
    /// The copy of the file as it was, None when there was no file to copy.
    pub backup: Option<String>,
}

/// Write `text` to a profile file. `expected` is the file as the webview read it
/// (None for "no file"): if the file on disk differs, someone else (the CLI's own
/// `/model`, another window) wrote it since, and the write is refused rather than
/// undoing their change. The old file is copied to `<name>.bak-octoshell-<stamp>`
/// first, `stamp` being the local time the webview formatted (`20261014-153012`).
#[tauri::command]
pub fn profile_file_write(
    kind: String,
    config_dir: Option<String>,
    name: String,
    text: String,
    expected: Option<String>,
    stamp: String,
) -> Result<Saved, String> {
    let path = file_path(&kind, config_dir.as_deref(), &name)?;
    write_with_backup(&path, &text, expected.as_deref(), &stamp)
}

fn write_with_backup(path: &Path, text: &str, expected: Option<&str>, stamp: &str) -> Result<Saved, String> {
    if stamp.is_empty() || !stamp.chars().all(|c| c.is_ascii_digit() || c == '-') {
        return Err(format!("bad backup stamp {stamp:?}"));
    }
    match serde_json::from_str::<Value>(text) {
        Ok(Value::Object(_)) => {}
        Ok(_) => return Err("the file has to be one JSON object".into()),
        Err(e) => return Err(format!("not valid JSON: {e}")),
    }
    let dir = path.parent().ok_or("no folder for the file")?;
    if !dir.is_dir() {
        return Err(format!("the profile folder {} doesn't exist", dir.display()));
    }
    let current = match std::fs::read_to_string(path) {
        Ok(t) => Some(t),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(format!("couldn't read {}: {e}", path.display())),
    };
    if current.as_deref() != expected {
        return Err(format!(
            "{} changed on disk after this page read it. Reload and make the change again.",
            path.display()
        ));
    }
    let name = path.file_name().ok_or("no file name")?.to_string_lossy().into_owned();
    // A settings file that's a symlink (into a dotfiles repo, say) is written
    // through, not replaced, and both copies keep its permissions (it can hold
    // secrets in `env`).
    let real = match current {
        Some(_) => std::fs::canonicalize(path).map_err(|e| format!("couldn't resolve {}: {e}", path.display()))?,
        None => path.to_path_buf(),
    };
    let perms = std::fs::metadata(&real).ok().map(|m| m.permissions());
    let keep_perms = |p: &Path| {
        if let Some(perms) = &perms {
            let _ = std::fs::set_permissions(p, perms.clone());
        }
    };
    let backup = match &current {
        Some(old) => {
            let mut b = dir.join(format!("{name}.bak-octoshell-{stamp}"));
            let mut n = 2;
            while b.exists() {
                b = dir.join(format!("{name}.bak-octoshell-{stamp}-{n}"));
                n += 1;
            }
            std::fs::write(&b, old).map_err(|e| format!("couldn't write the backup {}: {e}", b.display()))?;
            keep_perms(&b);
            Some(b.to_string_lossy().into_owned())
        }
        None => None,
    };
    // Write beside it, then rename, so a crash mid-write never leaves the CLI a
    // half file to read.
    let real_dir = real.parent().ok_or("no folder for the file")?;
    let real_name = real.file_name().ok_or("no file name")?.to_string_lossy().into_owned();
    let tmp = real_dir.join(format!(".{real_name}.octoshell-tmp"));
    std::fs::write(&tmp, text).map_err(|e| format!("couldn't write {}: {e}", tmp.display()))?;
    keep_perms(&tmp);
    std::fs::rename(&tmp, &real).map_err(|e| format!("couldn't replace {}: {e}", real.display()))?;
    prune_backups(dir, &name);
    Ok(Saved { path: path.to_string_lossy().into_owned(), backup })
}

/// Drop this file's oldest backups past [`KEEP_BACKUPS`]. Only names this module
/// wrote; the stamp sorts them by time, and the file is written by then, so a
/// failure here costs a little disk and nothing else.
fn prune_backups(dir: &Path, name: &str) {
    let prefix = format!("{name}.bak-octoshell-");
    let Ok(read) = std::fs::read_dir(dir) else { return };
    let mut old: Vec<PathBuf> = read
        .filter_map(|e| e.ok())
        .filter(|e| e.file_name().to_string_lossy().starts_with(&prefix))
        .map(|e| e.path())
        .collect();
    if old.len() <= KEEP_BACKUPS {
        return;
    }
    old.sort();
    for p in &old[..old.len() - KEEP_BACKUPS] {
        let _ = std::fs::remove_file(p);
    }
}

/// What Claude Code's `/hooks` menu lists for a profile: its `settings.json` and
/// plugin hooks, each with the stored entry (`editable`) to find it by in the file.
#[tauri::command]
pub async fn claude_hooks_listing(config_dir: Option<String>) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || claude_listing(config_dir.as_deref()))
        .await
        .map_err(|e| format!("hooks read crashed: {e}"))?
}

/// Start `claude` with the profile's config, send it one `get_hooks_listing`
/// control request (no prompt, so no turn and no login needed) and kill it once
/// it has answered, or after 20 s.
/// - `--setting-sources user`: the profile's own file, not some project's. Given
///   last, it also wins over a wrapper that put its own in front.
/// - `disableAllHooks` keeps the profile's SessionStart hooks from running just
///   because we asked; it also marks every row `disabled`, which the tab ignores.
/// - `--strict-mcp-config` with no servers keeps MCP servers from starting.
fn claude_listing(config_dir: Option<&str>) -> Result<Value, String> {
    use std::io::{BufRead, BufReader, Write};

    let mut cmd = Command::new(crate::agent::CLAUDE_BIN);
    cmd.args([
        "-p",
        "--input-format", "stream-json",
        "--output-format", "stream-json",
        "--verbose",
        "--strict-mcp-config",
        "--setting-sources", "user",
        "--settings", r#"{"disableAllHooks":true}"#,
    ]);
    match config_dir.filter(|d| !d.is_empty()) {
        Some(dir) => cmd.env("CLAUDE_CONFIG_DIR", dir),
        None => cmd.env_remove("CLAUDE_CONFIG_DIR"),
    };
    crate::platform::scrub_nested_session_env(&mut cmd);
    if let Some(dir) = crate::platform::neutral_dir() {
        cmd.current_dir(dir);
    }
    cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
    crate::platform::hide_console(&mut cmd);
    let mut child = cmd.spawn().map_err(|e| format!("could not start claude: {e}"))?;

    let request = r#"{"type":"control_request","request_id":"octo-hooks","request":{"subtype":"get_hooks_listing"}}"#;
    // Held open until the answer is in: closing stdin ends the CLI.
    let mut stdin = child.stdin.take();
    if let Some(w) = stdin.as_mut() {
        let _ = writeln!(w, "{request}");
        let _ = w.flush();
    }
    let Some(stdout) = child.stdout.take() else {
        let _ = child.kill();
        let _ = child.wait();
        return Err("no stdout from claude".into());
    };
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
            if v.get("type").and_then(|t| t.as_str()) == Some("control_response")
                && v.pointer("/response/request_id").and_then(|i| i.as_str()) == Some("octo-hooks")
            {
                let _ = tx.send(v);
                return;
            }
        }
    });
    let answer = rx.recv_timeout(std::time::Duration::from_secs(20));
    let _ = child.kill();
    let _ = child.wait();
    drop(stdin);
    let v = answer.map_err(|_| "claude did not list its hooks within 20 s".to_string())?;
    let r = v.get("response").cloned().unwrap_or(Value::Null);
    if r.get("subtype").and_then(|s| s.as_str()) == Some("success") {
        Ok(r.get("response").cloned().unwrap_or(Value::Null))
    } else {
        Err(r.get("error").and_then(|e| e.as_str()).unwrap_or("claude refused the hooks request").to_string())
    }
}

/// What Codex lists for a profile's hooks (`hooks/list` on `codex app-server`),
/// run from an empty folder so no project's hooks mix in.
#[tauri::command]
pub async fn codex_hooks_listing(codex_home: Option<String>) -> Result<Value, String> {
    let home = profile_dir("codex", codex_home.as_deref())?;
    if !home.is_dir() {
        return Err(format!("no Codex home at {}", home.display()));
    }
    let home = home.to_string_lossy().into_owned();
    tauri::async_runtime::spawn_blocking(move || {
        let cwd = crate::platform::neutral_dir();
        crate::usage::codex_request(&home, "hooks/list", Some(serde_json::json!({})), cwd.as_deref())
    })
    .await
    .map_err(|e| format!("hooks read crashed: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("octo-profile-settings-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    /// Asks the installed `claude` about a throwaway profile. Ignored by default,
    /// run with `cargo test profile_settings -- --ignored`. It starts no turn.
    #[test]
    #[ignore]
    fn lists_a_throwaway_profiles_hooks() {
        let d = scratch("list");
        std::fs::write(
            d.join("settings.json"),
            r#"{"hooks":{"PreToolUse":[{"matcher":"Bash","hooks":[{"type":"command","command":"echo one"},{"type":"command","command":"echo two"}]}]}}"#,
        )
        .unwrap();
        let v = claude_listing(Some(d.to_str().unwrap())).unwrap();
        assert_eq!(v["hooks"].as_array().unwrap().len(), 2);
        assert_eq!(v["hooks"][0]["commandText"], "echo one");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn only_known_files() {
        assert!(file_path("claude", Some("/x"), "settings.json").is_ok());
        assert!(file_path("claude", Some("/x"), DISABLED_FILE).is_ok());
        assert!(file_path("claude", Some("/x"), "hooks.json").is_err());
        assert!(file_path("codex", Some("/x"), "hooks.json").is_ok());
        assert!(file_path("codex", Some("/x"), "config.toml").is_err());
        assert!(file_path("claude", Some("/x"), "../settings.json").is_err());
    }

    #[test]
    fn backs_up_then_writes() {
        let d = scratch("write");
        let f = d.join("settings.json");
        std::fs::write(&f, "{\"a\":1}\n").unwrap();
        let saved = write_with_backup(&f, "{\"a\":2}\n", Some("{\"a\":1}\n"), "20261014-120000").unwrap();
        assert_eq!(std::fs::read_to_string(&f).unwrap(), "{\"a\":2}\n");
        let b = saved.backup.unwrap();
        assert!(b.ends_with("settings.json.bak-octoshell-20261014-120000"));
        assert_eq!(std::fs::read_to_string(&b).unwrap(), "{\"a\":1}\n");
        // A second save in the same second keeps both backups.
        let again = write_with_backup(&f, "{\"a\":3}\n", Some("{\"a\":2}\n"), "20261014-120000").unwrap();
        assert!(again.backup.unwrap().ends_with("-120000-2"));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn keeps_only_the_newest_backups_of_that_file() {
        let d = scratch("prune");
        let f = d.join("settings.json");
        std::fs::write(&f, "{}").unwrap();
        let other = d.join("hooks.json.bak-octoshell-20200101-000000");
        std::fs::write(&other, "{}").unwrap();
        for i in 0..(KEEP_BACKUPS + 3) {
            let before = std::fs::read_to_string(&f).unwrap();
            let next = format!("{{\"n\":{i}}}");
            write_with_backup(&f, &next, Some(before.as_str()), &format!("20261014-1200{i:02}")).unwrap();
        }
        let kept: Vec<String> = std::fs::read_dir(&d)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|n| n.starts_with("settings.json.bak-octoshell-"))
            .collect();
        assert_eq!(kept.len(), KEEP_BACKUPS);
        assert!(!kept.iter().any(|n| n.ends_with("-120000") || n.ends_with("-120002")), "the oldest go");
        assert!(kept.iter().any(|n| n.ends_with("-120003")), "the rest stay");
        assert!(other.exists(), "another file's backups are left alone");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[cfg(unix)]
    #[test]
    fn writes_through_a_symlink_and_keeps_permissions() {
        use std::os::unix::fs::PermissionsExt;
        let d = scratch("link");
        let real = d.join("real.json");
        std::fs::write(&real, "{}").unwrap();
        std::fs::set_permissions(&real, std::fs::Permissions::from_mode(0o600)).unwrap();
        let link = d.join("settings.json");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        let saved = write_with_backup(&link, "{\"a\":1}", Some("{}"), "20261014-120000").unwrap();
        assert!(std::fs::symlink_metadata(&link).unwrap().file_type().is_symlink());
        assert_eq!(std::fs::read_to_string(&real).unwrap(), "{\"a\":1}");
        assert_eq!(std::fs::metadata(&real).unwrap().permissions().mode() & 0o777, 0o600);
        let b = saved.backup.unwrap();
        assert_eq!(std::fs::metadata(&b).unwrap().permissions().mode() & 0o777, 0o600);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn refuses_bad_json_and_stale_reads() {
        let d = scratch("refuse");
        let f = d.join("settings.json");
        std::fs::write(&f, "{}").unwrap();
        assert!(write_with_backup(&f, "{\"a\":", Some("{}"), "20261014-120000").is_err());
        assert!(write_with_backup(&f, "[1]", Some("{}"), "20261014-120000").is_err());
        assert!(write_with_backup(&f, "{}", Some("{\"other\":1}"), "20261014-120000").is_err());
        assert!(write_with_backup(&f, "{}", Some("{}"), "../x").is_err());
        assert_eq!(std::fs::read_to_string(&f).unwrap(), "{}");
        // A new file needs no backup.
        let g = d.join(DISABLED_FILE);
        assert!(write_with_backup(&g, "{}", None, "20261014-120000").unwrap().backup.is_none());
        let _ = std::fs::remove_dir_all(&d);
    }
}
