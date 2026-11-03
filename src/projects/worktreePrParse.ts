// The pure half of worktreePrs.ts (no imports), so node tests can load it.

/** Marker separating the two command outputs in a single capture. */
export const SPLIT = "---octo---";

/** Compare paths the way two tools that disagree about slashes and case require. */
export function normPath(p: string): string {
  return p.trim().split("\\").join("/").replace(/\/+$/, "").toLowerCase();
}

/** A worktree auto-clean may remove, and whether its branch's work is known to
 *  be in the base branch (`merged`): the newest PR on the branch is MERGED and
 *  none is OPEN. A branch name reused for a later PR that was closed unmerged,
 *  or one with a PR still open, is not merged, so its commits must be on a
 *  remote before the folder goes (see worktreeRemoval.ts). */
export interface FinishedWorktree {
  path: string;
  merged: boolean;
}

/**
 * Worktrees whose branch has a PR that is finished (merged or closed), each
 * with `merged` as above.
 *
 * Anything unparseable yields an empty list rather than a guess: this drives
 * REMOVING a worktree, so being wrong deletes someone's working directory.
 */
export function parseFinishedWorktrees(output: string): FinishedWorktree[] {
  const [treesPart, prsPart] = output.split(SPLIT);
  if (prsPart == null) return []; // gh half missing → we know nothing

  // `git worktree list --porcelain` emits blocks: "worktree <path>", then
  // "branch refs/heads/<name>" (absent when the worktree is detached).
  const branchOf = new Map<string, string>();
  let path: string | null = null;
  for (const raw of treesPart.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("worktree ")) {
      path = line.slice("worktree ".length);
    } else if (line.startsWith("branch ") && path) {
      branchOf.set(line.slice("branch ".length).replace(/^refs\/heads\//, ""), normPath(path));
      path = null;
    } else if (line === "detached") {
      path = null; // no branch, so no PR to match
    }
  }

  // Every PR line is "<branch> <STATE> <number>" (a branch name has no spaces).
  // The newest PR is the highest number; without numbers, the first listed
  // (gh lists newest first).
  const prs = new Map<string, { states: Set<string>; newest: string; at: number }>();
  let seen = 0;
  for (const raw of prsPart.split(/\r?\n/)) {
    const [branch, rawState, num] = raw.trim().split(/\s+/);
    if (!branch || !rawState) continue;
    const state = rawState.toUpperCase();
    seen += 1;
    const at = num && /^\d+$/.test(num) ? Number(num) : -seen;
    const pr = prs.get(branch);
    if (!pr) prs.set(branch, { states: new Set([state]), newest: state, at });
    else {
      pr.states.add(state);
      if (at > pr.at) Object.assign(pr, { newest: state, at });
    }
  }

  const out: FinishedWorktree[] = [];
  for (const [branch, pr] of prs) {
    const p = branchOf.get(branch);
    if (!p || !(pr.states.has("MERGED") || pr.states.has("CLOSED"))) continue;
    out.push({ path: p, merged: pr.newest === "MERGED" && !pr.states.has("OPEN") });
  }
  return out;
}
