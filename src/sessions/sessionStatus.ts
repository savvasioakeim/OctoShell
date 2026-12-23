// A chat's status and counts, from its turn state and its tabs' agents. Pure.

import type { SessionCounts, SessionStatus } from "./sessionTypes.ts";

export interface AgentInput {
  busy: boolean;
  /** An approval or a question is open. */
  needsInput: boolean;
  /** The last turn ended on WAITING with nothing left to wake it. */
  waiting: boolean;
  /** The last turn ended on BLOCKED. */
  blocked: boolean;
}

export interface StatusInput {
  thinking: boolean;
  lastTurnFailed: boolean;
  parked: boolean;
  /** The chat's action cards nobody has confirmed or dismissed. */
  pendingConfirms: number;
  agents: AgentInput[];
}

/** Waiting (a card to confirm, a parked turn, or an agent that needs you)
 *  beats thinking (a turn, or any agent busy), which beats error (the last
 *  turn failed), which beats idle. Each agent counts once: one that needs you
 *  counts as waiting even while its turn is still running. */
export function deriveStatus(i: StatusInput): { status: SessionStatus; counts: SessionCounts } {
  let agentsRunning = 0;
  let agentsWaiting = 0;
  for (const a of i.agents) {
    if (a.needsInput || a.waiting || a.blocked) agentsWaiting++;
    else if (a.busy) agentsRunning++;
  }
  const status: SessionStatus =
    i.pendingConfirms > 0 || i.parked || agentsWaiting > 0
      ? "waiting"
      : i.thinking || agentsRunning > 0
        ? "thinking"
        : i.lastTurnFailed
          ? "error"
          : "idle";
  return { status, counts: { agentsRunning, agentsWaiting, tabs: i.agents.length } };
}
