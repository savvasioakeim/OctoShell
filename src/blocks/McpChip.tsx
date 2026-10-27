import { useState } from "react";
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
