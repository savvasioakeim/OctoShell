//! Claude Code's own auto-memory, read-only.
//!
//! Claude Code keeps one memory folder per project at
//! `<configDir>/projects/<slug>/memory/`: a `MEMORY.md` index whose lines it
//! loads into every session, and one `.md` per memory with `name`,
//! `description` and `metadata.type` in its frontmatter. The slug is the
//! project path with every character that isn't an ASCII letter or digit
//! turned into `-` (cut at 200 characters plus a hash), so it can't be undone
//! by string work alone: `/a/b-c` and `/a/b/c` both become `-a-b-c`. Decoding
//! walks the disk instead and keeps the reading that exists.
//!
//! Accounts often share one projects folder through a symlink, and a worktree
//! gets its own copy of the repo's memory, so the same file can show up many
//! times. Roots are deduplicated here by canonical path, and every file carries
//! a `key` (file name, size and frontmatter) so the page can fold copies.
//!
//! Nothing here writes. The list call reads each file's frontmatter only (and
//! the small `MEMORY.md`); the body is read on request, and only for a file
//! that sits inside one of those memory folders.

use serde::{Deserialize, Serialize};
use std::collections::hash_map::DefaultHasher;
use std::collections::HashMap;
use std::hash::{Hash, Hasher};
use std::io::{BufRead, BufReader, Read};
use std::path::{Component, Path, PathBuf};

/// Frontmatter longer than this is cut; a real one is a few hundred bytes.
const HEAD_BYTES: usize = 16 * 1024;
/// `MEMORY.md` is meant to stay short; Claude itself only loads the start.
const INDEX_BYTES: u64 = 256 * 1024;
/// A body bigger than this is cut, so a stray file can't flood the webview.
const BODY_BYTES: u64 = 1024 * 1024;
/// Claude Code cuts a slug at this length and appends a hash.
const SLUG_MAX: usize = 200;
/// Directory listings one scan may make while decoding slugs.
const DECODE_BUDGET: usize = 4000;
/// Files that only a Claude Code config folder has.
const CONFIG_MARKERS: [&str; 4] = [".claude.json", "settings.json", "history.jsonl", ".credentials.json"];

/// One account from Settings, as the page passes it.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountArg {
    pub config_dir: String,
    pub name: String,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct MemoryScan {
    /// The user's home folder, so the page can show `~/…`.
    pub home: Option<String>,
    pub accounts: Vec<AccountOut>,
    pub roots: Vec<RootOut>,
    pub files: Vec<MemoryFile>,
    /// Project folders whose `memory` is a link to another project's.
    pub aliases: Vec<MemoryAlias>,
}

/// A project folder that uses another one's memory through a link (a worktree
/// pointed at its repo's memory, say). Its files are listed once, under the owner.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryAlias {
    pub root: usize,
    pub slug: String,
    pub project_path: String,
    pub project_exact: bool,
    /// The slug whose files these are.
    pub owner_slug: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountOut {
    pub config_dir: String,
    pub name: String,
    /// Why nothing was read for this account, when nothing was.
    pub error: Option<String>,
    /// `autoMemoryEnabled: false` in the account's `settings.json`.
    pub auto_memory_off: bool,
    /// Indices into `roots` this account reads from.
    pub roots: Vec<usize>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RootOut {
    /// Canonical folder: `<configDir>/projects`, or an `autoMemoryDirectory`.
    pub dir: String,
    /// True for an `autoMemoryDirectory` (one memory folder, no projects).
    pub custom: bool,
    /// Indices into `accounts` that read from this folder.
    pub accounts: Vec<usize>,
    /// How many distinct memory folders it holds (links not counted twice).
    pub memory_dirs: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryFile {
    /// Index into `roots`.
    pub root: usize,
    /// The project folder's name under `projects/` ("" for a custom folder).
    pub slug: String,
    /// The decoded project path, or the best guess when `project_exact` is false.
    pub project_path: String,
    pub project_exact: bool,
    pub path: String,
    pub file_name: String,
    /// This is the folder's `MEMORY.md`.
    pub is_index: bool,
    pub name: Option<String>,
    pub description: Option<String>,
    /// `metadata.type`, else a top-level `type`.
    #[serde(rename = "type")]
    pub kind: Option<String>,
    /// The link text `MEMORY.md` gives this file, the title Claude sees.
    pub index_title: Option<String>,
    /// The text after that link in `MEMORY.md`.
    pub index_hook: Option<String>,
    /// Listed in the folder's `MEMORY.md`.
    pub in_index: bool,
    /// Its line's position in `MEMORY.md`, so the page can keep Claude's order.
    pub index_order: Option<usize>,
    pub size: u64,
    /// Modified time, milliseconds since the epoch.
    pub modified: Option<u64>,
    /// Same key = same file name, size and frontmatter: a copy.
    pub key: String,
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/// List every memory file for these accounts plus the default `~/.claude`.
#[tauri::command]
pub async fn memory_files_list(accounts: Vec<AccountArg>) -> Result<MemoryScan, String> {
    tauri::async_runtime::spawn_blocking(move || scan(accounts, crate::ai::home_dir()))
        .await
        .map_err(|e| e.to_string())
}

/// Read one memory file's text. Only a `.md` inside `<configDir>/projects/*/memory/`
/// (or an account's `autoMemoryDirectory`) of a real Claude config folder.
#[tauri::command]
pub async fn memory_file_read(path: String, config_dirs: Vec<String>) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let home = crate::ai::home_dir();
        let file = checked_path(Path::new(&path), &config_dirs, home.as_deref())?;
        read_capped(&file, BODY_BYTES)
    })
    .await
    .map_err(|e| e.to_string())?
}

// ---------------------------------------------------------------------------
// Accounts and roots
// ---------------------------------------------------------------------------

fn expand_home(raw: &str, home: Option<&Path>) -> PathBuf {
    let raw = raw.trim();
    if let (Some(h), Some(rest)) = (home, raw.strip_prefix("~/").or_else(|| raw.strip_prefix("~\\"))) {
        return h.join(rest);
    }
    if raw == "~" {
        if let Some(h) = home {
            return h.to_path_buf();
        }
    }
    PathBuf::from(raw)
}

fn same_dir(a: &Path, b: &Path) -> bool {
    match (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
        (Ok(x), Ok(y)) => x == y,
        _ => a == b,
    }
}

/// None when `dir` is a Claude Code config folder, else what's wrong with it.
fn config_dir_problem(dir: &Path, home: Option<&Path>) -> Option<String> {
    if !dir.is_absolute() {
        return Some("not an absolute path".into());
    }
    if !dir.is_dir() {
        return Some("folder not found".into());
    }
    if home.is_some_and(|h| same_dir(dir, &h.join(".claude"))) {
        return None;
    }
    if CONFIG_MARKERS.iter().any(|m| dir.join(m).is_file()) {
        return None;
    }
    Some("not a Claude Code config folder".into())
}

/// What an account's `settings.json` says about auto memory.
#[derive(Default)]
struct MemorySettings {
    custom_dir: Option<PathBuf>,
    enabled: Option<bool>,
}

fn memory_settings(dir: &Path, home: Option<&Path>) -> MemorySettings {
    let Ok(text) = std::fs::read_to_string(dir.join("settings.json")) else {
        return MemorySettings::default();
    };
    let Ok(json) = serde_json::from_str::<serde_json::Value>(&text) else {
        return MemorySettings::default();
    };
    MemorySettings {
        custom_dir: json
            .get("autoMemoryDirectory")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .map(|s| expand_home(s, home)),
        enabled: json.get("autoMemoryEnabled").and_then(|v| v.as_bool()),
    }
}

/// The canonical memory roots of one config folder: `(dir, custom)`.
fn roots_of(dir: &Path, home: Option<&Path>) -> Vec<(PathBuf, bool)> {
    let mut out = Vec::new();
    if let Some(custom) = memory_settings(dir, home).custom_dir {
        if let Ok(c) = std::fs::canonicalize(custom) {
            if c.is_dir() {
                out.push((c, true));
            }
        }
    }
    if let Ok(p) = std::fs::canonicalize(dir.join("projects")) {
        if p.is_dir() {
            out.push((p, false));
        }
    }
    out
}

/// `p` without Windows' `\\?\` prefix, for showing and for passing back.
fn display(p: &Path) -> String {
    let s = p.to_string_lossy();
    s.strip_prefix(r"\\?\").unwrap_or(&s).to_string()
}

fn scan(accounts: Vec<AccountArg>, home: Option<PathBuf>) -> MemoryScan {
    let home = home.as_deref();
    let mut list = accounts;
    if let Some(h) = home {
        let def = h.join(".claude");
        if !list.iter().any(|a| same_dir(&expand_home(&a.config_dir, Some(h)), &def)) {
            list.insert(0, AccountArg { config_dir: display(&def), name: "Default".into() });
        }
    }

    let mut out = MemoryScan { home: home.map(display), ..Default::default() };
    let mut root_ix: HashMap<PathBuf, usize> = HashMap::new();
    let mut decoder = SlugDecoder::on_disk();

    for a in list {
        let dir = expand_home(&a.config_dir, home);
        let ai = out.accounts.len();
        let mut acc = AccountOut {
            config_dir: display(&dir),
            name: a.name,
            error: config_dir_problem(&dir, home),
            auto_memory_off: false,
            roots: Vec::new(),
        };
        if acc.error.is_none() {
            acc.auto_memory_off = memory_settings(&dir, home).enabled == Some(false);
            for (root, custom) in roots_of(&dir, home) {
                let ri = match root_ix.get(&root) {
                    Some(i) => *i,
                    None => {
                        let ri = out.roots.len();
                        let memory_dirs = if custom {
                            scan_memory_dir(&root, ri, "", "", true, &mut out.files);
                            1
                        } else {
                            scan_projects(&root, ri, &mut decoder, &mut out.files, &mut out.aliases)
                        };
                        out.roots.push(RootOut { dir: display(&root), custom, accounts: Vec::new(), memory_dirs });
                        root_ix.insert(root, ri);
                        ri
                    }
                };
                out.roots[ri].accounts.push(ai);
                acc.roots.push(ri);
            }
        }
        out.accounts.push(acc);
    }
    out
}

/// Every `<root>/<slug>/memory/` folder, each real folder once. Returns how many.
fn scan_projects(
    root: &Path,
    ri: usize,
    decoder: &mut SlugDecoder,
    files: &mut Vec<MemoryFile>,
    aliases: &mut Vec<MemoryAlias>,
) -> usize {
    let Ok(entries) = std::fs::read_dir(root) else { return 0 };
    let mut slugs: Vec<String> = entries.flatten().map(|e| e.file_name().to_string_lossy().to_string()).collect();
    slugs.sort();
    // The real memory folder -> the project folders that use it.
    let mut by_dir: Vec<(PathBuf, Vec<String>)> = Vec::new();
    let mut seen: HashMap<PathBuf, usize> = HashMap::new();
    for slug in slugs {
        let Ok(canon) = std::fs::canonicalize(root.join(&slug).join("memory")) else { continue };
        if !canon.is_dir() {
            continue;
        }
        match seen.get(&canon) {
            Some(i) => by_dir[*i].1.push(slug),
            None => {
                seen.insert(canon.clone(), by_dir.len());
                by_dir.push((canon, vec![slug]));
            }
        }
    }
    for (canon, users) in &by_dir {
        // The owner is the project whose folder really holds the files, else the first.
        let owner = users.iter().position(|s| root.join(s).join("memory") == *canon).unwrap_or(0);
        let d = decoder.decode(&users[owner]);
        scan_memory_dir(canon, ri, &users[owner], &d.path, d.exact, files);
        for (i, slug) in users.iter().enumerate() {
            if i != owner {
                let a = decoder.decode(slug);
                aliases.push(MemoryAlias {
                    root: ri,
                    slug: slug.clone(),
                    project_path: a.path,
                    project_exact: a.exact,
                    owner_slug: users[owner].clone(),
                });
            }
        }
    }
    by_dir.len()
}

/// The real folder behind every `<root>/<slug>/memory`.
fn memory_dirs_of(root: &Path) -> Vec<PathBuf> {
    std::fs::read_dir(root)
        .map(|es| {
            es.flatten()
                .filter_map(|e| std::fs::canonicalize(e.path().join("memory")).ok())
                .filter(|p| p.is_dir())
                .collect()
        })
        .unwrap_or_default()
}

fn scan_memory_dir(dir: &Path, ri: usize, slug: &str, project: &str, exact: bool, files: &mut Vec<MemoryFile>) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    let index = std::fs::canonicalize(dir.join("MEMORY.md"))
        .ok()
        .filter(|p| p.parent() == Some(dir) && p.is_file())
        .and_then(|p| read_capped(&p, INDEX_BYTES).ok())
        .map(|t| parse_index(&t))
        .unwrap_or_default();

    let mut found = Vec::new();
    for e in entries.flatten() {
        let path = e.path();
        let file_name = e.file_name().to_string_lossy().to_string();
        if !is_md(&path) {
            continue;
        }
        // Same rule as the read command: the real file must sit in this folder.
        let Ok(canon) = std::fs::canonicalize(&path) else { continue };
        if canon.parent() != Some(dir) {
            continue;
        }
        let Ok(meta) = std::fs::metadata(&canon) else { continue };
        if !meta.is_file() {
            continue;
        }
        let modified = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64);
        let is_index = file_name == "MEMORY.md";
        let head = if is_index { String::new() } else { read_frontmatter_text(&canon) };
        let front = parse_frontmatter(&head);
        let listed = index.get(&file_name);
        let mut h = DefaultHasher::new();
        file_name.hash(&mut h);
        meta.len().hash(&mut h);
        head.hash(&mut h);
        if is_index {
            // Indexes differ per project by design; never fold them.
            slug.hash(&mut h);
        }
        found.push(MemoryFile {
            root: ri,
            slug: slug.to_string(),
            project_path: project.to_string(),
            project_exact: exact,
            path: display(&canon),
            file_name,
            is_index,
            name: front.name,
            description: front.description,
            kind: front.kind,
            index_title: listed.map(|l| l.title.clone()),
            index_hook: listed.and_then(|l| l.hook.clone()),
            in_index: listed.is_some(),
            index_order: listed.map(|l| l.order),
            size: meta.len(),
            modified,
            key: format!("{:016x}", h.finish()),
        });
    }
    found.sort_by(|a, b| b.is_index.cmp(&a.is_index).then_with(|| a.file_name.cmp(&b.file_name)));
    files.extend(found);
}

fn is_md(p: &Path) -> bool {
    p.extension().and_then(|e| e.to_str()).is_some_and(|e| e.eq_ignore_ascii_case("md"))
}

fn read_capped(p: &Path, cap: u64) -> Result<String, String> {
    let f = std::fs::File::open(p).map_err(|e| format!("could not open {}: {e}", display(p)))?;
    let mut buf = Vec::new();
    f.take(cap).read_to_end(&mut buf).map_err(|e| format!("could not read {}: {e}", display(p)))?;
    Ok(String::from_utf8_lossy(&buf).into_owned())
}

/// The file's opening `---` block, read line by line so the body stays unread.
fn read_frontmatter_text(p: &Path) -> String {
    let Ok(f) = std::fs::File::open(p) else { return String::new() };
    let mut r = BufReader::with_capacity(2048, f);
    let mut out = String::new();
    let mut line = Vec::new();
    let mut fences = 0;
    while out.len() < HEAD_BYTES {
        line.clear();
        match r.read_until(b'\n', &mut line) {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        let text = String::from_utf8_lossy(&line);
        let fence = text.trim_start_matches('\u{feff}').trim_end() == "---";
        if out.is_empty() && !fence {
            return String::new(); // no frontmatter at all
        }
        out.push_str(&text);
        if fence {
            fences += 1;
            if fences == 2 {
                break;
            }
        }
    }
    out
}

// ---------------------------------------------------------------------------
// Path check for the read command
// ---------------------------------------------------------------------------

/// The canonical file behind `path`, if it is a memory file of one of these
/// config folders (or of the default `~/.claude`). Anything else is refused.
fn checked_path(path: &Path, config_dirs: &[String], home: Option<&Path>) -> Result<PathBuf, String> {
    let refuse = || Err::<PathBuf, String>("not a Claude memory file".into());
    if !path.is_absolute() || path.components().any(|c| matches!(c, Component::ParentDir | Component::CurDir)) {
        return refuse();
    }
    if !is_md(path) {
        return refuse();
    }
    let Ok(file) = std::fs::canonicalize(path) else { return refuse() };
    if !file.is_file() || !is_md(&file) {
        return refuse();
    }
    let mut dirs: Vec<PathBuf> = config_dirs.iter().map(|d| expand_home(d, home)).collect();
    if let Some(h) = home {
        dirs.push(h.join(".claude"));
    }
    let parent = file.parent();
    for dir in dirs {
        if config_dir_problem(&dir, home).is_some() {
            continue;
        }
        for (root, custom) in roots_of(&dir, home) {
            let inside = match parent {
                None => false,
                Some(p) if custom => p == root,
                // Directly in `<root>/<slug>/memory`, or in the folder such a
                // `memory` link points at (a worktree sharing its repo's memory).
                Some(p) => {
                    (p.file_name().is_some_and(|n| n == "memory") && p.parent().and_then(Path::parent) == Some(root.as_path()))
                        || memory_dirs_of(&root).iter().any(|d| d == p)
                }
            };
            if inside {
                return Ok(file);
            }
        }
    }
    refuse()
}

// ---------------------------------------------------------------------------
// MEMORY.md
// ---------------------------------------------------------------------------

/// One `- [Title](file.md) — hook` line of `MEMORY.md`.
#[derive(Debug, PartialEq)]
struct IndexLine {
    order: usize,
    title: String,
    hook: Option<String>,
}

/// `file name -> its line` for each link line of `MEMORY.md`.
fn parse_index(text: &str) -> HashMap<String, IndexLine> {
    let mut out = HashMap::new();
    for line in text.lines() {
        let t = line.trim_start();
        let t = t.strip_prefix("- ").or_else(|| t.strip_prefix("* ")).unwrap_or(t);
        let Some(rest) = t.strip_prefix('[') else { continue };
        let Some(mid) = rest.find("](") else { continue };
        let title = rest[..mid].trim();
        let after = &rest[mid + 2..];
        let Some(close) = after.find(')') else { continue };
        let target = after[..close].trim();
        let target = target.split('#').next().unwrap_or("").trim();
        let file = target.rsplit(['/', '\\']).next().unwrap_or("").replace("%20", " ");
        if file.is_empty() || title.is_empty() {
            continue;
        }
        let hook = after[close + 1..]
            .trim_start_matches(|c: char| c.is_whitespace() || matches!(c, '—' | '–' | '-' | ':'))
            .trim();
        let order = out.len();
        out.entry(file).or_insert(IndexLine {
            order,
            title: title.to_string(),
            hook: (!hook.is_empty()).then(|| hook.to_string()),
        });
    }
    out
}

// ---------------------------------------------------------------------------
// Frontmatter
// ---------------------------------------------------------------------------

#[derive(Default, Debug, PartialEq)]
struct Front {
    name: Option<String>,
    description: Option<String>,
    kind: Option<String>,
}

/// The lines between the opening and closing `---`, or None without frontmatter.
fn frontmatter_lines(text: &str) -> Option<Vec<&str>> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut lines = text.lines();
    if lines.next()?.trim_end() != "---" {
        return None;
    }
    let mut out = Vec::new();
    for l in lines {
        let t = l.trim_end();
        if t == "---" || t == "..." {
            break;
        }
        out.push(l);
    }
    Some(out)
}

fn indent_of(line: &str) -> usize {
    line.len() - line.trim_start().len()
}

/// `key: rest` for a mapping line, or None.
fn split_key(s: &str) -> Option<(&str, &str)> {
    if s.starts_with('-') || s.starts_with('#') {
        return None;
    }
    let bytes = s.as_bytes();
    for (i, b) in bytes.iter().enumerate() {
        if *b == b':' && (i + 1 == bytes.len() || bytes[i + 1] == b' ' || bytes[i + 1] == b'\t') {
            let key = s[..i].trim();
            let key = key.trim_matches(|c: char| c == '"' || c == '\'');
            if key.is_empty() || key.contains(' ') {
                return None;
            }
            return Some((key, &s[i + 1..]));
        }
    }
    None
}

/// Name, description and type out of a YAML frontmatter block.
///
/// A small reader for the shapes Claude Code writes (plain, quoted and block
/// scalars, one nested `metadata:` map), not a YAML parser: a file it can't
/// read still lists, under its file name.
fn parse_frontmatter(text: &str) -> Front {
    let Some(lines) = frontmatter_lines(text) else { return Front::default() };
    let mut front = Front::default();
    let mut top_type = None;
    let mut meta_type = None;
    let mut parent: Option<&str> = None;
    let mut i = 0;
    while i < lines.len() {
        let line = lines[i];
        i += 1;
        if line.trim().is_empty() || line.trim_start().starts_with('#') {
            continue;
        }
        let indent = indent_of(line);
        let Some((key, rest)) = split_key(line.trim_start()) else { continue };
        if indent == 0 {
            parent = None;
        }
        let raw = rest.trim();
        // The lines that continue this value: everything indented deeper.
        let mut cont = Vec::new();
        if !raw.is_empty() {
            while i < lines.len() && (lines[i].trim().is_empty() || indent_of(lines[i]) > indent) {
                cont.push(lines[i]);
                i += 1;
            }
        }
        let value = if raw.is_empty() {
            if indent == 0 {
                parent = Some(key);
            }
            None
        } else {
            Some(scalar(raw, &cont))
        };
        match (indent == 0, parent, key) {
            (true, _, "name") => front.name = value,
            (true, _, "description") => front.description = value,
            (true, _, "type") => top_type = value,
            (false, Some("metadata"), "type") => meta_type = value,
            _ => {}
        }
    }
    front.kind = meta_type.or(top_type);
    front.name = front.name.filter(|s| !s.is_empty());
    front.description = front.description.filter(|s| !s.is_empty());
    front.kind = front.kind.filter(|s| !s.is_empty());
    front
}

/// One scalar value from its first-line text and its continuation lines.
fn scalar(first: &str, cont: &[&str]) -> String {
    let block = first.trim_end_matches(|c: char| c.is_ascii_digit());
    if matches!(block, "|" | "|-" | "|+" | ">" | ">-" | ">+") {
        let literal = block.starts_with('|');
        let body: Vec<&str> = cont.iter().map(|l| l.trim()).collect();
        let joined = if literal { body.join("\n") } else { fold(&body) };
        return joined.trim().to_string();
    }
    let mut parts = vec![first.trim()];
    parts.extend(cont.iter().map(|l| l.trim()));
    let joined = fold(&parts);
    if let Some(inner) = joined.strip_prefix('"') {
        return unescape_double(inner);
    }
    if let Some(inner) = joined.strip_prefix('\'') {
        let end = inner.rfind('\'').unwrap_or(inner.len());
        return inner[..end].replace("''", "'");
    }
    // A plain scalar ends at a ` #` comment.
    let plain = joined.split(" #").next().unwrap_or(&joined);
    plain.trim().to_string()
}

/// YAML folding: lines join with a space, a blank line becomes a newline.
fn fold(lines: &[&str]) -> String {
    let mut out = String::new();
    let mut gap = false;
    for l in lines {
        if l.is_empty() {
            gap = true;
            continue;
        }
        if !out.is_empty() {
            out.push(if gap { '\n' } else { ' ' });
        }
        gap = false;
        out.push_str(l);
    }
    out
}

/// The text of a double-quoted scalar after its opening quote.
fn unescape_double(s: &str) -> String {
    let mut out = String::new();
    let mut chars = s.chars();
    while let Some(c) = chars.next() {
        match c {
            '"' => break,
            '\\' => match chars.next() {
                Some('n') => out.push('\n'),
                Some('t') => out.push('\t'),
                Some('"') => out.push('"'),
                Some('\\') => out.push('\\'),
                Some('/') => out.push('/'),
                Some(other) => {
                    out.push('\\');
                    out.push(other);
                }
                None => {}
            },
            c => out.push(c),
        }
    }
    out
}

// ---------------------------------------------------------------------------
// Slug decoding
// ---------------------------------------------------------------------------

/// What Claude Code makes of a path: every UTF-16 unit that isn't an ASCII
/// letter or digit becomes `-` (JavaScript's `/[^a-zA-Z0-9]/g`).
fn encode(name: &str) -> String {
    name.encode_utf16()
        .map(|u| if u < 128 && (u as u8).is_ascii_alphanumeric() { u as u8 as char } else { '-' })
        .collect()
}

pub(crate) struct Decoded {
    pub path: String,
    /// False when the folder is gone or the slug was cut, and `path` is a guess.
    pub exact: bool,
}

/// Turns slugs back into paths by walking the folders that exist.
struct SlugDecoder<'a> {
    /// The sub-folder names of a folder.
    list: Box<dyn Fn(&Path) -> Vec<String> + 'a>,
    /// `(name, encoded)` per folder, longest encoding first.
    cache: HashMap<PathBuf, Vec<(String, String)>>,
    budget: usize,
    windows: bool,
}

impl SlugDecoder<'static> {
    fn on_disk() -> Self {
        SlugDecoder {
            list: Box::new(|dir: &Path| {
                std::fs::read_dir(dir)
                    .map(|es| {
                        es.flatten()
                            .filter(|e| e.path().is_dir())
                            .map(|e| e.file_name().to_string_lossy().to_string())
                            .collect()
                    })
                    .unwrap_or_default()
            }),
            cache: HashMap::new(),
            budget: DECODE_BUDGET,
            windows: cfg!(windows),
        }
    }
}

impl SlugDecoder<'_> {
    fn entries(&mut self, dir: &Path) -> Vec<(String, String)> {
        if let Some(e) = self.cache.get(dir) {
            return e.clone();
        }
        if self.budget == 0 {
            return Vec::new();
        }
        self.budget -= 1;
        let mut e: Vec<(String, String)> = (self.list)(dir).into_iter().map(|n| {
            let enc = encode(&n);
            (n, enc)
        }).collect();
        e.sort_by(|a, b| b.1.len().cmp(&a.1.len()).then_with(|| a.0.cmp(&b.0)));
        self.cache.insert(dir.to_path_buf(), e.clone());
        e
    }

    fn decode(&mut self, slug: &str) -> Decoded {
        let cut = slug.len() > SLUG_MAX && slug.is_char_boundary(SLUG_MAX);
        let body = if cut { &slug[..SLUG_MAX] } else { slug };
        let Some((root, rest)) = split_root(body, self.windows) else {
            return Decoded { path: slug.to_string(), exact: false };
        };
        let mut best = (0usize, root.clone());
        if let Some(p) = self.walk(&root, rest, 0, &mut best, cut) {
            return Decoded { path: display(&p), exact: !cut };
        }
        let (used, dir) = best;
        let left = rest[used..].trim_matches('-');
        let path = if left.is_empty() { dir } else { dir.join(left) };
        Decoded { path: display(&path), exact: false }
    }

    /// Depth-first over the folders whose encoded names spell `rest[at..]`.
    fn walk(&mut self, dir: &Path, rest: &str, at: usize, best: &mut (usize, PathBuf), cut: bool) -> Option<PathBuf> {
        let left = &rest[at..];
        if left.is_empty() {
            return Some(dir.to_path_buf());
        }
        if at > best.0 {
            *best = (at, dir.to_path_buf());
        }
        for (name, enc) in self.entries(dir) {
            if left == enc {
                return Some(dir.join(&name));
            }
            if left.len() > enc.len() && left.starts_with(enc.as_str()) && left.as_bytes()[enc.len()] == b'-' {
                if let Some(p) = self.walk(&dir.join(&name), rest, at + enc.len() + 1, best, cut) {
                    return Some(p);
                }
            }
        }
        if cut {
            // The cut can land inside the last name.
            if let Some((name, _)) = self.entries(dir).into_iter().find(|(_, enc)| enc.starts_with(left)) {
                return Some(dir.join(name));
            }
        }
        None
    }
}

/// The root a slug starts from and the rest of it: `-Users-x` is `/` + `Users-x`;
/// on Windows `C--Users-x` is `C:\` + `Users-x`.
fn split_root(slug: &str, windows: bool) -> Option<(PathBuf, &str)> {
    let b = slug.as_bytes();
    if windows {
        if b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b'-' && b[2] == b'-' {
            return Some((PathBuf::from(format!("{}:\\", b[0] as char)), &slug[3..]));
        }
        return None;
    }
    slug.strip_prefix('-').map(|rest| (PathBuf::from("/"), rest))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("octo-memfiles-{}-{tag}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        std::fs::canonicalize(d).unwrap()
    }

    /// A decoder over a fake tree given as absolute folder paths.
    fn fake(dirs: &[&str]) -> SlugDecoder<'static> {
        let all: Vec<PathBuf> = dirs.iter().map(PathBuf::from).collect();
        SlugDecoder {
            list: Box::new(move |dir: &Path| {
                all.iter()
                    .filter(|p| p.parent() == Some(dir))
                    .map(|p| p.file_name().unwrap().to_string_lossy().to_string())
                    .collect()
            }),
            cache: HashMap::new(),
            budget: DECODE_BUDGET,
            windows: false,
        }
    }

    #[test]
    fn frontmatter_reads_claude_codes_shape() {
        let text = "---\nname: feedback-delete-own-caches\ndescription: \"Delete build caches; \\\"don't\\\" ask first\"\nmetadata:\n  node_type: memory\n  type: feedback\n  originSessionId: 8dc3\n---\n\nBody text";
        let f = parse_frontmatter(text);
        assert_eq!(f.name.as_deref(), Some("feedback-delete-own-caches"));
        assert_eq!(f.description.as_deref(), Some("Delete build caches; \"don't\" ask first"));
        assert_eq!(f.kind.as_deref(), Some("feedback"));
    }

    #[test]
    fn frontmatter_falls_back_to_a_top_level_type_and_trailing_spaces() {
        let f = parse_frontmatter("---\nname: x\ntype: project\nmetadata: \n  node_type: memory\n---\n");
        assert_eq!(f.kind.as_deref(), Some("project"));
        // metadata.type wins over a top-level type.
        let f = parse_frontmatter("---\ntype: user\nmetadata:\n  type: reference\n---\n");
        assert_eq!(f.kind.as_deref(), Some("reference"));
        // A nested `name:` is not the memory's name.
        let f = parse_frontmatter("---\nmetadata:\n  name: inner\n---\n");
        assert_eq!(f.name, None);
    }

    #[test]
    fn frontmatter_handles_folded_quoted_and_missing_values() {
        let f = parse_frontmatter("---\nname: 'it''s'\ndescription: >-\n  first line\n  second line\n---\n");
        assert_eq!(f.name.as_deref(), Some("it's"));
        assert_eq!(f.description.as_deref(), Some("first line second line"));
        let f = parse_frontmatter("---\ndescription: a plain value\n  that wraps # and a comment\n---\n");
        assert_eq!(f.description.as_deref(), Some("a plain value that wraps"));
        assert_eq!(parse_frontmatter("no frontmatter here\nname: x"), Front::default());
        assert_eq!(parse_frontmatter("\u{feff}---\nname: bom\n---").name.as_deref(), Some("bom"));
        // Unterminated: take what is there.
        assert_eq!(parse_frontmatter("---\nname: open").name.as_deref(), Some("open"));
    }

    #[test]
    fn index_lines_give_titles_and_hooks() {
        let idx = parse_index(
            "# Index\n- [OctoShell lightness hard rule](feedback_octoshell_new_behaviours.md) — app stays light\n\
             - [No hook](./sub/plain.md)\n* [Starred](star.md): with colon\nnot a link\n- [Broken](missing\n",
        );
        assert_eq!(
            idx.get("feedback_octoshell_new_behaviours.md"),
            Some(&IndexLine {
                order: 0,
                title: "OctoShell lightness hard rule".to_string(),
                hook: Some("app stays light".to_string())
            })
        );
        assert_eq!(idx.get("plain.md"), Some(&IndexLine { order: 1, title: "No hook".to_string(), hook: None }));
        assert_eq!(idx.get("star.md").and_then(|x| x.hook.as_deref()), Some("with colon"));
        assert_eq!(idx.get("star.md").map(|x| x.order), Some(2));
        assert_eq!(idx.len(), 3);
    }

    #[test]
    fn encode_matches_claude_code() {
        assert_eq!(encode("/Users/me/Documents/Code/OctoShell"), "-Users-me-Documents-WebDev-OctoShell");
        assert_eq!(encode(".claude-a"), "-claude-a");
        // One dash per UTF-16 unit: a Greek letter is one, an emoji two.
        assert_eq!(encode("αβ"), "--");
        assert_eq!(encode("a😀b"), "a--b");
    }

    #[test]
    fn slugs_decode_by_walking_what_exists() {
        let mut d = fake(&[
            "/Users",
            "/Users/me",
            "/Users/me/.claude-a",
            "/Users/me/Documents",
            "/Users/me/Documents/Code",
            "/Users/me/Documents/Code/octoshell-run",
            "/Users/me/Documents/Code/octoshell-run/wt",
            "/Users/me/Documents/Code/octoshell-run/wt/ui2",
            "/Users/me/Documents/Code/octoshell",
            "/Users/me/Documents/Work",
            "/Users/me/Documents/Work/shop",
            "/Users/me/Documents/Work/shop/shop-api",
            "/Users/me/Documents/Work/shop/shop-api/.wt",
        ]);
        let got = d.decode("-Users-me-Documents-WebDev-octoshell-run-wt-ui2");
        assert_eq!(got.path, "/Users/me/Documents/Code/octoshell-run/wt/ui2");
        assert!(got.exact);
        // A dash in a folder name and a dot-folder.
        let got = d.decode("-Users-me--claude-a");
        assert_eq!(got.path, "/Users/me/.claude-a");
        assert!(got.exact);
        // A worktree folder that's gone: the deepest existing folder plus the rest.
        let got = d.decode("-Users-me-Documents-Work-shop-shop-api--wt-fix-thing");
        assert_eq!(got.path, "/Users/me/Documents/Work/shop/shop-api/.wt/fix-thing");
        assert!(!got.exact);
        // Not a slug at all.
        assert!(!d.decode("plain").exact);
    }

    #[test]
    fn a_cut_slug_decodes_as_far_as_it_goes_and_says_so() {
        let long = format!("/Users/{}", "a".repeat(250));
        let mut d = fake(&["/Users", long.as_str()]);
        let slug = format!("{}-1x2y3z", &encode(&long)[..SLUG_MAX]);
        let got = d.decode(&slug);
        assert_eq!(got.path, long);
        assert!(!got.exact);
    }

    #[test]
    fn windows_roots_split_on_the_drive() {
        let (root, rest) = split_root("C--Users-x-proj", true).unwrap();
        assert_eq!(root, PathBuf::from("C:\\"));
        assert_eq!(rest, "Users-x-proj");
        assert!(split_root("-Users-x", true).is_none());
        assert_eq!(split_root("-Users-x", false).unwrap().1, "Users-x");
    }

    /// A fake config folder with one project memory folder.
    fn config(base: &Path) -> (PathBuf, PathBuf) {
        let cfg = base.join("cfg");
        let mem = cfg.join("projects").join("-tmp-proj").join("memory");
        std::fs::create_dir_all(&mem).unwrap();
        std::fs::write(cfg.join("settings.json"), "{}").unwrap();
        std::fs::write(mem.join("MEMORY.md"), "- [Title](a.md) — hook\n").unwrap();
        std::fs::write(mem.join("a.md"), "---\nname: a\ndescription: d\nmetadata:\n  type: user\n---\nbody").unwrap();
        (cfg, mem)
    }

    #[test]
    fn the_read_check_only_allows_memory_files_of_real_config_folders() {
        let base = tmp("check");
        let (cfg, mem) = config(&base);
        let dirs = vec![cfg.to_string_lossy().to_string()];
        let ok = mem.join("a.md");
        assert!(checked_path(&ok, &dirs, None).is_ok());

        // Outside a memory folder, even inside the config folder.
        std::fs::write(cfg.join("projects").join("-tmp-proj").join("x.md"), "x").unwrap();
        assert!(checked_path(&cfg.join("projects").join("-tmp-proj").join("x.md"), &dirs, None).is_err());
        std::fs::write(cfg.join("CLAUDE.md"), "x").unwrap();
        assert!(checked_path(&cfg.join("CLAUDE.md"), &dirs, None).is_err());
        // Not markdown, even in the memory folder.
        std::fs::write(mem.join("notes.txt"), "x").unwrap();
        assert!(checked_path(&mem.join("notes.txt"), &dirs, None).is_err());
        // Traversal and relative paths.
        assert!(checked_path(&mem.join("..").join("memory").join("a.md"), &dirs, None).is_err());
        assert!(checked_path(Path::new("a.md"), &dirs, None).is_err());
        // A config folder that isn't one: no marker file.
        let fake_cfg = base.join("fake");
        let fake_mem = fake_cfg.join("projects").join("-p").join("memory");
        std::fs::create_dir_all(&fake_mem).unwrap();
        std::fs::write(fake_mem.join("a.md"), "x").unwrap();
        let fake_dirs = vec![fake_cfg.to_string_lossy().to_string()];
        assert!(checked_path(&fake_mem.join("a.md"), &fake_dirs, None).is_err());
        // The right file, but the folder it belongs to wasn't passed.
        assert!(checked_path(&ok, &fake_dirs, None).is_err());

        #[cfg(unix)]
        {
            // A link inside the memory folder that points out of it.
            let secret = base.join("secret.md");
            std::fs::write(&secret, "secret").unwrap();
            std::os::unix::fs::symlink(&secret, mem.join("link.md")).unwrap();
            assert!(checked_path(&mem.join("link.md"), &dirs, None).is_err());
            // A projects folder that is itself a link (shared between accounts) is fine.
            let other = base.join("other");
            std::fs::create_dir_all(&other).unwrap();
            std::fs::write(other.join(".claude.json"), "{}").unwrap();
            std::os::unix::fs::symlink(cfg.join("projects"), other.join("projects")).unwrap();
            let other_dirs = vec![other.to_string_lossy().to_string()];
            let via_link = other.join("projects").join("-tmp-proj").join("memory").join("a.md");
            assert!(checked_path(&via_link, &other_dirs, None).is_ok());
            // A project whose `memory` links to a folder elsewhere is a memory folder too.
            let elsewhere = base.join("repo-memory");
            std::fs::create_dir_all(&elsewhere).unwrap();
            std::fs::write(elsewhere.join("m.md"), "x").unwrap();
            std::fs::create_dir_all(cfg.join("projects").join("-linked")).unwrap();
            std::os::unix::fs::symlink(&elsewhere, cfg.join("projects").join("-linked").join("memory")).unwrap();
            assert!(checked_path(&elsewhere.join("m.md"), &dirs, None).is_ok());
            // ...but not any folder next to it.
            std::fs::write(base.join("loose.md"), "x").unwrap();
            assert!(checked_path(&base.join("loose.md"), &dirs, None).is_err());
        }
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn scan_lists_frontmatter_and_index_and_folds_shared_roots() {
        let base = tmp("scan");
        let (cfg, _mem) = config(&base);
        #[cfg(unix)]
        let twin = {
            let twin = base.join("twin");
            std::fs::create_dir_all(&twin).unwrap();
            std::fs::write(twin.join("history.jsonl"), "").unwrap();
            std::os::unix::fs::symlink(cfg.join("projects"), twin.join("projects")).unwrap();
            // A worktree project whose memory is a link to the repo's.
            let wt = cfg.join("projects").join("-tmp-proj--wt-x");
            std::fs::create_dir_all(&wt).unwrap();
            std::os::unix::fs::symlink("../-tmp-proj/memory", wt.join("memory")).unwrap();
            Some(twin)
        };
        #[cfg(not(unix))]
        let twin: Option<PathBuf> = None;
        let mut accounts = vec![AccountArg { config_dir: cfg.to_string_lossy().into(), name: "one".into() }];
        if let Some(t) = &twin {
            accounts.push(AccountArg { config_dir: t.to_string_lossy().into(), name: "two".into() });
        }
        accounts.push(AccountArg { config_dir: base.join("nope").to_string_lossy().into(), name: "gone".into() });
        let got = scan(accounts, None);

        assert_eq!(got.roots.len(), 1, "a shared projects folder is scanned once");
        assert_eq!(got.roots[0].accounts.len(), if twin.is_some() { 2 } else { 1 });
        assert_eq!(got.roots[0].memory_dirs, 1, "a linked memory folder counts once");
        if twin.is_some() {
            assert_eq!(got.aliases.len(), 1);
            assert_eq!(got.aliases[0].slug, "-tmp-proj--wt-x");
            assert_eq!(got.aliases[0].owner_slug, "-tmp-proj");
        }
        assert_eq!(got.accounts.last().unwrap().error.as_deref(), Some("folder not found"));
        assert_eq!(got.files.len(), 2);
        let index = &got.files[0];
        assert!(index.is_index);
        let a = &got.files[1];
        assert_eq!(a.file_name, "a.md");
        assert_eq!(a.name.as_deref(), Some("a"));
        assert_eq!(a.description.as_deref(), Some("d"));
        assert_eq!(a.kind.as_deref(), Some("user"));
        assert_eq!(a.index_title.as_deref(), Some("Title"));
        assert_eq!(a.index_hook.as_deref(), Some("hook"));
        assert!(a.in_index);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn the_list_reads_frontmatter_only() {
        let base = tmp("head");
        let p = base.join("m.md");
        std::fs::write(&p, "---\nname: n\n---\nBODY SHOULD NOT BE READ").unwrap();
        let head = read_frontmatter_text(&p);
        assert!(head.contains("name: n"));
        assert!(!head.contains("BODY"));
        std::fs::write(&p, "no frontmatter\n---\n").unwrap();
        assert_eq!(read_frontmatter_text(&p), "");
        let _ = std::fs::remove_dir_all(&base);
    }
}
