// Projects that were closed, not removed. Each keeps its id, and that is what its
// history, agent conversation and settings hang on. No imports, so node tests can
// load it. The idea is from dimokol's handover/workflow.

export interface SavedProject {
  id: string;
  name: string;
  cwd: string;
  worktree?: { repoRoot: string; parentId: string };
}

export interface ClosedProject extends SavedProject {
  closedAt: number;
}

/** The same folder, whatever its slashes, case or a slash at the end. */
export function samePath(a: string, b: string): boolean {
  const fold = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  return fold(a) === fold(b);
}

/** Newest first, one per folder. */
export function addClosed(list: ClosedProject[], project: SavedProject, now: number): ClosedProject[] {
  const { id, name, cwd, worktree } = project;
  return [{ id, name, cwd, worktree, closedAt: now }, ...dropClosed(list, project)];
}

export function closedAt(list: ClosedProject[], cwd: string): ClosedProject | undefined {
  return list.find((p) => samePath(p.cwd, cwd));
}

export function dropClosed(list: ClosedProject[], { id, cwd }: { id: string; cwd: string }): ClosedProject[] {
  return list.filter((p) => p.id !== id && !samePath(p.cwd, cwd));
}

/** What the list shows: a closed worktree of an open project is already there,
 *  under its project. */
export function listedClosed(list: ClosedProject[], openIds: string[]): ClosedProject[] {
  return list.filter((p) => !p.worktree || !openIds.includes(p.worktree.parentId));
}
