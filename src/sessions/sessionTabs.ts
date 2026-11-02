// Which chat owns a tab, what the other chats still hold, and which tab a chat
// shows when it comes to the front or loses one (Task 4.3). Pure, so node tests
// load it. App passes every chat's projects: its own state for the chats whose
// tabs it holds, the stored rows for the rest.
//
// Task 4.3b: App holds a chat's tabs as data first (its row's open list) and
// builds a tab's controller only when the tab is first shown.

import { dedupeSaved, removeTab, samePath, toSaved, type SavedProject } from "../projects/tabList.ts";
import type { SessionProjects, SessionRow } from "./sessionTypes.ts";

/** A chat and its projects. `projects` may be missing on a row older than the move. */
export type Owned = { id: string; projects: SessionProjects | undefined };

const openOf = (r: Owned) => r.projects?.open ?? [];
const closedTabsOf = (r: Owned) => (r.projects?.closed ?? []).flatMap((e) => [e.root, ...e.worktrees]);

/** The chat whose open or closed projects hold tab `tabId`, or null. */
export function ownerOf(rows: Owned[], tabId: string): string | null {
  for (const r of rows) {
    if (openOf(r).some((t) => t.id === tabId) || closedTabsOf(r).some((t) => t.id === tabId)) return r.id;
  }
  return null;
}

/** Whether any other tab, open or closed, in any chat, sits in `cwd`. Such a
 *  folder is never deleted from disk (H18, Review Focus 4). */
export function worktreeInUseElsewhere(rows: Owned[], tabId: string, cwd: string): boolean {
  return rows.some((r) => [...openOf(r), ...closedTabsOf(r)].some((t) => t.id !== tabId && samePath(t.cwd, cwd)));
}

/** The folders of every open tab in every chat except tab `exceptTabId`, each
 *  once. Services under them stay up. Closed tabs keep nothing running. */
export function cwdsInOpenSessions(rows: Owned[], exceptTabId: string): string[] {
  const out = new Set<string>();
  for (const r of rows) for (const t of openOf(r)) if (t.id !== exceptTabId && t.cwd) out.add(t.cwd);
  return [...out];
}

/** The tab a chat shows when it comes to the front: the one it had, while it
 *  is still open, else its first, else none. */
export function activeAfterSwitch(row: Pick<SessionRow, "tabIds" | "activeTabId">): string | null {
  if (row.activeTabId && row.tabIds.includes(row.activeTabId)) return row.activeTabId;
  return row.tabIds[0] ?? null;
}

/** The tab a chat shows after tab `id` closes. removeTab's rule (closing the
 *  one in front moves to the last remaining) holds, but the last tab may close
 *  too: a chat with no projects is a valid chat (H24), so that gives null. */
export function activeAfterClose(tabIds: string[], id: string, activeId: string | null): string | null {
  const { tabs, activeId: next } = removeTab(
    tabIds.map((t) => ({ id: t })),
    id,
    activeId ?? "",
  );
  const left = tabs.filter((t) => t.id !== id).map((t) => t.id);
  return activeAfterSwitch({ tabIds: left, activeTabId: next || null });
}

/** The tab to build when a chat comes to the front (launch or a switch, Task
 *  4.3b): only the one it will show, unless that one is built already. Null
 *  for an empty chat, or when there is nothing to build. */
export function tabToBuild(row: Pick<SessionRow, "tabIds" | "activeTabId">, built: (id: string) => boolean): string | null {
  const id = activeAfterSwitch(row);
  return id && !built(id) ? id : null;
}

/** Chat `sid`'s tabs as App first holds them (Task 4.3b): its row's open
 *  list, each folder once, as data with no controller. `held` skips the ids
 *  App holds already (one tab per id, ever). */
export function tabsFromRow(open: SavedProject[], sid: string, held: (id: string) => boolean): (SavedProject & { session: string })[] {
  return dedupeSaved(open)
    .filter((p) => !held(p.id))
    .map((p) => ({ id: p.id, name: p.name, cwd: p.cwd, ...(p.worktree ? { worktree: p.worktree } : {}), session: sid }));
}

/** What chat `sid`'s open list stores: every tab App holds for it, built or
 *  not, in the order the sidebar shows them, with the stored fields only. */
export function openToSave<T extends SavedProject & { session: string }>(tabs: T[], sid: string, homeId: string): SavedProject[] {
  return toSaved(
    tabs.filter((t) => t.session === sid),
    homeId,
  );
}

/** A build that finished after its tab left App (closed, reopened, removed or
 *  its chat deleted): whether to forget the tab's stored history and keys
 *  again. Only for an id that Remove or a chat delete forgot already, since
 *  the late controller's start may have written keys back. Never because the
 *  id merely looks unowned: a reopen takes it off the Closed list before it
 *  holds it again, and forgetting then would delete what the reopen reads. */
export function forgetAfterLateBuild(id: string, stillHeld: boolean, forgotten: ReadonlySet<string>): boolean {
  return !stillHeld && forgotten.has(id);
}
