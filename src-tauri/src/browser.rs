//! The browser that agents test with: the Edge or Chrome of this computer, in a window and
//! with a profile of its own, one per project. The page drives it (src/browser/cdp.ts).

use std::collections::HashMap;
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Serialize;

use crate::{jobctl, platform};

/// The main process of each project's browser.
static RUNNING: Mutex<Option<HashMap<PathBuf, u32>>> = Mutex::new(None);

#[derive(Serialize)]
pub struct Reached {
    port: u16,
    path: String,
    /// It was closed until now.
    fresh: bool,
}

fn programs() -> Vec<PathBuf> {
    #[cfg(windows)]
    {
        let from = |var: &str, rest: &str| std::env::var_os(var).map(|b| PathBuf::from(b).join(rest));
        [
            from("ProgramFiles(x86)", r"Microsoft\Edge\Application\msedge.exe"),
            from("ProgramFiles", r"Microsoft\Edge\Application\msedge.exe"),
            from("ProgramFiles", r"Google\Chrome\Application\chrome.exe"),
            from("LOCALAPPDATA", r"Google\Chrome\Application\chrome.exe"),
        ]
        .into_iter()
        .flatten()
        .collect()
    }
    #[cfg(target_os = "macos")]
    {
        ["Google Chrome", "Microsoft Edge", "Chromium"].iter().map(|n| PathBuf::from(format!("/Applications/{n}.app/Contents/MacOS/{n}"))).collect()
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        ["google-chrome", "microsoft-edge", "chromium", "chromium-browser"].iter().map(|n| PathBuf::from("/usr/bin").join(n)).collect()
    }
}

/// A folder name for a project: readable, and different for two projects of the same name.
fn folder_name(project: &str) -> String {
    let same = project.replace('\\', "/").trim_end_matches('/').to_lowercase();
    let hash = same.bytes().fold(0xcbf2_9ce4_8422_2325u64, |h, b| (h ^ u64::from(b)).wrapping_mul(0x100_0000_01b3));
    let name: String = same.rsplit('/').next().unwrap_or_default().chars().filter(|c| c.is_ascii_alphanumeric()).take(24).collect();
    format!("{name}-{hash:016x}")
}

fn profile(project: &str) -> PathBuf {
    platform::cache_dir().join("browsers").join(folder_name(project))
}

/// Where a running browser listens, as it writes it in its profile.
fn listening(dir: &Path) -> Option<(u16, String)> {
    let text = std::fs::read_to_string(dir.join("DevToolsActivePort")).ok()?;
    let (port, path) = text.trim().split_once('\n')?;
    let port = port.trim().parse().ok()?;
    TcpStream::connect_timeout(&SocketAddr::from(([127, 0, 0, 1], port)), Duration::from_millis(300)).ok()?;
    Some((port, path.trim().to_owned()))
}

/// Open the project's browser, or find it open. `origin` is this app's page: no other may connect.
#[tauri::command(async)]
pub fn browser_start(project: String, origin: String) -> Result<Reached, String> {
    if !origin.bytes().all(|b| b.is_ascii_alphanumeric() || b":/.-".contains(&b)) {
        return Err("not an origin".into());
    }
    let dir = profile(&project);
    let mut running = RUNNING.lock().unwrap();
    if let Some((port, path)) = listening(&dir) {
        return Ok(Reached { port, path, fresh: false });
    }
    let program = programs().into_iter().find(|p| p.exists()).ok_or("There is no Edge or Chrome on this computer.")?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("could not make the browser's folder: {e}"))?;
    let _ = std::fs::remove_file(dir.join("DevToolsActivePort"));
    let mut cmd = Command::new(program);
    cmd.arg("--remote-debugging-port=0")
        .arg(format!("--remote-allow-origins={origin}"))
        .arg(format!("--user-data-dir={}", dir.display()))
        .args([
            "--no-first-run",
            "--no-default-browser-check",
            // Not the account that Windows is signed in with.
            "--disable-sync",
            "--allow-browser-signin=false",
            // It goes on drawing behind other windows, or there would be nothing to film.
            "--disable-features=msImplicitSignin,msForceBrowserSignIn,CalculateNativeWinOcclusion",
            "--disable-backgrounding-occluded-windows",
            "--disable-renderer-backgrounding",
            "--hide-crash-restore-bubble",
            "--window-size=1300,900",
            "about:blank",
        ]);
    platform::background(&mut cmd);
    let child = cmd.spawn().map_err(|e| format!("could not open the browser: {e}"))?;
    jobctl::add(child.id());
    running.get_or_insert_with(HashMap::new).insert(dir.clone(), child.id());
    let end = Instant::now() + Duration::from_secs(20);
    while Instant::now() < end {
        if let Some((port, path)) = listening(&dir) {
            return Ok(Reached { port, path, fresh: true });
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    platform::kill_tree(child.id());
    Err("the browser did not open".into())
}

/// Forget who is logged in there and all that pages have stored: its folder goes.
#[tauri::command(async)]
pub fn browser_forget(project: String) -> Result<(), String> {
    let dir = profile(&project);
    if let Some(pid) = RUNNING.lock().unwrap().as_mut().and_then(|r| r.remove(&dir)) {
        platform::kill_tree(pid);
    }
    let end = Instant::now() + Duration::from_secs(5);
    loop {
        match std::fs::remove_dir_all(&dir) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
                // Its processes let go of the files a moment after they end.
                if Instant::now() > end {
                    return Err(format!("could not clear the browser: {e}"));
                }
                std::thread::sleep(Duration::from_millis(200));
            }
            _ => return Ok(()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_folder_for_each_project() {
        assert_eq!(folder_name(r"C:\Work\Shop\"), folder_name("c:/work/shop"));
        assert_ne!(folder_name("/a/shop"), folder_name("/b/shop"));
        assert!(folder_name("/a/../..").chars().all(|c| c.is_ascii_alphanumeric() || c == '-'));
    }

    #[test]
    fn only_an_origin_may_connect() {
        assert!(browser_start("x".into(), "http://a --no-sandbox".into()).is_err());
    }
}
