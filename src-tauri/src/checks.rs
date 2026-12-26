//! Runs a project's own tests for the user when a task ends. Unlike `run_capture`
//! it has a time limit and can be stopped, because a test command may hang or take
//! many minutes, and it keeps only the end of what was printed.
use crate::platform;
use std::collections::HashMap;
use std::io::Read;
use std::process::Stdio;
use std::sync::{Arc, LazyLock, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

/// How much of the output is kept: a failure is told at its end.
const KEEP: usize = 40_000;

static RUNNING: LazyLock<Mutex<HashMap<String, u32>>> = LazyLock::new(Default::default);

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckEnd {
    /// Both streams, as they came.
    output: String,
    /// None when it was killed.
    code: Option<i32>,
    timed_out: bool,
}

fn follow(mut from: impl Read + Send + 'static, into: Arc<Mutex<Vec<u8>>>) -> std::thread::JoinHandle<()> {
    std::thread::spawn(move || {
        let mut buf = [0u8; 8192];
        while let Ok(n @ 1..) = from.read(&mut buf) {
            let mut all = into.lock().unwrap();
            all.extend_from_slice(&buf[..n]);
            let over = all.len().saturating_sub(KEEP);
            if over > KEEP {
                all.drain(..over);
            }
        }
    })
}

fn run(id: &str, cwd: &str, command: &str, limit: Duration) -> Result<CheckEnd, String> {
    let mut cmd = platform::script_command(command);
    // Most runners take CI as "once, and ask nothing" instead of watching the files.
    cmd.current_dir(cwd).env("CI", "true").stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    platform::background(&mut cmd);
    let mut child = cmd.spawn().map_err(|e| e.to_string())?;
    let pid = child.id();
    crate::jobctl::add(pid);
    RUNNING.lock().unwrap().insert(id.to_string(), pid);
    let output = Arc::new(Mutex::new(Vec::new()));
    let readers = [
        follow(child.stdout.take().unwrap(), output.clone()),
        follow(child.stderr.take().unwrap(), output.clone()),
    ];
    let started = Instant::now();
    let mut timed_out = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Ok(status),
            Ok(None) => {}
            Err(e) => break Err(e.to_string()),
        }
        if !timed_out && started.elapsed() > limit {
            timed_out = true;
            platform::kill_tree(pid);
        }
        sleep(Duration::from_millis(100));
    };
    RUNNING.lock().unwrap().remove(id);
    // Something the tests left behind may hold the pipes open for good.
    for _ in 0..20 {
        if readers.iter().all(|r| r.is_finished()) {
            break;
        }
        sleep(Duration::from_millis(50));
    }
    let all = output.lock().unwrap();
    let tail = &all[all.len().saturating_sub(KEEP)..];
    Ok(CheckEnd { output: String::from_utf8_lossy(tail).into_owned(), code: if timed_out { None } else { status?.code() }, timed_out })
}

#[tauri::command]
pub async fn run_check(id: String, cwd: String, command: String, seconds: u64) -> Result<CheckEnd, String> {
    tokio::task::spawn_blocking(move || run(&id, &cwd, &command, Duration::from_secs(seconds)))
        .await
        .map_err(|e| e.to_string())?
}

/// End one early, with everything it started. Fine when it is not running.
#[tauri::command]
pub async fn stop_check(id: String) {
    let pid = RUNNING.lock().unwrap().get(&id).copied();
    if let Some(pid) = pid {
        let _ = tokio::task::spawn_blocking(move || platform::kill_tree(pid)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn here() -> String {
        std::env::temp_dir().to_string_lossy().into_owned()
    }

    #[test]
    fn tells_how_a_command_ended_with_both_streams() {
        let end = run("a", &here(), "git --version; git no-such-command", Duration::from_secs(60)).unwrap();
        assert!(end.output.contains("git version") && end.output.contains("no-such-command"), "{}", end.output);
        assert!(end.code.is_some_and(|c| c != 0) && !end.timed_out);
        assert_eq!(run("b", &here(), "git --version", Duration::from_secs(60)).unwrap().code, Some(0));
    }

    #[test]
    fn ends_one_that_hangs() {
        let started = Instant::now();
        let end = run("c", &here(), "sleep 60", Duration::from_secs(1)).unwrap();
        assert!(end.timed_out && end.code.is_none());
        assert!(started.elapsed() < Duration::from_secs(30));
    }
}
