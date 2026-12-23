//! Desktop banners that know which tab they are about.
//!
//! The notification plugin has no click callback on desktop: a click only
//! brings the app forward, and the tab the banner was about stays wherever it
//! was. On macOS this sends the banner itself, through the same
//! `NSUserNotificationCenter` the plugin uses, and waits on a thread for the
//! click. A click raises the window and emits `notify://clicked` with the tab
//! id, and the frontend selects that tab.
//!
//! Elsewhere `notify_banner` answers `false` and the frontend falls back to the
//! plugin, so a banner still shows, without the routing.

#[cfg(target_os = "macos")]
use tauri::{Emitter, Manager};
use tauri::AppHandle;

/// The outcome of naming this build as the banners' sender, kept from the
/// first try: the crate only lets that happen once per process.
#[cfg(target_os = "macos")]
static SENDER: std::sync::OnceLock<Result<(), String>> = std::sync::OnceLock::new();

/// Show one banner. `tab` is the tab a click should open, if any. Answers
/// whether this platform sent it (and will route the click), or the reason it
/// couldn't.
///
/// On macOS, `send` blocks until the banner is clicked or goes away, so the
/// answer can't wait for it. The only failures `send` can report are the ones
/// it checks before handing the banner to the notification center (the
/// sender's bundle id, a delivery date we never set), and those are checked
/// here first. Past that hand-over the crate reports nothing but the click.
#[tauri::command]
pub fn notify_banner(app: AppHandle, title: String, body: String, tab: Option<String>) -> Result<bool, String> {
    #[cfg(target_os = "macos")]
    {
        // Banners belong to this build's own bundle id, so a click goes to this
        // app and the test build's banners never reach the installed one.
        // `AlreadySet` means another caller in this process (the plugin) got
        // there first, which still leaves a sender in place.
        SENDER
            .get_or_init(|| match mac_notification_sys::set_application(&app.config().identifier) {
                Ok(()) => Ok(()),
                Err(mac_notification_sys::error::Error::Application(
                    mac_notification_sys::error::ApplicationError::AlreadySet(_),
                )) => Ok(()),
                Err(e) => Err(format!("could not name {} as the sender: {e}", app.config().identifier)),
            })
            .clone()?;
        // Each banner waits for its click on its own thread. They are rare:
        // once per event per turn per tab.
        std::thread::Builder::new()
            .name("notify-banner".into())
            .spawn(move || {
                let clicked = mac_notification_sys::Notification::new()
                    .title(&title)
                    .message(&body)
                    .wait_for_click(true)
                    .send();
                if !matches!(clicked, Ok(mac_notification_sys::NotificationResponse::Click)) {
                    return;
                }
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.unminimize();
                    let _ = window.show();
                    let _ = window.set_focus();
                }
                let _ = app.emit("notify://clicked", tab);
            })
            .map_err(|e| format!("could not start the banner thread: {e}"))?;
        Ok(true)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, title, body, tab);
        Ok(false)
    }
}
