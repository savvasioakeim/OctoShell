// "Is it actually doing something?" — the one question a pulsing dot can't
// answer. Vitals show what the agent is doing right now, how long the turn has
// run, and go amber then red when it has produced NOTHING for a while, with a
// way out (Stop, or Nudge: end the turn and ask the agent, in the same
// conversation, where it got to). The thresholds live in shell/agentStatus so
// the circuit board and this strip always agree on what "quiet" and "stuck"
// mean.
//
// It used to rotate a random verb every few seconds ("Moonwalking", "Herding
// cats"). That proved liveness and nothing else: the eye kept going back to a
// word that never carried information, which is worse than a steady one. Only
// the real activity, the clock and the colour change now.

import { useEffect, useState } from "react";
import { QUIET_MS, STATUS_COLOR, STUCK_MS, vitalityOf } from "../shell/agentStatus";
import { useAdapt } from "../util/usePalette";
import { Icon } from "../ui/icons";

/** Shown while the agent is thinking or writing with no tool open. */
const NO_TOOL = "Thinking";

/** A clock that re-renders every `intervalMs` while `on`. */
export function useNow(on: boolean, intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [on, intervalMs]);
  return now;
}

function fmtElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(s / 60);
  const h = Math.floor(m / 60);
  if (h > 0) return `${h}h ${String(m % 60).padStart(2, "0")}m`;
  return `${m}:${String(s % 60).padStart(2, "0")}`;
}

export function AgentVitals({
  label,
  startedAt,
  lastEventAt,
  activity,
  quietMs = QUIET_MS,
  stuckMs = STUCK_MS,
  onStop,
  onNudge,
  compact = false,
}: {
  /** Who is working ("claude", "orchestrator"). */
  label: string;
  /** When the turn started; null = not running (renders nothing). */
  startedAt: number | null;
  /** When the last byte of output arrived; null = nothing yet (counts from start). */
  lastEventAt: number | null;
  /** The running tool and its argument, e.g. "Bash: npm test". Null (or absent,
   *  as for the orchestrator's single blocking call) falls back to `NO_TOOL`. */
  activity?: string | null;
  quietMs?: number;
  stuckMs?: number;
  onStop?: () => void;
  /** Offered only once stuck: end the turn and ask for a status in the same conversation. */
  onNudge?: () => void;
  /** Title-row variant: status + clock only, no buttons. */
  compact?: boolean;
}) {
  const running = startedAt != null;
  const now = useNow(running);
  // The working dot is the shared "active" status blue, adapted to the window
  // the same way WorkingNode does it, so a light theme can still see it.
  const activeDot = useAdapt()(STATUS_COLOR.active, 2.2);
  if (!running) return null;

  const elapsed = now - startedAt;
  const silent = now - (lastEventAt ?? startedAt);
  const vitality = vitalityOf(lastEventAt ?? startedAt, now, quietMs, stuckMs);
  const doing = activity || NO_TOOL;

  const tone =
    vitality === "stuck" ? "text-rose-300" : vitality === "quiet" ? "text-amber-300" : "text-accent";
  const dot =
    vitality === "stuck" ? "bg-rose-400" : vitality === "quiet" ? "bg-amber-400 animate-pulse" : "animate-pulse";

  return (
    <span className="flex min-w-0 items-center gap-2" title={`${label} · running ${fmtElapsed(elapsed)} · last output ${fmtElapsed(silent)} ago`}>
      <span
        className={`inline-block h-2 w-2 shrink-0 rounded-full ${dot}`}
        style={vitality === "working" ? { background: activeDot } : undefined}
      />
      {/* A long command shortens to "…" rather than pushing the clock and the
          buttons out of the row; hovering shows all of it. */}
      <span className={`min-w-0 truncate ${tone}`} title={doing}>
        {vitality === "stuck"
          ? `No output for ${fmtElapsed(silent)} — stuck?`
          : vitality === "quiet"
            ? `${doing} — quiet for ${fmtElapsed(silent)}`
            : doing}
      </span>
      <span className="shrink-0 tabular-nums text-muted">{fmtElapsed(elapsed)}</span>
      {!compact && vitality === "stuck" && onNudge && (
        <button
          onClick={onNudge}
          title="End this turn and ask the agent, in the same conversation, where it got to — then it continues"
          className="inline-flex shrink-0 items-center gap-1.5 rounded-sm border border-amber-400/50 bg-amber-500/15 px-1.5 py-0.5 text-[11px] font-medium text-amber-200 hover:bg-amber-500/25"
        >
          <Icon name="rotate-cw" className="h-3 w-3" /> Nudge
        </button>
      )}
      {!compact && onStop && (
        <button
          onClick={onStop}
          title="Stop"
          className="flex shrink-0 items-center gap-1 rounded-sm border border-red-400/50 bg-red-500/15 px-1.5 py-0.5 text-[11px] font-medium text-red-300 hover:bg-red-500/25"
        >
          <Icon name="square" className="h-3 w-3" /> Stop
        </button>
      )}
    </span>
  );
}
