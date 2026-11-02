// Which chat owns a tab, what the other chats still hold, and which tab a chat
// shows when it comes to the front or loses one (Task 4.3). Pure, so node tests
// load it. App passes every chat's projects: its own state for the chats whose
// tabs it built, the stored rows for the rest.

import { removeTab, samePath } from "../projects/tabList.ts";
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
