/** Dev servers that were running when OctoShell closed: offered back at launch.
 *
 *  The list is staged right before each flush (blur, quit), read once when the
 *  app has restored its tabs, and deleted at once so a later crash never offers
 *  it again. Nothing starts unless the user says so or the setting is Restart.
 *  The dialog mounts only when there is something to ask. */
import { useEffect, useRef, useState } from "react";
import { useDismiss } from "../util/useDismiss";
import { DRAFT, dropDraft, onBeforeFlush, readStored, stage } from "../util/drafts";
import { isServerCommand } from "../projects/stacks";
import { settingsStore } from "../settings/settingsStore";
import { serviceStore } from "./serviceStore";
import { collectRunning, onRelaunch, type WasRunning } from "./wasRunning";

/** A tab as this needs it. The controller is absent for a tab not built yet. */
export interface ServerTab {
  id: string;
  name: string;
  cwd: string;
  controller?: { runningCommand(): string | null; submit(command: string): void };
}

/** Start each one again. A shell command goes back to its tab (by id, else by
 *  folder) when that tab is built and its shell is free. A tab not built yet
 *  (lazy tabs build on first view) gets it as a managed service instead, so
 *  nothing is built just to run it . A busy shell or a
 *  tab that's gone skips it. */
function restart(list: WasRunning[], tabs: ServerTab[]): void {
  for (const w of list) {
    if (w.kind === "service") {
      void serviceStore.start({ name: w.name, cwd: w.cwd, command: w.command, portHint: w.port, startedBy: w.startedBy });
      continue;
    }
    const tab = tabs.find((t) => t.id === w.tabId) ?? tabs.find((t) => t.cwd === w.cwd);
    if (tab && !tab.controller) void serviceStore.start({ name: w.name, cwd: w.cwd, command: w.command });
    else if (tab?.controller && !tab.controller.runningCommand()) tab.controller.submit(w.command);
    else console.info(`[octoshell] not restarted, its tab is gone or its shell is busy: ${w.command} in ${w.cwd}`);
  }
}

export function RestartServers({ hydrated, tabs }: { hydrated: boolean; tabs: () => ServerTab[] }) {
  const tabsFn = useRef(tabs);
  tabsFn.current = tabs;
  const [ask, setAsk] = useState<WasRunning[] | null>(null);

  // What runs now, staged for the next write. One pass, at flush only.
  useEffect(
    () =>
      onBeforeFlush(() => {
        const shells = tabsFn.current().flatMap((t) =>
          t.controller ? [{ tabId: t.id, name: t.name, cwd: t.cwd, running: t.controller.runningCommand() }] : [],
        );
        const list = collectRunning(serviceStore.getSnapshot(), shells, isServerCommand);
        stage(DRAFT.wasRunning, list.length ? list : null);
      }),
    [],
  );

  // Once the tabs are back: read the list, forget it, then act on the setting.
  const done = useRef(false);
  useEffect(() => {
    if (!hydrated || done.current) return;
    done.current = true;
    const stored = readStored<unknown>(DRAFT.wasRunning, null);
    const list = Array.isArray(stored) ? (stored as WasRunning[]) : [];
    dropDraft(DRAFT.wasRunning);
    const act = onRelaunch(settingsStore.getSnapshot().system.devServers, list);
    if (act === "restart") restart(list, tabsFn.current());
    else if (act === "prompt") setAsk(list);
  }, [hydrated]);

  if (!ask) return null;
  return (
    <RestartServersDialog
      list={ask}
      onDone={(picked, remember) => {
        if (remember) settingsStore.setSystem({ devServers: picked?.length ? "restart" : "stop" });
        if (picked?.length) restart(picked, tabsFn.current());
        setAsk(null);
      }}
    />
  );
}

/** `picked` is null for Not now; `remember` is the Don't ask again box. */
function RestartServersDialog({
  list,
  onDone,
}: {
  list: WasRunning[];
  onDone: (picked: WasRunning[] | null, remember: boolean) => void;
}) {
  const [on, setOn] = useState(() => list.map(() => true));
  const [remember, setRemember] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  // Escape and the backdrop are Not now, without remembering anything.
  useDismiss(true, box, () => onDone(null, false), { trap: true });
  const picked = list.filter((_, i) => on[i]);
  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/60 p-4" onClick={() => onDone(null, false)}>
      <div
        ref={box}
        role="dialog"
        aria-modal="true"
        aria-label="Restart dev servers?"
        className="w-full max-w-md rounded-xl border border-edge bg-panel p-5 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 className="text-sm font-semibold text-gray-100">Restart dev servers?</h3>
        <p className="mt-2 text-xs leading-relaxed text-muted">These were running when OctoShell closed.</p>
        <ul className="mt-4 flex max-h-64 flex-col gap-1 overflow-y-auto">
          {list.map((w, i) => (
            <li key={`${w.cwd}\n${w.command}`}>
              <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-edge bg-card/40 p-3 transition-colors hover:bg-card/70">
                <input
                  type="checkbox"
                  checked={on[i]}
                  onChange={(e) => setOn((o) => o.map((v, j) => (j === i ? e.target.checked : v)))}
                  className="mt-0.5 h-3.5 w-3.5 accent-accent"
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-xs text-gray-200" title={w.cwd}>
                    {w.name}
                  </span>
                  <span className="mt-1 block truncate font-mono text-[12px] text-muted" title={w.command}>
                    {w.command}
                  </span>
                  {w.startedBy ? <span className="mt-1 block text-[12px] text-muted">started by {w.startedBy}</span> : null}
                </span>
              </label>
            </li>
          ))}
        </ul>
        <div className="mt-4 flex items-center justify-between gap-3">
          <label className="flex cursor-pointer items-center gap-2 text-xs text-muted">
            <input
              type="checkbox"
              checked={remember}
              onChange={(e) => setRemember(e.target.checked)}
              className="h-3.5 w-3.5 accent-accent"
            />
            Don't ask again
          </label>
          <div className="flex gap-2">
            <button
              onClick={() => onDone(null, remember)}
              data-autofocus
              className="rounded-lg border border-edge px-3 py-1.5 text-sm text-gray-200 transition-colors hover:bg-edge"
            >
              Not now
            </button>
            <button
              onClick={() => onDone(picked, remember)}
              className="rounded-lg bg-accent/25 px-3 py-1.5 text-sm font-semibold text-gray-100 transition-colors hover:bg-accent/35"
            >
              Restart
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
