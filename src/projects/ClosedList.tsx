import { useState } from "react";
import { fmtAgo } from "../util/duration";
import type { ClosedProject } from "./closedProjects";
import { CloseIcon, RightIcon } from "../ui/icons";

/** The projects that were closed, under the list of open ones. */
export function ClosedList({ list, onOpen, onRemove }: { list: ClosedProject[]; onOpen: (p: ClosedProject) => void; onRemove: (p: ClosedProject) => void }) {
  const [open, setOpen] = useState(false);
  if (!list.length) return null;
  return (
    <div className="border-t border-edge px-2 py-1">
      <button
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        className="flex w-full items-center gap-1.5 rounded-sm px-1 py-1 text-[11px] text-muted hover:text-gray-200"
      >
        <RightIcon className={`transition-transform ${open ? "rotate-90" : ""}`} />
        Closed ({list.length})
      </button>
      {open && (
        <ul className="max-h-48 overflow-y-auto">
          {list.map((p) => (
            <li key={p.id} className="group flex items-center rounded-sm text-[12px] text-muted focus-within:bg-edge/60 hover:bg-edge/60">
              <button onClick={() => onOpen(p)} aria-label={`Open ${p.name} again`} title={`${p.cwd}\nOpen it again, with its history`} className="flex min-w-0 flex-1 items-baseline gap-2 px-2 py-1 text-left hover:text-gray-100">
                <span className="min-w-0 flex-1 truncate">{p.name}</span>
                <span className="shrink-0 text-[10px]">{fmtAgo(p.closedAt)}</span>
              </button>
              <button
                onClick={() => onRemove(p)}
                aria-label={`Remove ${p.name}`}
                title="Remove from OctoShell…"
                className="shrink-0 px-1.5 py-1 opacity-0 hover:text-red-300 focus-visible:opacity-100 group-hover:opacity-100"
              >
                <CloseIcon />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
