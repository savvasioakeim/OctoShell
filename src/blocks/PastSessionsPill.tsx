import { useEffect, useState } from "react";
import type { ShellController } from "../shell/ShellController";
import { listPastSessions, sessionLabel, stripPreamble, type PastSession } from "../shell/pastSessions";

function ago(ts: number): string {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

/** The pill-row button for this folder's past Claude sessions, newest first,
 *  like `/resume`. Picking one reopens it in this tab. */
export function PastSessionsPill({ controller, cwd, configDir, current, open, onToggle }: {
  controller: ShellController;
  cwd: string;
  configDir: string | null;
  /** The session this tab is on now, if any. */
  current: string | null;
  open: boolean;
  onToggle: () => void;
}) {
  const [list, setList] = useState<PastSession[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Read again on every open: a session may have ended in a terminal meanwhile.
  useEffect(() => {
    if (!open) return;
    let live = true;
    setList(null);
    setError(null);
    listPastSessions(cwd, configDir).then(
      (l) => { if (live) setList(l); },
      (e) => { if (live) setError(String(e)); },
    );
    return () => { live = false; };
  }, [open, cwd, configDir]);

  return (
    <div className="relative">
      <button
        onClick={onToggle}
        title="Past Claude sessions in this folder, like /resume"
        className="shrink-0 rounded-sm border border-edge px-1.5 py-0.5 text-[10px] text-muted hover:bg-edge hover:text-gray-200"
      >
        🕘 Past sessions
      </button>
      {open && (
        <div className="absolute bottom-full left-0 z-30 mb-1 max-h-80 w-80 overflow-y-auto rounded-lg border border-edge bg-panel shadow-lg">
          {error ? (
            <div className="px-2 py-1.5 text-xs text-red-300">Couldn't read the sessions: {error}</div>
          ) : !list ? (
            <div className="px-2 py-1.5 text-xs text-muted">Looking…</div>
          ) : !list.length ? (
            <div className="px-2 py-1.5 text-xs text-muted">No past sessions in this folder yet.</div>
          ) : (
            list.map((s) => {
              const here = s.id === current;
              const label = sessionLabel(s);
              const first = stripPreamble(s.firstPrompt ?? "").trim().split("\n")[0] ?? "";
              return (
                <button
                  key={s.id}
                  disabled={here}
                  title={here ? "This tab is on this session now" : `Reopen this session here (${s.id})`}
                  onClick={() => { onToggle(); void controller.openPastSession(s); }}
                  className="block w-full border-b border-edge px-2 py-1.5 text-left last:border-b-0 hover:bg-edge disabled:cursor-default disabled:hover:bg-transparent"
                >
                  <span className="flex items-center gap-2">
                    <span className={`min-w-0 flex-1 truncate text-xs ${s.name ? "font-medium text-gray-100" : "text-gray-200"}`}>{label}</span>
                    <span className="shrink-0 text-[10px] text-muted">{here ? "open here" : ago(s.modified)}</span>
                  </span>
                  {first && first !== label && <span className="block truncate text-[10px] text-muted">{first}</span>}
                </button>
              );
            })
          )}
        </div>
      )}
    </div>
  );
}
