// A feed's scroll position as "this block, this far in", so it survives a
// restart even though the feed lays itself out again. Pure: heights come from
// the feed's own cache, so a hidden tab needs no DOM read.

import type { FeedSpot } from "../util/place.ts";

/** The block at scroll position `top`, and how far into it. The gap below a
 *  block counts as part of it. Null for an empty feed. */
export function spotAt(
  ids: string[],
  heightOf: (id: string) => number,
  top: number,
  gap: number,
  padTop: number,
): FeedSpot | null {
  let y = padTop;
  for (let i = 0; i < ids.length; i++) {
    const end = y + heightOf(ids[i]) + (i < ids.length - 1 ? gap : 0);
    if (top < end || i === ids.length - 1) return { id: ids[i], offset: Math.max(0, top - y) };
    y = end;
  }
  return null;
}

/** The scroll position for `spot`, or null when its block is gone. */
export function topOf(
  ids: string[],
  heightOf: (id: string) => number,
  spot: FeedSpot,
  gap: number,
  padTop: number,
): number | null {
  let y = padTop;
  for (const id of ids) {
    if (id === spot.id) return y + spot.offset;
    y += heightOf(id) + gap;
  }
  return null;
}
