/** Max consecutive auto-continuations in live watch before pausing — a backstop
 *  against an agent/assistant ping-pong that never settles. Reset by any manual
 *  message. */
export const MAX_AUTO_STEPS = 15;

/** One agent tab as the watch sees it, read LIVE from its controller by the
 *  caller (never from the render-time snapshot map: see `scan`). */
export interface WatchTab {
  id: string;
  name: string;
  inFlight: boolean;
  halted: boolean;
  report: { text: string; at: number } | null;
  lastDispatchAt: number;
}

/** What survives a reload: the watched ids and the step counter. */
export interface WatchSaved {
  ids: string[];
  steps: number;
}

/** Live watch's bookkeeping. The caller saves `toSaved()` after every change. */
export class WatchState {
  // Project ids the orchestrator dispatched to and is now watching.
  readonly watched: Set<string> = new Set();
  // Last-seen agentBusy per project, to detect a busy→idle (turn finished) edge.
  private readonly prevBusy: Map<string, boolean> = new Map();
  // The report text each watched agent's last live-watch ping delivered, so the
  // same report never pings twice.
  private readonly pinged: Map<string, string> = new Map();
  // Auto-continuation steps since the last manual message — a runaway backstop.
  steps = 0;
  // True between firing a watch continuation and consuming its reply (so a reply
  // with no actions can end the watch — "plan complete").
  consumedContinuation = false;

  /** The toggle changed. Off forgets everything; on adopts any agent that's
   *  already running. */
  setEnabled(on: boolean, tabs: WatchTab[]): void {
    if (!on) {
      this.watched.clear();
      this.prevBusy.clear();
      this.steps = 0;
    } else {
      // Turning watch on mid-flight: adopt any agent that's already running, so a
      // task dispatched before flipping the toggle still gets followed.
      for (const p of tabs) {
        if (p.inFlight) {
          this.watched.add(p.id);
          this.prevBusy.set(p.id, true);
        }
      }
    }
  }

  /** Reconcile after a reload/crash: the busy→idle edge the watcher relies on can
   *  be lost if the component remounts while a watched agent runs (or finishes
   *  while we're gone). Restore the persisted watch set, re-seed prevBusy from the
   *  agents' REAL current state, and if a watched agent already went idle while we
   *  were away, return its name so the plan resumes now instead of stalling
   *  silently. Null when there is nothing to resume. */
  reconcile(saved: WatchSaved, tabs: WatchTab[]): string | null {
    if (!saved.ids.length) return null;
    this.steps = saved.steps;
    let finished: WatchTab | undefined;
    for (const p of tabs) {
      if (!saved.ids.includes(p.id)) continue;
      const busy = p.inFlight;
      this.watched.add(p.id);
      this.prevBusy.set(p.id, busy);
      // Idle + still in the watch set = its completion was never consumed.
      if (!busy && !finished) finished = p;
    }
    return finished ? finished.name : null;
  }

  /** Start watching a freshly-dispatched agent in live watch (follow to finish). */
  dispatched(id: string, enabled: boolean): void {
    if (!enabled) return;
    this.watched.add(id);
    this.prevBusy.set(id, true); // it's about to be busy
  }

  /** Stop pressed on this agent → drop it from live watch so the busy→idle edge
   *  the cancel produces doesn't fire a continuation that re-drives it. */
  userStopped(id: string): void {
    this.watched.delete(id);
    this.prevBusy.set(id, false); // consume the pending edge
  }

  /** Live watch: when a watched agent goes busy→idle, the name to continue the
   *  plan after (one continuation per settle), else null. The caller passes tabs
   *  read LIVE from the controllers, not the render-time `snaps` map. A dispatch
   *  is fired from the auto-run effect in THIS SAME commit, and runAgent flips
   *  agentBusy synchronously — but `snaps` was captured before that and still
   *  says idle. Combined with `dispatched`'s optimistic prev=true, the stale
   *  map manufactured a busy→idle edge the instant a task was sent, so every
   *  dispatch was immediately followed by a continuation about the PREVIOUS
   *  turn ("the dispatch didn't execute, re-sending" → "couldn't dispatch:
   *  agent busy"). The orchestrator was permanently one step behind.
   *  A turn whose Done gate is still running hasn't settled: its done
   *  counts, or turns into a failure, only once the gate answers. */
  scan(tabs: WatchTab[], o: { enabled: boolean; thinking: boolean }): string | null {
    for (const p of tabs) {
      if (!this.watched.has(p.id)) continue;
      const busy = p.inFlight;
      const prev = this.prevBusy.get(p.id) ?? false;
      // Preserve a busy→idle edge we can't act on yet: while the orchestrator is
      // mid-turn (thinking) we can't fire a continuation, so DON'T overwrite prev
      // — otherwise the edge is lost and that agent's completion goes unnoticed.
      // When thinking clears, this runs again and the edge fires then.
      if (prev && !busy && o.thinking) continue;
      this.prevBusy.set(p.id, busy);
      if (prev && !busy && o.enabled && !o.thinking) {
        // Ping only when the turn left a NEW report. A pause (usage limit, lost
        // login) resumes on its own and a ping would only invite a re-dispatch;
        // a turn that ended without a report, or with the same text as the one
        // already delivered, gives the orchestrator nothing to act on. Each of
        // those pings re-read its whole context: 46 of 121 in the epic ended
        // with no action.
        if (p.halted) continue;
        const report = p.report;
        if (!report || report.at < p.lastDispatchAt) continue;
        if (this.pinged.get(p.id) === report.text) continue;
        this.pinged.set(p.id, report.text);
        return p.name; // one continuation per settle
      }
    }
    return null;
  }

  /** A watched agent finished a turn and the assistant is about to be pinged. At
   *  the step cap the watch stops instead and the message says so. */
  beginContinuation(): { ok: true } | { ok: false; stopMessage: string } {
    if (this.steps >= MAX_AUTO_STEPS) {
      this.watched.clear();
      return {
        ok: false,
        stopMessage: `⏹️ Stopped live watch (limit of ${MAX_AUTO_STEPS} automatic steps). Say "continue" if you want more.`,
      };
    }
    this.steps += 1;
    this.consumedContinuation = true;
    return { ok: true };
  }

  /** The reply to a watch continuation landed. One that proposes no new step
   *  usually just means "nothing more to dispatch right now". Only treat it as
   *  plan-complete when NO watched agent is still running — otherwise the agents
   *  still in flight must stay in the watch set so their completion re-pings us.
   *  (Clearing it unconditionally here was the bug where remaining parallel
   *  agents finished into silence.) `stillRunning` counts a paused agent: it is
   *  still in flight, resumes on its own, and its report must still ping when it
   *  lands. */
  afterReply(actionCount: number, stillRunning: boolean): void {
    if (this.consumedContinuation) {
      this.consumedContinuation = false;
      if (actionCount === 0) {
        if (!stillRunning) {
          this.watched.clear();
          this.steps = 0;
        }
      }
    }
  }

  resetSteps(): void {
    this.steps = 0;
  }

  /** Reset orchestration runtime state (a fresh chat, or Stop). */
  clear(): void {
    this.watched.clear();
    this.prevBusy.clear();
    this.steps = 0;
    this.consumedContinuation = false;
  }

  /** How many watched agents are currently working — the compact live status. */
  watchingNow(tabs: WatchTab[]): number {
    return tabs.filter((p) => this.watched.has(p.id) && p.inFlight).length;
  }

  toSaved(): WatchSaved {
    return { ids: [...this.watched], steps: this.steps };
  }
}
