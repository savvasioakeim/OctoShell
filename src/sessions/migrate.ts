// The one-time move of today's app-wide tab lists into the chats (Task 4.2,
// H20). Pure, so node tests can load it: the registry reads the stored lists,
// calls this, saves the rows it names and marks the move done.
//
// The registry decides whether to run it (the `sessionsMigrated` mark), not
// this function. Until the mark is set, every run attaches each tab no chat
// owns to the newest chat, so a launch that crashed half way through its saves
// finishes the move on the next one instead of dropping a tab (B1).

import { dedupeSaved } from "../projects/tabList.ts";
import type { SavedProject } from "../projects/tabList.ts";
import type { ClosedProject } from "../projects/closedProjects.ts";
import type { ChatSession } from "../orchestrator/chatState.ts";
import type { SessionProjects } from "./sessionTypes.ts";

const isTab = (t: unknown): t is SavedProject =>
  !!t && typeof t === "object" && typeof (t as SavedProject).id === "string" && typeof (t as SavedProject).cwd === "string";

const isCleanClosed = (e: unknown): e is ClosedProject =>
  !!e &&
  typeof e === "object" &&
  isTab((e as ClosedProject).root) &&
  Array.isArray((e as ClosedProject).worktrees) &&
  (e as ClosedProject).worktrees.every(isTab) &&
  typeof (e as ClosedProject).closedAt === "number";

/** A stored open-tab list, junk entries dropped. */
export function readTabs(v: unknown): SavedProject[] {
  return Array.isArray(v) ? v.filter(isTab) : [];
}

/** A stored closed list (the old app-wide one), junk entries dropped and
 *  partial ones repaired. */
export function readClosed(v: unknown): ClosedProject[] {
  if (!Array.isArray(v)) return [];
  const out: ClosedProject[] = [];
  for (const e of v) {
    if (isCleanClosed(e)) out.push(e);
    else if (e && typeof e === "object" && isTab((e as ClosedProject).root)) {
      const { root, worktrees, closedAt } = e as Partial<ClosedProject> & { root: SavedProject };
      out.push({ root, worktrees: Array.isArray(worktrees) ? worktrees.filter(isTab) : [], closedAt: typeof closedAt === "number" ? closedAt : 0 });
    }
  }
  return out;
}

/** A chat's projects as stored, or a repaired copy when the field is missing or
 *  holds junk (`fixed`). Good entries are kept. */
function ownProjects(c: ChatSession): { projects: SessionProjects; fixed: boolean } {
  const p = c.projects as unknown as { open?: unknown; closed?: unknown } | undefined;
  if (p && typeof p === "object" && Array.isArray(p.open) && Array.isArray(p.closed) && p.open.every(isTab) && p.closed.every(isCleanClosed)) {
    return { projects: c.projects!, fixed: false };
  }
  return { projects: { open: readTabs(p?.open), closed: readClosed(p?.closed) }, fixed: true };
}

const closedIds = (e: ClosedProject): string[] => [e.root.id, ...e.worktrees.map((w) => w.id)];

/** Move today's open and closed tabs into the chats. Every chat comes back with
 *  a `projects` field; the tabs no chat owns yet go to chat `target` when it is
 *  one of them, else to the newest one (by `updatedAt`), open ones deduped by folder with the first winning, and its
 *  `activeTabId` is its first open tab unless it already has one of its own.
 *  With no chats, one is made to hold them. Messages are never touched.
 *  `changed` names the chats whose row must be saved. */
export function migrateToSessions(
  chats: ChatSession[],
  open: SavedProject[],
  closed: ClosedProject[],
  now: number,
  uuid: () => string,
  target?: string,
): { chats: ChatSession[]; changed: string[] } {
  const changed: string[] = [];
  const owned = new Set<string>();
  let out = chats.map((c) => {
    const { projects, fixed } = ownProjects(c);
    for (const t of projects.open) owned.add(t.id);
    for (const e of projects.closed) for (const tid of closedIds(e)) owned.add(tid);
    if (!fixed) return c;
    changed.push(c.id);
    return { ...c, projects };
  });

  const addOpen = readTabs(open).filter((t) => !owned.has(t.id));
  let at = target === undefined ? -1 : out.findIndex((c) => c.id === target);
  if (at < 0) {
    out.forEach((c, i) => {
      if (at < 0 || c.updatedAt > out[at].updatedAt) at = i;
    });
  }
  // Only the newcomers are deduped: a tab the chat owns already never leaves it.
  // A newcomer whose folder is open already stays out, so a rerun changes nothing.
  const have = new Set((at < 0 ? [] : out[at].projects!.open).map((t) => t.cwd));
  const extraOpen = dedupeSaved(addOpen).filter((t) => !have.has(t.cwd));
  // Closed entries are checked against the open tabs that made it through the
  // dedupe, so one whose root was a dropped duplicate still finds a home. Any
  // id already taken (by a chat, an attached open tab or an earlier entry) is
  // left out: a taken root skips the entry, a taken worktree is stripped.
  const taken = new Set([...owned, ...extraOpen.map((t) => t.id)]);
  const addClosed: ClosedProject[] = [];
  for (const e of readClosed(closed)) {
    if (taken.has(e.root.id)) continue;
    const worktrees = e.worktrees.filter((w) => !taken.has(w.id));
    taken.add(e.root.id);
    for (const w of worktrees) taken.add(w.id);
    addClosed.push(worktrees.length === e.worktrees.length ? e : { ...e, worktrees });
  }
  if (!extraOpen.length && !addClosed.length) return { chats: out, changed };

  if (at < 0) {
    out = [{ id: uuid(), title: "New chat", updatedAt: now, messages: [], actionState: {}, projects: { open: [], closed: [] } }];
    at = 0;
  }
  const c = out[at];
  const mine = c.projects!;
  const nextOpen = [...mine.open, ...extraOpen];
  const keepActive = !!c.activeTabId && nextOpen.some((t) => t.id === c.activeTabId);
  out[at] = {
    ...c,
    projects: { open: nextOpen, closed: [...mine.closed, ...addClosed] },
    activeTabId: keepActive ? c.activeTabId : (nextOpen[0]?.id ?? null),
  };
  if (!changed.includes(c.id)) changed.push(c.id);
  return { chats: out, changed };
}
