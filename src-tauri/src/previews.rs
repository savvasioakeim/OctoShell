// "Open in browser" for an ```html fence in an agent reply.
//
// The page is written to a previews folder under the app's cache dir, named by
// the hash of its content so opening the same fence again reuses its file. The
// folder keeps the newest few files: each new write deletes the oldest past the
// cap, so there's no timer and no sweep at launch.

use std::path::{Path, PathBuf};
use std::time::SystemTime;

use tauri::{AppHandle, Manager};

/// The biggest page we write. An agent reply never comes close.
pub const MAX_PREVIEW_BYTES: usize = 5 * 1024 * 1024;

/// How many pages the folder keeps.
pub const KEEP_PREVIEWS: usize = 20;

/// The file name for a page: 32 hex digits of its sha256, then `.html`.
pub fn preview_name(html: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    let hex: String = Sha256::digest(html).iter().take(16).map(|b| format!("{b:02x}")).collect();
    format!("{hex}.html")
}

/// Delete the oldest files in `dir` until at most `keep` remain, never `except`.
/// Only plain files count. Returns how many went.
pub fn prune(dir: &Path, keep: usize, except: &Path) -> u32 {
    let Ok(entries) = std::fs::read_dir(dir) else { return 0 };
    let mut files: Vec<(SystemTime, PathBuf)> = entries
        .filter_map(Result::ok)
        .filter(|e| e.file_type().is_ok_and(|t| t.is_file()))
        .map(|e| {
            let at = e.metadata().and_then(|m| m.modified()).unwrap_or(SystemTime::UNIX_EPOCH);
            (at, e.path())
        })
        .collect();
    if files.len() <= keep {
        return 0;
    }
    files.sort();
    let extra = files.len() - keep;
    let mut removed = 0;
    for (_, p) in files.iter().filter(|(_, p)| p != except).take(extra) {
        if std::fs::remove_file(p).is_ok() {
            removed += 1;
        }
    }
    removed
}

/// Write `html` into `dir` (made on first use) and return its path. A page
/// that's already there is reused and marked as the newest; a new one makes
/// the folder drop its oldest files past `KEEP_PREVIEWS`.
pub fn write_preview(dir: &Path, html: &str) -> Result<PathBuf, String> {
    if html.len() > MAX_PREVIEW_BYTES {
        return Err("This page is over 5 MB, too big to open".into());
    }
    let path = dir.join(preview_name(html.as_bytes()));
    if path.is_file() {
        let touched = std::fs::File::options()
            .write(true)
            .open(&path)
            .and_then(|f| f.set_modified(SystemTime::now()));
        if touched.is_ok() {
            return Ok(path);
        }
    }
    std::fs::create_dir_all(dir).map_err(|e| format!("Couldn't make the previews folder: {e}"))?;
    // Write beside it, then rename, so a half-written page is never reused.
    let tmp = path.with_extension("html.part");
    std::fs::write(&tmp, html)
        .and_then(|()| std::fs::rename(&tmp, &path))
        .map_err(|e| {
            let _ = std::fs::remove_file(&tmp);
            format!("Couldn't save the page: {e}")
        })?;
    prune(dir, KEEP_PREVIEWS, &path);
    Ok(path)
}

/// Save an agent's HTML page and open it in the default browser.
#[tauri::command]
pub async fn open_html_preview(app: AppHandle, html: String) -> Result<(), String> {
    let dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| format!("No cache folder: {e}"))?
        .join("previews");
    let path = tauri::async_runtime::spawn_blocking(move || write_preview(&dir, &html))
        .await
        .map_err(|e| e.to_string())??;
    crate::agent_mcp::open_in_browser(&path.to_string_lossy())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    /// A fresh, empty directory per test.
    fn tmp(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("octo-previews-{}-{tag}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn set_age(p: &Path, secs_ago: u64) {
        let f = std::fs::File::options().write(true).open(p).unwrap();
        f.set_modified(SystemTime::now() - Duration::from_secs(secs_ago)).unwrap();
    }

    fn count(dir: &Path) -> usize {
        std::fs::read_dir(dir).unwrap().count()
    }

    #[test]
    fn names_are_stable_per_content_and_safe() {
        let a = preview_name(b"<h1>a</h1>");
        assert_eq!(a, preview_name(b"<h1>a</h1>"));
        assert_ne!(a, preview_name(b"<h1>b</h1>"));
        assert_eq!(a.len(), 32 + ".html".len());
        assert!(a.ends_with(".html"));
        assert!(a.trim_end_matches(".html").bytes().all(|b| b.is_ascii_hexdigit()));
    }

    #[test]
    fn the_same_page_reuses_one_file() {
        let dir = tmp("reuse");
        let p1 = write_preview(&dir, "<p>same</p>").unwrap();
        let p2 = write_preview(&dir, "<p>same</p>").unwrap();
        assert_eq!(p1, p2);
        assert_eq!(count(&dir), 1);
        assert_eq!(std::fs::read_to_string(&p1).unwrap(), "<p>same</p>");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn makes_the_folder_on_first_write() {
        let dir = tmp("mkdir").join("previews");
        assert!(!dir.exists());
        let p = write_preview(&dir, "<p>x</p>").unwrap();
        assert!(p.is_file());
        let _ = std::fs::remove_dir_all(dir.parent().unwrap());
    }

    #[test]
    fn refuses_a_page_over_the_cap_and_writes_nothing() {
        let dir = tmp("cap");
        let big = "a".repeat(MAX_PREVIEW_BYTES + 1);
        assert!(write_preview(&dir, &big).is_err());
        assert_eq!(count(&dir), 0);
        let at_cap = "a".repeat(MAX_PREVIEW_BYTES);
        assert!(write_preview(&dir, &at_cap).is_ok());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_new_page_drops_the_oldest_past_the_cap() {
        let dir = tmp("prune");
        let mut paths = Vec::new();
        for i in 0..KEEP_PREVIEWS {
            let p = write_preview(&dir, &format!("<p>{i}</p>")).unwrap();
            set_age(&p, 1000 - i as u64);
            paths.push(p);
        }
        assert_eq!(count(&dir), KEEP_PREVIEWS);
        let newest = write_preview(&dir, "<p>new</p>").unwrap();
        assert_eq!(count(&dir), KEEP_PREVIEWS);
        assert!(newest.is_file());
        assert!(!paths[0].exists(), "the oldest went");
        assert!(paths[1..].iter().all(|p| p.exists()));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn reopening_a_page_marks_it_newest_so_it_survives_the_next_prune() {
        let dir = tmp("touch");
        let mut paths = Vec::new();
        for i in 0..KEEP_PREVIEWS {
            let p = write_preview(&dir, &format!("<p>{i}</p>")).unwrap();
            set_age(&p, 1000 - i as u64);
            paths.push(p);
        }
        write_preview(&dir, "<p>0</p>").unwrap();
        write_preview(&dir, "<p>new</p>").unwrap();
        assert!(paths[0].exists(), "reopened, so kept");
        assert!(!paths[1].exists(), "now the oldest, so dropped");
        assert_eq!(count(&dir), KEEP_PREVIEWS);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn prune_never_deletes_the_file_it_spares_and_skips_folders() {
        let dir = tmp("except");
        std::fs::create_dir(dir.join("sub")).unwrap();
        let old = dir.join("old.html");
        let mid = dir.join("mid.html");
        let keep = dir.join("keep.html");
        for p in [&old, &mid, &keep] {
            std::fs::write(p, "x").unwrap();
        }
        set_age(&keep, 300);
        set_age(&old, 200);
        set_age(&mid, 100);
        assert_eq!(prune(&dir, 1, &keep), 2);
        assert!(keep.exists() && !old.exists() && !mid.exists());
        assert!(dir.join("sub").is_dir());
        assert_eq!(prune(&dir, 5, &keep), 0);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
