// Shared agent/project status, used by both the circuit board (ProjectSidebar)
// and the orchestrator's Agents panel (AiSidebar) so they always agree on what a
// project is doing and render it the same colour.

import type { Block, ShellSnapshot } from "./ShellController";

export type AgentStatus = "idle" | "waiting" | "active" | "done" | "error";

/** Its agent is working, or the work it just handed in is being checked. */
export function atWork(s?: ShellSnapshot): boolean {
  return !!s && (s.agentBusy || !!s.agentChecking);
}

/** How the agent's turn that ends at this block went. An agent can finish its answer after
 *  the last thing it tried has failed: that is an error too. */
function turnOutcome(blocks: readonly Block[], end: number): AgentStatus {
  const how = blocks[end].turn?.how;
  if (how === "failed") return "error";
  if (how !== "finished") return "idle";
  for (let i = end; i >= 0 && (i === end || !blocks[i].turn); i--) {
    const b = blocks[i];
    if (b.kind === "agentTool") return b.status === "error" ? "error" : "done";
  }
  return "done";
}

/** How the agent's last turn went, whatever ran in the terminal since. */
export function lastTurnOutcome(blocks: readonly Block[]): AgentStatus {
  for (let i = blocks.length - 1; i >= 0; i--) if (blocks[i].turn) return turnOutcome(blocks, i);
  return "idle";
}

/** Derive a project's status from its latest snapshot: asking the user → waiting, running now → active,
 *  otherwise the outcome of the last finished command/tool block. */
export function statusOf(s?: ShellSnapshot): AgentStatus {
  if (!s) return "idle";
  if (s.agentNeedsInput) return "waiting";
  if (atWork(s) || s.busy) return "active";
  // Restored history is not this session's outcome. A project you have not
  // worked in since the app started is idle, whatever its last block says: the
  // alternative paints every project red on launch, because quitting the app
  // kills every shell and the exit lands in the history as a failure.
  if (!s.touched) return "idle";
  for (let i = s.blocks.length - 1; i >= 0; i--) {
    const b = s.blocks[i];
    if (b.turn) return turnOutcome(s.blocks, i);
    if (b.kind === "command" || b.kind === "agentTool") {
      if (b.status === "error") return "error";
      if (b.status === "success") return "done";
      return "idle";
    }
  }
  return "idle";
}

export const STATUS_COLOR: Record<AgentStatus, string> = {
  idle: "#4b5066", // gray  — nothing running
  waiting: "#fbbf24", // amber — asks the user before it goes on
  active: "#82AAFF", // blue  — shell/agent working
  done: "#4ade80", // green — last action succeeded
  error: "#f87171", // red   — last action failed
};

export const STATUS_LABEL: Record<AgentStatus, string> = {
  idle: "idle",
  waiting: "waiting for you",
  active: "working",
  done: "done",
  error: "error",
};

/** Compact English labels for tight UI (the orchestrator's Agents panel rows). */
export const STATUS_SHORT: Record<AgentStatus, string> = {
  idle: "idle",
  waiting: "waiting for you",
  active: "working",
  done: "done",
  error: "error",
};

/** Sort weight so the panel floats what matters: waiting → working → error → done → idle. */
export const STATUS_ORDER: Record<AgentStatus, number> = {
  waiting: 0,
  active: 1,
  error: 2,
  done: 3,
  idle: 4,
};
