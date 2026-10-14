// Values only the test bridge sets (its `debug_set` op), so a verifier can make
// something a person waits an hour for happen in a minute or two. The bridge
// exists only in the OctoShell Test build, so everywhere else this stays empty
// and every reader falls back to the real value.

export const debugOverrides: {
  /** Replaces idle compaction's 0.9 share of the cache's hour. */
  idleCompactFraction?: number;
  /** Replaces idle compaction's minimum context, below the CLI's 100k floor too. */
  idleCompactMinTokens?: number;
  /** Replaces the 15 min out of focus before the "While you were away" card. */
  recapAwayMs?: number;
  /** Replaces the 5 min a turn runs before it gets a recap under its footer. */
  recapTurnMs?: number;
  /** Replaces the auto-clean poll's 5 min, and lets it run while the window is
   *  out of focus (a test build is usually behind other windows). */
  autoCleanMs?: number;
  /** Replaces the 2 min between "Watch PRs for me" polls. */
  prWatchMs?: number;
} = {};
