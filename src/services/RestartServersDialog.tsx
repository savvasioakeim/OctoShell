/** Offers the dev servers that ran when OctoShell closed. */
import { useEffect, useRef, useState } from "react";
import { settingsStore, useSettings } from "../settings/settingsStore";
import { serviceStore, useLeftRunning } from "./serviceStore";

export function RestartServersDialog() {
  const list = useLeftRunning();
  const asks = useSettings().system.devServers === "ask" && list.length > 0;
  const [off, setOff] = useState<string[]>([]);
  const [always, setAlways] = useState(false);
  const picked = list.filter((s) => !off.includes(s.id)).map((s) => s.id);

  const notNow = useRef(() => {});
  notNow.current = () => serviceStore.takeBack([]);
  useEffect(() => {
    if (!asks) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      notNow.current();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [asks]);

  if (!asks) return null;
  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/60 p-4">
      <div role="dialog" aria-modal="true" aria-label="Start your dev servers again?" className="w-full max-w-md rounded-xl border border-edge bg-panel p-5 shadow-2xl">
        <h3 className="text-sm font-semibold text-gray-100">Start your dev servers again?</h3>
        <p className="mt-2 text-xs leading-relaxed text-muted">
          They were running when OctoShell closed. The ones you leave out stay in the Services panel, stopped.
        </p>
        <ul className="mt-4 flex max-h-64 flex-col gap-1.5 overflow-y-auto">
          {list.map((s) => (
            <li key={s.id}>
              <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-edge bg-card p-2.5 hover:border-accent/50">
                <input
                  type="checkbox"
                  aria-label={s.name}
                  checked={!off.includes(s.id)}
                  onChange={(e) => setOff((o) => (e.target.checked ? o.filter((id) => id !== s.id) : [...o, s.id]))}
                  className="mt-0.5 h-3.5 w-3.5 accent-accent"
                />
                <span className="min-w-0 flex-1" title={`${s.command}\n${s.cwd}`}>
                  <span className="block truncate text-xs text-gray-200">{s.name}</span>
                  <span className="mt-0.5 block truncate font-mono text-[11px] text-muted">{s.command}</span>
                  {s.startedBy && <span className="mt-0.5 block text-[11px] text-muted">Started by the {s.startedBy} agent</span>}
                </span>
              </label>
            </li>
          ))}
        </ul>
        <label className="mt-4 flex cursor-pointer items-center gap-2 text-xs text-muted">
          <input type="checkbox" checked={always} onChange={(e) => setAlways(e.target.checked)} className="h-3.5 w-3.5 accent-accent" />
          From now on, start them without asking
        </label>
        <div className="mt-4 flex justify-end gap-2">
          <button
            autoFocus
            onClick={() => notNow.current()}
            className="rounded-lg border border-edge px-3 py-1.5 text-sm text-gray-200 transition-colors hover:bg-edge"
          >
            Not now
          </button>
          <button
            onClick={() => {
              serviceStore.takeBack(picked, true);
              if (always) settingsStore.setSystem({ devServers: "restart" });
            }}
            disabled={!picked.length}
            className="rounded-lg bg-accent/25 px-3 py-1.5 text-sm font-semibold text-gray-100 transition-colors hover:bg-accent/35 disabled:opacity-50"
          >
            Start
          </button>
        </div>
      </div>
    </div>
  );
}
