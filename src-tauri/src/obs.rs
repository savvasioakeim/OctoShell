//! What the Media workspace needs from this machine: where OBS is, how to reach its
//! remote control, and the video files. The page talks to OBS itself (src/recording/obs.ts).

use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;

use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Manager};

use crate::platform;

#[derive(Serialize)]
pub struct ObsSetup {
    installed: bool,
    /// Its WebSocket server is switched on.
    enabled: bool,
    /// None when OBS has saved no settings for it: then there is nothing to connect to. A test
    /// build without its own stand-in would find the user's OBS at the usual port.
    port: Option<u16>,
    password: Option<String>,
}

/// The build that scenarios drive must never reach the user's own OBS.
fn is_test() -> bool {
    platform::app_id() == "com.octoshell.test"
}

fn config_file() -> Option<PathBuf> {
    if is_test() {
        return Some(platform::cache_dir().join("obs-websocket.json"));
    }
    #[cfg(windows)]
    let base = std::env::var_os("APPDATA").map(PathBuf::from);
    #[cfg(target_os = "macos")]
    let base = platform::home_dir().map(|h| h.join("Library/Application Support"));
    #[cfg(all(unix, not(target_os = "macos")))]
    let base = platform::home_dir().map(|h| h.join(".config"));
    Some(base?.join("obs-studio/plugin_config/obs-websocket/config.json"))
}

fn program() -> Option<PathBuf> {
    #[cfg(windows)]
    let at = PathBuf::from(std::env::var_os("ProgramFiles")?).join(r"obs-studio\bin\64bit\obs64.exe");
    #[cfg(target_os = "macos")]
    let at = PathBuf::from("/Applications/OBS.app");
    #[cfg(all(unix, not(target_os = "macos")))]
    let at = PathBuf::from("/usr/bin/obs");
    at.exists().then_some(at)
}

fn read_setup(installed: bool, config: Option<&str>) -> ObsSetup {
    let c: Value = config.and_then(|c| serde_json::from_str(c).ok()).unwrap_or_default();
    ObsSetup {
        installed,
        enabled: c["server_enabled"].as_bool().unwrap_or(false),
        port: c["server_port"].as_u64().and_then(|p| u16::try_from(p).ok()),
        password: c["server_password"].as_str().map(str::to_owned),
    }
}

#[tauri::command]
pub fn obs_setup() -> ObsSetup {
    let config = config_file().and_then(|f| std::fs::read_to_string(f).ok());
    // One that is somewhere else has left its settings.
    read_setup(config.is_some() || program().is_some(), config.as_deref())
}

/// Start OBS, out of the way. It is the user's program: it stays when OctoShell closes.
#[tauri::command]
pub fn obs_open() -> Result<(), String> {
    if is_test() {
        return Err("a test build does not open OBS".into());
    }
    let program = program().ok_or("OBS was not found on this computer. Open it yourself.")?;
    #[cfg(target_os = "macos")]
    let mut cmd = {
        let mut c = Command::new("open");
        c.arg("-g").arg(&program);
        c
    };
    #[cfg(not(target_os = "macos"))]
    let mut cmd = {
        let mut c = Command::new(&program);
        // OBS looks for its own files next to where it was started.
        c.current_dir(program.parent().unwrap()).arg("--minimize-to-tray");
        c
    };
    cmd.spawn().map(|_| ()).map_err(|e| format!("could not open OBS: {e}"))
}

fn is_video(path: &str) -> bool {
    let ext = Path::new(path).extension().and_then(|e| e.to_str()).unwrap_or_default().to_ascii_lowercase();
    ["mp4", "mkv", "mov", "webm", "flv", "ts", "m4v"].contains(&ext.as_str())
}

/// The size of each video, none for one that is gone, and leave for the page to play them.
#[tauri::command]
pub fn clip_sizes(app: AppHandle, paths: Vec<String>) -> Vec<Option<u64>> {
    let scope = app.asset_protocol_scope();
    paths
        .iter()
        .map(|p| {
            let file = std::fs::metadata(p).ok().filter(|m| m.is_file() && is_video(p))?;
            scope.allow_file(p).ok()?;
            Some(file.len())
        })
        .collect()
}

/// A part of a video, for the page to take it apart into frames. Less at the end of the file.
#[tauri::command(async)]
pub fn clip_bytes(app: AppHandle, path: String, from: u64, size: u64) -> Result<tauri::ipc::Response, String> {
    if !is_video(&path) || !app.asset_protocol_scope().is_allowed(&path) {
        return Err("not a video of the list".into());
    }
    let read = || {
        let mut file = std::fs::File::open(&path)?;
        file.seek(SeekFrom::Start(from))?;
        let mut part = Vec::new();
        file.take(size.min(64 << 20)).read_to_end(&mut part)?;
        Ok::<_, std::io::Error>(part)
    };
    read().map(tauri::ipc::Response::new).map_err(|e| format!("could not read the video: {e}"))
}

/// The video that is being written, next to the one it is made of.
static FILM: Mutex<Option<(std::fs::File, PathBuf)>> = Mutex::new(None);

fn film_path(raw: &str, cut: bool) -> PathBuf {
    let raw = Path::new(raw);
    raw.with_file_name(format!("{} {}.mp4", raw.file_stem().unwrap_or_default().to_string_lossy(), if cut { "cut" } else { "promo" }))
}

/// Begin to write what is made of this video. One at a time.
#[tauri::command]
pub fn film_begin(app: AppHandle, raw: String, cut: bool) -> Result<(), String> {
    if !is_video(&raw) || !app.asset_protocol_scope().is_allowed(&raw) {
        return Err("not a video of the list".into());
    }
    let to = film_path(&raw, cut);
    let file = std::fs::File::create(to.with_extension("part")).map_err(|e| format!("could not write the video: {e}"))?;
    *FILM.lock().unwrap() = Some((file, to));
    Ok(())
}

#[tauri::command(async)]
pub fn film_write(request: tauri::ipc::Request<'_>) -> Result<(), String> {
    let tauri::ipc::InvokeBody::Raw(data) = request.body() else { return Err("no data".into()) };
    let mut film = FILM.lock().unwrap();
    let (file, _) = film.as_mut().ok_or("nothing is being written")?;
    file.write_all(data).map_err(|e| format!("could not write the video: {e}"))
}

/// Correct what was not known at the beginning, and give it its name.
#[tauri::command(async)]
pub fn film_end(app: AppHandle, at: u64, patch: Vec<u8>) -> Result<(), String> {
    let (mut file, to) = FILM.lock().unwrap().take().ok_or("nothing is being written")?;
    let end = || {
        file.seek(SeekFrom::Start(at))?;
        file.write_all(&patch)?;
        file.sync_all()?;
        drop(file);
        std::fs::rename(to.with_extension("part"), &to)
    };
    end().map_err(|e| format!("could not finish the video: {e}"))?;
    app.asset_protocol_scope().allow_file(&to).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn clip_delete(path: String) -> Result<(), String> {
    if !is_video(&path) {
        return Err("not a video".into());
    }
    match std::fs::remove_file(&path) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(format!("could not delete the video: {e}")),
        _ => Ok(()),
    }
}

/// Show a video in the system's file manager, selected where that can be asked for.
#[tauri::command]
pub fn clip_show(path: String) -> Result<(), String> {
    if !is_video(&path) {
        return Err("not a video".into());
    }
    if !Path::new(&path).is_file() {
        return Err("the file is gone".into());
    }
    #[cfg(windows)]
    let mut cmd = {
        use std::os::windows::process::CommandExt;
        let mut c = Command::new("explorer");
        // Explorer reads its own line: the quotes go around the path only. OBS writes S:/videos.
        c.raw_arg(format!("/select,\"{}\"", path.replace('/', "\\")));
        c
    };
    #[cfg(target_os = "macos")]
    let mut cmd = {
        let mut c = Command::new("open");
        c.arg("-R").arg(&path);
        c
    };
    #[cfg(all(unix, not(target_os = "macos")))]
    let mut cmd = {
        let mut c = Command::new("xdg-open");
        c.arg(Path::new(&path).parent().unwrap_or(Path::new("/")));
        c
    };
    cmd.spawn().map(|_| ()).map_err(|e| format!("could not open the file manager: {e}"))
}

/// Put a video on the clipboard as a file, to be pasted in a chat or a folder.
#[tauri::command(async)]
pub fn clip_copy(path: String) -> Result<(), String> {
    if !is_video(&path) {
        return Err("not a video".into());
    }
    if !Path::new(&path).is_file() {
        return Err("the file is gone".into());
    }
    #[cfg(windows)]
    let mut cmd = {
        let mut c = Command::new("powershell");
        c.args(["-NoProfile", "-NonInteractive", "-Command", "$ErrorActionPreference = 'Stop'; Set-Clipboard -LiteralPath $env:OCTOSHELL_CLIP"]);
        c.env("OCTOSHELL_CLIP", path.replace('/', "\\"));
        // Else it looks for its modules where a newer PowerShell has its own.
        c.env_remove("PSModulePath");
        c
    };
    #[cfg(target_os = "macos")]
    let mut cmd = {
        let mut c = Command::new("osascript");
        c.args(["-e", "on run a", "-e", "set the clipboard to (POSIX file (item 1 of a))", "-e", "end run", &path]);
        c
    };
    #[cfg(all(unix, not(target_os = "macos")))]
    let mut cmd = {
        // Both stay to give it to whoever pastes, and close what they hold of ours.
        let uri = tauri::Url::from_file_path(&path).map_err(|_| "not a whole path")?;
        let mut c = Command::new("sh");
        c.args(["-c", r#"if [ -n "$WAYLAND_DISPLAY" ] && command -v wl-copy >/dev/null; then printf '%s\r\n' "$1" | wl-copy -t text/uri-list; elif command -v xclip >/dev/null; then printf '%s\r\n' "$1" | xclip -selection clipboard -t text/uri-list; else exit 1; fi >/dev/null"#, "sh", uri.as_str()]);
        c
    };
    platform::hide_console(&mut cmd);
    #[cfg(all(unix, not(target_os = "macos")))]
    cmd.stderr(std::process::Stdio::null());
    let out = cmd.output().map_err(|e| format!("could not copy the video: {e}"))?;
    if out.status.success() {
        return Ok(());
    }
    Err(if cfg!(target_os = "linux") { "could not copy the video: wl-copy or xclip is needed".into() } else { format!("could not copy the video: {}", String::from_utf8_lossy(&out.stderr).trim()) })
}

/// OBS doesn't record into a folder that is gone, and says so only in its log.
#[tauri::command]
pub fn record_folder(path: String) -> Result<(), String> {
    std::fs::create_dir_all(&path).map_err(|e| format!("OBS saves its recordings in {path}, and that folder can't be made: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_film_lies_next_to_what_it_is_made_of() {
        assert_eq!(film_path("S:/records/2026-12-31 06-12.49.mp4", false), Path::new("S:/records/2026-12-31 06-12.49 promo.mp4"));
        assert_eq!(film_path("S:/records/a.mp4", true), Path::new("S:/records/a cut.mp4"));
    }

    #[test]
    fn reads_what_obs_saved() {
        let s = read_setup(true, Some(r#"{"server_enabled":true,"server_port":4460,"server_password":"x"}"#));
        assert!(s.enabled && s.port == Some(4460) && s.password.as_deref() == Some("x"));
        let none = read_setup(false, None);
        assert!(!none.enabled && none.port.is_none() && none.password.is_none());
    }

    #[test]
    fn only_videos_are_touched() {
        assert!(is_video(r"S:\records\a.MP4") && is_video("/a/b.mkv"));
        assert!(!is_video("/etc/passwd") && !is_video("mp4") && clip_delete("notes.txt".into()).is_err());
    }
}
