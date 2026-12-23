// Deleting a worktree folder only when nothing in it would be lost. Pure on
// purpose (no imports), so node tests can load it and run the sh script against
// a real repo; `removeWorktreeScript` (shellScripts.ts) picks the dialect.
//
// Safe means all three, read inside the worktree:
//   - `git status --porcelain` prints nothing: no change, staged or not, and no
//     untracked file (ignored files don't count, they are build output);
//   - `git rev-list --count HEAD --not --remotes` is 0: every commit is on some
//     remote branch. A repo with no remote never passes this, so it never deletes;
//   - `git submodule status` lists nothing: a linked worktree keeps its
//     submodules' git data under the repo's .git/worktrees/<n>/modules, which
//     `worktree remove --force` deletes with it.
// Only a linked worktree (its `.git` is a FILE) is ever deleted, never a main
// checkout.
// A merged PR skips the second test: a squash merge leaves the branch's own
// commits off every remote, and the work is in the base branch anyway.
//
// The script prints one line the app reads with `parseWorktreeRemoval`:
//   OCTO_RM removed                    the folder is gone (or already was)
//   OCTO_RM kept dirty=<n> ahead=<m>   not safe, nothing touched
//   OCTO_RM kept submodules            it has submodules, nothing touched
//   OCTO_RM kept unreadable            git couldn't read it (or it isn't a
//                                      linked worktree), nothing touched
//   OCTO_RM kept stuck                 safe, but the folder couldn't be deleted
//   OCTO_RM safe                       `check` only: safe, nothing touched yet

export interface RemoveOptions {
  /** The branch's PR is merged: don't require its commits on a remote. */
  merged?: boolean;
  /** Only check: print `OCTO_RM safe` instead of deleting. A missing folder is
   *  still pruned (that deletes nothing). */
  check?: boolean;
}

/** Why a worktree stayed. */
export type Kept = { removed: false; dirty: number; ahead: number; problem?: "unreadable" | "stuck" | "submodules" };

export type WorktreeRemoval = { removed: true } | { removed: false; safe: true } | Kept;

function shq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function psq(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

/** POSIX sh. Run in the repo root. */
export function removeWorktreeSh(wtPath: string, { merged = false, check = false }: RemoveOptions = {}): string {
  const ahead = merged ? "a=0" : `a=$(git -C "$wt" rev-list --count HEAD --not --remotes 2>/dev/null)`;
  return [
    `wt=${shq(wtPath)}`,
    `if [ ! -e "$wt" ]; then`,
    `  git worktree prune >/dev/null 2>&1; echo 'OCTO_RM removed'`,
    // A linked worktree's `.git` is a file. A directory is a main checkout, and
    // none at all means git would answer for whatever repo sits above it.
    `elif [ ! -f "$wt/.git" ] || ! s=$(git -C "$wt" status --porcelain --untracked-files=all 2>/dev/null) || ` +
      `! m=$(git -C "$wt" submodule status 2>/dev/null) || ! ${ahead} || [ -z "$a" ]; then`,
    `  echo 'OCTO_RM kept unreadable'`,
    `else`,
    `  d=$(printf '%s' "$s" | grep -c .)`,
    `  if [ -n "$m" ]; then`,
    `    echo 'OCTO_RM kept submodules'`,
    `  elif [ "$d" -gt 0 ] || [ "$a" -gt 0 ]; then`,
    `    echo "OCTO_RM kept dirty=$d ahead=$a"`,
    `  else`,
    ...(check ? [`    echo 'OCTO_RM safe'`] : []),
    // `worktree remove` deregisters before deleting, so a lingering handle can
    // leave the folder behind; the rm and the prune sweep that up.
    ...(check
      ? []
      : [
          `    git worktree remove "$wt" --force >/dev/null 2>&1`,
          `    [ -e "$wt" ] && rm -rf "$wt"`,
          `    git worktree prune >/dev/null 2>&1`,
          `    if [ -e "$wt" ]; then echo 'OCTO_RM kept stuck'; else echo 'OCTO_RM removed'; fi`,
        ]),
    `  fi`,
    `fi`,
  ].join("\n");
}

/** PowerShell, the same steps. Run in the repo root. */
export function removeWorktreePs(wtPath: string, { merged = false, check = false }: RemoveOptions = {}): string {
  const ahead = merged
    ? "$a='0';"
    : "$a=(git -C $wt rev-list --count HEAD --not --remotes 2>$null | Out-String).Trim();if($LASTEXITCODE -ne 0){$ok=$false};";
  return (
    `$wt=${psq(wtPath)};` +
    "if(-not (Test-Path -LiteralPath $wt)){git worktree prune 2>&1 | Out-Null;'OCTO_RM removed';return};" +
    "$ok=Test-Path -LiteralPath (Join-Path $wt '.git') -PathType Leaf;" +
    "if($ok){$s=@(git -C $wt status --porcelain --untracked-files=all 2>$null);if($LASTEXITCODE -ne 0){$ok=$false}};" +
    "if($ok){$m=@(git -C $wt submodule status 2>$null);if($LASTEXITCODE -ne 0){$ok=$false}};" +
    `if($ok){${ahead}if($a -notmatch '^\\d+$'){$ok=$false}};` +
    "if(-not $ok){'OCTO_RM kept unreadable';return};" +
    "if(@($m | Where-Object { $_ }).Count -gt 0){'OCTO_RM kept submodules';return};" +
    "$d=@($s | Where-Object { $_ }).Count;" +
    "if($d -gt 0 -or [int]$a -gt 0){\"OCTO_RM kept dirty=$d ahead=$a\";return};" +
    (check
      ? "'OCTO_RM safe'"
      : "git worktree remove $wt --force 2>&1 | Out-Null;" +
        "if(Test-Path -LiteralPath $wt){Remove-Item -LiteralPath $wt -Recurse -Force -ErrorAction SilentlyContinue};" +
        "git worktree prune 2>&1 | Out-Null;" +
        "if(Test-Path -LiteralPath $wt){'OCTO_RM kept stuck'}else{'OCTO_RM removed'}")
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
  if (line === "OCTO_RM safe") return { removed: false, safe: true };
  const m = /^OCTO_RM kept dirty=(\d+) ahead=(\d+)$/.exec(line ?? "");
  if (m) return { removed: false, dirty: Number(m[1]), ahead: Number(m[2]) };
  const problem = line === "OCTO_RM kept stuck" ? "stuck" : line === "OCTO_RM kept submodules" ? "submodules" : "unreadable";
  return { removed: false, dirty: 0, ahead: 0, problem };
}

function count(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** Why a worktree stayed, for a "# ..." note: "kept feat-x on disk, 2
 *  uncommitted files and 1 commit not on origin". */
export function keptReason(name: string, r: Kept): string {
  if (r.problem === "submodules") return `kept ${name} on disk, it has submodules`;
  if (r.problem === "stuck") return `kept ${name} on disk, its folder couldn't be deleted (something may still have it open)`;
  if (r.problem === "unreadable") return `kept ${name} on disk, git couldn't check it`;
  const why = [
    r.dirty ? count(r.dirty, "uncommitted file", "uncommitted files") : "",
    r.ahead ? count(r.ahead, "commit not on origin", "commits not on origin") : "",
  ].filter(Boolean);
  return `kept ${name} on disk, ${why.join(" and ")}`;
}

/** The order a safe delete runs in, with the app's side effects passed in so
 *  node tests can drive it:
 *  1. `run(true)` checks. A folder already gone was pruned: `stop(true)` stops
 *     whatever still serves from where it was.
 *  2. Not safe: `stop(false)` (what a kept worktree gets), and it stays.
 *  3. Safe: unless `held()` says another tab now has the folder, `stop(true)`
 *     stops everything serving from it, `held()` is asked again (the stop
 *     takes a moment), and only then `run(false)` deletes (checking again).
 *  Held answers `{ removed: false, held: true }`: kept, with nothing to add to
 *  what the held case already says. */
export async function sweepSteps(deps: {
  run: (check: boolean) => Promise<WorktreeRemoval>;
  stop: (removing: boolean) => Promise<unknown>;
  held: () => boolean;
}): Promise<WorktreeRemoval | { removed: false; held: true }> {
  const stop = (removing: boolean) => deps.stop(removing).catch(() => {});
  const r = await deps.run(true);
  if (r.removed) {
    await stop(true);
    return r;
  }
  if (!("safe" in r)) {
    await stop(false);
    return r;
  }
  if (deps.held()) return { removed: false, held: true };
  await stop(true);
  if (deps.held()) return { removed: false, held: true };
  return deps.run(false);
}
