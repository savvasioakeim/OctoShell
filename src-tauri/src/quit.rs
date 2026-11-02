//! Quit only after the window has written what it holds (drafts, the place
//! you left off).
//!
//! The stock Quit item (⌘Q) ends in tao's `applicationWillTerminate`, which
//! exits without telling the webview. So Quit is our own menu item, and it and
//! SIGTERM go through `quit_after_flush`: emit `app://flush`, wait for the
//! window's `quit_flushed`, then exit. The wait is capped, so a hung webview
//! can never keep the app from quitting. Dock Quit and logout still go through
//! `terminate:`, which tao doesn't let us intercept; only an earlier blur
//! covers them.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Condvar, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, Runtime, State};

/// The longest a quit waits for the window to report its writes done.
pub const FLUSH_TIMEOUT: Duration = Duration::from_millis(800);

#[derive(Default)]
pub struct QuitGate {
    acked: Mutex<bool>,
    cv: Condvar,
    started: AtomicBool,
}

impl QuitGate {
    /// True for the first quit request only; a second ⌘Q while one waits does nothing.
    pub fn begin(&self) -> bool {
        !self.started.swap(true, Ordering::SeqCst)
    }

    /// The window has written everything.
    pub fn ack(&self) {
        let mut acked = self.acked.lock().unwrap_or_else(|e| e.into_inner());
        *acked = true;
        self.cv.notify_all();
    }

    /// Wait for `ack`, at most `timeout`. True when it came.
    pub fn wait(&self, timeout: Duration) -> bool {
        let acked = self.acked.lock().unwrap_or_else(|e| e.into_inner());
        let (acked, _) = self
            .cv
            .wait_timeout_while(acked, timeout, |a| !*a)
            .unwrap_or_else(|e| e.into_inner());
        *acked
    }
}

/// Ask the window to save, wait for it (capped), then exit with `code`.
pub fn quit_after_flush<R: Runtime>(app: &AppHandle<R>, code: i32) {
    let Some(gate) = app.try_state::<QuitGate>() else {
        app.exit(code);
        return;
    };
    if !gate.begin() {
        return;
    }
    let app = app.clone();
    // Off the caller's thread: the menu handler runs on the main thread, and
    // the webview needs that thread free to answer.
    std::thread::spawn(move || {
        if app.emit("app://flush", ()).is_ok() {
            app.state::<QuitGate>().wait(FLUSH_TIMEOUT);
        }
        app.exit(code);
    });
}

/// The window's answer to `app://flush`.
#[tauri::command]
pub fn quit_flushed(gate: State<'_, QuitGate>) {
    gate.ack();
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use std::time::Instant;

    #[test]
    fn begin_is_true_once() {
        let g = QuitGate::default();
        assert!(g.begin());
        assert!(!g.begin());
    }

    #[test]
    fn wait_is_true_when_acked_first() {
        let g = Arc::new(QuitGate::default());
        let g2 = g.clone();
        let t = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(10));
            g2.ack();
        });
        assert!(g.wait(Duration::from_millis(500)));
        t.join().unwrap();
    }

    #[test]
    fn wait_gives_up_after_the_timeout() {
        let g = QuitGate::default();
        let t0 = Instant::now();
        assert!(!g.wait(Duration::from_millis(50)));
        assert!(t0.elapsed() >= Duration::from_millis(50));
    }
}
