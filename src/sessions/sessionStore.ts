// Every chat's row for the UI (the Chats list), and which chat is in front.
// The session registry is the only publisher. Pure, so node tests load it; the
// React hooks live in sessionHooks.ts.
//
// The snapshot keeps its identity when a publish changes nothing, so a
// background chat's work that the list doesn't show re-renders nobody.

import type { SessionRow, SessionsSnapshot } from "./sessionTypes.ts";

export interface SessionStore {
  getSnapshot(): SessionsSnapshot;
  subscribe(fn: () => void): () => void;
  publish(row: SessionRow): void;
  remove(id: string): void;
  setForeground(id: string): void;
}

const ids = (xs: readonly ({ id: string } | string)[]): string =>
  xs.map((x) => (typeof x === "string" ? x : x.id)).join("\n");

/** Rows compare field by field, `counts` field by field, and the lists
 *  (projects, closed, tabIds) by their joined ids (S12). A list entry that
 *  changes a field but keeps its id (a renamed project) is not a change. */
function sameRow(a: SessionRow, b: SessionRow): boolean {
  return (
    a.id === b.id &&
    a.title === b.title &&
    a.updatedAt === b.updatedAt &&
    a.status === b.status &&
    a.activeTabId === b.activeTabId &&
    a.live === b.live &&
    a.counts.agentsRunning === b.counts.agentsRunning &&
    a.counts.agentsWaiting === b.counts.agentsWaiting &&
    a.counts.tabs === b.counts.tabs &&
    ids(a.projects) === ids(b.projects) &&
    ids(a.closed) === ids(b.closed) &&
    ids(a.tabIds) === ids(b.tabIds)
  );
}

const newestFirst = (a: SessionRow, b: SessionRow) => b.updatedAt - a.updatedAt;

/** A store of its own (tests make one per registry); the app uses `sessionStore`. */
export function createSessionStore(): SessionStore {
  let snap: SessionsSnapshot = { foregroundId: null, rows: [] };
  const subs = new Set<() => void>();
  const set = (next: SessionsSnapshot) => {
    snap = next;
    for (const fn of [...subs]) fn();
  };
  return {
    getSnapshot: () => snap,
    subscribe: (fn) => {
      subs.add(fn);
      return () => {
        subs.delete(fn);
      };
    },
    publish: (row) => {
      const i = snap.rows.findIndex((r) => r.id === row.id);
      const old = i < 0 ? null : snap.rows[i];
      if (old && sameRow(old, row)) return;
      // Only the changed row is new: the others keep their objects.
      // Appended, so the stable sort keeps the older row first on a tie.
      const rows = old ? snap.rows.map((r) => (r === old ? row : r)) : [...snap.rows, row];
      if (!old || old.updatedAt !== row.updatedAt) rows.sort(newestFirst);
      set({ ...snap, rows });
    },
    remove: (id) => {
      if (!snap.rows.some((r) => r.id === id)) return;
      set({ ...snap, rows: snap.rows.filter((r) => r.id !== id) });
    },
    setForeground: (id) => {
      if (snap.foregroundId === id) return;
      set({ ...snap, foregroundId: id });
    },
  };
}

export const sessionStore: SessionStore = createSessionStore();
