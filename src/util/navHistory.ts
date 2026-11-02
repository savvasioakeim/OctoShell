// Back and Forward in the title bar: the projects the user looked at, like a
// browser's history. A plain list with a cursor, kept in memory only and gone
// on quit. Pure on purpose (no React, no DOM), so a node test can load it.
//
// Visiting a new id after going back drops what was ahead, as a browser does.
// Back and Forward move the cursor without recording anything: the caller sets
// the history first, and visiting the id the cursor already points at changes
// nothing. Closed projects are skipped by pruning them out before each move.

export interface NavHistory {
  readonly ids: readonly string[];
  /** Index of the entry being shown, -1 while the list is empty. */
  readonly at: number;
}

/** How many visits are kept; the oldest go first. */
export const NAV_MAX = 50;

export const EMPTY_NAV: NavHistory = { ids: [], at: -1 };

/** Record that `id` is now shown. */
export function visit(h: NavHistory, id: string, max = NAV_MAX): NavHistory {
  if (h.ids[h.at] === id) return h;
  const ids = [...h.ids.slice(0, h.at + 1), id];
  const drop = Math.max(0, ids.length - max);
  return { ids: ids.slice(drop), at: ids.length - 1 - drop };
}

/** The history without ids that are no longer open, and without the repeats
 *  that leaves behind (A, B, A with B closed is just A). The cursor stays on
 *  the entry it was on, or the nearest one before it. */
export function prune(h: NavHistory, isOpen: (id: string) => boolean): NavHistory {
  const ids: string[] = [];
  let at = -1;
  h.ids.forEach((id, i) => {
    if (isOpen(id) && ids[ids.length - 1] !== id) ids.push(id);
    if (i === h.at) at = ids.length - 1;
  });
  if (ids.length === h.ids.length) return h;
  return { ids, at: ids.length ? Math.max(0, at) : -1 };
}

/** The open project one step back (-1) or forward (1), or null. */
export function target(h: NavHistory, dir: -1 | 1, isOpen: (id: string) => boolean): string | null {
  const p = prune(h, isOpen);
  return p.ids[p.at + dir] ?? null;
}

/** The history after one step back or forward, or null when there's nowhere
 *  to go. The project to show is `ids[at]` of the result. */
export function step(h: NavHistory, dir: -1 | 1, isOpen: (id: string) => boolean): NavHistory | null {
  const p = prune(h, isOpen);
  const at = p.at + dir;
  if (at < 0 || at >= p.ids.length) return null;
  return { ids: p.ids, at };
}
