//! The numbers behind each tab's status row: context and plan limits from the
//! tab's live Claude session, and how loaded the machine is.
//!
//! Context and limits come from the CLI itself (`get_context_usage` and
//! `get_usage` control requests), so the row counts exactly what `/context` and
//! `/usage` print in the same session. Pressure comes from the user's own
//! `pressure.sh` when they have one, the script their terminal status line and
//! RED-block hook already read; without it the UI judges `system_stats` itself.

use std::path::PathBuf;
use std::time::Duration;

use serde::Serialize;
use tauri::State;

use crate::agent::AgentManager;
use crate::usage::{claude_window, now_ms, Usage};

/// `summary` answers from the last response's usage, with no token-count calls.
const CONTEXT_TIMEOUT: Duration = Duration::from_secs(15);
/// The CLI asks the claude.ai usage endpoint.
const USAGE_TIMEOUT: Duration = Duration::from_secs(20);

/// How full the session's context window is, as `/context` counts it.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextReading {
    pub used: u64,
    /// The window `/context` measures against: the model's, or a smaller
    /// auto-compact window.
    pub window: u64,
    /// The CLI's model id for the session (`claude-opus-5-5`), when it says.
    pub model: Option<String>,
}

#[cfg(all(debug_assertions, test_bridge))]
fn record(id: &str, request: &str, shown: serde_json::Value) {
    let line = serde_json::json!({ "type": "octo_status", "request": request, "shown": shown });
    crate::testbridge::record(id, &line.to_string());
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())?
}

/// The tab's context, read from its live session. `not-live` when it has none.
#[tauri::command]
pub async fn agent_context_usage(manager: State<'_, AgentManager>, id: String) -> Result<ContextReading, String> {
    let manager = manager.inner().clone();
    blocking(move || {
        let r = manager.control_call(&id, serde_json::json!({ "subtype": "get_context_usage", "detail": "summary" }), CONTEXT_TIMEOUT)?;
        let used = r["totalTokens"].as_u64().ok_or("no context reading")?;
        let window = r["rawMaxTokens"].as_u64().or_else(|| r["maxTokens"].as_u64()).ok_or("no context window")?;
        let model = r["model"].as_str().filter(|m| !m.is_empty()).map(str::to_string);
        #[cfg(all(debug_assertions, test_bridge))]
        record(&id, "get_context_usage", serde_json::json!({ "used": used, "window": window, "model": model, "percentage": r["percentage"] }));
        Ok(ContextReading { used, window, model })
    })
    .await
}

/// The plan's 5-hour and weekly windows, as the tab's session sees them. The
/// same shape `claude_usage` answers with, so the UI treats both alike.
#[tauri::command]
pub async fn agent_plan_usage(manager: State<'_, AgentManager>, id: String) -> Result<Usage, String> {
    let manager = manager.inner().clone();
    blocking(move || {
        // skip_behaviors: the transcript scan is for the /usage dialog, not a meter.
        let r = manager.control_call(&id, serde_json::json!({ "subtype": "get_usage", "skip_behaviors": true }), USAGE_TIMEOUT)?;
        if r["rate_limits_available"].as_bool() != Some(true) {
            return Err("no plan limits on this account".into());
        }
        let limits = &r["rate_limits"];
        let usage = Usage {
            session: claude_window(limits.get("five_hour")),
            week: claude_window(limits.get("seven_day")),
            observed_at: Some(now_ms()),
            plan: r["subscription_type"].as_str().map(str::to_string),
            ..Default::default()
        };
        #[cfg(all(debug_assertions, test_bridge))]
        record(&id, "get_usage", serde_json::json!({ "session": usage.session, "week": usage.week }));
        Ok(usage)
    })
    .await
}

/// One reading of the user's `pressure.sh --json`.
#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Pressure {
    /// `OK`, `AMBER` or `RED`: the worst of the script's signals.
    pub level: String,
    /// The script's own word for the level (`clear`, `caution`, `heavy ops blocked`).
    pub verdict: String,
    pub cpu: Option<f64>,
    pub ram: Option<f64>,
    pub swap: Option<f64>,
    pub load1: Option<f64>,
    pub disk_free_gb: Option<f64>,
    /// Where the script lives, for the hover.
    pub script: String,
}

/// Where the script may be: `machine/` today, `old-coord/` before it moved.
fn pressure_script() -> Option<PathBuf> {
    let claude = crate::platform::home_dir()?.join(".claude");
    ["machine/pressure.sh", "old/pressure.sh"]
        .iter()
        .map(|p| claude.join(p))
        .find(|p| p.is_file())
}

/// The script's reading, or `None` when there's no script (or it failed), and
/// the UI falls back to `system_stats`.
#[tauri::command]
pub async fn machine_pressure() -> Option<Pressure> {
    tauri::async_runtime::spawn_blocking(|| {
        let script = pressure_script()?;
        // It shells out to sysctl, vm_stat and df; a GUI app's PATH may lack sbin.
        let out = std::process::Command::new("/bin/sh")
            .arg(&script)
            .arg("--json")
            .env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
            .output()
            .ok()?;
        if !out.status.success() {
            return None;
        }
        let v: serde_json::Value = serde_json::from_slice(&out.stdout).ok()?;
        Some(Pressure {
            level: v["level"].as_str()?.to_string(),
            verdict: v["verdict"].as_str().unwrap_or_default().to_string(),
            cpu: v["cpu_pct"].as_f64(),
            ram: v["ram_pct"].as_f64(),
            swap: v["swap_pct"].as_f64(),
            load1: v["load1"].as_f64(),
            disk_free_gb: v["disk_free_gb"].as_f64(),
            script: script.to_string_lossy().into_owned(),
        })
    })
    .await
    .ok()
    .flatten()
}
