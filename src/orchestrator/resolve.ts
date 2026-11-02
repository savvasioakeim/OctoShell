/** An open tab as the resolvers see it. The caller builds it from
 *  `controller.getCwd()` and the render's `snaps.get(id)?.agentBusy`.
 *  `repoRoot`: the checkout a worktree tab hangs off, when the app knows it. */
export interface ResolvableTab {
  id: string;
  name: string;
  cwd: string;
  busy: boolean;
  repoRoot?: string;
}

/** Where a chat's worktrees can be (H19): Settings' root template, the
 *  checkouts it hangs off (the chat's repo tabs, and the repo of each worktree
 *  tab), and the folders of the tabs the app knows are worktrees. */
export interface WorktreeCtx {
  template: string;
  repoRoots: string[];
  known: string[];
}

/** Canonical form for matching a branch against a worktree tab name: lowercased,
 *  trimmed, and slashes folded to dashes — the same transform App.createWorktree
 *  applies to name a worktree tab. Without this, "fix/x" never matches "fix-x". */
export function norm(s: string): string {
  return s.toLowerCase().trim().replace(/\//g, "-");
}

/** A path for comparing: forward slashes, no trailing slash, lowercased. */
const pathKey = (p: string): string => p.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();

/** Where worktrees go when Settings leaves the root empty (shellScripts.ts). */
const DEFAULT_ROOT = ".octoshell/worktrees";

/** Settings' worktree root for one repo, as createWorktreeScript resolves it:
 *  empty means ".octoshell/worktrees", `{repo}` is the repo folder's name, and
 *  a relative root hangs off the repo root with any "." and ".." collapsed.
 *  Forward slashes, whatever the input. */
export function expandWorktreeRoot(template: string, repoRoot: string): string {
  const root = repoRoot.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  const repo = root.slice(root.lastIndexOf("/") + 1);
  const t = (template.trim() || DEFAULT_ROOT).replace(/\{repo\}/g, repo).replace(/\\/g, "/");
  const absolute = t.startsWith("/") || /^[A-Za-z]:/.test(t);
  const full = absolute ? t : `${root}/${t}`;
  const parts: string[] = [];
  for (const seg of full.split("/")) {
    if (seg === ".") continue;
    if (seg === "..") {
      if (parts.length > 1) parts.pop();
    } else if (seg !== "" || !parts.length) parts.push(seg);
  }
  const out = parts.join("/").replace(/\/+$/, "") || "/";
  // A UNC root (\\server\share) keeps its leading pair of slashes.
  return full.startsWith("//") ? `/${out}` : out;
}

/** The ctx for a chat's tabs: each worktree tab's repo is a root and its
 *  folder is known. A plain tab's folder is a root too, unless it sits under
 *  another root's worktree folder (a worktree opened as a folder). A root like
 *  ".." holds the repo's own neighbours, so it never makes one a worktree. */
export function worktreeCtxOf(template: string, tabs: { cwd: string; worktree?: { repoRoot: string } }[]): WorktreeCtx {
  const roots: string[] = [];
  const known: string[] = [];
  for (const t of tabs) {
    const root = t.worktree ? t.worktree.repoRoot : t.cwd;
    if (root && !roots.includes(root)) roots.push(root);
    if (t.worktree && t.cwd) known.push(t.cwd);
  }
  const under = roots.flatMap((r) => {
    const e = pathKey(expandWorktreeRoot(template, r));
    const k = pathKey(r);
    // Degenerate: the root holds the repo's parent folder, so its neighbours.
    return `${k.slice(0, k.lastIndexOf("/"))}/`.startsWith(`${e}/`) ? [] : [{ k, e }];
  });
  const plain = new Set(tabs.filter((t) => !t.worktree).map((t) => t.cwd));
  const repoRoots = roots.filter((r) => {
    if (!plain.has(r)) return true;
    const c = pathKey(r);
    return !under.some(({ k, e }) => k !== c && c.startsWith(`${e}/`));
  });
  return { template, repoRoots, known };
}

/** Is this cwd an OctoShell worktree checkout (vs. the repo's base/dev checkout)?
 *  Used to warn LOUDLY when QA resolves to a base checkout instead of the feature
 *  worktree — the silent version of that fallback made QA test stale code.
 *  Always: under the old default `.octoshell/worktrees/`. With `ctx`: also a
 *  folder the app knows is a worktree, or one under the root Settings sets for
 *  any of the repos, but never a repo's own checkout. */
export function isWorktreeCwd(cwd: string, ctx?: WorktreeCtx): boolean {
  if (/\.octoshell[\\/]worktrees[\\/]/i.test(cwd)) return true;
  if (!ctx) return false;
  const c = pathKey(cwd);
  if (!c) return false;
  if (ctx.known.some((k) => pathKey(k) === c)) return true;
  if (ctx.repoRoots.some((r) => pathKey(r) === c)) return false;
  return ctx.repoRoots.some((r) => {
    const root = pathKey(expandWorktreeRoot(ctx.template, r));
    return c.startsWith(`${root}/`);
  });
}

/** Does this tab belong to repo `proj`? Its folder names it, or its repo does
 *  (a root like "/wt" leaves the repo out of a worktree's path). */
const inRepo = (t: ResolvableTab, proj: string): boolean =>
  t.cwd.toLowerCase().includes(proj) || !!t.repoRoot?.toLowerCase().includes(proj);

/** Is this tab the worktree of `project` on `branch`? Worktree tabs are named
 *  after the sanitized branch, and never the base checkout. */
export function isWorktreeOf(t: ResolvableTab, project: string, branch: string, ctx?: WorktreeCtx): boolean {
  const proj = project.toLowerCase().trim();
  const b = norm(branch);
  if (!proj || !b) return false;
  const n = norm(t.name);
  return (n === b || n.includes(b)) && isWorktreeCwd(t.cwd, ctx) && inRepo(t, proj);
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
export function findWorktreeTab<T extends ResolvableTab>(tabs: T[], project: string, branch: string, ctx?: WorktreeCtx): T | undefined {
  return tabs.find((p) => isWorktreeOf(p, project, branch, ctx));
}

/** EVERY open tab an action could mean, in the same match order as the single
 *  resolvers above. A cancel has to reach all of them: when several tabs sat on
 *  one worktree, `.find()` stopped exactly one agent of many and the card still
 *  reported success, so "stop the duplicates" looked like it did nothing. */
export function findAllTabs<T extends ResolvableTab>(tabs: T[], project: string, branch?: string | null, ctx?: WorktreeCtx): T[] {
  const proj = project.toLowerCase().trim();
  const b = branch ? norm(branch) : "";
  if (b) {
    return tabs.filter((p) => {
      const n = norm(p.name);
      return (n === b || n.includes(b)) && isWorktreeCwd(p.cwd, ctx) && inRepo(p, proj);
    });
  }
  const exact = tabs.filter((p) => p.name.toLowerCase().trim() === proj);
  return exact.length ? exact : tabs.filter((p) => p.name.toLowerCase().includes(proj));
}

/** Resolve the open worktree/project a QA item refers to (by branch, then
 *  project name). Worktree tabs are named after the sanitized branch. */
export function resolveByBranch<T extends ResolvableTab>(tabs: T[], item: { project?: string; branch?: string }, ctx?: WorktreeCtx): T | undefined {
  // Worktree tabs are named after the SANITIZED branch (slashes → dashes, see
  // App.createWorktree), so compare on that canonical form — "fix/x" must match
  // its "fix-x" tab. But the branch alone isn't unique across repos: a branch
  // worktree may exist in a DIFFERENT repo (e.g. a backend-only fix has a BE
  // worktree but no FE one). So scope the branch match to THIS item's project
  // repo (via cwd), and only then fall back to the project's base checkout.
  const proj = item.project?.toLowerCase().trim();
  const branch = item.branch ? norm(item.branch) : "";
  // 1. A worktree of THIS project, on the branch: a real worktree checkout
  // first (under the root Settings sets), then any tab of the repo so named.
  if (branch && proj) {
    const wt = tabs.find((p) => isWorktreeOf(p, proj, branch, ctx)) ?? tabs.find((p) => {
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
  ctx?: WorktreeCtx,
): T | undefined {
  const be = item.backend?.project?.toLowerCase().trim();
  if (!be) return undefined;
  // Match on the SANITIZED branch (slashes → dashes) so the backend worktree is
  // actually found; the raw "fix/x" never equalled its "fix-x" tab name, which
  // silently ran the backend from its base (dev) branch instead. Prefer the
  // backend's OWN branch when the ticket spans repos with different branch names
  // (e.g. BE feat/rental-booking-… vs FE feat/rental-notes-…).
  const branch = norm(item.backend?.branch || item.branch || "");
  // A real worktree checkout of the backend repo first (under the root Settings
  // sets), then any tab of that repo so named. The repo is matched on the
  // folder or, for a root like "/wt" that leaves it out, the tab's repo.
  if (branch) {
    const wt =
      tabs.find((p) => isWorktreeOf(p, be, branch, ctx)) ??
      tabs.find((p) => {
        const n = norm(p.name);
        return (n === branch || n.includes(branch)) && inRepo(p, be);
      });
    if (wt) return wt;
  }
  return (
    tabs.find((p) => p.name.toLowerCase().trim() === be) ??
    tabs.find((p) => p.name.toLowerCase().includes(be))
  );
}
