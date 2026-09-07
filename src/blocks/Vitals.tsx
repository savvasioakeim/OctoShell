// "Is it actually doing something?" — the one question a pulsing dot can't
// answer. Vitals show a live verb, how long the turn has run, and go amber then
// red when the agent has produced NOTHING for a while, with a way out (Stop, or
// Nudge: end the turn and ask the agent, in the same conversation, where it got
// to). The thresholds live in shell/agentStatus so the circuit board and this
// strip always agree on what "quiet" and "stuck" mean.

import { useEffect, useMemo, useState } from "react";
import { QUIET_MS, STUCK_MS, vitalityOf } from "../shell/agentStatus";

/** Rotating verbs, in the spirit of the CLI's own "Moonwalking…". Playful on
 *  purpose: a changing word is a sign of life you notice from the corner of an
 *  eye, a static "thinking…" is not. */
const VERBS = [
  "Moonwalking", "Brewing", "Untangling", "Pondering", "Tinkering", "Sketching",
  "Spelunking", "Juggling", "Percolating", "Hatching", "Scheming", "Noodling",
  "Herding cats", "Polishing", "Rummaging", "Whirring", "Composing", "Simmering",
  "Plotting", "Wrangling", "Kneading", "Orbiting", "Doodling", "Fermenting",
];
/** How long one verb stays on screen. */
const VERB_MS = 4000;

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
  quietMs?: number;
  stuckMs?: number;
  onStop?: () => void;
  /** Offered only once stuck: end the turn and ask for a status in the same conversation. */
  onNudge?: () => void;
  /** Title-row variant: verb + clock only, no buttons. */
  compact?: boolean;
}) {
  const running = startedAt != null;
  const now = useNow(running);
  // A per-mount offset so two agents side by side don't chant the same verb.
  const seed = useMemo(() => Math.floor(Math.random() * VERBS.length), []);
  if (!running) return null;

  const elapsed = now - startedAt;
  const silent = now - (lastEventAt ?? startedAt);
  const vitality = vitalityOf(lastEventAt ?? startedAt, now, quietMs, stuckMs);
  const verb = VERBS[(seed + Math.floor(elapsed / VERB_MS)) % VERBS.length];

  const tone =
    vitality === "stuck" ? "text-rose-300" : vitality === "quiet" ? "text-amber-300" : "text-accent";
  const dot =
    vitality === "stuck" ? "bg-rose-400" : vitality === "quiet" ? "bg-amber-400 animate-pulse" : "bg-[#82AAFF] animate-pulse";

  return (
    <span className="flex shrink-0 items-center gap-2" title={`${label} · running ${fmtElapsed(elapsed)} · last output ${fmtElapsed(silent)} ago`}>
      <span className={`inline-block h-2 w-2 shrink-0 rounded-full ${dot}`} />
      <span className={tone}>
        {vitality === "stuck"
          ? `No output for ${fmtElapsed(silent)} — stuck?`
          : vitality === "quiet"
            ? `${verb}… quiet for ${fmtElapsed(silent)}`
            : `${verb}…`}
      </span>
      <span className="tabular-nums text-muted">{fmtElapsed(elapsed)}</span>
      {!compact && vitality === "stuck" && onNudge && (
        <button
          onClick={onNudge}
          title="End this turn and ask the agent, in the same conversation, where it got to — then it continues"
          className="rounded border border-amber-400/50 bg-amber-500/15 px-1.5 py-0.5 text-[11px] font-medium text-amber-200 hover:bg-amber-500/25"
        >
          ↻ Nudge
        </button>
      )}
      {!compact && onStop && (
        <button
          onClick={onStop}
          title="Stop"
          className="flex items-center gap-1 rounded border border-red-400/50 bg-red-500/15 px-1.5 py-0.5 text-[11px] font-medium text-red-300 hover:bg-red-500/25"
        >
          ■ Stop
        </button>
      )}
    </span>
  );
}
