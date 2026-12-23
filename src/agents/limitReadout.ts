// The one limit number on a status row: how much is left of the window that will
// run out first, and which window that is. The weekly matters more than the
// 5-hour, so it shows on a tie: a provider can cap the 5-hour by the weekly, and
// then the two read the same. Compares percent left, not pace: no usage history
// is kept. Pure, so scripts/tests/limitReadout.test.mjs can run it.

import { windowUsed, type RankWindow } from "../ai/accountRank.ts";

export interface LimitReadout {
  label: "5h" | "wk";
  /** Percent left, whole. */
  left: number;
  /** Percent used, whole, which is what the tone thresholds read. */
  used: number;
}

export function limitReadout(
  usage: { session: RankWindow | null; week: RankWindow | null } | null | undefined,
  nowSec: number,
): LimitReadout | null {
  const whole = (w: RankWindow | null) => {
    const u = windowUsed(w, nowSec);
    return u === null ? null : Math.floor(u);
  };
  const session = whole(usage?.session ?? null);
  const week = whole(usage?.week ?? null);
  if (session === null && week === null) return null;
  const isWeek = week !== null && (session === null || week >= session);
  const used = isWeek ? week : session!;
  return { label: isWeek ? "wk" : "5h", left: Math.max(0, 100 - used), used };
}
