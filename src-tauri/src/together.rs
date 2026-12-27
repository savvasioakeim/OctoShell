//! Several pull requests merged into one worktree, to try them together. Nothing is
//! pushed, and the worktree is made anew each time: it is only for trying.

use std::path::Path;
use std::process::{Command, Stdio};

use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
pub struct Pick {
    number: u32,
    /// The commit GitHub showed, so what is tried is what was picked.
    sha: String,
}

#[derive(Serialize, Debug, PartialEq)]
pub struct LeftOut {
    number: u32,
    /// Where it conflicts with the ones before it, or with the base branch.
    files: Vec<String>,
    /// The ones before it that changed those files. None: it conflicts with the base.
    with: Vec<u32>,
    /// Why git refused, when it was not a conflict.
    why: String,
}

#[derive(Serialize, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Together {
    merged: Vec<u32>,
    left_out: Vec<LeftOut>,
    /// Files that say what to install, changed by these pull requests.
    installs: Vec<String>,
}

const INSTALLS: [&str; 10] = [
    "package.json", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "composer.lock", "requirements.txt", "poetry.lock", "uv.lock", "Gemfile.lock",
];

/// No hook of the repo runs, and no question waits for an answer nobody can give.
fn git(cwd: &Path, args: &[&str]) -> Result<String, String> {
    let mut cmd = Command::new("git");
    cmd.arg("-C").arg(cwd);
    for set in ["core.hooksPath=/dev/null", "commit.gpgsign=false", "user.name=OctoShell", "user.email=octoshell@localhost", "core.quotePath=false"] {
        cmd.args(["-c", set]);
    }
    cmd.args(args).env("GIT_TERMINAL_PROMPT", "0").stdin(Stdio::null());
    crate::platform::background(&mut cmd);
    let out = cmd.output().map_err(|e| e.to_string())?;
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

fn build(at: &Path, branch: &str, base: &str, picks: &[Pick]) -> Result<Together, String> {
    if base.starts_with('-') || picks.iter().any(|p| p.sha.len() < 40 || !p.sha.bytes().all(|b| b.is_ascii_hexdigit())) {
        return Err("GitHub's answer could not be read".into());
    }
    if !at.join(".git").is_file() || git(at, &["branch", "--show-current"])? != branch {
        return Err(format!("its worktree does not have the branch {branch} checked out"));
    }
    if !git(at, &["status", "--porcelain", "--untracked-files=no"])?.is_empty() {
        return Err(format!("the worktree {branch} has changes that are not committed. Commit them on another branch or undo them, then try again"));
    }
    // What the last build left, so only commits that someone else made here count.
    let mark = format!("refs/octoshell/{branch}");
    let not_mine = format!("--exclude={branch}");
    let mut own = vec!["rev-list", "--count", "HEAD", "--not"];
    if git(at, &["rev-parse", "--verify", "-q", &mark]).is_ok() {
        own.push(&mark);
    }
    own.extend([not_mine.as_str(), "--branches", "--remotes", "--tags"]);
    if git(at, &own)? != "0" {
        return Err(format!("the worktree {branch} has commits of its own, which would be lost. Move them to another branch, then try again"));
    }

    let origin = format!("refs/remotes/origin/{base}");
    let mut fetch = vec!["fetch".to_string(), "-q".into(), "origin".into(), format!("+refs/heads/{base}:{origin}")];
    fetch.extend(picks.iter().map(|p| format!("refs/pull/{}/head", p.number)));
    git(at, &fetch.iter().map(String::as_str).collect::<Vec<_>>())?;
    // Unlike a reset, this stops when it would write over a file git does not know.
    git(at, &["checkout", "-q", "--no-track", "-B", branch, &origin])?;
    git(at, &["update-ref", &mark, "HEAD"])?;

    let mut made = Together::default();
    for p in picks {
        let title = format!("Merge #{} to try it with the others", p.number);
        match git(at, &["merge", "-q", "--no-ff", "--no-edit", "--no-verify", "-m", &title, &p.sha]) {
            Ok(_) => made.merged.push(p.number),
            Err(why) => {
                let files: Vec<String> = git(at, &["diff", "--name-only", "--diff-filter=U"])?.lines().map(String::from).collect();
                if git(at, &["rev-parse", "--verify", "-q", "MERGE_HEAD"]).is_ok() {
                    git(at, &["merge", "--abort"])?;
                }
                let touches = |other: &&Pick| {
                    let range = format!("{origin}...{}", other.sha);
                    let mut ask = vec!["diff", "--name-only", &range, "--"];
                    ask.extend(files.iter().map(String::as_str));
                    made.merged.contains(&other.number) && git(at, &ask).is_ok_and(|f| !f.is_empty())
                };
                let with = if files.is_empty() { vec![] } else { picks.iter().filter(touches).map(|o| o.number).collect() };
                made.left_out.push(LeftOut { number: p.number, with, why: if files.is_empty() { why } else { String::new() }, files });
            }
        }
        git(at, &["update-ref", &mark, "HEAD"])?;
    }
    made.installs = git(at, &["diff", "--name-only", &origin, "HEAD"])?
        .lines()
        .filter(|f| INSTALLS.contains(&f.rsplit('/').next().unwrap_or(f)))
        .map(String::from)
        .collect();
    Ok(made)
}

#[tauri::command]
pub async fn merge_together(path: String, branch: String, base: String, picks: Vec<Pick>) -> Result<Together, String> {
    tokio::task::spawn_blocking(move || build(Path::new(&path), &branch, &base, &picks)).await.map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;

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

    const BRANCH: &str = "together-main";

    fn run(cwd: &Path, args: &[&str]) -> String {
        git(cwd, args).unwrap_or_else(|e| panic!("git {args:?}: {e}"))
    }

    fn repo(name: &str) -> Repo {
        let top = std::env::temp_dir().join(format!("octo-together-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&top);
        let (main, tree) = (top.join("repo"), top.join("tree"));
        fs::create_dir_all(&main).unwrap();
        run(&main, &["init", "-q", "-b", "main"]);
        run(&main, &["config", "core.autocrlf", "false"]);
        fs::write(main.join("a.txt"), "a\n").unwrap();
        run(&main, &["add", "."]);
        run(&main, &["commit", "-q", "-m", "first"]);
        run(&top, &["init", "-q", "--bare", "origin.git"]);
        run(&main, &["remote", "add", "origin", "../origin.git"]);
        run(&main, &["push", "-q", "origin", "main"]);
        run(&main, &["worktree", "add", "-q", "-b", BRANCH, &tree.to_string_lossy()]);
        Repo { top, main, tree }
    }

    /// A pull request from `from` that writes one file, as GitHub keeps it: no branch here.
    fn pr(r: &Repo, number: u32, from: &str, file: &str, text: &str) -> Pick {
        run(&r.main, &["checkout", "-q", "--detach", from]);
        fs::write(r.main.join(file), text).unwrap();
        run(&r.main, &["add", "."]);
        run(&r.main, &["commit", "-q", "-m", file]);
        run(&r.main, &["push", "-q", "origin", &format!("HEAD:refs/pull/{number}/head")]);
        let sha = run(&r.main, &["rev-parse", "HEAD"]);
        run(&r.main, &["checkout", "-q", "main"]);
        Pick { number, sha }
    }

    fn make(r: &Repo, picks: &[Pick]) -> Result<Together, String> {
        build(&r.tree, BRANCH, "main", picks)
    }

    #[test]
    fn merges_what_fits_and_names_what_does_not() {
        let r = repo("merge");
        let one = pr(&r, 1, "main", "a.txt", "one\n");
        let two = pr(&r, 2, "main", "package-lock.json", "{}\n");
        let three = pr(&r, 3, "main", "a.txt", "three\n");
        let on_one = pr(&r, 4, &one.sha, "ένα.txt", "4\n");
        let made = make(&r, &[one, two, three, on_one]).unwrap();
        assert_eq!(made.merged, [1, 2, 4]);
        assert_eq!(made.left_out, [LeftOut { number: 3, files: vec!["a.txt".into()], with: vec![1], why: String::new() }]);
        assert_eq!(made.installs, ["package-lock.json"]);
        assert_eq!(fs::read_to_string(r.tree.join("a.txt")).unwrap(), "one\n");
        assert!(r.tree.join("ένα.txt").exists());
        assert!(run(&r.tree, &["status", "--porcelain"]).is_empty());
        assert_eq!(run(&r.top.join("origin.git"), &["branch", "--format=%(refname:short)"]), "main", "nothing is pushed");
    }

    #[test]
    fn each_time_starts_from_the_base_as_it_is_now() {
        let r = repo("again");
        let one = pr(&r, 1, "main", "one.txt", "1\n");
        let two = pr(&r, 2, "main", "two.txt", "2\n");
        make(&r, &[one]).unwrap();
        fs::write(r.main.join("later.txt"), "l\n").unwrap();
        run(&r.main, &["add", "."]);
        run(&r.main, &["commit", "-q", "-m", "later"]);
        run(&r.main, &["push", "-q", "origin", "main"]);
        fs::write(r.tree.join("mine.txt"), "not in git").unwrap();
        make(&r, &[two]).unwrap();
        assert!(!r.tree.join("one.txt").exists());
        assert!(["two.txt", "later.txt", "mine.txt"].iter().all(|f| r.tree.join(f).exists()));
    }

    #[test]
    fn a_conflict_with_the_base_is_nobody_elses() {
        let r = repo("base");
        let picks = [pr(&r, 1, "main", "one.txt", "1\n"), pr(&r, 2, "main", "a.txt", "two\n")];
        fs::write(r.main.join("a.txt"), "moved on\n").unwrap();
        run(&r.main, &["commit", "-qam", "later"]);
        run(&r.main, &["push", "-q", "origin", "main"]);
        let made = make(&r, &picks).unwrap();
        assert_eq!((made.merged, made.left_out[0].number, made.left_out[0].with.len()), (vec![1], 2, 0));
    }

    #[test]
    fn never_loses_work_done_in_it() {
        let r = repo("work");
        let picks = [pr(&r, 1, "main", "one.txt", "1\n")];
        make(&r, &picks).unwrap();
        fs::write(r.tree.join("a.txt"), "mine\n").unwrap();
        assert!(make(&r, &picks).unwrap_err().contains("not committed"));
        run(&r.tree, &["commit", "-qam", "mine"]);
        assert!(make(&r, &picks).unwrap_err().contains("commits of its own"));
        assert_eq!(fs::read_to_string(r.tree.join("a.txt")).unwrap(), "mine\n");
        run(&r.tree, &["branch", "kept"]);
        make(&r, &picks).unwrap();
        assert_eq!(run(&r.main, &["show", "kept:a.txt"]), "mine");
    }

    #[test]
    fn a_file_git_does_not_know_is_not_written_over() {
        let r = repo("untracked");
        let picks = [pr(&r, 1, "main", "one.txt", "1\n")];
        fs::write(r.tree.join("one.txt"), "mine\n").unwrap();
        let made = make(&r, &picks).unwrap();
        assert!(made.merged.is_empty() && made.left_out[0].why.contains("one.txt"), "{made:?}");
        assert_eq!(fs::read_to_string(r.tree.join("one.txt")).unwrap(), "mine\n");
    }

    #[test]
    fn only_ever_works_in_its_own_worktree() {
        let r = repo("other");
        assert!(build(&r.main, "main", "main", &[]).is_err());
        assert!(build(&r.tree, "side", "main", &[]).is_err());
        assert!(make(&r, &[Pick { number: 1, sha: "--exec".into() }]).is_err());
    }
}
