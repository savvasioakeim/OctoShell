import { useState } from "react";
import type { ProjectTab } from "./ProjectSidebar";

/** The open projects this chat does not have. They keep running, so they are always
 *  in sight here. An empty chat has the list open, and it stays so while you pick. */
export function OtherList({ list, empty, onAdd, onClose }: { list: ProjectTab[]; empty: boolean; onAdd: (id: string) => void; onClose: (id: string) => void }) {
  const [chosen, setOpen] = useState<boolean | null>(null);
  const open = chosen ?? empty;
  if (!list.length) return null;
  const working = list.filter((t) => t.controller.getSnapshot().agentBusy).length;
  return (
    <div className="border-t border-edge px-2 py-1">
      <button
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        title="Open projects that are not in this chat"
        className="flex w-full items-center gap-1.5 rounded-sm px-1 py-1 text-[11px] text-muted hover:text-gray-200"
      >
        <span aria-hidden className={`inline-block transition-transform ${open ? "rotate-90" : ""}`}>›</span>
        <span className="truncate">Not in this chat ({list.length})</span>
        {working > 0 && (
          <span title={`${working} working`} className="ml-auto flex shrink-0 items-center gap-1 text-accent">
            <span aria-hidden className="h-1.5 w-1.5 animate-pulse rounded-full bg-current" />
            {working}
          </span>
        )}
      </button>
      {open && (
        <ul className="max-h-48 overflow-y-auto">
          {list.map((t) => (
            <li key={t.id} className="group flex items-center rounded-sm text-[12px] text-muted focus-within:bg-edge/60 hover:bg-edge/60">
              <button onClick={() => { setOpen(true); onAdd(t.id); }} aria-label={`Add ${t.name} to this chat`} title={`${t.controller.getCwd()}\nAdd it to this chat`} className="flex min-w-0 flex-1 items-baseline gap-2 px-2 py-1 text-left hover:text-gray-100">
                <span aria-hidden>+</span>
                <span className="min-w-0 flex-1 truncate">{t.name}</span>
                {t.controller.getSnapshot().agentBusy && <span className="shrink-0 text-[10px] text-accent">working</span>}
              </button>
              <button
                onClick={() => onClose(t.id)}
                aria-label={`Close ${t.name}`}
                title="Close it in every chat"
                className="shrink-0 px-1.5 py-1 opacity-0 hover:text-red-300 focus-visible:opacity-100 group-hover:opacity-100"
              >
                ×
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
