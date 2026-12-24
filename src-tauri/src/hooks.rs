//! The Hooks tab: a Claude account's `settings.json`, and the hooks its plugins add.
//!
//! The CLI has no switch for a single hook, so one turned off here moves to a file
//! of ours beside it, in the same shape as the `hooks` key.

use std::io::{BufRead, BufReader, ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::Value;

const KEEP_BACKUPS: usize = 10;

#[derive(Serialize)]
pub struct HookFile {
    path: String,
    /// None when there is no file yet.
    text: Option<String>,
}

/// The webview says which of the two files, never a path of its own.
fn file_path(config_dir: Option<String>, parked: bool) -> Result<PathBuf, String> {
    let dir = match config_dir.filter(|d| !d.is_empty()) {
        Some(d) => PathBuf::from(d),
        None => crate::platform::home_dir().ok_or("no home folder")?.join(".claude"),
    };
    Ok(dir.join(if parked { "octoshell-disabled-hooks.json" } else { "settings.json" }))
}

fn read(path: &Path) -> Result<Option<String>, String> {
    match std::fs::read_to_string(path) {
        Ok(t) => Ok(Some(t)),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("couldn't read {}: {e}", path.display())),
    }
}

#[tauri::command(async)]
pub fn hook_file_read(config_dir: Option<String>, parked: bool) -> Result<HookFile, String> {
    let path = file_path(config_dir, parked)?;
    Ok(HookFile { text: read(&path)?, path: path.to_string_lossy().into_owned() })
}

/// `expected` is the file as the page read it. The CLI writes it too (`/model`), so
/// a file that differs by now is left alone. Answers with the backup's name.
#[tauri::command(async)]
pub fn hook_file_write(config_dir: Option<String>, parked: bool, text: String, expected: Option<String>) -> Result<Option<String>, String> {
    write(&file_path(config_dir, parked)?, &text, expected.as_deref())
}

fn write(path: &Path, text: &str, expected: Option<&str>) -> Result<Option<String>, String> {
    match serde_json::from_str::<Value>(text) {
        Ok(Value::Object(_)) => {}
        Ok(_) => return Err("the file has to be one JSON object".into()),
        Err(e) => return Err(format!("not valid JSON: {e}")),
    }
    let current = read(path)?;
    if current.as_deref() != expected {
        return Err(format!("{} changed since this page read it. Nothing was saved.", path.display()));
    }
    let failed = |p: &Path, e: std::io::Error| format!("couldn't write {}: {e}", p.display());
    // Through a link into someone's dotfiles, not over it.
    let real = if current.is_some() { std::fs::canonicalize(path).map_err(|e| failed(path, e))? } else { path.to_path_buf() };
    let name = path.file_name().unwrap_or_default().to_string_lossy().into_owned();
    // The file can hold keys in `env`, so its copies are as private as it is.
    let perms = std::fs::metadata(&real).ok().map(|m| m.permissions());
    let put = |p: &Path, body: &str| {
        std::fs::write(p, "")
            .and_then(|_| perms.clone().map_or(Ok(()), |m| std::fs::set_permissions(p, m)))
            .and_then(|_| std::fs::write(p, body))
            .map_err(|e| failed(p, e))
    };
    let backup = match &current {
        Some(old) => {
            let ms = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis());
            let copy = format!("{name}.octoshell-{ms}.bak");
            put(&path.with_file_name(&copy), old)?;
            Some(copy)
        }
        None => None,
    };
    // Beside it and then over it, so the CLI never reads half a file.
    let tmp = real.with_file_name(format!("{name}.octoshell-tmp"));
    put(&tmp, text)?;
    std::fs::rename(&tmp, &real).map_err(|e| failed(&real, e))?;
    prune(path, &name);
    Ok(backup)
}

/// Only copies this module made, the oldest first.
fn prune(path: &Path, name: &str) {
    let prefix = format!("{name}.octoshell-");
    let Some(dir) = path.parent().and_then(|d| std::fs::read_dir(d).ok()) else { return };
    let mut all: Vec<PathBuf> = dir
        .flatten()
        .filter(|e| {
            let n = e.file_name().to_string_lossy().into_owned();
            n.strip_prefix(&prefix)
                .and_then(|r| r.strip_suffix(".bak"))
                .is_some_and(|ms| !ms.is_empty() && ms.bytes().all(|b| b.is_ascii_digit()))
        })
        .map(|e| e.path())
        .collect();
    all.sort();
    for old in &all[..all.len().saturating_sub(KEEP_BACKUPS)] {
        let _ = std::fs::remove_file(old);
    }
}

/// What the CLI's own `/hooks` lists for an account, plugins included, and the
/// events it knows. No prompt is sent, so there is no turn and no cost.
#[tauri::command(async)]
pub fn claude_hooks(config_dir: Option<String>) -> Result<Value, String> {
    let mut cmd = Command::new(crate::agent::CLAUDE_BIN);
    // Without disableAllHooks, asking would run the SessionStart ones.
    cmd.args(["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"])
        .args(["--strict-mcp-config", "--setting-sources", "user", "--settings", r#"{"disableAllHooks":true}"#])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    match config_dir.filter(|d| !d.is_empty()) {
        Some(d) => cmd.env("CLAUDE_CONFIG_DIR", d),
        None => cmd.env_remove("CLAUDE_CONFIG_DIR"),
    };
    if let Some(dir) = crate::platform::neutral_dir() {
        cmd.current_dir(dir);
    }
    crate::platform::background(&mut cmd);
    let mut child = cmd.spawn().map_err(|e| crate::platform::spawn_error(crate::agent::CLAUDE_BIN, None, &e))?;
    // Held until the answer is in: the CLI ends when it closes.
    let mut stdin = child.stdin.take();
    if let Some(w) = stdin.as_mut() {
        let _ = writeln!(w, r#"{{"type":"control_request","request_id":"hooks","request":{{"subtype":"get_hooks_listing"}}}}"#);
    }
    let (tx, rx) = std::sync::mpsc::channel();
    if let Some(out) = child.stdout.take() {
        std::thread::spawn(move || {
            let answer = BufReader::new(out).lines().map_while(Result::ok).find_map(|l| {
                let v: Value = serde_json::from_str(&l).ok()?;
                (v["type"] == "control_response").then(|| v["response"].clone())
            });
            let _ = tx.send(answer);
        });
    }
    let answer = rx.recv_timeout(Duration::from_secs(20)).ok().flatten();
    crate::platform::kill_tree(child.id());
    let _ = child.wait();
    let mut answer = answer.ok_or("claude did not answer")?;
    if answer["subtype"] == "success" {
        Ok(answer["response"].take())
    } else {
        Err(answer["error"].as_str().unwrap_or("claude refused").to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("octo-hooks-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn a_write_keeps_the_file_it_replaces() {
        let d = scratch("write");
        let f = d.join("settings.json");
        assert_eq!(write(&f, "{}", None).unwrap(), None);
        let copy = write(&f, r#"{"a":1}"#, Some("{}")).unwrap().unwrap();
        assert_eq!(std::fs::read_to_string(&f).unwrap(), r#"{"a":1}"#);
        assert_eq!(std::fs::read_to_string(d.join(copy)).unwrap(), "{}");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_file_someone_else_changed_is_left_alone() {
        let d = scratch("stale");
        let f = d.join("settings.json");
        std::fs::write(&f, r#"{"model":"opus"}"#).unwrap();
        for (text, expected) in [("{}", Some("{}")), ("{}", None), ("[1]", Some(r#"{"model":"opus"}"#)), ("{", Some(r#"{"model":"opus"}"#))] {
            assert!(write(&f, text, expected).is_err());
        }
        assert_eq!(std::fs::read_to_string(&f).unwrap(), r#"{"model":"opus"}"#);
        assert_eq!(std::fs::read_dir(&d).unwrap().count(), 1);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn only_our_own_oldest_copies_go() {
        let d = scratch("prune");
        let f = d.join("settings.json");
        for i in 0..KEEP_BACKUPS + 3 {
            std::fs::write(d.join(format!("settings.json.octoshell-{}.bak", 1000 + i)), "").unwrap();
        }
        for mine in ["settings.json.bak", "settings.json.octoshell-mine.bak"] {
            std::fs::write(d.join(mine), "").unwrap();
        }
        prune(&f, "settings.json");
        assert_eq!(std::fs::read_dir(&d).unwrap().count(), KEEP_BACKUPS + 2);
        assert!(!d.join("settings.json.octoshell-1002.bak").exists());
        assert!(d.join("settings.json.octoshell-1003.bak").exists());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[cfg(unix)]
    #[test]
    fn a_link_stays_a_link_and_copies_stay_private() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let d = scratch("link");
        let (real, link) = (d.join("real.json"), d.join("settings.json"));
        std::fs::write(&real, "{}").unwrap();
        std::fs::set_permissions(&real, std::fs::Permissions::from_mode(0o600)).unwrap();
        symlink(&real, &link).unwrap();
        let copy = write(&link, r#"{"a":1}"#, Some("{}")).unwrap().unwrap();
        assert!(std::fs::symlink_metadata(&link).unwrap().is_symlink());
        assert_eq!(std::fs::read_to_string(&real).unwrap(), r#"{"a":1}"#);
        for f in [real, d.join(copy)] {
            assert_eq!(std::fs::metadata(f).unwrap().permissions().mode() & 0o777, 0o600);
        }
        let _ = std::fs::remove_dir_all(&d);
    }
}
