//! The extra folders a project gives its Claude agents, next to the one they work in.

use std::path::{Component, Path, PathBuf};

use serde::Serialize;

#[derive(Serialize)]
pub struct Folder {
    /// As the user wrote it.
    name: String,
    path: String,
    /// Whether claude can take it now. It takes no network paths.
    found: bool,
}

/// Fold `.` and `..` away by name. `canonicalize` would also follow links, and
/// answer in Windows' `\\?\` form.
pub fn fold(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            c => out.push(c),
        }
    }
    out
}

fn resolve(cwd: &Path, name: &str, home: Option<PathBuf>) -> PathBuf {
    let rest = name.strip_prefix('~').filter(|r| r.is_empty() || r.starts_with(['/', '\\']));
    match (rest, home) {
        (Some(rest), Some(home)) => fold(&home.join(rest.trim_start_matches(['/', '\\']))),
        _ => fold(&cwd.join(name)),
    }
}

/// Where each folder is: `~` is home, and a relative one starts from `cwd`.
#[tauri::command(async)]
pub fn resolve_folders(cwd: String, names: Vec<String>) -> Vec<Folder> {
    names
        .into_iter()
        .map(|name| {
            let path = resolve(Path::new(&cwd), &name, crate::platform::home_dir());
            let network = name.starts_with("\\\\") || name.starts_with("//");
            Folder { found: !network && path.is_dir(), path: path.to_string_lossy().into_owned(), name }
        })
        .collect()
}

/// The repo a folder belongs to: for a worktree, the checkout it was made from.
/// Read from its files, as asking git would start a process on each turn.
#[tauri::command(async)]
pub fn main_checkout(cwd: String) -> Option<String> {
    let root = Path::new(&cwd).ancestors().find(|p| p.join(".git").exists())?;
    let main = match std::fs::read_to_string(root.join(".git")) {
        // A worktree's `.git` is a file that says "gitdir: <main>/.git/worktrees/<name>".
        Ok(text) => {
            let dir = fold(&root.join(text.trim().strip_prefix("gitdir:")?.trim()));
            let trees = dir.parent().filter(|p| p.ends_with(".git/worktrees"));
            match trees {
                Some(p) => p.parent()?.parent()?.to_path_buf(),
                None => root.to_path_buf(), // a submodule
            }
        }
        Err(_) => root.to_path_buf(),
    };
    Some(main.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_folder_is_home_relative_or_absolute() {
        let (cwd, home) = (Path::new("/w/repo"), || Some(PathBuf::from("/me")));
        assert_eq!(resolve(cwd, "~/notes", home()), Path::new("/me/notes"));
        assert_eq!(resolve(cwd, "~", home()), Path::new("/me"));
        assert_eq!(resolve(cwd, "~odd", home()), Path::new("/w/repo/~odd"));
        assert_eq!(resolve(cwd, "../api", home()), Path::new("/w/api"));
    }

    #[test]
    fn a_worktree_leads_to_its_repo() {
        let top = std::env::temp_dir().join(format!("octo-folders-{}", std::process::id()));
        let (repo, tree, sub) = (top.join("repo"), top.join("tree"), top.join("repo/sub"));
        std::fs::create_dir_all(repo.join(".git/worktrees/t")).unwrap();
        std::fs::create_dir_all(tree.join("src")).unwrap();
        std::fs::create_dir_all(&sub).unwrap();
        std::fs::write(tree.join(".git"), "gitdir: ../repo/.git/worktrees/t\n").unwrap();
        std::fs::write(sub.join(".git"), "gitdir: ../.git/modules/sub\n").unwrap();
        let main = |p: &Path| main_checkout(p.to_string_lossy().into_owned()).map(PathBuf::from);
        assert_eq!(main(&tree.join("src")), Some(repo.clone()));
        assert_eq!(main(&repo), Some(repo.clone()));
        assert_eq!(main(&sub), Some(sub.clone()));
        std::fs::remove_dir_all(&top).unwrap();
    }
}
