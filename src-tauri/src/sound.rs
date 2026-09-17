//! Playing a sound file the webview cannot reach.
//!
//! Sounds that ship with OctoShell are played in the webview (Vite gives them a
//! URL, and `HTMLAudioElement.volume` is the whole volume story). The OS sounds
//! and a user's own file live outside the webview's asset scope, so they are
//! played here with the same helper each platform already has: `afplay` on
//! macOS, WPF's MediaPlayer on Windows, `paplay`/`aplay` elsewhere. Volume is
//! the same 0-100 slider the rest of the app uses.
//!
//! Fire and forget: a notification sound that fails is never worth an error in
//! front of the user, and never worth blocking the turn that triggered it.

use std::path::{Path, PathBuf};
use std::process::Command;

use crate::platform;

/// One sound the OS ships, as offered in the sound picker.
#[derive(serde::Serialize)]
pub struct SystemSound {
    /// What the user sees ("Glass"), and what the setting stores.
    pub label: String,
    pub path: String,
}

#[cfg(target_os = "macos")]
const SYSTEM_SOUND_DIRS: &[&str] = &["/System/Library/Sounds"];
#[cfg(target_os = "linux")]
const SYSTEM_SOUND_DIRS: &[&str] = &["/usr/share/sounds/freedesktop/stereo", "/usr/share/sounds"];

#[cfg(target_os = "macos")]
const SYSTEM_SOUND_EXTS: &[&str] = &["aiff"];
#[cfg(not(target_os = "macos"))]
const SYSTEM_SOUND_EXTS: &[&str] = &["wav", "ogg", "oga"];

#[cfg(windows)]
fn system_sound_dirs() -> Vec<PathBuf> {
    let root = std::env::var("WINDIR").unwrap_or_else(|_| "C:\\Windows".into());
    vec![PathBuf::from(root).join("Media")]
}
#[cfg(not(windows))]
fn system_sound_dirs() -> Vec<PathBuf> {
    SYSTEM_SOUND_DIRS.iter().map(PathBuf::from).collect()
}

/// The OS sounds available on this machine, sorted by name and de-duplicated by
/// label (two directories can carry the same name; the first one wins).
#[tauri::command]
pub fn system_sounds() -> Vec<SystemSound> {
    let mut out: Vec<SystemSound> = Vec::new();
    for dir in system_sound_dirs() {
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        for entry in entries.flatten() {
            let path = entry.path();
            let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("").to_lowercase();
            if !SYSTEM_SOUND_EXTS.contains(&ext.as_str()) {
                continue;
            }
            let Some(label) = path.file_stem().and_then(|s| s.to_str()) else { continue };
            if out.iter().any(|s| s.label == label) {
                continue;
            }
            out.push(SystemSound { label: label.to_string(), path: path.to_string_lossy().into_owned() });
        }
    }
    out.sort_by(|a, b| a.label.to_lowercase().cmp(&b.label.to_lowercase()));
    out
}

/// Play `path` at `volume` (0-100). Returns an error only for a path that is not
/// a readable file, so the picker can say "that file is gone" instead of playing
/// silence; a player that fails afterwards stays quiet.
#[tauri::command]
pub fn play_sound_file(path: String, volume: u8) -> Result<(), String> {
    let p = Path::new(&path);
    if !p.is_file() {
        return Err(format!("No sound file at {path}"));
    }
    let v = volume.min(100);
    if v == 0 {
        return Ok(());
    }
    spawn_player(p, v);
    Ok(())
}

/// Linear on the amplitude axis, like the players' own scales: 0 silent,
/// 100 the file's recorded level, so the OS master volume stays in charge.
fn spawn_player(path: &Path, volume: u8) {
    let fraction = f64::from(volume) / 100.0;

    #[cfg(target_os = "macos")]
    let mut cmd = {
        let mut c = Command::new("afplay");
        c.arg("-v").arg(format!("{fraction:.3}")).arg(path);
        c
    };

    #[cfg(windows)]
    let mut cmd = {
        // SoundPlayer has no volume knob; WPF's MediaPlayer does, and falls back
        // to SoundPlayer where PresentationCore is unavailable.
        let escaped = path.to_string_lossy().replace('\'', "''");
        let script = format!(
            "try {{ Add-Type -AssemblyName PresentationCore -ErrorAction Stop; \
             $p = New-Object System.Windows.Media.MediaPlayer; \
             $p.Open([System.Uri]::new('{escaped}', [System.UriKind]::Absolute)); \
             $p.Volume = {fraction:.3}; \
             while (-not $p.NaturalDuration.HasTimeSpan) {{ Start-Sleep -Milliseconds 20 }}; \
             $ms = [int]$p.NaturalDuration.TimeSpan.TotalMilliseconds + 150; \
             $p.Play(); Start-Sleep -Milliseconds $ms; $p.Close() }} \
             catch {{ (New-Object System.Media.SoundPlayer '{escaped}').PlaySync() }}"
        );
        let mut c = Command::new("powershell");
        c.args(["-NoProfile", "-Command", &script]);
        c
    };

    #[cfg(all(unix, not(target_os = "macos")))]
    let mut cmd = {
        // paplay's --volume is 0-65536 linear; aplay (the fallback) has no knob.
        let mut c = Command::new("sh");
        let p = path.to_string_lossy().replace('\'', "'\\''");
        let pa = (fraction * 65536.0).round() as i64;
        c.arg("-c").arg(format!("paplay --volume {pa} '{p}' 2>/dev/null || aplay '{p}' 2>/dev/null"));
        c
    };

    platform::hide_console(&mut cmd);
    cmd.stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    // Detached: the player outlives this call by design, and a zombie here would
    // be one per notification.
    if let Ok(mut child) = cmd.spawn() {
        std::thread::spawn(move || {
            let _ = child.wait();
        });
    }
}
