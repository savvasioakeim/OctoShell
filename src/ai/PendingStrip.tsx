/** What the orchestrator is waiting on you for, pinned between its feed and
 *  its input. The cards themselves scroll away while it keeps talking, and a
 *  dispatch that needed a click was easy to lose that way. Each row names the
 *  action, jumps to its card on click, and can be settled right here. */

import { useState } from "react";
import { Icon, type IconName } from "../ui/icons";

/** Rows shown before the list folds. Enough to hold a fan-out, short enough
 *  that the strip never eats the conversation. */
const VISIBLE = 8;

/** The signature marks, drawn in the logo gradient wherever they appear. */
const BRAND: ReadonlySet<IconName> = new Set(["orchestrator", "agent", "worktree", "strategy", "qa", "qa-tabs", "shell"]);

export interface PendingItem {
  key: string;
  icon: IconName;
  label: string;
  /** `error`: the action was tried and failed; jump shows why. */
  state: "pending" | "error";
  /** May "Run all" include this? False for anything that needs a person at the
   *  screen (a QA pass). */
  batchable?: boolean;
  /** Hover text for the row, when the jump goes somewhere other than a card. */
  title?: string;
  /** What the tick does, for its tooltip. */
  confirmLabel?: string;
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
      <div className="mb-1 flex items-center gap-2 text-[11px] font-medium text-muted">
        <span className="tabular-nums">Waiting on you: {items.length}</span>
        {older > 0 && (
          <button
            onClick={() => setExpanded((v) => !v)}
            className="rounded-sm px-1 py-0.5 text-muted hover:bg-edge hover:text-gray-200"
          >
            {expanded ? "show fewer" : `+${older} older`}
          </button>
        )}
        {runnable.length > 1 && onRunAll && (
          <button
            onClick={() => onRunAll(runnable)}
            title={expanded ? "Run every action listed" : `Run the ${runnable.length} shown — older ones stay put`}
            className="ml-auto inline-flex items-center gap-1.5 rounded-sm bg-accent/20 px-1.5 py-0.5 text-accent hover:bg-accent/30"
          >
            <Icon name="play" className="h-3 w-3" /> Run all ({runnable.length})
          </button>
        )}
      </div>
      {/* The gutter keeps the row's buttons clear of the scrollbar, which on
          macOS draws over the content unless room is held for it. */}
      <ul className={`space-y-1 overflow-y-auto overflow-x-hidden [scrollbar-gutter:stable] ${expanded ? "max-h-56" : "max-h-28"}`}>
        {shown.map((it) => (
          <li key={it.key} className="flex items-center gap-1.5">
            <button
              onClick={it.onJump}
              title={it.title ?? `${it.label}. Click to show it in the conversation.`}
              className={`flex min-w-0 flex-1 items-center gap-1.5 rounded-sm px-1.5 py-1 text-left hover:bg-edge/60 ${
                it.state === "error" ? "text-red-300" : "text-gray-200"
              }`}
            >
              <Icon name={it.icon} brand={BRAND.has(it.icon)} className="h-3.5 w-3.5" />
              <span className="truncate">{it.label}</span>
              <Icon name="arrow-up" className="ml-auto h-3 w-3 text-muted" />
            </button>
            {it.state === "pending" && it.onConfirm && (
              <button onClick={it.onConfirm} title={it.confirmLabel ?? "Confirm"} aria-label={it.confirmLabel ?? "Confirm"} className="grid h-6 w-6 shrink-0 place-items-center rounded-sm bg-accentfill text-onaccent hover:bg-accentfill/80">
                <Icon name="check" className="h-3 w-3" />
              </button>
            )}
            {it.onDismiss && (
              <button onClick={it.onDismiss} title="Dismiss" aria-label="Dismiss" className="grid h-6 w-6 shrink-0 place-items-center rounded-sm border border-edge text-muted hover:bg-edge hover:text-gray-200">
                <Icon name="x" className="h-3 w-3" />
              </button>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
