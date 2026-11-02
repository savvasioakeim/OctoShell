// Where you left off: the tab, the open panel, the Settings tab, the sidebar
// and orchestrator panes, the chat, and each feed's scroll spot.
//
// Components register a part with `addPlacePart`; the parts are merged and
// staged under DRAFT.place only right before a flush (blur, quit), so a change
// costs no state update and no write. Read once at launch with `launchPlace`.
//
// Value imports stay with sibling pure modules, so node tests can load this.

import { DRAFT, onBeforeFlush, readStored, stage } from "./drafts.ts";

export type Overlay = "settings" | "strategy" | null;
export interface FeedSpot {
  id: string;
  offset: number;
}
export interface Place {
  activeId?: string;
  overlay?: Overlay;
  settingsTab?: string;
  leftTab?: "projects" | "services" | "ports";
  pane?: "agents" | "system" | "usage";
  chatId?: string;
  feeds?: Record<string, FeedSpot>;
}
export type LaunchMode = "resume" | "fresh";

/** What launch restores: the stored place, or nothing for a fresh start. */
export function startPlace(mode: LaunchMode, stored: Place | null): Place {
  return mode === "fresh" || !stored || typeof stored !== "object" ? {} : stored;
}

/** The remembered tab when it still exists, else `fallback`. */
export function pickActive(place: Place, tabIds: string[], fallback: string): string {
  return place.activeId && tabIds.includes(place.activeId) ? place.activeId : fallback;
}

/** Later parts win; `feeds` merge by tab, and a tab's undefined spot drops it. */
export function mergeParts(parts: Partial<Place>[]): Place {
  const out: Place = {};
  let feeds: Record<string, FeedSpot> | undefined;
  for (const p of parts) {
    for (const [k, v] of Object.entries(p)) {
      if (k === "feeds") {
        for (const [id, spot] of Object.entries((v ?? {}) as Record<string, FeedSpot | undefined>)) {
          feeds ??= {};
          if (spot) feeds[id] = spot;
          else delete feeds[id];
        }
      } else if (v !== undefined) {
        (out as Record<string, unknown>)[k] = v;
      }
    }
  }
  if (feeds && Object.keys(feeds).length) out.feeds = feeds;
  return out;
}

let mode: () => LaunchMode = () => "resume";
let launch: Place | null = null;
let parts: Array<() => Partial<Place>> = [];
let unhook: (() => void) | null = null;

/** Where the On launch setting is read from (main.tsx, before the first render). */
export function setLaunchMode(get: () => LaunchMode): void {
  mode = get;
}

/** What to restore, computed once per run. */
export function launchPlace(): Place {
  launch ??= startPlace(mode(), readStored<Place | null>(DRAFT.place, null));
  return launch;
}

/** Contribute to the place stored at the next flush. Returns the unregister. */
export function addPlacePart(get: () => Partial<Place>): () => void {
  parts.push(get);
  unhook ??= onBeforeFlush(() => {
    // An empty place is still written, so a fresh start isn't undone by an
    // old row. The flush skips it when nothing changed.
    const read: Partial<Place>[] = [];
    for (const p of parts) {
      try {
        read.push(p());
      } catch {
        /* one broken part must not lose the others */
      }
    }
    stage(DRAFT.place, mergeParts(read));
  });
  return () => {
    parts = parts.filter((p) => p !== get);
  };
}

/** Tests only: forget this run's state. */
export function resetPlace(): void {
  launch = null;
  parts = [];
  unhook?.();
  unhook = null;
  mode = () => "resume";
}
