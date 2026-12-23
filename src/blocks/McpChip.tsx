import { useEffect, useState } from "react";
import type { McpProblem, ShellController } from "../shell/ShellController";

/** Per server, what the chip is doing about it. */
interface Action {
  busy?: boolean;
  /** Log in opened the server's page in the browser; Reconnect comes next. */
  opened?: boolean;
  error?: string;
}

/** The pill-row chip for MCP servers that failed or need a login, with a menu
 *  to Retry or Log in. Hidden while every server is fine. */
export function McpChip({ controller, problems, open, onToggle }: {
  controller: ShellController;
  problems: McpProblem[];
  open: boolean;
  onToggle: () => void;
}) {
  const [actions, setActions] = useState<Record<string, Action>>({});
  if (!problems.length) return null;

  const update = (name: string, change: (a: Action) => Action) =>
    setActions((m) => ({ ...m, [name]: change(m[name] ?? {}) }));
  const run = async (name: string, work: () => Promise<Action>) => {
    update(name, (a) => ({ ...a, busy: true, error: undefined }));
    try {
      const done = await work();
      update(name, () => done);
    } catch (e) {
      update(name, (a) => ({ ...a, busy: false, error: e instanceof Error ? e.message : String(e) }));
    }
  };
  const retry = (name: string) =>
    run(name, async () => {
      const error = await controller.reconnectMcp(name);
      return error ? { error } : {};
    });
  const login = (name: string) => run(name, async () => ({ opened: await controller.loginMcp(name) }));

  const failed = problems.filter((p) => p.status === "failed").length;
  const needLogin = problems.length - failed;
  const parts = [
    failed && `${failed} failed`,
    needLogin && `${needLogin} ${needLogin === 1 ? "needs" : "need"} login`,
  ].filter(Boolean);

  return (
    <div className="relative">
      <button
        onClick={onToggle}
        title={`MCP servers not working in this session: ${parts.join(", ")}. Click to retry or log in.`}
        aria-haspopup="menu"
        aria-expanded={open}
        className={`shrink-0 whitespace-nowrap rounded-sm px-1 ${
          failed ? "bg-red-500/15 text-red-300 hover:bg-red-500/25" : "bg-amber-500/15 text-amber-300 hover:bg-amber-500/25"
        }`}
      >
        MCP {problems.length}
      </button>
      {open && (
        <div className="absolute bottom-full left-0 z-30 mb-1 w-72 overflow-hidden rounded-lg border border-edge bg-panel shadow-lg">
          {problems.map((p) => {
            const a = actions[p.name] ?? {};
            const label = p.status === "failed"
              ? a.busy ? "Retrying…" : "Retry"
              : a.opened ? (a.busy ? "Reconnecting…" : "Reconnect") : a.busy ? "Opening…" : "Log in";
            const note = p.status === "failed"
              ? p.error ?? "It didn't start."
              : a.opened
                ? "Log in on the page that opened in your browser, then click Reconnect."
                : "Needs a login.";
            return (
              <div key={p.name} className="border-b border-edge px-2 py-1.5 last:border-b-0">
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate text-xs text-gray-200">{p.name}</span>
                  <button
                    disabled={a.busy}
                    onClick={() => void (p.status === "failed" || a.opened ? retry(p.name) : login(p.name))}
                    className="shrink-0 rounded-sm border border-edge px-1.5 py-0.5 text-[11px] text-accent hover:bg-edge disabled:opacity-50"
                  >
                    {label}
                  </button>
                </div>
                <p className={`mt-0.5 break-words text-[11px] ${p.status === "failed" ? "text-red-300" : "text-muted"}`}>
                  {note}
                </p>
                {a.error && a.error !== p.error && <p className="mt-0.5 break-words text-[11px] text-red-300">{a.error}</p>}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** The MCP servers this tab runs, each switched on or off for this tab alone
 *  (agents/mcpPick.ts). Reads the list only when opened. */
export function McpServersChip({ controller, running, open, onToggle }: {
  controller: ShellController;
  running: string[] | null;
  open: boolean;
  onToggle: () => void;
}) {
  const [catalog, setCatalog] = useState<{ name: string; kind: string }[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return;
    let live = true;
    void controller.mcpCatalog().then((c) => live && setCatalog(c));
    return () => {
      live = false;
    };
  }, [open, controller]);
  const count = running === null ? "all" : String(running.length);
  const flip = async (name: string, on: boolean) => {
    setBusy(name);
    setError(null);
    const r = await controller.setMcpServer(name, on);
    setBusy(null);
    if (!r.ok) setError(`${name}: ${r.error}`);
  };
  return (
    <div className="relative">
      <button
        onClick={onToggle}
        title="MCP servers in this tab. Each one is a process or two, so a tab runs only what it needs; switch one on here, or the agent asks for it."
        aria-haspopup="menu"
        aria-expanded={open}
        className="shrink-0 whitespace-nowrap rounded-sm px-1 hover:bg-edge hover:text-gray-200 focus-visible:text-gray-200"
      >
        MCP {count}
      </button>
      {open && (
        <div className="absolute bottom-full left-0 z-30 mb-1 w-72 overflow-hidden rounded-lg border border-edge bg-panel py-1 text-xs shadow-lg">
          {catalog === null && <p className="px-2.5 py-1 text-muted">Reading the MCP config…</p>}
          {catalog?.length === 0 && <p className="px-2.5 py-1 text-muted">No MCP servers are configured for this project.</p>}
          {catalog?.map((c) => {
            const on = running === null || running.includes(c.name);
            return (
              <label key={c.name} className="flex cursor-pointer items-center justify-between gap-3 px-2.5 py-1 hover:bg-edge">
                <span className="truncate text-gray-200">{c.name}</span>
                <span className="flex shrink-0 items-center gap-2">
                  {busy === c.name && <span className="text-muted">Starting…</span>}
                  <input
                    type="checkbox"
                    checked={on}
                    disabled={busy !== null}
                    onChange={(e) => void flip(c.name, e.target.checked)}
                    aria-label={`Run ${c.name} in this tab`}
                  />
                </span>
              </label>
            );
          })}
          {error && <p className="break-words px-2.5 py-1 text-red-300">{error}</p>}
          {running === null && catalog && catalog.length > 0 && (
            <p className="px-2.5 py-1 text-[11px] leading-relaxed text-muted">
              Switching one off makes this tab run only the ones ticked here. Plugin and claude.ai servers aren't listed, so they stop too.
            </p>
          )}
          {running !== null && (
            <button type="button" onClick={() => controller.resetMcp()} className="w-full px-2.5 py-1 text-left text-muted hover:bg-edge hover:text-gray-200">
              Use the Settings default
            </button>
          )}
        </div>
      )}
    </div>
  );
}
