// When to compact a conversation that nobody goes on with. Claude keeps a
// conversation at hand for an hour after its last request, and reads it at a tenth
// of the price until then. Compacting just before that costs one cheap reading;
// after it, the next message pays for all of it again. Pure, so
// scripts/tests/idleCompact.test.mjs can run it.

const MIN = 60_000;
/** This long after the last request. */
export const COMPACT_AFTER = 54 * MIN;
/** Later than this, as after the computer slept, the hour may pass on the way. */
const TOO_LATE = 58 * MIN;
/** Below this, what a summary loses is worth more than what it saves. */
export const COMPACT_FROM = 200_000;
/** Typed in this recently, you are about to send something. */
const TYPING = 5 * MIN;
/** Percent of a plan's window. What is left is for work. */
const NEAR_LIMIT = 80;

export interface IdleState {
  now: number;
  lastRequestAt: number;
  /** The last turn kept the conversation for an hour, not for 5 minutes. */
  kept: boolean;
  tokens: number;
  /** The next turn would use another model, which has nothing at hand. */
  otherModel: boolean;
  typedAt: number;
  /** Percent used of the 5-hour and the weekly window, where known. */
  used: (number | null | undefined)[];
}

export function worthCompacting(s: IdleState): boolean {
  const idle = s.now - s.lastRequestAt;
  return (
    s.kept && !s.otherModel && s.tokens >= COMPACT_FROM &&
    idle >= COMPACT_AFTER && idle < TOO_LATE &&
    s.now - s.typedAt >= TYPING &&
    s.used.every((u) => (u ?? 0) < NEAR_LIMIT)
  );
}
