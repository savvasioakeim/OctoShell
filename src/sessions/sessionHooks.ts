// React's view of the session store. Kept apart so the store loads in node.

import { useCallback, useSyncExternalStore } from "react";
import { sessionStore } from "./sessionStore";
import type { SessionRow, SessionsSnapshot } from "./sessionTypes";

/** Every chat's row, newest first, and which one is in front. */
export function useSessions(): SessionsSnapshot {
  return useSyncExternalStore(sessionStore.subscribe, sessionStore.getSnapshot);
}

/** One chat's row. Re-renders only when that row changes. */
export function useSessionRow(id: string | null): SessionRow | null {
  const get = useCallback(() => (id ? (sessionStore.getSnapshot().rows.find((r) => r.id === id) ?? null) : null), [id]);
  return useSyncExternalStore(sessionStore.subscribe, get);
}
