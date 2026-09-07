// Shared agent/project status, used by both the circuit board (ProjectSidebar)
// and the orchestrator's Agents panel (AiSidebar) so they always agree on what a
// project is doing and render it the same colour.

import type { ShellSnapshot } from "./ShellController";

export type AgentStatus = "idle" | "active" | "quiet" | "stuck" | "done" | "error";

/** A running agent that has produced nothing for this long is "quiet" (amber):
 *  usually a long tool call or a slow model, worth a glance. */
export const QUIET_MS = 45_000;
/** …and for this long it is "stuck" (red): time to Stop or Nudge. A hung agent
 *  used to look exactly like a busy one until someone pressed Stop. */
export const STUCK_MS = 120_000;

export type Vitality = "working" | "quiet" | "stuck";

/** How alive a running turn looks, from when its last output arrived. */
export function vitalityOf(lastEventAt: number, now: number, quietMs = QUIET_MS, stuckMs = STUCK_MS): Vitality {
  const silent = now - lastEventAt;
  if (silent >= stuckMs) return "stuck";
  if (silent >= quietMs) return "quiet";
  return "working";
}

/** Derive a project's status from its latest snapshot: running now → active
 *  (or quiet / stuck by how long it has been silent), otherwise the outcome of
 *  the last finished command/tool block. Pass `now` from a ticker so the quiet
 *  and stuck states advance while nothing else changes. */
export function statusOf(s?: ShellSnapshot, now = Date.now()): AgentStatus {
  if (!s) return "idle";
  if (s.agentBusy) {
    const last = s.agentLastEventAt ?? s.agentStartedAt;
    if (last != null) {
      const v = vitalityOf(last, now);
      if (v !== "working") return v;
    }
    return "active";
  }
  if (s.busy) return "active";
  for (let i = s.blocks.length - 1; i >= 0; i--) {
    const b = s.blocks[i];
    if (b.kind === "command" || b.kind === "agentTool") {
      if (b.status === "error") return "error";
      if (b.status === "success") return "done";
      return "idle";
    }
  }
  return "idle";
}

/** The "is it running" family, for filters that only care about busy vs not. */
export function isRunning(st: AgentStatus): boolean {
  return st === "active" || st === "quiet" || st === "stuck";
}

export const STATUS_COLOR: Record<AgentStatus, string> = {
  idle: "#4b5066", // gray  — nothing running
  active: "#82AAFF", // blue  — shell/agent working
  quiet: "#fbbf24", // amber — running, but silent for a while
  stuck: "#fb7185", // rose  — running, silent for too long
  done: "#4ade80", // green — last action succeeded
  error: "#f87171", // red   — last action failed
};

export const STATUS_LABEL: Record<AgentStatus, string> = {
  idle: "idle",
  active: "working",
  quiet: "working, quiet for a while",
  stuck: "no output for a long time — stuck?",
  done: "done",
  error: "error",
};

/** Compact English labels for tight UI (the orchestrator's Agents panel rows). */
export const STATUS_SHORT: Record<AgentStatus, string> = {
  idle: "idle",
  active: "working",
  quiet: "quiet",
  stuck: "stuck?",
  done: "done",
  error: "error",
};

/** Sort weight so the panel floats what matters: stuck → working → quiet → error → done → idle. */
export const STATUS_ORDER: Record<AgentStatus, number> = {
  stuck: 0,
  active: 1,
  quiet: 2,
  error: 3,
  done: 4,
  idle: 5,
};
