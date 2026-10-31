import { useRef } from "react";
import { useDismiss } from "../util/useDismiss";
import { dismissAwayCard, useAwayCard, type AwayTab, type TurnRecord } from "./recaps";
import { fmtDuration, fmtTime } from "../blocks/AgentBlock";

/** Turns shown per tab; older ones fold into a count. */
const TURNS_SHOWN = 3;

/** "While you were away": floats over the workspace until dismissed (its
 *  button or Escape; a click elsewhere leaves it). A tab's name opens that tab. */
export function AwayCard({ onOpen }: { onOpen: (tabId: string) => void }) {
  const card = useAwayCard();
  const box = useRef<HTMLDivElement>(null);
  useDismiss(card !== null, box, dismissAwayCard, { outside: false });
  if (!card) return null;
  return (
    <div
      ref={box}
      role="dialog"
      aria-label="While you were away"
      className="absolute left-1/2 top-3 z-30 flex max-h-[70%] w-[min(560px,calc(100%-2rem))] -translate-x-1/2 flex-col overflow-hidden rounded-xl border border-edge bg-card shadow-2xl"
    >
      <div className="flex items-center gap-2 border-b border-edge/70 px-4 py-2.5">
        <h2 className="text-sm font-semibold text-gray-100">While you were away</h2>
        <span className="text-xs text-muted">
          {fmtDuration(card.back - card.since)} away, back at {fmtTime(card.back)}
        </span>
        <button
          onClick={dismissAwayCard}
          className="ml-auto rounded-sm px-2 py-0.5 text-xs text-muted hover:bg-edge hover:text-gray-100"
        >
          Dismiss
        </button>
      </div>
      <div className="space-y-3 overflow-y-auto px-4 py-3">
        {card.tabs.map((t) => (
          <AwayTabRow key={t.id} tab={t} onOpen={() => onOpen(t.id)} />
        ))}
      </div>
    </div>
  );
}

function AwayTabRow({ tab, onOpen }: { tab: AwayTab; onOpen: () => void }) {
  const finished = tab.turns.length;
  const shown = tab.turns.slice(-TURNS_SHOWN);
  const summary = [
    finished ? `${finished} ${finished === 1 ? "turn" : "turns"} finished` : "",
    tab.running ? "still working" : "",
    tab.workedMs > 0 ? `worked ${fmtDuration(tab.workedMs)}` : "",
  ].filter(Boolean);
  return (
    <div className="text-[12px] leading-relaxed">
      <div className="flex items-baseline gap-2">
        <button onClick={onOpen} className="font-semibold text-gray-100 hover:text-accent" title="Open this tab">
          {tab.name}
        </button>
        <span className="text-muted">{summary.join(" · ")}</span>
      </div>
      <ul className="mt-0.5 space-y-0.5 border-l border-edge pl-3">
        {finished > shown.length && <li className="text-muted">{finished - shown.length} earlier {finished - shown.length === 1 ? "turn" : "turns"} not shown</li>}
        {shown.map((r) => (
          <TurnLine key={r.finishedAt} turn={r} />
        ))}
        {tab.waiting.map((w, i) => (
          <li key={i} className="text-amber-300">
            {w}
          </li>
        ))}
        {tab.recap !== undefined && (
          <li className="text-gray-300">
            <span className="mr-1.5 font-semibold text-accent">Recap</span>
            {tab.recap ?? <span className="text-muted">Getting it…</span>}
          </li>
        )}
      </ul>
    </div>
  );
}

function TurnLine({ turn }: { turn: TurnRecord }) {
  if (turn.failed) {
    return <li className="text-red-300">Stopped early{turn.error ? `: ${turn.error}` : "."}</li>;
  }
  return (
    <li className="text-gray-300">
      {turn.status && <span className="mr-1.5 font-mono text-[11px] text-muted">STATUS: {turn.status}</span>}
      {turn.sentence ?? <span className="text-muted">Finished at {fmtTime(turn.finishedAt)}</span>}
    </li>
  );
}
