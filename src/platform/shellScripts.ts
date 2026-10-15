// Every one-shot script OctoShell runs through `run_capture`, written for BOTH
// script shells: PowerShell on Windows, POSIX `sh` on macOS/Linux.
//
// `run_capture` (pty.rs) hands the script to whichever shell the platform has,
// so a caller asks for e.g. `createWorktreeScript(...)` and never sees a shell.
// Keeping the two dialects side by side in one file is deliberate: a change to
// what a script DOES is made in both at once, and a reviewer can read the
// PowerShell and the sh version of the same intent next to each other.
//
// The PowerShell strings are the originals, moved here verbatim.

import { isWindows, platform } from "./platform";

/** Single-quote a value for POSIX sh: safe for any characters, including `$`,
 *  spaces and quotes. */
export function shq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** Pick the dialect for this host. */
function pick(ps: string, sh: string): string {
  return isWindows() ? ps : sh;
}

// ───────────────────────────── git status / branch ─────────────────────────────

/** One-shot probe: "<branch>|<git diff --shortstat HEAD>". Empty branch ⇒ not a repo. */
export function gitProbeScript(): string {
  return pick(
    "\"$(git rev-parse --abbrev-ref HEAD 2>$null)|$(git diff --shortstat HEAD 2>$null)\"",
    `printf '%s|%s' "$(git rev-parse --abbrev-ref HEAD 2>/dev/null)" "$(git diff --shortstat HEAD 2>/dev/null)"`,
  );
}

/** The current branch name (empty when not a repo). */
export function currentBranchScript(): string {
  return pick("git rev-parse --abbrev-ref HEAD 2>$null", "git rev-parse --abbrev-ref HEAD 2>/dev/null");
}

/** Smart Commit's look at the repo, one line each: the repo's top folder, the
 *  cwd's path inside it, then `git status --porcelain` with every untracked
 *  file listed and paths unescaped except for quotes, backslashes and control
 *  characters. `parseCommitProbe` (macros/smartCommit.ts) reads it. */
export function commitProbeScript(): string {
  // Both of the first two print a line even when git fails (not a repo), so the
  // status always starts on line three.
  const status = "git -c core.quotePath=false status --porcelain=v1 --untracked-files=all";
  return pick(
    `"$(git rev-parse --show-toplevel 2>$null)"; "$(git rev-parse --show-prefix 2>$null)"; ${status}`,
    `printf '%s\\n%s\\n' "$(git rev-parse --show-toplevel 2>/dev/null)" "$(git rev-parse --show-prefix 2>/dev/null)"; ${status}`,
  );
}

/** When each of `files` (relative to the cwd) was last committed, in epoch
 *  seconds, one line per file in the same order. An empty line is a file that
 *  has never been committed. */
export function lastCommitTimesScript(files: string[]): string {
  const log = "git --literal-pathspecs log -1 --format=%ct --";
  return pick(
    `foreach ($f in @(${files.map(argq).join(",")})) { "$(${log} $f 2>$null)" }`,
    `for f in ${files.map(argq).join(" ")}; do printf '%s\\n' "$(${log} "$f" 2>/dev/null)"; done`,
  );
}

/** Quote one argument for the tab's own shell: PowerShell on Windows, POSIX `sh`
 *  rules elsewhere (zsh and bash read them the same). */
function argq(s: string): string {
  return isWindows() ? `'${s.replace(/'/g, "''")}'` : shq(s);
}

/** The diff of a set of files against HEAD, for writing a commit message. Paths
 *  are relative to the cwd. A new file has no diff; the caller names it. */
export function filesDiffScript(files: string[]): string {
  return `git --literal-pathspecs diff HEAD -- ${files.map(argq).join(" ")}`;
}

/** Smart Commit's command, typed into the tab's input for the user to run:
 *  stage exactly `files` and commit only them, whatever else is staged, so the
 *  commit can't pick up a file the agent didn't edit. It never pushes.
 *  `--literal-pathspecs` keeps a name like `[id].tsx` from matching as a glob. */
export function commitFilesCommand(files: string[], message: string): string {
  const list = files.map(argq).join(" ");
  const add = `git --literal-pathspecs add -- ${list}`;
  const commit = `git --literal-pathspecs commit -m ${argq(message)} -- ${list}`;
  return isWindows() ? `${add}; if ($LASTEXITCODE -eq 0) { ${commit} }` : `${add} && ${commit}`;
}

/** The full hash of HEAD. Empty when not a repo or before the first commit
 *  (stderr isn't part of a capture's answer, so no redirect is needed). */
export function headHashScript(): string {
  return "git rev-parse HEAD";
}

/** The diff a review reads, up to the fixed revision `head` (a hash, or "HEAD"
 *  when there is none), so a commit landing meanwhile stays out of it. With a
 *  base: the commits since it, a stat and the patch. Without one: `head`'s own
 *  commit. Shell-neutral, like the status probe. */
export function reviewDiffScript(base: string | null, head: string): string {
  return base
    ? `git log --format='%h %s' ${base}..${head}; git diff --stat ${base} ${head}; git diff ${base} ${head}`
    : `git show --format='%h %s' --stat --patch ${head}`;
}

/** A pull request's diff, for a review a new PR started on commits already reviewed. */
export function prDiffScript(url: string): string {
  return `gh pr diff '${url}'`;
}

/** "BRANCH: …\nHEAD: <hash> <subject>" — the review agent's pointer to the change.
 *  `head` is the revision under review (default: the live HEAD). */
export function reviewOverviewScript(head = "HEAD"): string {
  return pick(
    '"BRANCH: " + (git rev-parse --abbrev-ref HEAD 2>$null);' +
      `"HEAD: " + (git log -1 --format='%h %s' ${head} 2>$null)`,
    `printf 'BRANCH: %s\\nHEAD: %s' "$(git rev-parse --abbrev-ref HEAD 2>/dev/null)" "$(git log -1 --format='%h %s' ${head} 2>/dev/null)"`,
  );
}

// ───────────────────────────── worktrees ─────────────────────────────

/** Where worktrees go when the user has not chosen somewhere else: a managed
 *  folder inside the repo, hidden from git via `.git/info/exclude`. */
const DEFAULT_WORKTREE_ROOT = ".octoshell/worktrees";
/** The worktree root as a POSIX shell expression. `{repo}` becomes the shell
 *  variable the script sets from the repo folder's name; a relative root hangs
 *  off `$main` (the main worktree), an absolute one stands alone. */
function shRoot(template: string): string {
  // `${repo}`, not `"$repo"`: the whole path is already inside one pair of double
  // quotes, so this stays a single word even if the repo folder has a space.
  const t = template.replace(/\{repo\}/g, "${repo}");
  return t.startsWith("/") ? t : `$main/${t}`;
}

/** The same, for PowerShell: `{repo}` becomes `$repo`, and a Windows drive letter
 *  (`C:/…`) counts as absolute alongside a leading slash. */
function psRoot(template: string): string {
  const t = template.replace(/\{repo\}/g, "$repo");
  return t.startsWith("/") || /^[A-Za-z]:/.test(t) ? t : `$main/${t}`;
}


/** `git worktree list --porcelain` (stderr folded in). Identical in both shells. */
export function listWorktreesScript(): string {
  return "git worktree list --porcelain 2>&1";
}

/** Resolve the MAIN worktree, ignore the managed folder locally, create the
 *  worktree + branch, and print its path (or `ERR:…`) as the LAST line. One
 *  round-trip.
 *
 *  The folder can exist WITHOUT being a registered worktree: `git worktree
 *  remove` deregisters first, and (on Windows especially) the delete then fails
 *  whenever anything still holds the directory (a shell sitting in it,
 *  node_modules). That orphan folder made every later `worktree add` fail with
 *  "already exists" — the branch was fine, the directory was just in the way.
 *  So: registered → reuse it as-is; orphaned → `worktree repair` first (it may
 *  hold uncommitted work), and only if that fails delete it and recreate. */
export function createWorktreeScript(opts: {
  dirName: string;
  branchName: string;
  baseBranch: string;
  /** Settings → Workspace "Where to put new worktrees". Relative to the repo
   *  root, `{repo}` = the repo's folder name. Empty = the default below. */
  root?: string;
}): string {
  const { dirName, branchName, baseBranch } = opts;
  const template = (opts.root ?? "").trim() || DEFAULT_WORKTREE_ROOT;
  // Only a root that stays inside the working tree needs hiding from git status;
  // a sibling folder is outside the repo and git never sees it.
  const insideRepo = template === DEFAULT_WORKTREE_ROOT;
  if (isWindows()) {
    const baseArg = baseBranch ? ` "${baseBranch}"` : "";
    return (
      "$main=(git worktree list --porcelain|Where-Object{$_ -like 'worktree *'}|Select-Object -First 1);" +
      "if(-not $main){Write-Output 'ERR:not a git repo';return};" +
      "$main=($main.Substring(9).Trim() -replace '\\\\','/');" +
      "$repo=Split-Path -Leaf $main;" +
      `$wt="${psRoot(template)}/${dirName}";` +
      // Collapse any `..` so the path we hand back (and register with git) is the
      // real one, and create the parent a sibling root needs.
      "$parent=Split-Path -Parent $wt;" +
      "New-Item -ItemType Directory -Force -Path $parent | Out-Null;" +
      `$wt=(Join-Path (Resolve-Path $parent).Path "${dirName}") -replace '\\\\','/';` +
      (insideRepo
        ? "$excl=\"$main/.git/info/exclude\";" +
          "if((Test-Path $excl) -and -not (Select-String -Path $excl -Pattern 'octoshell' -Quiet)){Add-Content -Path $excl -Value '.octoshell/'};"
        : "") +
      // Pick up commits pushed elsewhere, so a worktree we (re)create starts from
      // the real branch tip rather than a stale local ref. Read-only; never fails
      // the create (offline is fine).
      "git -C \"$main\" fetch --all --quiet 2>&1 | Out-Null;" +
      // Clear registrations whose folder is gone, so `worktree add` isn't blocked
      // by a ghost entry.
      "git -C \"$main\" worktree prune 2>&1 | Out-Null;" +
      "$reg=(git -C \"$main\" worktree list --porcelain) -join \"`n\";" +
      "if(Test-Path $wt){" +
      "  $known=($reg -match [regex]::Escape($wt)) -or ($reg -match [regex]::Escape(($wt -replace '/','\\')));" +
      "  if($known){Write-Output $wt;return};" +
      "  git -C \"$main\" worktree repair \"$wt\" 2>&1 | Out-Null;" +
      "  $reg2=(git -C \"$main\" worktree list --porcelain) -join \"`n\";" +
      "  if(($reg2 -match [regex]::Escape($wt)) -or ($reg2 -match [regex]::Escape(($wt -replace '/','\\')))){Write-Output $wt;return};" +
      "  Remove-Item -LiteralPath $wt -Recurse -Force -ErrorAction SilentlyContinue;" +
      "  if(Test-Path $wt){Write-Output ('ERR:a leftover folder for this worktree could not be deleted (' + $wt + ') - close any shell or editor open in it, then retry');return}" +
      "};" +
      `$r=git -C "$main" worktree add -b "${branchName}" "$wt"${baseArg} 2>&1;` +
      `if($LASTEXITCODE -ne 0){$r=git -C "$main" worktree add "$wt" "${branchName}" 2>&1};` +
      "if($LASTEXITCODE -ne 0){Write-Output ('ERR:'+($r -join ' '))}else{Write-Output $wt}"
    );
  }
  const baseArg = baseBranch ? ` ${shq(baseBranch)}` : "";
  return [
    `main=$(git worktree list --porcelain 2>/dev/null | sed -n 's/^worktree //p' | head -n 1)`,
    `[ -n "$main" ] || { echo 'ERR:not a git repo'; exit 0; }`,
    `repo=$(basename "$main")`,
    `wt="${shRoot(template)}/${dirName}"`,
    // Collapse any `..` so the path we hand back (and register with git) is the
    // real one, and create the parent a sibling root needs.
    `mkdir -p "$(dirname "$wt")" 2>/dev/null`,
    `wt="$(cd "$(dirname "$wt")" && pwd)/${dirName}"`,
    ...(insideRepo
      ? [
          `excl="$main/.git/info/exclude"`,
          `if [ -f "$excl" ] && ! grep -q octoshell "$excl"; then echo '.octoshell/' >> "$excl"; fi`,
        ]
      : []),
    `git -C "$main" fetch --all --quiet >/dev/null 2>&1`,
    `git -C "$main" worktree prune >/dev/null 2>&1`,
    `reg=$(git -C "$main" worktree list --porcelain)`,
    `if [ -e "$wt" ]; then`,
    `  case "$reg" in *"$wt"*) echo "$wt"; exit 0;; esac`,
    `  git -C "$main" worktree repair "$wt" >/dev/null 2>&1`,
    `  reg2=$(git -C "$main" worktree list --porcelain)`,
    `  case "$reg2" in *"$wt"*) echo "$wt"; exit 0;; esac`,
    `  rm -rf "$wt" 2>/dev/null`,
    `  if [ -e "$wt" ]; then echo "ERR:a leftover folder for this worktree could not be deleted ($wt) - close any shell or editor open in it, then retry"; exit 0; fi`,
    `fi`,
    `r=$(git -C "$main" worktree add -b ${shq(branchName)} "$wt"${baseArg} 2>&1) || ` +
      `r=$(git -C "$main" worktree add "$wt" ${shq(branchName)} 2>&1) || ` +
      `{ echo "ERR:$(printf '%s' "$r" | tr '\\n' ' ')"; exit 0; }`,
    `echo "$wt"`,
  ].join("\n");
}

/** Copy untracked/gitignored root-level `.env*` from the base checkout into the
 *  new worktree (`git worktree add` only materialises TRACKED files). Run in the
 *  base repo. Best-effort. */
export function copyEnvFilesScript(wtPath: string): string {
  return pick(
    "Get-ChildItem -Path . -Filter '.env*' -File -Force | " +
      `ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination (Join-Path '${wtPath}' $_.Name) -Force }`,
    `for f in .env*; do [ -f "$f" ] && cp -f "$f" ${shq(wtPath)}/"$f"; done; true`,
  );
}

/** Copy the base repo's installed dependency dirs into the worktree — a git
 *  worktree never inherits them. Only relocatable dep dirs (node_modules, PHP/Go
 *  vendor, legacy bower); language dirs that bake absolute paths (Python venvs)
 *  are left for their own tooling. Windows: robocopy (multithreaded). macOS:
 *  `cp -c` clones with APFS copy-on-write, so a huge node_modules lands in
 *  milliseconds and costs no disk until files diverge. Linux: reflink where the
 *  filesystem supports it. Run in the base repo. Best-effort. */
export function copyDependencyDirsScript(wtPath: string): string {
  if (isWindows()) {
    return (
      `$wt='${wtPath}';` +
      "foreach($d in 'node_modules','vendor','bower_components'){" +
      "$s=Join-Path '.' $d; $t=Join-Path $wt $d;" +
      "if((Test-Path $s) -and -not (Test-Path $t)){" +
      "robocopy $s $t /E /NFL /NDL /NJH /NJS /NP /MT:16 | Out-Null}}"
    );
  }
  const cp = platform().os === "macos" ? "cp -Rc" : "cp -R --reflink=auto";
  return (
    `wt=${shq(wtPath)}; for d in node_modules vendor bower_components; do ` +
    `if [ -e "$d" ] && [ ! -e "$wt/$d" ]; then ${cp} "$d" "$wt/$d" 2>/dev/null || cp -R "$d" "$wt/$d"; fi; done; true`
  );
}

/** Remove a worktree from git AND sweep its folder. `worktree remove`
 *  deregisters BEFORE deleting, so a lingering handle (a just-closed pty, an
 *  editor, an antivirus scan of node_modules) can leave the folder behind while
 *  git already considers it gone — which then blocks every future `worktree
 *  add` on the same branch. Run in the repo root. */
export function removeWorktreeScript(wtPath: string): string {
  return pick(
    `git worktree remove "${wtPath}" --force 2>&1 | Out-Null;` +
      `if(Test-Path "${wtPath}"){Remove-Item -LiteralPath "${wtPath}" -Recurse -Force -ErrorAction SilentlyContinue};` +
      "git worktree prune 2>&1",
    `git worktree remove ${shq(wtPath)} --force >/dev/null 2>&1; ` +
      `[ -e ${shq(wtPath)} ] && rm -rf ${shq(wtPath)}; ` +
      "git worktree prune 2>&1; true",
  );
}

/** Folder names that hold build output: framework caches (`.next`, and the
 *  `.next-e2e` style copies a second build writes), bundler output, Rust's
 *  `target`, test reports. Matched on the last path segment. */
const BUILD_DIRS =
  "\\.next(-[^/]*)?|\\.nuxt|\\.output|\\.svelte-kit|\\.turbo|\\.parcel-cache|\\.vite|\\.angular|\\.expo|" +
  "dist|build|out|target|coverage|\\.nyc_output|storybook-static|playwright-report|test-results";

/** Delete a kept worktree's build folders, anywhere in it, and print each one
 *  deleted. Only folders git ignores and doesn't track: `ls-files --ignored
 *  --directory` lists those, so a committed `dist/` or `build/` stays, and it
 *  doesn't descend into an ignored folder, so nothing inside `node_modules`
 *  counts. Run in the worktree. Best-effort. */
export function removeBuildDirsScript(): string {
  const list = "git ls-files --others --ignored --exclude-standard --directory";
  return pick(
    `${list} 2>$null | Where-Object { $_ -match '(^|/)(${BUILD_DIRS})/$' } | ForEach-Object { ` +
      "$d=$_.TrimEnd('/'); Remove-Item -LiteralPath $d -Recurse -Force -ErrorAction SilentlyContinue; Write-Output $d }",
    `${list} 2>/dev/null | grep -E '(^|/)(${BUILD_DIRS})/$' | ` +
      'while IFS= read -r d; do rm -rf -- "${d%/}"; printf \'%s\\n\' "${d%/}"; done; true',
  );
}

// ───────────────────────────── GitHub (gh) ─────────────────────────────

/** The state (OPEN/MERGED/CLOSED) of the current branch's PR, or nothing. */
/** One capture per repository for the auto-clean poll: every worktree's branch,
 *  then a marker, then every PR's branch + state. `parseMergedWorktrees`
 *  (projects/worktreePrs.ts) reads the two halves. */
export function worktreePrPollScript(split: string): string {
  const prs = "gh pr list --state all --limit 100 --json headRefName,state";
  return pick(
    `git worktree list --porcelain; Write-Output '${split}'; ${prs} -q '.[] | .headRefName + " " + .state' 2>$null`,
    `git worktree list --porcelain; printf '%s\\n' ${shq(split)}; ${prs} -q '.[] | .headRefName + " " + .state' 2>/dev/null; true`,
  );
}

/** The current branch's PR as JSON (number, state, reviewDecision, reviews, comments). */
export function prViewJsonScript(): string {
  const fields = "number,state,reviewDecision,reviews,comments";
  return pick(`gh pr view --json ${fields} 2>$null`, `gh pr view --json ${fields} 2>/dev/null`);
}

/** A PR's review comments, for the agent to resolve. */
export function prCommentsScript(number: number): string {
  return `gh pr view ${number} --comments 2>&1`;
}

/** `gh pr create --fill`. */
export function prCreateScript(): string {
  return "gh pr create --fill 2>&1";
}

/** Push a branch (optionally setting upstream). Branch names are already
 *  sanitised by the caller; quoted anyway on POSIX. */
export function pushBranchScript(branch: string, setUpstream: boolean): string {
  const flag = setUpstream ? "-u " : "";
  return pick(`git push ${flag}origin ${branch} 2>&1`, `git push ${flag}origin ${shq(branch)} 2>&1`);
}

// ───────────────────────────── manual testing ─────────────────────────────
// One git or gh call each, run in the `<base>-testing` worktree, so the caller
// reads one exit code per step. Refs and branch names are sanitised by the
// caller; PowerShell gets `exit $LASTEXITCODE` so a failed native command fails
// the script too.

function native(cmd: string): string {
  return pick(`${cmd}; exit $LASTEXITCODE`, cmd);
}

/** Tracked files with changes (untracked ones don't stop a merge). */
export function trackedChangesScript(): string {
  return native("git status --porcelain --untracked-files=no");
}

/** Exit 0 when `ref` names a commit. */
export function refExistsScript(ref: string): string {
  return native(`git rev-parse --verify --quiet "${ref}^{commit}"`);
}

/** Fetch a PR's head the way GitHub publishes it, for a PR from a fork, whose
 *  branch isn't on origin. */
export function fetchPrHeadScript(number: number): string {
  return native(`git fetch --quiet origin "pull/${number}/head"`);
}

/** Exit 0 when `ref` is already part of HEAD. */
export function isMergedScript(ref: string): string {
  return native(`git merge-base --is-ancestor "${ref}" HEAD`);
}

/** Merge `ref` into the current branch with a merge commit. */
export function mergeRefScript(ref: string, message: string): string {
  return native(`git merge --no-ff --no-edit -m "${message.replace(/["`$\\]/g, "")}" "${ref}"`);
}

export function mergeAbortScript(): string {
  return native("git merge --abort");
}

/** Open PRs into `base`, as JSON. */
export function readyPrsScript(base: string): string {
  return native(
    `gh pr list --base "${base}" --state open --limit 100 --json "number,title,url,headRefName,headRefOid,isDraft,body"`,
  );
}

/** Merge a PR on GitHub with a merge commit, only while its head is still
 *  `sha`, the commit that was tested. */
export function prMergeTestedScript(number: number, sha: string): string {
  return native(`gh pr merge ${number} --merge --match-head-commit ${sha}`);
}

// ───────────────────────────── agent ─────────────────────────────

/** "Open in terminal": typed into the tab's own terminal, not run through
 *  `run_capture`. Resumes a Claude session with the tab's profile, the same
 *  CLAUDE_CONFIG_DIR rule the stream process gets (agent.rs): the profile's
 *  folder, or none at all. `env` skips any `claude` alias the user's shell has,
 *  as the stream process does; PowerShell puts the variable back afterwards. */
export function terminalResumeScript(sessionId: string, configDir: string | null): string {
  if (isWindows()) {
    const dir = configDir ? `'${configDir.replace(/'/g, "''")}'` : "$null";
    const id = `'${sessionId.replace(/'/g, "''")}'`;
    return `$o=$env:CLAUDE_CONFIG_DIR; try { $env:CLAUDE_CONFIG_DIR=${dir}; claude --resume ${id} } finally { $env:CLAUDE_CONFIG_DIR=$o }`;
  }
  const env = configDir ? `CLAUDE_CONFIG_DIR=${shq(configDir)}` : "-u CLAUDE_CONFIG_DIR";
  return `env ${env} claude --resume ${shq(sessionId)}`;
}

// ───────────────────────────── stacks ─────────────────────────────

/** One-liner that reports which marker files exist in the cwd and, when there's
 *  a package.json, which npm scripts it defines, as compact JSON:
 *  `{"markers":[...],"scripts":[...]}`. Generated from the stack table so a new
 *  stack needs no shell code. */
export function stackProbeScript(markers: string[]): string {
  if (isWindows()) {
    const list = markers.map((m) => `'${m.replace(/'/g, "''")}'`).join(",");
    return (
      `$m=@(); foreach($f in @(${list})){ if(Test-Path -LiteralPath $f){ $m+=$f } }; ` +
      `$s=@(); if(Test-Path -LiteralPath 'package.json'){ try{ ` +
      `$s=@((Get-Content package.json -Raw | ConvertFrom-Json).scripts.PSObject.Properties.Name) }catch{} }; ` +
      `@{markers=@($m);scripts=@($s)} | ConvertTo-Json -Compress`
    );
  }
  // Marker names are plain file names; JSON-quote them directly. npm scripts are
  // read with node (the only JSON parser guaranteed wherever npm matters).
  const list = markers.map(shq).join(" ");
  return (
    `m=""; for f in ${list}; do [ -e "$f" ] && m="$m\\"$f\\","; done; ` +
    `s=""; if [ -f package.json ] && command -v node >/dev/null 2>&1; then ` +
    `s=$(node -e 'const p=require(process.cwd()+"/package.json");process.stdout.write(Object.keys(p.scripts||{}).map(k=>JSON.stringify(k)).join(","))' 2>/dev/null); fi; ` +
    `printf '{"markers":[%s],"scripts":[%s]}' "\${m%,}" "$s"`
  );
}
