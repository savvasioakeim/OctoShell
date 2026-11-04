// The permanent way into QA: a header button with the history behind it.

import { useRef, useState } from "react";
import { useDismiss } from "../util/useDismiss";
import { qaHistory, tally, useQaHistory, type QaSession } from "./qaHistory";
import { Icon } from "../ui/icons";

function ago(ts: number): string {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

/** `labelClass` and `className` let a narrow host hide the word and square the icon. */
export function QaHistoryButton({ onOpen, inThisChat, labelClass = "", className = "" }: {
  onOpen: (s: QaSession) => void;
  /** Whether a QA came from the chat in front. The badge counts those, and the
   *  list shows them first, with the other chats' under their own heading. */
  inThisChat: (s: QaSession) => boolean;
  labelClass?: string;
  className?: string;
}) {
  const all = useQaHistory();
  const mine = all.filter(inThisChat);
  const others = all.filter((s) => !inThisChat(s));
  const sessions = [...mine, ...others];
  const [pos, setPos] = useState<{ top: number; right: number } | null>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  // The backdrop below takes outside clicks; this adds Escape and hands focus back.
  useDismiss(pos !== null, list, () => setPos(null), { outside: false });

  // Sessions nobody has reviewed yet — what the badge is for.
  const unreviewed = mine.filter((s) => s.results === null).length;

  const toggle = () => {
    if (pos) return setPos(null);
    const r = btn.current?.getBoundingClientRect();
    // Fixed, not absolute: the header strip clips its overflow.
    if (r) setPos({ top: r.bottom + 4, right: Math.max(8, window.innerWidth - r.right) });
  };

  return (
    <>
      <button
        ref={btn}
        onClick={toggle}
        title="QA this chat proposed, with your verdicts. Other chats' QA is further down the list."
        aria-label="QA"
        className={`inline-flex h-[round(1.5rem,2px)] shrink-0 items-center gap-1 rounded-sm border px-1.5 text-[10px] transition-colors ${className} ${
          pos
            ? "border-emerald-400/60 bg-emerald-500/15 text-gray-100"
            : "border-emerald-500/40 text-muted hover:bg-emerald-500/15 hover:text-gray-200"
        }`}
      >
        <Icon name="qa" brand className="h-4 w-4" />
        <span className={labelClass}>QA</span>
        {unreviewed > 0 && (
          <span className="rounded-sm bg-emerald-500/30 px-1 text-[9px] font-semibold text-emerald-100">{unreviewed}</span>
        )}
      </button>

      {pos && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setPos(null)} />
          <div
            ref={list}
            className="fixed z-50 max-h-[60vh] w-80 overflow-y-auto rounded-lg border border-edge bg-panel py-1 text-xs shadow-xl"
            style={{ top: pos.top, right: pos.right }}
          >
            <div className="px-3 py-1 text-[10px] uppercase tracking-wider text-muted">QA history</div>
            {sessions.length === 0 && (
              <p className="px-3 py-2 leading-relaxed text-muted">
                Nothing yet. QA the orchestrator proposes lands here, and so does "QA this worktree" from a
                project's right-click menu.
              </p>
            )}
            {sessions.map((s, i) => {
              const t = tally(s);
              return (
                <div key={s.id}>
                {i === mine.length && (
                  <div className={`px-3 py-1 text-[10px] uppercase tracking-wider text-muted ${i > 0 ? "mt-1 border-t border-edge pt-2" : ""}`}>Other chats</div>
                )}
                <div className="group flex items-center gap-2 px-2 py-1.5 hover:bg-edge">
                  <button
                    className="min-w-0 flex-1 text-left"
                    onClick={() => {
                      setPos(null);
                      onOpen(s);
                    }}
                  >
                    <span className="block truncate text-gray-200">{s.title}</span>
                    <span className="mt-0.5 flex items-center gap-2 text-[10px] text-muted">
                      <span>
                        {s.items.length} item{s.items.length === 1 ? "" : "s"} · {ago(s.updatedAt)}
                      </span>
                      {s.results === null ? (
                        <span className="text-emerald-300">not reviewed</span>
                      ) : (
                        <>
                          {t.approved > 0 && <span className="inline-flex items-center gap-0.5 text-emerald-300"><Icon name="circle-check" className="h-3 w-3" /> {t.approved}</span>}
                          {t.declined > 0 && <span className="inline-flex items-center gap-0.5 text-red-300"><Icon name="circle-x" className="h-3 w-3" /> {t.declined}</span>}
                          {t.pending > 0 && <span>· {t.pending} open</span>}
                        </>
                      )}
                    </span>
                  </button>
                  <button
                    onClick={() => qaHistory.remove(s.id)}
                    title="Remove from history"
                    className="shrink-0 rounded-sm px-1 text-muted opacity-0 hover:text-red-300 focus-visible:opacity-100 group-hover:opacity-100"
                  >
                    <Icon name="trash-2" className="h-3.5 w-3.5" />
                  </button>
                </div>
                </div>
              );
            })}
          </div>
        </>
      )}
    </>
  );
}
