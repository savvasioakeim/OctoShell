// Idle compaction, by the rules Claude Code 2.1.296 uses for its own (studied
// in its bundle: `tengu_idle_compact_fired`). A tab that sits idle until its
// prompt cache is about to expire gets a bare `/compact`, which runs the same
// compaction the CLI's idle one does. Compacting then costs one cached read;
// waiting past the expiry makes the next prompt re-send the whole context.

import { debugOverrides } from "../util/debugOverrides";

/** The 1 h prompt cache a subscription gets. The CLI only compacts on that one. */
export const CACHE_TTL_1H_MS = 60 * 60 * 1000;
/** Fire at this share of the cache's life since the last request: 54 min. */
const FIRE_AT_FRACTION = 0.9;
/** A timer that fires later than this (the Mac slept) gives up: the cache may be gone. */
const LATE_MS = 60_000;
/** Someone typed in the tab this recently: they're here, so leave it. */
const PRESENT_MS = 60_000;

/** When to check, for a cache last written at `lastRequestAt`: `timerMin`
 *  minutes later when Settings → Context strategy sets the idle timer. */
export function idleCompactAt(lastRequestAt: number, timerMin?: number): number {
  const fraction = debugOverrides.idleCompactFraction;
  if (fraction === undefined && timerMin !== undefined) return lastRequestAt + timerMin * 60_000;
  return lastRequestAt + CACHE_TTL_1H_MS * (fraction ?? FIRE_AT_FRACTION);
}

/** What the tab's Claude Code settings allow (see idle_compact.rs). */
export interface CompactSettings {
  compaction: boolean;
  idleCompaction: boolean;
  minTokens: number;
  idleCompactionSet: boolean;
  minTokensSet: boolean;
  autoCompactWindow: number | null;
  windowFromEnv: boolean;
  model: string | null;
}

export interface IdleCheck {
  settings: CompactSettings;
  /** How late the timer fired. */
  lateMs: number;
  /** The context the last request reported. */
  contextTokens: number;
  /** The model the next turn would run on, and the one the last turn ran on. */
  model: string | null;
  lastModel: string | null;
  /** The last rate_limit_event's status; null before any arrived, which counts
   *  as not allowed (an API key login never sends one, so never compacts). */
  rateStatus: string | null;
  /** A turn is running, queued or paused. */
  busy: boolean;
  /** When the tab's prompt box last changed. */
  lastInputAt: number;
  now: number;
}

/** Why not to compact now, or null to go ahead. Checked in the CLI's order. */
export function idleCompactRefusal(c: IdleCheck): string | null {
  if (!c.settings.compaction) return "compaction_off";
  if (!c.settings.idleCompaction) return "idle_compaction_off";
  // Another model has no cache of this conversation, so there is nothing to save.
  if (c.model !== c.lastModel) return "model_changed";
  if (c.lateMs > LATE_MS) return "lapsed";
  if (c.contextTokens < (debugOverrides.idleCompactMinTokens ?? c.settings.minTokens)) return "small";
  if (c.rateStatus === null) return "rate_unknown";
  if (c.rateStatus !== "allowed") return "near_limit";
  if (c.busy) return "busy";
  if (c.now - c.lastInputAt < PRESENT_MS) return "present";
  return null;
}
