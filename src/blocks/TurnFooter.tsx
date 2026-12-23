import type { TurnEnd } from "../shell/ShellController";
import { fmtDuration } from "../util/duration";

const WORD = { finished: "Finished", stopped: "Stopped", failed: "Failed" };

/** The quiet line under the last block of an agent's turn. */
export function TurnFooter({ turn }: { turn: TurnEnd }) {
  const at = new Date(turn.at);
  return (
    <div className="mt-1.5 px-3 text-[11px] text-muted" title={at.toLocaleString()}>
      {WORD[turn.how]} {at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false })} after {fmtDuration(turn.ms)}
      {turn.tools > 0 && ` · ${turn.tools} tool ${turn.tools === 1 ? "call" : "calls"}`}
    </div>
  );
}
