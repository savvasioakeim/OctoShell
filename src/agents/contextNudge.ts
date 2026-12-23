// When a conversation gets expensive. Percent of the window says how close it is
// to full; on a 1M window that comes late, while every request already re-reads
// everything. These steps say so earlier. Pure, so
// scripts/tests/contextNudge.test.mjs can run it.

export interface Nudge {
  /** Shown beside the number, so it never rests on colour alone. */
  word: string;
  tone: "amber" | "red";
}

export function contextNudge(used: number, canCompact: boolean): Nudge | null {
  const act = canCompact ? "compact" : "new session";
  if (used >= 600_000) return { word: `${act} now`, tone: "red" };
  if (used >= 400_000) return { word: `${act} soon`, tone: "amber" };
  if (used >= 250_000) return { word: "large", tone: "amber" };
  return null;
}

/** `/compact`, with or without instructions for the summary. */
export function isCompact(prompt: string): boolean {
  return /^\/compact(\s|$)/.test(prompt.trim());
}
