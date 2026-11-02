// When an agent's context gets expensive. Percent of the window says how close
// it is to full; on a 1M window that comes late, while every request already
// re-reads everything. These absolute steps say so earlier. Computed from the
// number the status row already has, once per snapshot: no polling.

export const NUDGE_AT = [250_000, 400_000, 600_000] as const;
export type Nudge = 0 | (typeof NUDGE_AT)[number];

/** The highest threshold `used` has reached, or 0. */
export function contextNudge(used: number): Nudge {
  let hit: Nudge = 0;
  for (const t of NUDGE_AT) if (used >= t) hit = t;
  return hit;
}

/** The word shown after the context number, with its colour. Never colour
 *  alone (UI rule 12). Providers without /compact are told to start afresh. */
export function nudgeWord(n: Nudge, canCompact: boolean): { word: string; tone: "amber" | "red" } | null {
  if (n === 0) return null;
  if (n === 250_000) return { word: "large", tone: "amber" };
  const act = canCompact ? "compact" : "new session";
  return n === 400_000 ? { word: `${act} soon`, tone: "amber" } : { word: `${act} now`, tone: "red" };
}
