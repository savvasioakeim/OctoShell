//! What a tab's Claude Code settings say about idle compaction.
//!
//! OctoShell sends `/compact` to a tab that sat idle long enough for its prompt
//! cache to be about to expire, by the rules Claude Code 2.1.296 uses for its
//! own idle compaction. Two of those rules are the CLI's settings, read here the
//! way the CLI reads them: `autoCompactEnabled` and `idleCompaction` (both on
//! by default), `DISABLE_COMPACT` / `DISABLE_AUTO_COMPACT`, and the minimum
//! size `CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS` (default 200k, never under 100k).
//!
//! Settings → Context strategy shows these next to its own values, so the
//! reader also says which ones a file set, the auto-compact window
//! (`autoCompactWindow`, `CLAUDE_CODE_AUTO_COMPACT_WINDOW`) and the default
//! model, and does the same for a Codex home's `config.toml`.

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
    /// A settings file or the environment set `idleCompaction` / the minimum,
    /// as opposed to the CLI's default.
    pub idle_compaction_set: bool,
    pub min_tokens_set: bool,
    /// The auto-compact window in tokens, when one is set (not "auto").
    pub auto_compact_window: Option<u64>,
    /// It came from `CLAUDE_CODE_AUTO_COMPACT_WINDOW`, which the CLI puts above
    /// every settings file, `--settings` included.
    pub window_from_env: bool,
    /// The `model` a settings file picks for a session started without one.
    pub model: Option<String>,
    /// The `effortLevel` a settings file picks, for the status row.
    pub effort: Option<String>,
}

/// Where a profile keeps its config: `CLAUDE_CONFIG_DIR`, or `~/.claude` with
/// `~/.claude.json` beside it for the Default profile.
pub(crate) fn config_paths(config_dir: Option<&str>) -> Option<(PathBuf, PathBuf)> {
    match config_dir.filter(|d| !d.is_empty()) {
        Some(dir) => Some((Path::new(dir).join("settings.json"), Path::new(dir).join(".claude.json"))),
        None => crate::platform::home_dir().map(|h| (h.join(".claude").join("settings.json"), h.join(".claude.json"))),
    }
}

pub(crate) fn read_json(path: &Path) -> Option<Value> {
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
    let mut idle = None;
    let mut window = None;
    let mut model = None;
    let mut effort = None;
    let mut vars: std::collections::HashMap<&str, String> = std::collections::HashMap::new();
    const VARS: [&str; 4] = ["DISABLE_COMPACT", "DISABLE_AUTO_COMPACT", "CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS", "CLAUDE_CODE_AUTO_COMPACT_WINDOW"];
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
            idle = Some(b);
        }
        // A number sets the window; "auto" hands it back to the CLI.
        match layer.get("autoCompactWindow") {
            Some(Value::Number(n)) => window = n.as_u64(),
            Some(Value::String(s)) if s == "auto" => window = None,
            _ => {}
        }
        if let Some(m) = layer.get("model").and_then(Value::as_str).filter(|m| !m.is_empty()) {
            model = Some(m.to_string());
        }
        if let Some(e) = layer.get("effortLevel").and_then(Value::as_str).filter(|e| !e.is_empty()) {
            effort = Some(e.to_string());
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
    let min_set = vars
        .get("CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS")
        .and_then(|v| v.trim().parse::<f64>().ok())
        .filter(|n| n.is_finite())
        .map(|n| (n.max(MIN_TOKENS_FLOOR as f64)) as u64);
    let env_window = vars
        .get("CLAUDE_CODE_AUTO_COMPACT_WINDOW")
        .and_then(|v| v.trim().parse::<f64>().ok())
        .filter(|n| n.is_finite() && *n > 0.0)
        .map(|n| n as u64);
    CompactSettings {
        compaction: auto && !off("DISABLE_COMPACT") && !off("DISABLE_AUTO_COMPACT"),
        idle_compaction: idle.unwrap_or(true),
        min_tokens: min_set.unwrap_or(MIN_TOKENS_DEFAULT),
        idle_compaction_set: idle.is_some(),
        min_tokens_set: min_set.is_some(),
        auto_compact_window: env_window.or(window),
        window_from_env: env_window.is_some(),
        model,
        effort,
    }
}

/// The idle-compaction settings that apply to a tab's agent, read fresh on
/// every call so an edit to a settings file counts at the next idle check.
#[tauri::command]
pub fn claude_compact_settings(config_dir: Option<String>, cwd: Option<String>) -> CompactSettings {
    resolve(&layers(config_dir.as_deref(), cwd.as_deref()), |name| std::env::var(name).ok())
}

/// What a Codex home's `config.toml` says about compaction: its default model
/// and `model_auto_compact_token_limit`, when set.
#[derive(Serialize, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct CodexCompactSettings {
    pub model: Option<String>,
    pub auto_compact_limit: Option<u64>,
}

/// The two top-level keys, read line by line: everything after the first
/// `[table]` header belongs to a table, so it stops there.
fn codex_toml(text: &str) -> CodexCompactSettings {
    let mut out = CodexCompactSettings::default();
    for line in text.lines() {
        let line = line.trim();
        if line.starts_with('[') {
            break;
        }
        let Some((key, value)) = line.split_once('=') else { continue };
        // A trailing comment, outside a quoted value.
        let value = value.trim();
        let value = if value.starts_with('"') { value } else { value.split('#').next().unwrap_or("").trim() };
        match key.trim() {
            "model" => {
                out.model = value.strip_prefix('"').and_then(|v| v.split('"').next()).filter(|m| !m.is_empty()).map(str::to_string);
            }
            "model_auto_compact_token_limit" => out.auto_compact_limit = value.replace('_', "").parse().ok(),
            _ => {}
        }
    }
    out
}

/// `CODEX_CONFIG` as OctoShell inherited it: codex-acp merges that JSON into
/// every session's config, over `config.toml`, and the launcher keeps it
/// (acp.rs `with_codex_config`), so its keys win here too.
fn with_codex_env(mut s: CodexCompactSettings, env: Option<&str>) -> CodexCompactSettings {
    let Some(Value::Object(config)) = env.and_then(|t| serde_json::from_str::<Value>(t).ok()) else {
        return s;
    };
    if let Some(m) = config.get("model").and_then(Value::as_str).filter(|m| !m.is_empty()) {
        s.model = Some(m.to_string());
    }
    if let Some(n) = config.get("model_auto_compact_token_limit").and_then(Value::as_u64) {
        s.auto_compact_limit = Some(n);
    }
    s
}

/// The compaction settings a Codex agent of this home starts with:
/// `config.toml` in the home (`CODEX_HOME`, else `~/.codex`), then the
/// inherited `CODEX_CONFIG`.
#[tauri::command]
pub fn codex_compact_settings(codex_home: Option<String>) -> CodexCompactSettings {
    let dir = codex_home
        .filter(|d| !d.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::var("CODEX_HOME").ok().filter(|d| !d.is_empty()).map(PathBuf::from))
        .or_else(|| crate::platform::home_dir().map(|h| h.join(".codex")));
    let file = dir.and_then(|d| std::fs::read_to_string(d.join("config.toml")).ok()).map(|t| codex_toml(&t)).unwrap_or_default();
    with_codex_env(file, std::env::var("CODEX_CONFIG").ok().as_deref())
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
            CompactSettings {
                compaction: true,
                idle_compaction: true,
                min_tokens: 200_000,
                idle_compaction_set: false,
                min_tokens_set: false,
                auto_compact_window: None,
                window_from_env: false,
                model: None,
                effort: None,
            }
        );
    }

    #[test]
    fn a_set_value_says_so() {
        let s = resolve(&[json!({ "idleCompaction": true, "env": { "CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS": "150000" } })], no_env);
        assert!(s.idle_compaction_set && s.min_tokens_set);
        assert_eq!(s.min_tokens, 150_000);
    }

    #[test]
    fn the_window_env_beats_the_files_and_auto_resets() {
        let files = [json!({ "autoCompactWindow": 400000, "model": "opus" }), json!({ "autoCompactWindow": "auto" })];
        let s = resolve(&files, no_env);
        assert_eq!((s.auto_compact_window, s.window_from_env, s.model.as_deref()), (None, false, Some("opus")));
        let s = resolve(&files[..1], |n| (n == "CLAUDE_CODE_AUTO_COMPACT_WINDOW").then(|| "300000".to_string()));
        assert_eq!((s.auto_compact_window, s.window_from_env), (Some(300_000), true));
    }

    #[test]
    fn codex_reads_only_the_top_level_keys() {
        let s = codex_toml("model = \"gpt-6.1-sol\" # mine\nmodel_auto_compact_token_limit = 250_000\n[profiles.x]\nmodel = \"gpt-6-luna\"\n");
        assert_eq!(s, CodexCompactSettings { model: Some("gpt-6.1-sol".into()), auto_compact_limit: Some(250_000) });
        assert_eq!(codex_toml("[a]\nmodel_auto_compact_token_limit = 9\n"), CodexCompactSettings::default());
    }

    #[test]
    fn the_inherited_codex_config_beats_the_file() {
        let file = || CodexCompactSettings { model: Some("gpt-6.1-sol".into()), auto_compact_limit: Some(400_000) };
        let s = with_codex_env(file(), Some(r#"{"model_auto_compact_token_limit":200000,"mcp_servers.docs.enabled":false}"#));
        assert_eq!(s, CodexCompactSettings { model: Some("gpt-6.1-sol".into()), auto_compact_limit: Some(200_000) });
        assert_eq!(with_codex_env(file(), Some(r#"{"model":"gpt-6-luna"}"#)).model.as_deref(), Some("gpt-6-luna"));
        assert_eq!(with_codex_env(file(), Some("not json")), file());
        assert_eq!(with_codex_env(file(), None), file());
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
