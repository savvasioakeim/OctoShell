/** What the orchestrator is waiting on you for, pinned between its feed and
 *  its input. The cards themselves scroll away while it keeps talking, and a
 *  dispatch that needed a click was easy to lose that way. Each row names the
 *  action, jumps to its card on click, and can be settled right here. */

import { useState } from "react";

/** Rows shown before the list folds. Enough to hold a fan-out, short enough
 *  that the strip never eats the conversation. */
const VISIBLE = 8;

export interface PendingItem {
  key: string;
  icon: string;
  label: string;
  /** `error`: the action was tried and failed; jump shows why. */
  state: "pending" | "error";
  /** May "Run all" include this? False for anything that needs a person at the
   *  screen (a QA pass). */
  batchable?: boolean;
  /** Show the whole label over several lines: a question is no use cut off. */
  wrap?: boolean;
  onJump: () => void;
  onConfirm?: () => void;
  onDismiss?: () => void;
}

export function PendingStrip({ items, onRunAll }: { items: PendingItem[]; onRunAll?: (items: PendingItem[]) => void }) {
  const [expanded, setExpanded] = useState(false);
  if (items.length === 0) return null;

  // Newest first, because the thing that just arrived is the thing you are
  // deciding about; the rest fold away until asked for.
  const ordered = [...items].reverse();
  const older = Math.max(0, ordered.length - VISIBLE);
  const shown = expanded ? ordered : ordered.slice(0, VISIBLE);

  // "Run all" is for actions the app can carry out on its own, and only for the
  // rows you can actually see: firing something folded out of sight is how ten
  // agents land on three worktrees. A QA offer is never included — it opens a
  // window and waits for a person.
  const runnable = shown.filter((i) => i.state === "pending" && i.onConfirm && i.batchable);

  return (
    <div className="shrink-0 border-t border-edge bg-panel/60 px-2 py-1.5 text-xs">
      <div className="mb-1 flex items-center gap-2 text-[10px] font-semibold uppercase tracking-wider text-muted">
        <span>Waiting on you · {items.length}</span>
        {older > 0 && (
          <button
            onClick={() => setExpanded((v) => !v)}
            className="rounded-sm px-1 py-0.5 normal-case tracking-normal text-muted hover:bg-edge hover:text-gray-200"
          >
            {expanded ? "show fewer" : `+${older} older`}
          </button>
        )}
        {runnable.length > 1 && onRunAll && (
          <button
            onClick={() => onRunAll(runnable)}
            title={expanded ? "Run every action listed" : `Run the ${runnable.length} shown — older ones stay put`}
            className="ml-auto rounded-sm bg-accent/20 px-1.5 py-0.5 normal-case tracking-normal text-accent hover:bg-accent/30"
          >
            ▶ Run all ({runnable.length})
          </button>
        )}
      </div>
      <ul className={`space-y-1 overflow-y-auto ${expanded ? "max-h-56" : "max-h-28"}`}>
        {shown.map((it) => (
          <li key={it.key} className="flex items-center gap-1.5">
            <button
              onClick={it.onJump}
              title="Show this in the conversation"
              className={`flex min-w-0 flex-1 gap-1.5 rounded-sm px-1.5 py-1 text-left hover:bg-edge/60 ${it.wrap ? "items-start" : "items-center"} ${
                it.state === "error" ? "text-red-300" : "text-gray-200"
              }`}
            >
              <span className="shrink-0">{it.icon}</span>
              <span className={it.wrap ? "min-w-0 break-words" : "truncate"}>{it.label}</span>
              <span className="ml-auto shrink-0 text-[10px] text-muted">↑</span>
            </button>
            {it.state === "pending" && it.onConfirm && (
              <button onClick={it.onConfirm} className="shrink-0 rounded-sm bg-accentfill px-2 py-1 text-[11px] font-semibold text-onaccent hover:bg-accentfill/80">
                ✓
              </button>
            )}
            {it.onDismiss && (
              <button onClick={it.onDismiss} title="Dismiss" className="shrink-0 rounded-sm border border-edge px-1.5 py-1 text-[11px] text-muted hover:bg-edge hover:text-gray-200">
                ✕
              </button>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
