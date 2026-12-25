//! Git worktrees: which ones a project has, what deleting one would lose, and
//! deleting it.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::thread::sleep;
use std::time::{Duration, Instant};

use serde::Serialize;

use crate::folders::{fold, main_checkout};

/// Runs `git` in a folder. Never takes git's own lock, so an agent's `git commit`
/// at the same moment does not fail because of a question asked here.
fn git(cwd: &Path, args: &[&str]) -> Result<String, String> {
    let mut cmd = Command::new("git");
    cmd.arg("-C").arg(cwd).args(args).env("GIT_OPTIONAL_LOCKS", "0");
    crate::platform::background(&mut cmd);
    let out = cmd.output().map_err(|e| e.to_string())?;
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).into_owned())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

#[derive(Serialize, Debug, PartialEq)]
pub struct Worktree {
    path: String,
    /// Empty when no branch is checked out.
    branch: String,
}

/// The worktrees of each project's repo. Read from git's own files: this is asked
/// again and again while the app is open, and a process for each project is not free.
#[tauri::command(async)]
pub fn list_worktrees(roots: Vec<String>) -> Vec<Vec<Worktree>> {
    roots.into_iter().map(|root| list(root).unwrap_or_default()).collect()
}

fn list(root: String) -> Option<Vec<Worktree>> {
    let entries = std::fs::read_dir(Path::new(&main_checkout(root)?).join(".git/worktrees")).ok()?;
    let mut found: Vec<Worktree> = entries
        .flatten()
        .filter_map(|e| {
            let dir = e.path();
            let link = std::fs::read_to_string(dir.join("gitdir")).ok()?;
            let link = fold(&dir.join(link.trim()));
            if !link.exists() {
                return None; // deleted by hand, and git has not noticed yet
            }
            let head = std::fs::read_to_string(dir.join("HEAD")).unwrap_or_default();
            Some(Worktree {
                path: link.parent()?.to_string_lossy().replace('\\', "/"),
                branch: head.trim().strip_prefix("ref: refs/heads/").unwrap_or_default().into(),
            })
        })
        .collect();
    found.sort_by(|a, b| a.path.cmp(&b.path));
    Some(found)
}

/// How many names travel to the window. The counts are always whole.
const NAMES: usize = 50;

/// What deleting a worktree's folder would lose, or leave only on this computer.
#[derive(Serialize, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Loss {
    branch: String,
    /// Not committed. A new folder counts as one.
    files: Vec<String>,
    file_count: usize,
    /// On no branch, so nothing would lead to them any more.
    commits: Vec<String>,
    commit_count: usize,
    /// On a branch, which stays, but on no remote and not in the pull request.
    unpushed: usize,
    /// Why it can't be told, or can't be deleted at all.
    problem: Option<String>,
}

impl Loss {
    fn is_nothing(&self) -> bool {
        self.file_count == 0 && self.commit_count == 0 && self.problem.is_none()
    }
}

fn first(lines: impl Iterator<Item = String>) -> (Vec<String>, usize) {
    let mut all: Vec<String> = lines.collect();
    let count = all.len();
    all.truncate(NAMES);
    (all, count)
}

/// Only a folder git made as a worktree: never a main checkout, nor one inside
/// some other repo that git would answer for instead.
fn is_worktree(path: &Path) -> bool {
    path.join(".git").is_file()
        && main_checkout(path.to_string_lossy().into_owned()).is_some_and(|main| Path::new(&main) != path)
}

fn loss(path: &Path, pr_head: Option<&str>) -> Result<Loss, String> {
    if !is_worktree(path) {
        return Err("git does not know this folder as a worktree".into());
    }
    if git(path, &["submodule", "status"])?.lines().any(|l| !l.starts_with('-')) {
        // Their commits are stored with the worktree and go with it.
        return Err("it has submodules, and OctoShell can't tell what is only in there".into());
    }
    let status = git(path, &["status", "--porcelain", "-z", "--no-renames", "--untracked-files=normal"])?;
    let (files, file_count) = first(status.split('\0').filter_map(|l| l.get(3..)).map(String::from));
    let mut found = Loss {
        branch: git(path, &["branch", "--show-current"])?.trim().into(),
        files,
        file_count,
        ..Loss::default()
    };
    if git(path, &["rev-parse", "--quiet", "--verify", "HEAD"]).is_err() {
        return Ok(found); // nothing committed yet
    }
    let log = git(path, &["log", "--format=%h %s", "HEAD", "--not", "--branches", "--remotes", "--tags"])?;
    (found.commits, found.commit_count) = first(log.lines().map(String::from));
    // A squash merge leaves the branch's own commits on no remote, but the pull
    // request keeps them. Its last commit may not be here, and then it says nothing.
    let known = pr_head.filter(|h| git(path, &["cat-file", "-e", &format!("{h}^{{commit}}")]).is_ok());
    let mut args = vec!["rev-list", "--count", "HEAD", "--not", "--remotes"];
    args.extend(known);
    found.unpushed = git(path, &args)?.trim().parse().map_err(|_| "git gave no count".to_string())?;
    Ok(found)
}

/// Answers for any folder: one that can't be checked says so in `problem`.
#[tauri::command(async)]
pub fn worktree_loss(path: String) -> Loss {
    loss(Path::new(&path), None).unwrap_or_else(|e| Loss { problem: Some(e), ..Loss::default() })
}

/// Try for a while: on Windows a folder can't go while a program has it open, and
/// a terminal that has just been closed takes a moment.
fn patiently(for_: Duration, mut f: impl FnMut() -> std::io::Result<()>) -> std::io::Result<()> {
    let end = Instant::now() + for_;
    loop {
        match f() {
            Err(_) if Instant::now() < end => sleep(Duration::from_millis(200)),
            r => return r,
        }
    }
}

fn remove(repo: &Path, path: &Path, allowed: impl FnOnce(&Loss) -> bool, pr_head: Option<&str>, wait: Duration) -> Result<(), String> {
    if !path.exists() {
        git(repo, &["worktree", "prune"])?;
        return Ok(());
    }
    // Asked again here, as an agent may have written since the user was shown.
    if !allowed(&loss(path, pr_head)?) {
        return Err("it has work now that would be lost".into());
    }
    if git(path, &["rev-parse", "--git-path", "locked"]).is_ok_and(|f| path.join(f.trim()).exists()) {
        return Err("it is locked (git worktree unlock frees it)".into());
    }
    // Under another name first. That fails as a whole while something has a file in
    // it open, where deleting would stop halfway.
    let name = path.file_name().ok_or("it has no name")?.to_string_lossy();
    let aside: PathBuf = path.with_file_name(format!(".deleting-{name}-{}", std::process::id()));
    patiently(wait, || std::fs::rename(path, &aside)).map_err(|e| format!("a program still has it open ({e})"))?;
    let _ = git(repo, &["worktree", "prune"]);
    // A link inside, such as a shared node_modules, goes without what it points at.
    patiently(wait, || std::fs::remove_dir_all(&aside))
        .map_err(|e| format!("git has let go of it, but some files are left in {} ({e})", aside.display()))
}

/// Delete a worktree's folder. Its branch stays. `lose` is the user's yes to losing
/// what `worktree_loss` showed; without it, a worktree with such work stays.
#[tauri::command(async)]
pub fn remove_worktree(repo: String, path: String, lose: bool) -> Result<(), String> {
    remove(Path::new(&repo), Path::new(&path), |l| lose || l.is_nothing(), None, Duration::from_secs(10))
}

/// Whether a worktree can go without asking: nothing in it is lost, and every commit
/// is on a remote or in its pull request.
#[tauri::command(async)]
pub fn worktree_is_spent(path: String, pr_head: String) -> bool {
    loss(Path::new(&path), Some(&pr_head)).is_ok_and(|l| l.is_nothing() && l.unpushed == 0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    struct Repo {
        top: PathBuf,
        main: PathBuf,
        tree: PathBuf,
    }

    impl Drop for Repo {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.top);
        }
    }

    fn run(cwd: &Path, args: &[&str]) -> String {
        let mut all = vec!["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false"];
        all.extend(args);
        git(cwd, &all).unwrap_or_else(|e| panic!("git {args:?}: {e}"))
    }

    /// A repo whose `main` is pushed, with a worktree on `side`.
    fn repo(name: &str) -> Repo {
        let top = crate::folders::fold(&std::env::temp_dir().canonicalize().unwrap()).join(format!("octo-trees-{name}-{}", std::process::id()));
        // Windows' long form, which git does not write.
        let top = PathBuf::from(top.to_string_lossy().trim_start_matches(r"\\?\"));
        let _ = fs::remove_dir_all(&top);
        let (main, tree) = (top.join("repo"), top.join("trees/it's a side"));
        fs::create_dir_all(&main).unwrap();
        run(&main, &["init", "-q", "-b", "main"]);
        fs::write(main.join("a.txt"), "a\n").unwrap();
        fs::write(main.join(".gitignore"), "build/\nshared\n").unwrap();
        run(&main, &["add", "."]);
        run(&main, &["commit", "-q", "-m", "first"]);
        run(&top, &["init", "-q", "--bare", "origin.git"]);
        run(&main, &["remote", "add", "origin", "../origin.git"]);
        run(&main, &["push", "-q", "origin", "main"]);
        run(&main, &["worktree", "add", "-q", "-b", "side", &tree.to_string_lossy()]);
        Repo { top, main, tree }
    }

    fn commit(tree: &Path, file: &str) {
        fs::write(tree.join(file), "x\n").unwrap();
        run(tree, &["add", "."]);
        run(tree, &["commit", "-q", "-m", file]);
    }

    const NOW: Duration = Duration::from_millis(300);
    fn careful(r: &Repo) -> Result<(), String> {
        remove(&r.main, &r.tree, Loss::is_nothing, None, NOW)
    }
    fn spent(r: &Repo, head: &str) -> bool {
        worktree_is_spent(r.tree.to_string_lossy().into(), head.into())
    }

    #[test]
    fn a_clean_worktree_goes_and_its_branch_stays() {
        let r = repo("clean");
        fs::create_dir_all(r.tree.join("build")).unwrap();
        fs::write(r.tree.join("build/out"), "ignored").unwrap();
        assert_eq!(loss(&r.tree, None).unwrap(), Loss { branch: "side".into(), ..Loss::default() });
        careful(&r).unwrap();
        assert!(!r.tree.exists());
        assert_eq!(fs::read_dir(r.tree.parent().unwrap()).unwrap().count(), 0);
        assert!(!run(&r.main, &["worktree", "list"]).contains("side"));
        assert!(run(&r.main, &["branch"]).contains("side"));
        careful(&r).unwrap(); // already gone
    }

    #[test]
    fn work_that_is_not_committed_keeps_it_until_the_user_says_so() {
        let r = repo("dirty");
        fs::write(r.tree.join("a.txt"), "changed\n").unwrap();
        fs::create_dir(r.tree.join("new")).unwrap();
        fs::write(r.tree.join("new/ένα.txt"), "1").unwrap();
        fs::write(r.tree.join("new/two.txt"), "2").unwrap();
        let l = loss(&r.tree, None).unwrap();
        assert_eq!((l.files, l.file_count), (vec!["a.txt".to_string(), "new/".into()], 2));
        assert!(careful(&r).is_err());
        assert!(r.tree.join("new/two.txt").exists());
        assert!(!spent(&r, ""));
        remove(&r.main, &r.tree, |_| true, None, NOW).unwrap();
        assert!(!r.tree.exists());
    }

    #[test]
    fn commits_on_the_branch_stay_in_the_repo_but_are_not_cleaned_by_themselves() {
        let r = repo("ahead");
        commit(&r.tree, "one");
        let head = run(&r.tree, &["rev-parse", "HEAD"]);
        let l = loss(&r.tree, None).unwrap();
        assert_eq!((l.commit_count, l.unpushed), (0, 1));
        assert!(!spent(&r, ""));
        assert!(!spent(&r, "0123456789012345678901234567890123456789"));
        assert!(spent(&r, head.trim()), "its pull request has the commit");
        commit(&r.tree, "two");
        assert!(!spent(&r, head.trim()), "one more came after the pull request");
        careful(&r).unwrap();
        assert!(run(&r.main, &["log", "--oneline", "side"]).contains("two"));
    }

    #[test]
    fn commits_on_no_branch_keep_it() {
        let r = repo("detached");
        run(&r.tree, &["checkout", "-q", "--detach"]);
        commit(&r.tree, "adrift");
        let l = loss(&r.tree, None).unwrap();
        assert_eq!((l.branch.as_str(), l.commit_count), ("", 1));
        assert!(l.commits[0].ends_with(" adrift"));
        assert!(careful(&r).is_err());
        assert!(r.tree.exists());
    }

    #[test]
    fn only_a_worktree_is_ever_deleted() {
        let r = repo("main");
        for dir in [&r.main, &r.top] {
            assert!(remove(&r.main, dir, |_| true, None, NOW).is_err());
            assert!(dir.exists());
        }
        fs::remove_file(r.tree.join(".git")).unwrap();
        assert!(remove(&r.main, &r.tree, |_| true, None, NOW).is_err());
        assert!(r.tree.join("a.txt").exists());
    }

    #[test]
    fn a_locked_one_stays() {
        let r = repo("locked");
        run(&r.main, &["worktree", "lock", &r.tree.to_string_lossy()]);
        assert!(careful(&r).unwrap_err().contains("locked"));
        assert!(r.tree.join("a.txt").exists());
    }

    #[test]
    fn what_a_link_points_at_stays() {
        let r = repo("link");
        let shared = r.top.join("shared");
        fs::create_dir(&shared).unwrap();
        fs::write(shared.join("keep"), "k").unwrap();
        #[cfg(windows)]
        assert!(Command::new("cmd").arg("/c").arg("mklink").arg("/J").arg(r.tree.join("shared")).arg(&shared).output().unwrap().status.success());
        #[cfg(unix)]
        std::os::unix::fs::symlink(&shared, r.tree.join("shared")).unwrap();
        assert!(r.tree.join("shared/keep").exists());
        careful(&r).unwrap();
        assert!(!r.tree.exists());
        assert!(shared.join("keep").exists());
    }

    #[cfg(windows)]
    #[test]
    fn one_that_is_in_use_stays_whole() {
        let r = repo("held");
        let mut held = Command::new("ping").args(["-n", "30", "127.0.0.1"]).current_dir(&r.tree).stdout(std::process::Stdio::null()).spawn().unwrap();
        let said = careful(&r);
        let whole = r.tree.join("a.txt").exists() && run(&r.main, &["worktree", "list"]).contains("side");
        held.kill().unwrap();
        held.wait().unwrap();
        assert!(said.unwrap_err().contains("still has it open"));
        assert!(whole);
        remove(&r.main, &r.tree, Loss::is_nothing, None, Duration::from_secs(5)).unwrap();
    }

    #[test]
    fn the_list_matches_git() {
        let r = repo("list");
        let other = r.top.join("trees/other");
        run(&r.main, &["worktree", "add", "-q", "--detach", &other.to_string_lossy()]);
        fs::create_dir(r.main.join("sub")).unwrap();
        let slash = |p: &Path| p.to_string_lossy().replace('\\', "/");
        let expected = vec![
            Worktree { path: slash(&r.tree), branch: "side".into() },
            Worktree { path: slash(&other), branch: String::new() },
        ];
        for root in [r.main.join("sub"), r.tree.clone()] {
            assert_eq!(list(slash(&root)).unwrap(), expected);
        }
        fs::remove_dir_all(&other).unwrap();
        assert_eq!(list(slash(&r.main)).unwrap().len(), 1);
        assert!(list(slash(&r.top)).is_none());
    }
}
