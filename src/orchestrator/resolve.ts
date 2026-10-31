/** An open tab as the resolvers see it. The caller builds it from
 *  `controller.getCwd()` and the render's `snaps.get(id)?.agentBusy`. */
export interface ResolvableTab {
  id: string;
  name: string;
  cwd: string;
  busy: boolean;
}

/** Canonical form for matching a branch against a worktree tab name: lowercased,
 *  trimmed, and slashes folded to dashes — the same transform App.createWorktree
 *  applies to name a worktree tab. Without this, "fix/x" never matches "fix-x". */
export function norm(s: string): string {
  return s.toLowerCase().trim().replace(/\//g, "-");
}

/** Is this cwd an OctoShell worktree checkout (vs. the repo's base/dev checkout)?
 *  Used to warn LOUDLY when QA resolves to a base checkout instead of the feature
 *  worktree — the silent version of that fallback made QA test stale code. */
export function isWorktreeCwd(cwd: string): boolean {
  return /\.octoshell[\\/]worktrees[\\/]/i.test(cwd);
}

/** Is this tab the worktree of `project` on `branch`? Worktree tabs are named
 *  after the sanitized branch, and never the base checkout. */
export function isWorktreeOf(t: ResolvableTab, project: string, branch: string): boolean {
  const proj = project.toLowerCase().trim();
  const b = norm(branch);
  if (!proj || !b) return false;
  const cwd = t.cwd.toLowerCase();
  const n = norm(t.name);
  return (n === b || n.includes(b)) && isWorktreeCwd(cwd) && cwd.includes(proj);
}

/** Resolve a project the model named. Exact (case-insensitive) name first, then
 *  a substring match; among ties, prefer the one in the state the action needs
 *  (a running agent to cancel, an idle one to dispatch to). */
export function resolveProject<T extends ResolvableTab>(tabs: T[], name: string, want: "idle" | "running"): T | undefined {
  const lc = name.toLowerCase().trim();
  const exact = tabs.filter((p) => p.name.toLowerCase().trim() === lc);
  const pool = exact.length ? exact : tabs.filter((p) => p.name.toLowerCase().includes(lc));
  if (!pool.length) return undefined;
  const byState = pool.find((p) => (want === "running" ? p.busy : !p.busy));
  return byState ?? pool[0];
}

/** Find an ALREADY-OPEN worktree tab for this repo + branch. Strict: it must be a
 *  worktree checkout of THIS repo sitting on THIS branch — never the base tab, so
 *  a branch dispatch can't silently land on dev. Worktree tabs are named after the
 *  sanitized branch (slashes → dashes), hence norm(). */
export function findWorktreeTab<T extends ResolvableTab>(tabs: T[], project: string, branch: string): T | undefined {
  return tabs.find((p) => isWorktreeOf(p, project, branch));
}

/** EVERY open tab an action could mean, in the same match order as the single
 *  resolvers above. A cancel has to reach all of them: when several tabs sat on
 *  one worktree, `.find()` stopped exactly one agent of many and the card still
 *  reported success, so "stop the duplicates" looked like it did nothing. */
export function findAllTabs<T extends ResolvableTab>(tabs: T[], project: string, branch?: string | null): T[] {
  const proj = project.toLowerCase().trim();
  const b = branch ? norm(branch) : "";
  if (b) {
    return tabs.filter((p) => {
      const cwd = p.cwd.toLowerCase();
      const n = norm(p.name);
      return (n === b || n.includes(b)) && isWorktreeCwd(cwd) && cwd.includes(proj);
    });
  }
  const exact = tabs.filter((p) => p.name.toLowerCase().trim() === proj);
  return exact.length ? exact : tabs.filter((p) => p.name.toLowerCase().includes(proj));
}

/** Resolve the open worktree/project a QA item refers to (by branch, then
 *  project name). Worktree tabs are named after the sanitized branch. */
export function resolveByBranch<T extends ResolvableTab>(tabs: T[], item: { project?: string; branch?: string }): T | undefined {
  // Worktree tabs are named after the SANITIZED branch (slashes → dashes, see
  // App.createWorktree), so compare on that canonical form — "fix/x" must match
  // its "fix-x" tab. But the branch alone isn't unique across repos: a branch
  // worktree may exist in a DIFFERENT repo (e.g. a backend-only fix has a BE
  // worktree but no FE one). So scope the branch match to THIS item's project
  // repo (via cwd), and only then fall back to the project's base checkout.
  const proj = item.project?.toLowerCase().trim();
  const branch = item.branch ? norm(item.branch) : "";
  // 1. A worktree of THIS project, on the branch.
  if (branch && proj) {
    const wt = tabs.find((p) => {
      const n = norm(p.name);
      return (n === branch || n.includes(branch)) && p.cwd.toLowerCase().includes(proj);
    });
    if (wt) return wt;
  }
  // 2. The project's base checkout (its own tab).
  if (proj) {
    const base =
      tabs.find((p) => p.name.toLowerCase().trim() === proj) ??
      tabs.find((p) => p.name.toLowerCase().includes(proj));
    if (base) return base;
  }
  // 3. Last resort: any tab on the branch (branch given but project absent).
  if (branch) {
    return tabs.find((p) => norm(p.name) === branch) ?? tabs.find((p) => norm(p.name).includes(branch));
  }
  return undefined;
}

/** Resolve which open project a feature's BACKEND should run from: prefer a
 *  worktree on the SAME branch that belongs to the backend repo (matched via its
 *  working dir), else fall back to the backend repo's base project. */
export function resolveBackend<T extends ResolvableTab>(
  tabs: T[],
  item: { branch?: string; backend?: { project?: string; branch?: string } },
): T | undefined {
  const be = item.backend?.project?.toLowerCase().trim();
  if (!be) return undefined;
  // Match on the SANITIZED branch (slashes → dashes) so the backend worktree is
  // actually found; the raw "fix/x" never equalled its "fix-x" tab name, which
  // silently ran the backend from its base (dev) branch instead. Prefer the
  // backend's OWN branch when the ticket spans repos with different branch names
  // (e.g. BE feat/rental-booking-… vs FE feat/rental-notes-…).
  const branch = norm(item.backend?.branch || item.branch || "");
  if (branch) {
    const wt = tabs.find((p) => {
      const n = norm(p.name);
      const cwd = p.cwd.toLowerCase();
      return (n === branch || n.includes(branch)) && cwd.includes(be);
    });
    if (wt) return wt;
  }
  return (
    tabs.find((p) => p.name.toLowerCase().trim() === be) ??
    tabs.find((p) => p.name.toLowerCase().includes(be))
  );
}
