//! Pictures in the agent feed. The webview has no way to a file by its path, so it
//! asks here: for a picture a reply points at, and to keep one a tool returned.

use std::path::{Component, Path, PathBuf, Prefix};
use std::sync::Once;
use std::time::{Duration, SystemTime};

use crate::platform;

const MAX_BYTES: u64 = 20 * 1024 * 1024;
const KINDS: [&str; 7] = ["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg"];
/// How long a tool's picture is kept. It is a look back, not the project's file.
const KEEP: Duration = Duration::from_secs(14 * 24 * 60 * 60);

/// Where `path`, as a reply wrote it, is. The text is the agent's and is opened as
/// soon as it is drawn, so a path on another machine is refused: Windows would sign
/// in there with the user's account.
fn locate(path: &str, cwd: &str) -> Result<PathBuf, String> {
    let remote = path.starts_with(['/', '\\']) && path[1..].starts_with(['/', '\\']);
    let odd = |p: &Path| matches!(p.components().next(), Some(Component::Prefix(x)) if !matches!(x.kind(), Prefix::Disk(_)));
    if remote || odd(Path::new(path)) {
        return Err("not a file of this computer".into());
    }
    let full = Path::new(cwd).join(path);
    let kind = full.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    if !full.is_absolute() || !KINDS.contains(&kind.as_str()) {
        return Err("not a picture".into());
    }
    Ok(full)
}

/// The bytes of the picture at `path`, which may be relative to `cwd`.
#[tauri::command(async)]
pub fn read_picture(path: String, cwd: String) -> Result<tauri::ipc::Response, String> {
    let full = locate(&path, &cwd)?;
    let meta = std::fs::metadata(&full).map_err(|e| e.to_string())?;
    if !meta.is_file() || meta.len() > MAX_BYTES {
        return Err("not a picture, or over 20 MB".into());
    }
    std::fs::read(&full).map(tauri::ipc::Response::new).map_err(|e| e.to_string())
}

fn kind_of(bytes: &[u8]) -> Option<&'static str> {
    match bytes {
        [0x89, b'P', b'N', b'G', ..] => Some("png"),
        [0xff, 0xd8, 0xff, ..] => Some("jpg"),
        [b'G', b'I', b'F', b'8', ..] => Some("gif"),
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => Some("webp"),
        _ => None,
    }
}

/// Write `bytes` into `dir` under a name made of them, so a repeat is one file.
fn keep_in(dir: &Path, bytes: &[u8], kind: &str) -> Result<PathBuf, String> {
    use std::hash::{DefaultHasher, Hash, Hasher};
    let mut h = DefaultHasher::new();
    bytes.hash(&mut h);
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let path = dir.join(format!("{:016x}-{}.{kind}", h.finish(), bytes.len()));
    // Written again even when it is there, which makes it new to `sweep`.
    std::fs::write(&path, bytes).map_err(|e| e.to_string())?;
    Ok(path)
}

/// Delete the pictures and pages of `dir` that were kept longer than `keep`.
fn sweep(dir: &Path, keep: Duration) {
    let Ok(files) = std::fs::read_dir(dir) else { return };
    for f in files.flatten() {
        let ours = f.path().extension().and_then(|e| e.to_str()).is_some_and(|e| e == "html" || KINDS.contains(&e));
        let old = f.metadata().ok().filter(|m| m.is_file()).and_then(|m| m.modified().ok())
            .and_then(|t| SystemTime::now().duration_since(t).ok())
            .is_some_and(|age| age > keep);
        if ours && old {
            let _ = std::fs::remove_file(f.path());
        }
    }
}

/// Keep a picture a tool returned (base64, as it came) and answer its path.
#[tauri::command(async)]
pub fn keep_picture(data: String) -> Result<String, String> {
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    if data.len() as u64 > MAX_BYTES / 3 * 4 {
        return Err("over 20 MB".into());
    }
    let bytes = STANDARD.decode(data.as_bytes()).map_err(|e| e.to_string())?;
    let kind = kind_of(&bytes).ok_or("not a picture")?;
    keep(&bytes, kind).map(|p| p.to_string_lossy().into_owned())
}

fn keep(bytes: &[u8], kind: &str) -> Result<PathBuf, String> {
    let dir = platform::pictures_dir();
    static SWEPT: Once = Once::new();
    SWEPT.call_once(|| sweep(&dir, KEEP));
    keep_in(&dir, bytes, kind)
}

/// Open an HTML block of a reply in the browser. `html` is the file `pageFile` makes,
/// which keeps the agent's page from running anything or reaching the network.
#[tauri::command(async)]
pub fn open_page(html: String) -> Result<(), String> {
    if html.len() as u64 > MAX_BYTES {
        return Err("over 20 MB".into());
    }
    crate::pty::open_in_browser(&keep(html.as_bytes(), "html")?.to_string_lossy())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_pictures_of_this_computer_are_found() {
        let cwd = std::env::temp_dir();
        let cwd = cwd.to_str().unwrap();
        assert_eq!(locate("docs/a.PNG", cwd).unwrap(), Path::new(cwd).join("docs/a.PNG"));
        let whole = Path::new(cwd).join("b.svg");
        assert_eq!(locate(whole.to_str().unwrap(), "").unwrap(), whole);
        for no in [r"\\srv\share\a.png", "//srv/share/a.png", r"\/srv/a.png", "notes.txt", "png", ""] {
            assert!(locate(no, cwd).is_err(), "{no}");
        }
        #[cfg(windows)]
        for no in [r"\\?\UNC\srv\share\a.png", r"\\.\pipe\a.png"] {
            assert!(locate(no, cwd).is_err(), "{no}");
        }
        assert!(locate("a.png", "").is_err(), "no folder to look in");
    }

    #[test]
    fn a_kept_picture_is_one_file_until_it_is_old() {
        let dir = std::env::temp_dir().join(format!("octoshell-pictures-test-{}", std::process::id()));
        let png = b"\x89PNG\r\n\x1a\nrest";
        let path = keep_in(&dir, png, kind_of(png).unwrap()).unwrap();
        assert_eq!(keep_in(&dir, png, "png").unwrap(), path);
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
        assert!(kind_of(b"<script>").is_none());
        let page = keep_in(&dir, b"<h1>a</h1>", "html").unwrap();
        std::fs::write(dir.join("notes.txt"), "mine").unwrap();
        sweep(&dir, KEEP);
        assert!(path.exists(), "still new");
        std::thread::sleep(Duration::from_millis(30));
        sweep(&dir, Duration::from_millis(1));
        assert!(!path.exists() && !page.exists() && dir.join("notes.txt").exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
