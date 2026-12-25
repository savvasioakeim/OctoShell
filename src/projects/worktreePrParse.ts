// Which worktrees have a finished pull request, from ONE command per repository
// (see worktreePrs.ts). Pure, so the unit tests can load it.

/** Marker separating the two command outputs in a single capture. */
export const SPLIT = "---octo---";

/** Compare paths the way two tools that disagree about slashes and case require. */
export function normPath(p: string): string {
  return p.trim().split("\\").join("/").replace(/\/+$/, "").toLowerCase();
}

/**
 * Worktrees whose branch's latest PR is finished (merged or closed), each with that
 * PR's last commit.
 *
 * Anything unparseable is left out rather than guessed: this drives REMOVING a
 * worktree, so being wrong deletes someone's working directory.
 */
export function parseFinishedWorktrees(output: string): Map<string, string> {
  const done = new Map<string, string>();
  const [treesPart, prsPart] = output.split(SPLIT);
  if (prsPart == null) return done; // gh half missing → we know nothing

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

  // Newest first. An older one that is finished says nothing about a branch that
  // is in use again.
  const seen = new Set<string>();
  for (const raw of prsPart.split(/\r?\n/)) {
    const m = /^(\S+) ([A-Z]+) ([0-9a-f]{40,64})$/.exec(raw.trim());
    if (!m || seen.has(m[1])) continue;
    seen.add(m[1]);
    const p = branchOf.get(m[1]);
    if (p && (m[2] === "MERGED" || m[2] === "CLOSED")) done.set(p, m[3]);
  }
  return done;
}
