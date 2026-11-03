// Deleting a worktree folder only when nothing in it would be lost. Pure on
// purpose (no imports), so node tests can load it and run the sh script against
// a real repo; `removeWorktreeScript` (shellScripts.ts) picks the dialect.
//
// Safe means both, read inside the worktree:
//   - `git status --porcelain` prints nothing: no change, staged or not, and no
//     untracked file (ignored files don't count, they are build output);
//   - `git rev-list --count HEAD --not --remotes` is 0: every commit is on some
//     remote branch. A repo with no remote never passes this, so it never deletes.
// A merged PR skips the second test: a squash merge leaves the branch's own
// commits off every remote, and the work is in the base branch anyway.
//
// The script prints one line the app reads with `parseWorktreeRemoval`:
//   OCTO_RM removed                    the folder is gone (or already was)
//   OCTO_RM kept dirty=<n> ahead=<m>   not safe, nothing touched
//   OCTO_RM kept unreadable            git couldn't read it, nothing touched
//   OCTO_RM kept stuck                 safe, but the folder couldn't be deleted

export interface RemoveOptions {
  /** The branch's PR is merged: don't require its commits on a remote. */
  merged?: boolean;
}

export type WorktreeRemoval =
  | { removed: true }
  | { removed: false; dirty: number; ahead: number; problem?: "unreadable" | "stuck" };

function shq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function psq(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

/** POSIX sh. Run in the repo root. */
export function removeWorktreeSh(wtPath: string, { merged = false }: RemoveOptions = {}): string {
  const ahead = merged ? "a=0" : `a=$(git -C "$wt" rev-list --count HEAD --not --remotes 2>/dev/null)`;
  return [
    `wt=${shq(wtPath)}`,
    `if [ ! -e "$wt" ]; then`,
    `  git worktree prune >/dev/null 2>&1; echo 'OCTO_RM removed'`,
    // No `.git` link: git would answer for whatever repo sits above the folder.
    `elif [ ! -e "$wt/.git" ] || ! s=$(git -C "$wt" status --porcelain --untracked-files=all 2>/dev/null) || ! ${ahead} || [ -z "$a" ]; then`,
    `  echo 'OCTO_RM kept unreadable'`,
    `else`,
    `  d=$(printf '%s' "$s" | grep -c .)`,
    `  if [ "$d" -gt 0 ] || [ "$a" -gt 0 ]; then`,
    `    echo "OCTO_RM kept dirty=$d ahead=$a"`,
    `  else`,
    // `worktree remove` deregisters before deleting, so a lingering handle can
    // leave the folder behind; the rm and the prune sweep that up.
    `    git worktree remove "$wt" --force >/dev/null 2>&1`,
    `    [ -e "$wt" ] && rm -rf "$wt"`,
    `    git worktree prune >/dev/null 2>&1`,
    `    if [ -e "$wt" ]; then echo 'OCTO_RM kept stuck'; else echo 'OCTO_RM removed'; fi`,
    `  fi`,
    `fi`,
  ].join("\n");
}

/** PowerShell, the same steps. Run in the repo root. */
export function removeWorktreePs(wtPath: string, { merged = false }: RemoveOptions = {}): string {
  const ahead = merged
    ? "$a='0';"
    : "$a=(git -C $wt rev-list --count HEAD --not --remotes 2>$null | Out-String).Trim();if($LASTEXITCODE -ne 0){$ok=$false};";
  return (
    `$wt=${psq(wtPath)};` +
    "if(-not (Test-Path -LiteralPath $wt)){git worktree prune 2>&1 | Out-Null;'OCTO_RM removed';return};" +
    "$ok=Test-Path -LiteralPath (Join-Path $wt '.git');" +
    "if($ok){$s=@(git -C $wt status --porcelain --untracked-files=all 2>$null);if($LASTEXITCODE -ne 0){$ok=$false}};" +
    `if($ok){${ahead}if($a -notmatch '^\\d+$'){$ok=$false}};` +
    "if(-not $ok){'OCTO_RM kept unreadable';return};" +
    "$d=@($s | Where-Object { $_ }).Count;" +
    "if($d -gt 0 -or [int]$a -gt 0){\"OCTO_RM kept dirty=$d ahead=$a\";return};" +
    "git worktree remove $wt --force 2>&1 | Out-Null;" +
    "if(Test-Path -LiteralPath $wt){Remove-Item -LiteralPath $wt -Recurse -Force -ErrorAction SilentlyContinue};" +
    "git worktree prune 2>&1 | Out-Null;" +
    "if(Test-Path -LiteralPath $wt){'OCTO_RM kept stuck'}else{'OCTO_RM removed'}"
  );
}

/** What the script said. Output with no OCTO_RM line (the script never ran)
 *  reads as unreadable: nothing is known to be deleted. */
export function parseWorktreeRemoval(out: string): WorktreeRemoval {
  const line = out
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith("OCTO_RM "))
    .pop();
  if (line === "OCTO_RM removed") return { removed: true };
  const m = /^OCTO_RM kept dirty=(\d+) ahead=(\d+)$/.exec(line ?? "");
  if (m) return { removed: false, dirty: Number(m[1]), ahead: Number(m[2]) };
  return { removed: false, dirty: 0, ahead: 0, problem: line === "OCTO_RM kept stuck" ? "stuck" : "unreadable" };
}

function count(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** Why a worktree stayed, for a "# ..." note: "kept feat-x on disk, 2
 *  uncommitted files and 1 commit not on origin". */
export function keptReason(name: string, r: Exclude<WorktreeRemoval, { removed: true }>): string {
  if (r.problem === "stuck") return `kept ${name} on disk, its folder couldn't be deleted (something may still have it open)`;
  if (r.problem === "unreadable") return `kept ${name} on disk, git couldn't check it`;
  const why = [
    r.dirty ? count(r.dirty, "uncommitted file", "uncommitted files") : "",
    r.ahead ? count(r.ahead, "commit not on origin", "commits not on origin") : "",
  ].filter(Boolean);
  return `kept ${name} on disk, ${why.join(" and ")}`;
}
