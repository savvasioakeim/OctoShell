//! What the Recording workspace needs from this machine: where OBS is, how to reach its
//! remote control, and the video files. The page talks to OBS itself (src/recording/obs.ts).

use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::Command;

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

/// OBS doesn't record into a folder that is gone, and says so only in its log.
#[tauri::command]
pub fn record_folder(path: String) -> Result<(), String> {
    std::fs::create_dir_all(&path).map_err(|e| format!("OBS saves its recordings in {path}, and that folder can't be made: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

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
