//! Which Agent Skills an agent will actually see.
//!
//! "The agent can't see my skills" is nearly always a question about paths, not
//! about the model: a skill is a directory holding a `SKILL.md`, and Claude Code
//! looks for those directories in three unrelated places --
//!
//!   * the working directory (`.claude/skills`, plus the `.agents` / `.cursor`
//!     variants) -- which for a dispatched agent is the WORKTREE, not the repo
//!     you opened, so an untracked skill in the main checkout is simply absent;
//!   * the config dir (`<CLAUDE_CONFIG_DIR>/skills`), which our profiles swap
//!     out from under you;
//!   * installed plugins, each carrying its own `skills` folder.
//!
//! Listing all three with their source attached turns that guess into an answer.
//! Skills bundled inside the CLI binary are not on disk and so cannot appear
//! here; they are always available.

use serde::Serialize;
use std::path::{Path, PathBuf};

/// One skill found on disk.
#[derive(Serialize)]
pub struct SkillInfo {
    /// Frontmatter `name:`, falling back to the directory name.
    pub name: String,
    /// Frontmatter `description:` — what decides whether the model reaches for it.
    pub description: String,
    /// "project" | "personal" | "plugin" — where it came from.
    pub source: String,
    /// The `SKILL.md` itself, so the UI can say exactly which file it read.
    pub path: String,
}

/// The user's Claude home: the profile's config dir, else `~/.claude`.
fn claude_home(config_dir: Option<&str>) -> Option<PathBuf> {
    match config_dir.filter(|s| !s.is_empty()) {
        Some(d) => Some(PathBuf::from(d)),
        None => crate::ai::home_dir().map(|h| h.join(".claude")),
    }
}

/// Read `name` and `description` out of a `SKILL.md` YAML frontmatter block.
///
/// Deliberately a line scanner rather than a YAML parser: we only need two
/// scalar keys, and a skill whose frontmatter we cannot parse should still be
/// listed (under its directory name) rather than vanish from a page whose whole
/// job is to tell you what exists.
fn read_frontmatter(md: &Path) -> (Option<String>, String) {
    let text = match std::fs::read_to_string(md) {
        Ok(t) => t,
        Err(_) => return (None, String::new()),
    };
    let mut name = None;
    let mut desc = String::new();
    let mut in_fm = false;
    for line in text.lines() {
        let t = line.trim_end();
        if t.trim() == "---" {
            if in_fm {
                break;
            }
            in_fm = true;
            continue;
        }
        if !in_fm {
            break; // no frontmatter at all
        }
        if let Some(v) = t.strip_prefix("name:") {
            name = Some(unquote(v));
        } else if let Some(v) = t.strip_prefix("description:") {
            desc = unquote(v);
        }
    }
    (name.filter(|s| !s.is_empty()), desc)
}

fn unquote(v: &str) -> String {
    let v = v.trim();
    let v = v.strip_prefix('"').and_then(|s| s.strip_suffix('"')).unwrap_or(v);
    let v = v.strip_prefix('\'').and_then(|s| s.strip_suffix('\'')).unwrap_or(v);
    v.trim().to_string()
}

/// Collect every `<dir>/*/SKILL.md` under one skills directory.
fn scan(dir: &Path, source: &str, out: &mut Vec<SkillInfo>) {
    let entries = match std::fs::read_dir(dir) {
        Ok(e) => e,
        Err(_) => return, // absent is the normal case, not an error
    };
    for e in entries.flatten() {
        let md = e.path().join("SKILL.md");
        if !md.is_file() {
            continue;
        }
        let (fm_name, description) = read_frontmatter(&md);
        let name = fm_name.unwrap_or_else(|| e.file_name().to_string_lossy().to_string());
        out.push(SkillInfo {
            name,
            description,
            source: source.to_string(),
            path: md.to_string_lossy().to_string(),
        });
    }
}

/// Every skill directory an installed plugin brings with it, from the one
/// version Claude Code loads.
///
/// The cache keeps every version a plugin was updated to
/// (`<home>/plugins/cache/<marketplace>/<plugin>/<version>`), so scanning all of
/// them listed each skill two or three times. Claude Code loads the
/// `installPath` of the first record in `plugins/installed_plugins.json` that
/// applies in `cwd` and exists on disk, so that is the one listed. Without that
/// file, the newest cached version.
fn scan_plugins(home: &Path, cwd: Option<&Path>, out: &mut Vec<SkillInfo>) {
    let versions = installed_plugin_paths(home, cwd).unwrap_or_else(|| newest_cached_versions(home));
    for v in versions {
        scan(&v.join("skills"), "plugin", out);
    }
}

/// The install path Claude Code loads for each plugin in `installed_plugins.json`,
/// or None when there is no readable file. Version 2 keeps a list of records per
/// plugin; version 1 kept one user-wide record.
fn installed_plugin_paths(home: &Path, cwd: Option<&Path>) -> Option<Vec<PathBuf>> {
    let text = std::fs::read_to_string(home.join("plugins").join("installed_plugins.json")).ok()?;
    let json: serde_json::Value = serde_json::from_str(&text).ok()?;
    let mut out = Vec::new();
    for records in json.get("plugins")?.as_object()?.values() {
        let records = match records {
            serde_json::Value::Array(a) => a.iter().collect::<Vec<_>>(),
            one => vec![one],
        };
        let applying: Vec<PathBuf> = records
            .into_iter()
            .filter(|r| record_applies(r, cwd))
            .filter_map(|r| r.get("installPath")?.as_str().map(PathBuf::from))
            .collect();
        if let Some(p) = applying.iter().find(|p| p.is_dir()).or(applying.first()) {
            out.push(p.clone());
        }
    }
    Some(out)
}

/// Claude Code's rule: user and managed records apply everywhere, a project or
/// local one in its own project, or anywhere in the same repository.
fn record_applies(r: &serde_json::Value, cwd: Option<&Path>) -> bool {
    match r.get("scope").and_then(|s| s.as_str()) {
        None | Some("user") | Some("managed") => return true,
        _ => {}
    }
    let (Some(project), Some(cwd)) = (r.get("projectPath").and_then(|p| p.as_str()).map(Path::new), cwd) else {
        return false;
    };
    project == cwd || matches!((repo_root(project), repo_root(cwd)), (Some(a), Some(b)) if a == b)
}

/// The repository `p` is in, with a worktree counted as its main checkout.
fn repo_root(p: &Path) -> Option<PathBuf> {
    for dir in p.ancestors() {
        let git = dir.join(".git");
        if git.is_dir() {
            return Some(dir.to_path_buf());
        }
        if git.is_file() {
            // A worktree's `.git` file says `gitdir: <main>/.git/worktrees/<name>`.
            let text = std::fs::read_to_string(&git).ok()?;
            let gitdir = text.trim().strip_prefix("gitdir:")?.trim();
            return Some(match gitdir.split_once("/.git/worktrees/") {
                Some((main, _)) => PathBuf::from(main),
                None => dir.to_path_buf(),
            });
        }
    }
    None
}

/// The newest version directory of every cached plugin: by version number when
/// both names are one (`10.0.0` after `2.0.0`), else by modification time (a
/// git-SHA directory).
fn newest_cached_versions(home: &Path) -> Vec<PathBuf> {
    let dirs = |p: &Path| -> Vec<PathBuf> {
        std::fs::read_dir(p).map(|e| e.flatten().map(|e| e.path()).filter(|p| p.is_dir()).collect()).unwrap_or_default()
    };
    let number = |p: &Path| -> Option<Vec<u64>> {
        p.file_name()?.to_str()?.split('.').map(|n| n.parse().ok()).collect()
    };
    let mtime = |p: &Path| std::fs::metadata(p).and_then(|m| m.modified()).ok();
    let mut out = Vec::new();
    for market in dirs(&home.join("plugins").join("cache")) {
        for plugin in dirs(&market) {
            let newest = dirs(&plugin).into_iter().max_by(|a, b| match (number(a), number(b)) {
                (Some(x), Some(y)) => x.cmp(&y),
                _ => mtime(a).cmp(&mtime(b)),
            });
            out.extend(newest);
        }
    }
    out
}

/// List the skills visible to an agent running in `cwd` under `config_dir`.
///
/// Both arguments are the ones we would really pass to the CLI, so the answer is
/// what that agent would see -- point it at a worktree and you learn whether the
/// worktree has the skill, which is the question that actually gets asked.
#[tauri::command]
pub fn list_skills(config_dir: Option<String>, cwd: Option<String>) -> Vec<SkillInfo> {
    let mut out = Vec::new();
    let root = cwd.as_deref().filter(|s| !s.is_empty()).map(Path::new);

    if let Some(root) = root {
        for d in [".claude", ".agents", ".cursor"] {
            scan(&root.join(d).join("skills"), "project", &mut out);
        }
    }
    if let Some(home) = claude_home(config_dir.as_deref()) {
        scan(&home.join("skills"), "personal", &mut out);
        scan_plugins(&home, root, &mut out);
    }

    out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A fresh, empty directory to build a fake project in.
    fn tmp(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("octo-skills-{}-{tag}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn write_skill(cwd: &Path, dir: &str, body: &str) {
        let d = cwd.join(".claude").join("skills").join(dir);
        std::fs::create_dir_all(&d).unwrap();
        std::fs::write(d.join("SKILL.md"), body).unwrap();
    }

    /// A config dir with no skills of its own, so tests see only the project.
    fn only(cwd: &Path) -> Vec<SkillInfo> {
        list_skills(
            Some(cwd.join("empty-config").to_string_lossy().into()),
            Some(cwd.to_string_lossy().into()),
        )
    }

    #[test]
    fn frontmatter_wins_over_the_directory_name() {
        let cwd = tmp("fm");
        write_skill(&cwd, "folder-name", "---\nname: real-name\ndescription: Does a thing\n---\n\nbody");
        let got = only(&cwd);
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].name, "real-name");
        assert_eq!(got[0].description, "Does a thing");
        assert_eq!(got[0].source, "project");
    }

    #[test]
    fn a_skill_with_no_frontmatter_is_still_listed() {
        let cwd = tmp("broken");
        write_skill(&cwd, "no-frontmatter", "just a markdown file\n");
        let got = only(&cwd);
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].name, "no-frontmatter");
        assert_eq!(got[0].description, "");
    }

    #[test]
    fn a_directory_without_a_skill_md_is_not_a_skill() {
        let cwd = tmp("empty");
        std::fs::create_dir_all(cwd.join(".claude").join("skills").join("not-a-skill")).unwrap();
        assert!(only(&cwd).is_empty());
    }

    #[test]
    fn missing_directories_are_normal_and_yield_nothing() {
        let cwd = tmp("gone");
        assert!(only(&cwd.join("nowhere")).is_empty());
    }

    /// `<home>/plugins/cache/mkt/<plugin>/<version>/skills/<skill>/SKILL.md`.
    fn cached_plugin_skill(home: &Path, plugin: &str, version: &str, skill: &str) -> PathBuf {
        let v = home.join("plugins").join("cache").join("mkt").join(plugin).join(version);
        let d = v.join("skills").join(skill);
        std::fs::create_dir_all(&d).unwrap();
        std::fs::write(d.join("SKILL.md"), format!("---\nname: {skill}\n---\n")).unwrap();
        v
    }

    fn installed(home: &Path, json: serde_json::Value) {
        std::fs::write(home.join("plugins").join("installed_plugins.json"), json.to_string()).unwrap();
    }

    fn plugin_skills(home: &Path, cwd: &Path) -> Vec<(String, String)> {
        list_skills(Some(home.to_string_lossy().into()), Some(cwd.to_string_lossy().into()))
            .into_iter()
            .filter(|s| s.source == "plugin")
            .map(|s| (s.name, s.path))
            .collect()
    }

    #[test]
    fn a_plugin_skill_is_listed_once_from_the_installed_version() {
        let root = tmp("plugin-installed");
        let home = root.join("home");
        let v1 = cached_plugin_skill(&home, "tools", "1.0.0", "foo");
        cached_plugin_skill(&home, "tools", "2.0.0", "foo");
        cached_plugin_skill(&home, "tools", "3.0.0", "foo");
        installed(
            &home,
            serde_json::json!({ "version": 2, "plugins": { "tools@mkt": [
                { "scope": "user", "installPath": v1, "version": "1.0.0" }
            ] } }),
        );
        let got = plugin_skills(&home, &root);
        assert_eq!(got.len(), 1, "one entry per skill, not one per cached version: {got:?}");
        assert!(got[0].1.contains("1.0.0"), "the installed version, got {}", got[0].1);
    }

    #[test]
    fn a_project_install_applies_only_in_its_project() {
        let root = tmp("plugin-scope");
        let home = root.join("home");
        let (here, elsewhere) = (root.join("here"), root.join("elsewhere"));
        std::fs::create_dir_all(&here).unwrap();
        let v1 = cached_plugin_skill(&home, "tools", "1.0.0", "foo");
        let v2 = cached_plugin_skill(&home, "tools", "2.0.0", "foo");
        installed(
            &home,
            serde_json::json!({ "version": 2, "plugins": { "tools@mkt": [
                { "scope": "project", "projectPath": here, "installPath": v2, "version": "2.0.0" },
                { "scope": "user", "installPath": v1, "version": "1.0.0" }
            ] } }),
        );
        let in_project = plugin_skills(&home, &here);
        assert_eq!(in_project.len(), 1);
        assert!(in_project[0].1.contains("2.0.0"), "{}", in_project[0].1);
        let outside = plugin_skills(&home, &elsewhere);
        assert_eq!(outside.len(), 1);
        assert!(outside[0].1.contains("1.0.0"), "{}", outside[0].1);
    }

    #[test]
    fn with_no_install_record_the_newest_cached_version_is_listed() {
        let root = tmp("plugin-newest");
        let home = root.join("home");
        cached_plugin_skill(&home, "tools", "2.0.0", "foo");
        cached_plugin_skill(&home, "tools", "10.0.0", "foo");
        let got = plugin_skills(&home, &root);
        assert_eq!(got.len(), 1, "{got:?}");
        assert!(got[0].1.contains("10.0.0"), "{}", got[0].1);
    }
}
