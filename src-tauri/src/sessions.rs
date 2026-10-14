//! A folder's past Claude Code sessions, for the "Past sessions" list.
//!
//! Claude Code keeps every session as `<config>/projects/<slug>/<session id>.jsonl`,
//! where `<config>` is the profile's `CLAUDE_CONFIG_DIR` (or `~/.claude`) and
//! `<slug>` is the folder with every character outside `[A-Za-z0-9]` turned into
//! `-`. That's what `/resume` lists. A session started with `--name` holds
//! `custom-title` lines, and the CLI's own summary sits in `ai-title` lines.

use std::fs::File;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde::Serialize;
use serde_json::Value;

/// How many sessions the list shows, newest first.
const MAX_SESSIONS: usize = 50;
/// A file up to this size is read whole for its title lines. A bigger one is
/// read at its head (the first prompt) and its tail (the CLI appends the title
/// lines again on each turn), so a long session doesn't cost a full read.
const SMALL_FILE: u64 = 1 << 20;
const HEAD_BYTES: u64 = 256 << 10;
const TAIL_BYTES: u64 = 512 << 10;
/// The most transcript lines handed back when a session is reopened. The feed
/// keeps far fewer blocks than this anyway.
const MAX_HISTORY_LINES: usize = 400;

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PastSession {
    pub id: String,
    /// The `--name` it last ran under, if any.
    pub name: Option<String>,
    /// The CLI's own title for it.
    pub title: Option<String>,
    pub first_prompt: Option<String>,
    /// When the file last changed, in ms since the epoch.
    pub modified: u64,
}

/// The longest folder name Claude Code uses before it cuts one and adds a hash.
const MAX_SLUG: usize = 200;

/// `/Users/me/my.app` → `-Users-me-my-app`, as Claude Code 2.1.296 names the
/// folder. It works on UTF-16 code units, as JavaScript strings do: each unit
/// outside `[A-Za-z0-9]` becomes `-`, so `é` gives one dash and an emoji two.
/// A name over 200 units is cut to 200 and gets `-` plus a base-36 hash of the
/// whole path (the CLI's 32-bit `h = h * 31 + unit`).
fn slug(cwd: &str) -> String {
    let units: Vec<u16> = cwd.encode_utf16().collect();
    let name: String = units
        .iter()
        .map(|&u| match u8::try_from(u) {
            Ok(b) if b.is_ascii_alphanumeric() => b as char,
            _ => '-',
        })
        .collect();
    if name.len() <= MAX_SLUG {
        return name;
    }
    let hash = units.iter().fold(0i32, |h, &u| h.wrapping_shl(5).wrapping_sub(h).wrapping_add(i32::from(u)));
    format!("{}-{}", &name[..MAX_SLUG], base36(i64::from(hash).unsigned_abs()))
}

fn base36(mut n: u64) -> String {
    const DIGITS: &[u8; 36] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut out = Vec::new();
    loop {
        out.push(DIGITS[(n % 36) as usize]);
        n /= 36;
        if n == 0 {
            break;
        }
    }
    out.reverse();
    String::from_utf8(out).unwrap_or_default()
}

/// `path`'s folder under `projects`. Only the exact name counts: two long paths
/// can share their first 200 characters, so a near match could be another
/// folder's sessions.
fn project_dir(projects: &Path, path: &str) -> Option<PathBuf> {
    let dir = projects.join(slug(path));
    dir.is_dir().then_some(dir)
}

fn config_root(config_dir: Option<&str>) -> Option<PathBuf> {
    match config_dir.filter(|d| !d.is_empty()) {
        Some(dir) => Some(PathBuf::from(dir)),
        None => crate::platform::home_dir().map(|h| h.join(".claude")),
    }
}

/// The folder holding `cwd`'s sessions. The CLI names it after the folder it
/// was started in, which on macOS can be the resolved path (`/tmp` is
/// `/private/tmp`), so both spellings are tried.
fn sessions_dir(root: &Path, cwd: &str) -> Option<PathBuf> {
    let projects = root.join("projects");
    if let Some(dir) = project_dir(&projects, cwd) {
        return Some(dir);
    }
    let real = std::fs::canonicalize(cwd).ok()?;
    project_dir(&projects, &real.to_string_lossy())
}

/// A session id is a uuid. Anything else could walk out of the folder.
fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_hexdigit() || c == '-')
}

/// The text of a prompt the person typed: a plain string, or the text parts of
/// a content list. Tool results, the CLI's own meta lines, slash command echoes
/// and what the CLI fed in itself (an `origin` other than `human`, such as a
/// task notification) aren't prompts.
fn typed_prompt(v: &Value) -> Option<String> {
    if v.get("type")?.as_str()? != "user"
        || v.get("isMeta").and_then(Value::as_bool) == Some(true)
        || v.get("origin").is_some_and(|o| o.get("kind").and_then(Value::as_str) != Some("human"))
    {
        return None;
    }
    if v.get("isSidechain").and_then(Value::as_bool) == Some(true)
        || v.get("isCompactSummary").and_then(Value::as_bool) == Some(true)
    {
        return None;
    }
    let content = v.get("message")?.get("content")?;
    let text = match content {
        Value::String(s) => s.clone(),
        Value::Array(parts) => parts
            .iter()
            .filter(|p| p.get("type").and_then(Value::as_str) == Some("text"))
            .filter_map(|p| p.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("\n"),
        _ => return None,
    };
    let t = text.trim();
    if t.is_empty() || t.starts_with("<command-") || t.starts_with("<local-command") {
        return None;
    }
    // OctoShell puts its rules in front of a session's first prompt, which can
    // run to several thousand characters; the window strips them again.
    Some(t.chars().take(32_000).collect())
}

/// Reads the lines this list needs from one transcript: all of a small file,
/// else its head and its tail.
fn sample_lines(path: &Path, len: u64) -> Vec<String> {
    let Ok(mut f) = File::open(path) else { return Vec::new() };
    let mut text = String::new();
    if len <= SMALL_FILE {
        let mut buf = Vec::new();
        if f.read_to_end(&mut buf).is_ok() {
            text = String::from_utf8_lossy(&buf).into_owned();
        }
    } else {
        let mut head = vec![0; HEAD_BYTES as usize];
        let n = f.read(&mut head).unwrap_or(0);
        head.truncate(n);
        let mut tail = Vec::new();
        if f.seek(SeekFrom::Start(len - TAIL_BYTES)).is_ok() {
            let _ = f.read_to_end(&mut tail);
        }
        // A cut line at either edge just fails to parse and is skipped.
        text = format!("{}\n{}", String::from_utf8_lossy(&head), String::from_utf8_lossy(&tail));
    }
    text.lines().map(str::to_string).collect()
}

fn read_session(path: &Path, id: &str, len: u64, modified: u64) -> Option<PastSession> {
    let mut name = None;
    let mut title = None;
    let mut first_prompt = None;
    for line in sample_lines(path, len) {
        // Most lines are messages; only parse the few kinds this list reads.
        let wanted = line.contains("\"custom-title\"")
            || line.contains("\"ai-title\"")
            || (first_prompt.is_none() && line.contains("\"type\":\"user\""));
        if !wanted {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
        match v.get("type").and_then(Value::as_str) {
            Some("custom-title") => {
                if let Some(t) = v.get("customTitle").and_then(Value::as_str) {
                    name = Some(t.to_string());
                }
            }
            Some("ai-title") => {
                if let Some(t) = v.get("aiTitle").and_then(Value::as_str) {
                    title = Some(t.to_string());
                }
            }
            _ => {
                if first_prompt.is_none() {
                    first_prompt = typed_prompt(&v);
                }
            }
        }
    }
    // A file with no prompt in it (one that only ever held a /command) has
    // nothing to go back to.
    first_prompt.as_ref()?;
    Some(PastSession { id: id.to_string(), name, title, first_prompt, modified })
}

fn list(dir: &Path) -> Vec<PastSession> {
    let Ok(entries) = std::fs::read_dir(dir) else { return Vec::new() };
    let mut files: Vec<(PathBuf, String, u64, u64)> = entries
        .flatten()
        .filter_map(|e| {
            let path = e.path();
            let id = path.file_name()?.to_str()?.strip_suffix(".jsonl")?.to_string();
            if !valid_id(&id) {
                return None;
            }
            let meta = e.metadata().ok().filter(|m| m.is_file())?;
            let modified = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            Some((path, id, meta.len(), modified))
        })
        .collect();
    files.sort_by(|a, b| b.3.cmp(&a.3));
    files
        .iter()
        .filter_map(|(path, id, len, modified)| read_session(path, id, *len, *modified))
        .take(MAX_SESSIONS)
        .collect()
}

/// The transcript's messages, as the CLI wrote them, for rebuilding the feed:
/// the main thread's `user` and `assistant` lines, the newest last.
fn history(path: &Path) -> Result<Vec<String>, String> {
    let f = File::open(path).map_err(|e| format!("could not open the session: {e}"))?;
    let mut out = std::collections::VecDeque::new();
    for line in BufReader::new(f).lines() {
        let Ok(line) = line else { continue };
        let maybe = line.contains("\"type\":\"user\"") || line.contains("\"type\":\"assistant\"");
        if !maybe || line.contains("\"isSidechain\":true") {
            continue;
        }
        // The substring also turns up inside other lines (an attachment can hold
        // a whole system prompt), so check the line's own type.
        let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
        if !matches!(v.get("type").and_then(Value::as_str), Some("user" | "assistant")) {
            continue;
        }
        if out.len() == MAX_HISTORY_LINES {
            out.pop_front();
        }
        out.push_back(line);
    }
    Ok(out.into())
}

/// The folder's past sessions under this profile, newest first.
#[tauri::command]
pub async fn claude_sessions(cwd: String, config_dir: Option<String>) -> Vec<PastSession> {
    tauri::async_runtime::spawn_blocking(move || {
        let Some(root) = config_root(config_dir.as_deref()) else { return Vec::new() };
        sessions_dir(&root, &cwd).map(|d| list(&d)).unwrap_or_default()
    })
    .await
    .unwrap_or_default()
}

/// One past session's messages, for showing it again when it's reopened.
#[tauri::command]
pub async fn claude_session_history(
    cwd: String,
    config_dir: Option<String>,
    session_id: String,
) -> Result<Vec<String>, String> {
    if !valid_id(&session_id) {
        return Err("not a session id".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let root = config_root(config_dir.as_deref()).ok_or("no home directory")?;
        let dir = sessions_dir(&root, &cwd).ok_or("this folder has no past sessions")?;
        history(&dir.join(format!("{session_id}.jsonl")))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("octoshell-sessions-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write(path: &Path, lines: &[&str]) {
        let mut f = File::create(path).unwrap();
        for l in lines {
            writeln!(f, "{l}").unwrap();
        }
    }

    #[test]
    fn slug_matches_the_cli() {
        assert_eq!(slug("/Users/me/Library/Caches/octoshell-run/sandbox/T16"), "-Users-me-Library-Caches-octoshell-run-sandbox-T16");
        assert_eq!(slug("/tmp/a b.c_d"), "-tmp-a-b-c-d");
        // One dash per UTF-16 unit: two for the emoji.
        assert_eq!(slug("/Users/me/caf\u{e9}/\u{1F600}"), "-Users-me-caf----");
    }

    /// Expected values from Claude Code 2.1.296's own function, run in Node.
    #[test]
    fn long_slugs_are_cut_and_hashed_like_the_cli() {
        let long = format!("/Users/me/{}proj", "deep-folder/".repeat(20));
        assert_eq!(slug(&long), format!("-Users-me-{}deep-folde-6z4bni", "deep-folder-".repeat(15)));
        let uni = format!("/Users/me/caf\u{e9}/\u{1F600}/{}", "x".repeat(200));
        assert_eq!(slug(&uni), format!("-Users-me-caf-----{}-sr9r1d", "x".repeat(182)));
    }

    #[test]
    fn a_cut_name_never_takes_another_folders_sessions() {
        let projects = scratch("prefix");
        // Two folders whose names share their first 200 characters.
        let mine = format!("/Users/me/{}mine", "deep-folder/".repeat(20));
        let theirs = format!("/Users/me/{}theirs", "deep-folder/".repeat(20));
        assert_eq!(slug(&mine)[..MAX_SLUG], slug(&theirs)[..MAX_SLUG]);
        assert_ne!(slug(&mine), slug(&theirs));
        std::fs::create_dir_all(projects.join(slug(&theirs))).unwrap();
        assert_eq!(project_dir(&projects, &mine), None);
        std::fs::create_dir_all(projects.join(slug(&mine))).unwrap();
        assert_eq!(project_dir(&projects, &mine), Some(projects.join(slug(&mine))));
        let _ = std::fs::remove_dir_all(&projects);
    }

    #[test]
    fn ids_cannot_leave_the_folder() {
        assert!(valid_id("9b774f5a-75e5-4a68-8355-cc118776cb2e"));
        assert!(!valid_id("../secrets"));
        assert!(!valid_id(""));
    }

    #[test]
    fn lists_named_sessions_newest_first() {
        let dir = scratch("list");
        write(
            &dir.join("aaaaaaaa-0000-0000-0000-000000000001.jsonl"),
            &[
                r#"{"type":"queue-operation","operation":"enqueue"}"#,
                r#"{"type":"user","isMeta":true,"message":{"role":"user","content":"<local-command-caveat>"}}"#,
                r#"{"type":"user","origin":{"kind":"task-notification"},"message":{"role":"user","content":"<task-notification>"}}"#,
                r#"{"type":"user","origin":{"kind":"human"},"message":{"role":"user","content":"Remember the word plum."}}"#,
                r#"{"type":"custom-title","customTitle":"first","sessionId":"x"}"#,
                r#"{"type":"ai-title","aiTitle":"Remember a word","sessionId":"x"}"#,
                r#"{"type":"custom-title","customTitle":"renamed","sessionId":"x"}"#,
            ],
        );
        std::thread::sleep(std::time::Duration::from_millis(20));
        write(
            &dir.join("bbbbbbbb-0000-0000-0000-000000000002.jsonl"),
            &[r#"{"type":"user","message":{"role":"user","content":[{"type":"text","text":"Second one"}]}}"#],
        );
        // Only a slash command: nothing to go back to.
        write(
            &dir.join("cccccccc-0000-0000-0000-000000000003.jsonl"),
            &[r#"{"type":"user","message":{"role":"user","content":"<command-name>/context</command-name>"}}"#],
        );
        write(&dir.join("notes.jsonl"), &[r#"{"type":"user","message":{"content":"x"}}"#]);

        let got = list(&dir);
        assert_eq!(got.len(), 2);
        assert_eq!(got[0].id, "bbbbbbbb-0000-0000-0000-000000000002");
        assert_eq!(got[0].first_prompt.as_deref(), Some("Second one"));
        assert_eq!(got[0].name, None);
        assert_eq!(got[1].name.as_deref(), Some("renamed"));
        assert_eq!(got[1].title.as_deref(), Some("Remember a word"));
        assert_eq!(got[1].first_prompt.as_deref(), Some("Remember the word plum."));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn history_keeps_the_main_thread_messages() {
        let dir = scratch("history");
        let path = dir.join("s.jsonl");
        write(
            &path,
            &[
                r#"{"type":"custom-title","customTitle":"n"}"#,
                r#"{"type":"attachment","attachment":{"x":{"type":"user"}}}"#,
                r#"{"type":"user","message":{"content":"hi"}}"#,
                r#"{"type":"assistant","isSidechain":true,"message":{"content":[]}}"#,
                r#"{"type":"assistant","message":{"content":[{"type":"text","text":"hello"}]}}"#,
            ],
        );
        let got = history(&path).unwrap();
        assert_eq!(got.len(), 2);
        assert!(got[0].contains("\"hi\""));
        assert!(got[1].contains("hello"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
