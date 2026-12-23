// Shared agent/project status, used by both the circuit board (ProjectSidebar)
// and the orchestrator's Agents panel (AiSidebar) so they always agree on what a
// project is doing and render it the same colour.

import type { ShellSnapshot } from "./ShellController";

export type AgentStatus = "idle" | "active" | "quiet" | "stuck" | "waiting" | "blocked" | "done" | "error";

/** A running agent that has produced nothing for this long is "quiet" (amber):
 *  usually a long tool call or a slow model, worth a glance. Deliberately
 *  generous — a big build or a large file read is normal work, and a strip that
 *  goes amber during normal work is a strip nobody reads. */
export const QUIET_MS = 90_000;
/** …and for this long it is "stuck" (red): time to Stop or Nudge. A hung agent
 *  used to look exactly like a busy one until someone pressed Stop. */
export const STUCK_MS = 240_000;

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
 *  the last finished command, or of the last agent turn when agent output is
 *  newer (the last tool block before any turn ended this session). Pass `now` from a ticker so the quiet
 *  and stuck states advance while nothing else changes. */
export function statusOf(s?: ShellSnapshot, now = Date.now()): AgentStatus {
  if (!s) return "idle";
  if (s.agentBusy) {
    // Waiting for room isn't silence: it hasn't started yet.
    if (s.agentQueued) return "active";
    const last = s.agentLastEventAt ?? s.agentStartedAt;
    if (last != null) {
      const v = vitalityOf(last, now);
      if (v !== "working") return v;
    }
    return "active";
  }
  if (s.busy) return "active";
  // The Done gate: its Tests command is still work on the turn, and a failure
  // is the turn's outcome, whatever the last tool did.
  if (s.agentDoneGate?.state === "running") return "active";
  if (s.agentDoneGate?.state === "failed") return "error";
  // Restored history is not this session's outcome. A project you have not
  // worked in since the app started is idle, whatever its last block says: the
  // alternative paints every project red on launch, because quitting the app
  // kills every shell and the exit lands in the history as a failure.
  if (!s.touched) return "idle";
  for (let i = s.blocks.length - 1; i >= 0; i--) {
    const b = s.blocks[i];
    // The agent's turn decides, once one has ended in this session: a tool call
    // that failed inside a turn the agent then finished isn't a failed turn.
    // A turn that ended on WAITING with nothing left to wake it (the strip's
    // "Waiting on you"), or on BLOCKED, isn't done either.
    if (b.kind !== "command" && s.agentLastTurnFailed !== null) {
      if (s.agentLastTurnFailed) return "error";
      if (s.agentWaiting) return "waiting";
      if (s.agentBlocked) return "blocked";
      return "done";
    }
    if (b.kind === "command" || b.kind === "agentTool") {
      if (b.status === "error") return "error";
      if (b.status === "success") return "done";
      return "idle";
    }
  }
  return "idle";
}

/** Ended its turn on something only you can settle: waiting on you, or blocked. */
export function needsYou(st: AgentStatus): boolean {
  return st === "waiting" || st === "blocked";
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
  waiting: "#fbbf24", // amber: the turn ended waiting on you (quiet's colour, the word tells them apart)
  blocked: "#fbbf24", // amber: the turn ended blocked
  done: "#4ade80", // green — last action succeeded
  error: "#f87171", // red   — last action failed
};

export const STATUS_LABEL: Record<AgentStatus, string> = {
  idle: "idle",
  active: "working",
  quiet: "working, quiet for a while",
  stuck: "no output for a long time — stuck?",
  waiting: "waiting on you",
  blocked: "blocked",
  done: "done",
  error: "error",
};

/** Compact English labels for tight UI (the orchestrator's Agents panel rows). */
export const STATUS_SHORT: Record<AgentStatus, string> = {
  idle: "idle",
  active: "working",
  quiet: "quiet",
  stuck: "stuck?",
  waiting: "waiting",
  blocked: "blocked",
  done: "done",
  error: "error",
};

/** Sort weight so the panel floats what matters: stuck → working → quiet → error → waiting/blocked → done → idle. */
export const STATUS_ORDER: Record<AgentStatus, number> = {
  stuck: 0,
  active: 1,
  quiet: 2,
  error: 3,
  waiting: 4,
  blocked: 4,
  done: 5,
  idle: 6,
};

// ---- what the agent is doing right now ----

/** Longest tool detail we show inline; past this the strip starts pushing the
 *  buttons off the row. */
const DETAIL_MAX = 44;

function clip(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > DETAIL_MAX ? `${line.slice(0, DETAIL_MAX - 1)}…` : line;
}

/** The tail of a path — a full absolute path is all prefix and no information. */
function tail(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.slice(-2).join("/") || path;
}

/** The tool's argument in the shape a human scans for: the command for Bash, the
 *  file for the file tools, the pattern for the search tools. `toolInput` is raw
 *  text for Bash and pretty-printed JSON otherwise (see AgentToolBlock). */
function detailOf(toolName: string, toolInput: string): string {
  if (toolName === "Bash") return clip(toolInput);
  let args: Record<string, unknown>;
  try {
    args = JSON.parse(toolInput) as Record<string, unknown>;
  } catch {
    return clip(toolInput);
  }
  const path = args.file_path ?? args.path ?? args.notebook_path;
  if (typeof path === "string") return tail(path);
  for (const key of ["command", "pattern", "query", "url", "prompt", "description"]) {
    const v = args[key];
    if (typeof v === "string" && v.trim()) return clip(v);
  }
  return "";
}

/** A one-line "here is what it is doing" for the vitals strip: the running tool
 *  and its argument. Replaces the rotating nonsense-verb this used to show —
 *  a changing word proved liveness and nothing else, and re-reading it every few
 *  seconds only to learn nothing is worse than silence. */
export function describeToolActivity(toolName: string, toolInput: string): string {
  const detail = detailOf(toolName, toolInput);
  return detail ? `${toolName}: ${detail}` : toolName;
}
