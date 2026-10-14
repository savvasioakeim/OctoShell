//! What a tab's Claude Code settings say about idle compaction.
//!
//! OctoShell sends `/compact` to a tab that sat idle long enough for its prompt
//! cache to be about to expire, by the rules Claude Code 2.1.296 uses for its
//! own idle compaction. Two of those rules are the CLI's settings, read here the
//! way the CLI reads them: `autoCompactEnabled` and `idleCompaction` (both on
//! by default), `DISABLE_COMPACT` / `DISABLE_AUTO_COMPACT`, and the minimum
//! size `CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS` (default 200k, never under 100k).

use std::path::{Path, PathBuf};

use serde::Serialize;
use serde_json::Value;

/// The CLI's default minimum context for an idle compaction.
const MIN_TOKENS_DEFAULT: u64 = 200_000;
/// The CLI never compacts a smaller context while idle, whatever the variable says.
const MIN_TOKENS_FLOOR: u64 = 100_000;

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CompactSettings {
    /// Compaction is allowed at all (`autoCompactEnabled`, the two env switches).
    pub compaction: bool,
    /// `idleCompaction`.
    pub idle_compaction: bool,
    pub min_tokens: u64,
}

/// Where a profile keeps its config: `CLAUDE_CONFIG_DIR`, or `~/.claude` with
/// `~/.claude.json` beside it for the Default profile.
fn config_paths(config_dir: Option<&str>) -> Option<(PathBuf, PathBuf)> {
    match config_dir.filter(|d| !d.is_empty()) {
        Some(dir) => Some((Path::new(dir).join("settings.json"), Path::new(dir).join(".claude.json"))),
        None => crate::platform::home_dir().map(|h| (h.join(".claude").join("settings.json"), h.join(".claude.json"))),
    }
}

fn read_json(path: &Path) -> Option<Value> {
    std::fs::read_to_string(path).ok().and_then(|t| serde_json::from_str(&t).ok())
}

/// The settings files of a tab, lowest precedence first: the profile's legacy
/// global config, its `settings.json`, then the project's shared and local ones.
fn layers(config_dir: Option<&str>, cwd: Option<&str>) -> Vec<Value> {
    let mut out = Vec::new();
    if let Some((settings, legacy)) = config_paths(config_dir) {
        out.extend(read_json(&legacy));
        out.extend(read_json(&settings));
    }
    if let Some(cwd) = cwd.filter(|c| !c.is_empty()) {
        let dir = Path::new(cwd).join(".claude");
        out.extend(read_json(&dir.join("settings.json")));
        out.extend(read_json(&dir.join("settings.local.json")));
    }
    out
}

/// Claude Code's reading of a boolean env variable.
fn truthy(v: &str) -> bool {
    matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes" | "on")
}

/// The layering itself, split from the file reads so it can be tested. `env`
/// is the process environment; a settings file's `env` block overrides it, as
/// the CLI applies those blocks on start.
fn resolve(layers: &[Value], env: impl Fn(&str) -> Option<String>) -> CompactSettings {
    let mut auto = true;
    let mut idle = true;
    let mut vars: std::collections::HashMap<&str, String> = std::collections::HashMap::new();
    const VARS: [&str; 3] = ["DISABLE_COMPACT", "DISABLE_AUTO_COMPACT", "CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS"];
    for name in VARS {
        if let Some(v) = env(name) {
            vars.insert(name, v);
        }
    }
    for layer in layers {
        if let Some(b) = layer.get("autoCompactEnabled").and_then(Value::as_bool) {
            auto = b;
        }
        if let Some(b) = layer.get("idleCompaction").and_then(Value::as_bool) {
            idle = b;
        }
        for name in VARS {
            match layer.get("env").and_then(|e| e.get(name)) {
                Some(Value::String(s)) => {
                    vars.insert(name, s.clone());
                }
                Some(Value::Number(n)) => {
                    vars.insert(name, n.to_string());
                }
                Some(Value::Bool(b)) => {
                    vars.insert(name, b.to_string());
                }
                _ => {}
            }
        }
    }
    let off = |name: &str| vars.get(name).is_some_and(|v| truthy(v));
    let min_tokens = vars
        .get("CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS")
        .and_then(|v| v.trim().parse::<f64>().ok())
        .filter(|n| n.is_finite())
        .map(|n| (n.max(MIN_TOKENS_FLOOR as f64)) as u64)
        .unwrap_or(MIN_TOKENS_DEFAULT);
    CompactSettings {
        compaction: auto && !off("DISABLE_COMPACT") && !off("DISABLE_AUTO_COMPACT"),
        idle_compaction: idle,
        min_tokens,
    }
}

/// The idle-compaction settings that apply to a tab's agent, read fresh on
/// every call so an edit to a settings file counts at the next idle check.
#[tauri::command]
pub fn claude_compact_settings(config_dir: Option<String>, cwd: Option<String>) -> CompactSettings {
    resolve(&layers(config_dir.as_deref(), cwd.as_deref()), |name| std::env::var(name).ok())
}

/// One idle-compaction decision, kept for `stream_tail` in a test build so a
/// verifier can see each check and what it decided. Does nothing elsewhere.
#[tauri::command]
#[allow(unused_variables)]
pub fn idle_compact_note(id: String, note: Value) {
    #[cfg(all(debug_assertions, test_bridge))]
    {
        let mut line = serde_json::json!({ "type": "octo_idle_compact" });
        if let (Some(out), Some(fields)) = (line.as_object_mut(), note.as_object()) {
            for (k, v) in fields {
                out.insert(k.clone(), v.clone());
            }
        }
        crate::testbridge::record(&id, &line.to_string());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn no_env(_: &str) -> Option<String> {
        None
    }

    #[test]
    fn everything_is_on_by_default() {
        assert_eq!(
            resolve(&[], no_env),
            CompactSettings { compaction: true, idle_compaction: true, min_tokens: 200_000 }
        );
    }

    #[test]
    fn the_project_local_file_wins() {
        let s = resolve(&[json!({ "idleCompaction": false }), json!({ "idleCompaction": true }), json!({ "idleCompaction": false })], no_env);
        assert!(!s.idle_compaction);
        assert!(s.compaction);
    }

    #[test]
    fn auto_compact_off_turns_compaction_off() {
        assert!(!resolve(&[json!({ "autoCompactEnabled": false })], no_env).compaction);
    }

    #[test]
    fn either_env_switch_turns_compaction_off() {
        assert!(!resolve(&[], |n| (n == "DISABLE_COMPACT").then(|| "1".to_string())).compaction);
        assert!(!resolve(&[json!({ "env": { "DISABLE_AUTO_COMPACT": "true" } })], no_env).compaction);
        assert!(resolve(&[], |n| (n == "DISABLE_COMPACT").then(|| "0".to_string())).compaction);
    }

    #[test]
    fn the_minimum_has_a_floor() {
        let at = |v: &str| resolve(&[], |n| (n == "CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS").then(|| v.to_string())).min_tokens;
        assert_eq!(at("300000"), 300_000);
        assert_eq!(at("5000"), 100_000);
        assert_eq!(at("lots"), 200_000);
    }

    #[test]
    fn a_settings_env_block_beats_the_process_env() {
        let s = resolve(&[json!({ "env": { "CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS": 150000 } })], |_| Some("400000".to_string()));
        assert_eq!(s.min_tokens, 150_000);
    }
}
