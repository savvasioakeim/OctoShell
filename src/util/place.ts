// Where you left off: the open panel, the Settings tab, the sidebar and
// orchestrator panes, and each feed's scroll spot. The chat in front and each
// chat's tab are the session registry's (it stores them with the chat).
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
  overlay?: Overlay;
  settingsTab?: string;
  leftTab?: "projects" | "services" | "ports";
  pane?: "agents" | "system" | "usage";
  /** By tab. In a part, an undefined spot drops the tab's (its feed is at
   *  the bottom). */
  feeds?: Record<string, FeedSpot | undefined>;
}
export type LaunchMode = "resume" | "fresh";

/** What launch restores: the stored place, or nothing for a fresh start. */
export function startPlace(mode: LaunchMode, stored: Place | null): Place {
  return mode === "fresh" || !stored || typeof stored !== "object" ? {} : stored;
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
/** Feed spots of feeds that aren't mounted: what launch restored for tabs not
 *  shown yet, and the last spot of a feed that unmounted. */
let carried: Record<string, FeedSpot | undefined> | null = null;
/** The tabs that still exist, so a closed tab's spot isn't kept. Null while
 *  that isn't known yet (the stored chats not read). */
let liveTabs: (() => string[] | null) | null = null;

/** Where the On launch setting is read from (main.tsx, before the first render). */
export function setLaunchMode(get: () => LaunchMode): void {
  mode = get;
  hook();
}

export function launchMode(): LaunchMode {
  return mode();
}

/** What to restore, computed once per run. */
export function launchPlace(): Place {
  launch ??= startPlace(mode(), readStored<Place | null>(DRAFT.place, null));
  return launch;
}

/** Which tabs exist, read at flush (App); null when not known yet. */
export function setPlaceTabs(get: () => string[] | null): void {
  liveTabs = get;
}

function carry(): Record<string, FeedSpot | undefined> {
  carried ??= { ...(launchPlace().feeds ?? {}) };
  return carried;
}

function read(get: () => Partial<Place>): Partial<Place> | null {
  try {
    return get();
  } catch {
    return null; // one broken part must not lose the others
  }
}

function hook(): void {
  unhook ??= onBeforeFlush(() => {
    // An empty place is still written, so a fresh start isn't undone by an
    // old row. The flush skips it when nothing changed.
    const got: Partial<Place>[] = [{ feeds: carry() }];
    for (const p of parts) {
      const v = read(p);
      if (v) got.push(v);
    }
    const place = mergeParts(got);
    const ids = place.feeds && liveTabs ? liveTabs() : null;
    if (place.feeds && ids) {
      const live = new Set(ids);
      for (const id of Object.keys(place.feeds)) if (!live.has(id)) delete place.feeds[id];
      if (!Object.keys(place.feeds).length) delete place.feeds;
    }
    stage(DRAFT.place, place);
  });
}

/** Contribute to the place stored at the next flush. Returns the unregister,
 *  which keeps the part's last feed spots for when that feed comes back. */
export function addPlacePart(get: () => Partial<Place>): () => void {
  parts.push(get);
  hook();
  return () => {
    parts = parts.filter((p) => p !== get);
    const feeds = read(get)?.feeds;
    if (feeds) Object.assign(carry(), feeds);
  };
}

/** Tests only: forget this run's state. */
export function resetPlace(): void {
  launch = null;
  parts = [];
  carried = null;
  liveTabs = null;
  unhook?.();
  unhook = null;
  mode = () => "resume";
}
