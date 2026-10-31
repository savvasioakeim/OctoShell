// Projects that were closed but not removed: their tabs are remembered so a
// reopen brings back the same ids, and with them the chats and settings.
// Pure on purpose, so node tests can load it.

import { samePath } from "./tabList.ts";
import type { SavedProject } from "./tabList.ts";
import { KEY, loadJSON, saveJSON } from "../util/persist.ts";

export interface ClosedProject {
  root: SavedProject;
  worktrees: SavedProject[];
  closedAt: number;
}

export interface ClosedRow {
  id: string;
  name: string;
  cwd: string;
  closedAt: number;
  worktrees: number;
  /** Set by the caller at reopen time, when the folder is gone from disk. */
  missing?: boolean;
}

export function allTabIds(e: ClosedProject): string[] {
  return [e.root.id, ...e.worktrees.map((w) => w.id)];
}

/** Close a tab. A repo takes its open worktrees with it; a worktree closed on
 *  its own keeps its parent link. Null when the tab isn't open. */
export function closeGroup(
  open: SavedProject[],
  id: string,
  now: number,
): { entry: ClosedProject; closedIds: string[] } | null {
  const root = open.find((t) => t.id === id);
  if (!root) return null;
  const worktrees = root.worktree ? [] : open.filter((t) => t.worktree?.parentId === id);
  const entry: ClosedProject = { root, worktrees, closedAt: now };
  return { entry, closedIds: allTabIds(entry) };
}

/** Newest first. An older entry for the same root folder is replaced; its tab
 *  ids come back in `dropped` so the caller can forget their saved state, minus
 *  any id the new entry reuses (that tab's history must stay). */
export function addClosed(
  list: ClosedProject[],
  entry: ClosedProject,
): { list: ClosedProject[]; dropped: string[] } {
  const same = (e: ClosedProject) => samePath(e.root.cwd, entry.root.cwd);
  const keep = new Set(allTabIds(entry));
  const dropped = list.filter(same).flatMap(allTabIds).filter((id) => !keep.has(id));
  return { list: [entry, ...list.filter((e) => !same(e))], dropped };
}

export function takeClosed(
  list: ClosedProject[],
  rootId: string,
): { entry: ClosedProject | null; rest: ClosedProject[] } {
  return {
    entry: list.find((e) => e.root.id === rootId) ?? null,
    rest: list.filter((e) => e.root.id !== rootId),
  };
}

/** Loose folder match over roots and worktrees. */
export function findClosedByPath(
  list: ClosedProject[],
  cwd: string,
): { entry: ClosedProject; tab: SavedProject } | null {
  for (const entry of list) {
    const tab = [entry.root, ...entry.worktrees].find((t) => samePath(t.cwd, cwd));
    if (tab) return { entry, tab };
  }
  return null;
}

/** A tab came back open: a worktree leaves its entry, the root ends the entry.
 *  `dropped` holds the tabs that left the list without being reopened (the
 *  still-closed worktrees of a reopened root), so the caller can forget them. */
export function dropFromClosed(
  list: ClosedProject[],
  tabId: string,
): { list: ClosedProject[]; dropped: string[] } {
  const dropped = list.filter((e) => e.root.id === tabId).flatMap((e) => e.worktrees.map((w) => w.id));
  const next = list
    .filter((e) => e.root.id !== tabId)
    .map((e) => ({ ...e, worktrees: e.worktrees.filter((w) => w.id !== tabId) }));
  return { list: next, dropped };
}

export function closedRows(list: ClosedProject[]): ClosedRow[] {
  return list.map((e) => ({
    id: e.root.id,
    name: e.root.name,
    cwd: e.root.cwd,
    closedAt: e.closedAt,
    worktrees: e.worktrees.length,
  }));
}

const isTab = (t: unknown): t is SavedProject =>
  !!t && typeof t === "object" && typeof (t as SavedProject).id === "string" && typeof (t as SavedProject).cwd === "string";

/** Stored junk is dropped entry by entry instead of breaking startup. */
export function loadClosed(): ClosedProject[] {
  const v = loadJSON<unknown>(KEY.closedProjects, []);
  if (!Array.isArray(v)) return [];
  const out: ClosedProject[] = [];
  for (const e of v) {
    if (!e || typeof e !== "object" || !isTab((e as ClosedProject).root)) continue;
    const { root, worktrees, closedAt } = e as Partial<ClosedProject> & { root: SavedProject };
    out.push({
      root,
      worktrees: Array.isArray(worktrees) ? worktrees.filter(isTab) : [],
      closedAt: typeof closedAt === "number" ? closedAt : 0,
    });
  }
  return out;
}

export function saveClosed(list: ClosedProject[]): void {
  saveJSON(KEY.closedProjects, list);
}
