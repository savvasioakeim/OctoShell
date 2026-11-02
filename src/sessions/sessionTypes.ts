// The per-chat session shapes the UI reads (Task 4.1). Types only.

import type { ClosedProject, ClosedRow } from "../projects/closedProjects.ts";
import type { SavedProject } from "../projects/tabList.ts";

export type SessionStatus = "thinking" | "waiting" | "error" | "idle";

export interface SessionCounts {
  agentsRunning: number;
  agentsWaiting: number;
  tabs: number;
}

/** A chat's own projects: its open tabs and the ones it closed but remembers. */
export interface SessionProjects {
  open: SavedProject[];
  closed: ClosedProject[];
}

/** One chat as the Chats list shows it. `tabIds` is derived from the open
 *  projects, never stored, so the two can't drift. */
export interface SessionRow {
  id: string;
  title: string;
  updatedAt: number;
  status: SessionStatus;
  counts: SessionCounts;
  projects: { id: string; name: string; cwd: string; parentId?: string }[];
  tabIds: string[];
  closed: ClosedRow[];
  activeTabId: string | null;
  /** The chat has an engine (it came to the front, or something was routed to it). */
  live: boolean;
}

export interface SessionsSnapshot {
  foregroundId: string | null;
  /** Newest first. */
  rows: SessionRow[];
}
