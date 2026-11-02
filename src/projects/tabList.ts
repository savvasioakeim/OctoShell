// The project tab list's rules, kept out of App.tsx so node tests can load them:
// what is saved and restored, where a worktree tab nests, which tab takes over
// when one closes, and which git worktrees have no tab yet.

export interface SavedProject {
  id: string;
  name: string;
  cwd: string;
  worktree?: { repoRoot: string; parentId: string };
}

/** A worktree that exists in the repo but isn't open as a tab. */
export interface WorktreeRef {
  path: string;
  name: string;
  /** Branch it has checked out — the reason the base repo can't check it out. */
  branch: string;
  repoRoot: string;
  parentId: string;
}

/** Backslashes to slashes, lowercase: how the worktree code compares folders. */
const fold = (p: string): string => p.replace(/\\/g, "/").toLowerCase();

/** The same folder, ignoring slash direction, case and a trailing slash. */
export function samePath(a: string, b: string): boolean {
  const strip = (p: string) => fold(p).replace(/\/+$/, "");
  return strip(a) === strip(b);
}

/** Restore side: drop empty folders and repeated ones, first wins. */
export function dedupeSaved(saved: SavedProject[]): SavedProject[] {
  const seen = new Set<string>();
  return saved.filter((p) => p.cwd && !seen.has(p.cwd) && (seen.add(p.cwd), true));
}

/** Persist side: everything except the always-present home tab, deduped by
 *  folder so the stored list can never grow unbounded. */
export function toSaved<T extends SavedProject>(tabs: T[], homeId: string): SavedProject[] {
  const seen = new Set<string>();
  return tabs
    .filter((t) => t.id !== homeId && t.cwd && !seen.has(t.cwd) && (seen.add(t.cwd), true))
    .map((t) => ({ id: t.id, name: t.name, cwd: t.cwd, worktree: t.worktree }));
}

/** Exact folder match, as openProject does. */
export function findByCwd<T extends { cwd: string }>(tabs: T[], cwd: string): T | undefined {
  return tabs.find((t) => t.cwd === cwd);
}

/** Loose folder match, as adoptWorktree does. */
export function findByPath<T extends { cwd: string }>(tabs: T[], cwd: string): T | undefined {
  return tabs.find((t) => samePath(t.cwd, cwd));
}

/** Insert right after the parent (and its existing worktrees) so it nests. */
export function insertWorktreeTab<T extends SavedProject>(tabs: T[], tab: T): T[] {
  const parentId = tab.worktree?.parentId;
  const arr = [...tabs];
  let idx = arr.findIndex((x) => x.id === parentId);
  if (idx < 0) { arr.push(tab); return arr; }
  idx += 1;
  while (idx < arr.length && arr[idx].worktree?.parentId === parentId) idx += 1;
  arr.splice(idx, 0, tab);
  return arr;
}

/** Drop a tab. The last tab stays; closing the active one hands focus to the
 *  last remaining tab. */
export function removeTab<T extends { id: string }>(
  tabs: T[],
  id: string,
  activeId: string,
): { tabs: T[]; activeId: string } {
  if (tabs.length <= 1) return { tabs, activeId };
  const remaining = tabs.filter((t) => t.id !== id);
  if (id === activeId && !remaining.some((t) => t.id === activeId)) {
    return { tabs: remaining, activeId: remaining[remaining.length - 1].id };
  }
  return { tabs: remaining, activeId };
}

/** Porcelain: blank-line separated records, "worktree <path>" + "branch <ref>".
 *  The first record is always the main checkout; every other one is a
 *  worktree, wherever it lives. Matching on "/.octoshell/worktrees/" missed
 *  sibling roots (`<repo>--wt/…`) and the ones agents make with plain git. */
export function parseUnopened(
  porcelain: string,
  root: { id: string; cwd: string },
  open: { cwd: string }[],
): WorktreeRef[] {
  const list: WorktreeRef[] = [];
  const records = porcelain.split(/\r?\n\r?\n/);
  for (const rec of records.slice(1)) {
    const path = rec.match(/^worktree (.+)$/m)?.[1]?.trim().replace(/\\/g, "/");
    if (!path) continue;
    if (open.some((t) => fold(t.cwd) === path.toLowerCase())) continue;
    list.push({
      path,
      name: path.split("/").pop() || path,
      branch: rec.match(/^branch (.+)$/m)?.[1]?.replace("refs/heads/", "").trim() ?? "",
      repoRoot: root.cwd.replace(/\\/g, "/"),
      parentId: root.id,
    });
  }
  return list;
}
