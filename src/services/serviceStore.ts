// Reactive registry of OctoShell-managed services, shared app-wide as a module
// singleton (like AiClient) so the InputBar can start one and the bottom
// ServiceBar can render them without threading props through the tree. Backed by
// the Rust ServiceManager via ServiceClient; subscribes to its event stream once.

import { useSyncExternalStore } from "react";
import {
  onServiceExit,
  onServiceLog,
  onServiceReady,
  startService,
  stopService,
} from "./ServiceClient";

export type ServiceStatus = "starting" | "running" | "exited";

/** Paths compare case-insensitively with forward slashes and no trailing slash,
 *  so a Windows path and the same path as git prints it are one folder. */
function norm(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}
function samePath(a: string, b: string): boolean {
  return norm(a) === norm(b);
}

export interface ServiceEntry {
  id: string;
  /** Project/worktree label this server belongs to. */
  name: string;
  command: string;
  cwd: string;
  status: ServiceStatus;
  port?: number;
  url?: string;
  /** The process OctoShell spawned and manages — the one Stop kills. Its children
   *  (the actual node server) may have their own pids; the Ports pane shows those,
   *  since it reports whoever is holding the socket. */
  pid?: number;
  exitCode?: number;
  logs: string[];
  /** The agent (project name) that asked for this server, when one did. Unset
   *  for servers you started yourself. Shown on the row, and reported back to
   *  agents so they can tell their own servers from everyone else's. */
  startedBy?: string;
  /** Set when the start was refused because another folder's managed server
   *  holds the port: that server's id. */
  blockedBy?: string;
  /** The refusal itself, as the backend worded it (it names the port). */
  blockedMessage?: string;
  /** The port asked for at start, kept so a restart asks for it again. */
  portHint?: number;
  /** When OctoShell last started (or restarted) it, so a caller can tell a
   *  server older than the code under it (Auto-QA, after a rebuild). */
  startedAt?: number;
}

/** Read the backend's `port-busy:<port>:<id>:<message>` refusal. */
function portBusy(err: unknown): { holder: string; message: string } | null {
  const m = /^port-busy:\d+:([^:]+):(.*)$/s.exec(String(err));
  return m ? { holder: m[1], message: m[2] } : null;
}

/** Keep at most this many log lines per service (a dev server is chatty). */
const MAX_LOG = 500;

class ServiceStore {
  private map = new Map<string, ServiceEntry>();
  private listeners = new Set<() => void>();
  private snap: ServiceEntry[] = [];
  private started = false;

  /** Attach the backend event listeners once (call on app mount). */
  init(): void {
    if (this.started) return;
    this.started = true;
    void onServiceReady((e) =>
      this.patch(e.id, (s) => {
        s.status = "running";
        s.exitCode = undefined;
        s.port = e.port;
        s.url = e.url;
        // Keep the pid we already have: only the first announcement carries one.
        if (e.pid) s.pid = e.pid;
      }),
    );
    void onServiceLog((e) =>
      this.patch(e.id, (s) => {
        s.logs.push(e.line);
        if (s.logs.length > MAX_LOG) s.logs.splice(0, s.logs.length - MAX_LOG);
      }),
    );
    void onServiceExit((e) =>
      this.patch(e.id, (s) => {
        // The run a restart replaced, ending late: the row is the new run's.
        if (s.pid && e.pid && s.pid !== e.pid) return;
        s.status = "exited";
        s.exitCode = e.code;
      }),
    );
  }

  /** Start a managed service and track it. Returns its id and (once the backend
   *  assigns one) the base URL, or `refused` when another folder's server holds
   *  the port. */
  async start(meta: { name: string; cwd: string; command: string; portHint?: number; startedBy?: string }): Promise<{ id: string; url?: string; reused?: boolean; refused?: string }> {
    // The same command already running in the same folder: hand that one back.
    // Starting it again only killed the running copy (same port) and paid a cold
    // compile for nothing; QA and the sidebar did exactly that on every click.
    const live = [...this.map.values()].find(
      (s) => s.status !== "exited" && samePath(s.cwd, meta.cwd) && s.command.trim() === meta.command.trim(),
    );
    if (live) return { id: live.id, url: live.url, reused: true };
    const id = crypto.randomUUID();
    this.map.set(id, {
      id,
      name: meta.name,
      command: meta.command,
      cwd: meta.cwd,
      status: "starting",
      logs: [],
      startedBy: meta.startedBy,
      portHint: meta.portHint,
      startedAt: Date.now(),
    });
    this.emit();
    try {
      const port = await startService(id, meta.cwd, meta.command, meta.portHint);
      const url = `http://localhost:${port}`;
      this.patch(id, (s) => {
        if (s.status === "starting") {
          s.port = port;
          s.url = url;
        }
      });
      return { id, url };
    } catch (e) {
      const busy = portBusy(e);
      this.patch(id, (s) => {
        s.status = "exited";
        s.blockedBy = busy?.holder;
        s.blockedMessage = busy?.message;
        s.logs.push(busy ? busy.message : `⚠️ ${e}`);
      });
      // Another folder's server holds the port: the caller says so instead of
      // waiting on a URL that won't come.
      return { id, refused: busy?.message };
    }
  }

  /** Stop every live service running in `cwd` or a folder under it. `onlyStartedFor`
   *  narrows it to the ones OctoShell started on someone's behalf (an agent, QA),
   *  leaving servers you started yourself alone. Returns how many were stopped. */
  async stopUnder(cwd: string, opts?: { onlyStartedFor?: boolean; keepUnder?: string[] }): Promise<number> {
    const root = norm(cwd);
    if (!root) return 0;
    const under = (dir: string, r: string) => dir === r || dir.startsWith(`${r}/`);
    // Folders other open tabs still work in (a worktree lives inside its repo, so
    // closing the repo's tab must not take the worktree agent's server with it).
    // Only folders strictly inside this one count: the repo tab is a parent of
    // every worktree tab, and must not shield the worktree being closed.
    const keep = (opts?.keepUnder ?? []).map(norm).filter((k) => k.startsWith(`${root}/`));
    const hit = [...this.map.values()].filter(
      (s) =>
        s.status !== "exited" &&
        under(norm(s.cwd), root) &&
        !keep.some((k) => under(norm(s.cwd), k)) &&
        (!opts?.onlyStartedFor || !!s.startedBy),
    );
    await Promise.all(hit.map((s) => this.stop(s.id)));
    return hit.length;
  }

  /** Stop a running service (the exit event flips it to "exited"). */
  async stop(id: string): Promise<void> {
    await stopService(id).catch(() => {});
    this.patch(id, (s) => {
      if (s.status !== "exited") s.status = "exited";
    });
  }

  /** Stop (if needed) and start the same command again under the same id/row, so
   *  the user can retry a server that failed (e.g. a transient port clash). */
  async restart(id: string): Promise<{ refused?: string }> {
    const s = this.map.get(id);
    if (!s) return {};
    // The backend stops this id's run itself, after its port check: a restart
    // refused because another checkout took the port keeps the server it had.
    const before = { status: s.status, pid: s.pid, port: s.port, url: s.url, exitCode: s.exitCode, logs: s.logs, startedAt: s.startedAt };
    this.patch(id, (e) => {
      e.status = "starting";
      e.exitCode = undefined;
      e.pid = undefined;
      e.port = undefined;
      e.url = undefined;
      e.blockedBy = undefined;
      e.blockedMessage = undefined;
      e.logs = [];
      e.startedAt = Date.now();
    });
    try {
      const port = await startService(id, s.cwd, s.command, s.portHint);
      this.patch(id, (e) => {
        if (e.status === "starting") {
          e.port = port;
          e.url = `http://localhost:${port}`;
        }
      });
    } catch (e) {
      const busy = portBusy(e);
      this.patch(id, (e2) => {
        if (busy && before.status !== "exited") {
          // Still running as it was: put the row back and add the refusal.
          Object.assign(e2, before, { logs: [...before.logs, busy.message] });
          return;
        }
        e2.status = "exited";
        e2.blockedBy = busy?.holder;
        e2.blockedMessage = busy?.message;
        e2.logs.push(busy ? busy.message : `⚠️ ${e}`);
      });
      return { refused: busy?.message };
    }
    return {};
  }

  /** Whether a server just started is up: still running `settleMs` after this
   *  call, rather than gone (a port it couldn't bind, a crash on start). The
   *  "ready" event alone comes the moment the process spawns. */
  async waitUp(id: string, settleMs = 4000): Promise<boolean> {
    const t0 = Date.now();
    for (;;) {
      const e = this.map.get(id);
      if (!e || e.status === "exited") return false;
      if (e.status === "running" && Date.now() - t0 >= settleMs) return true;
      if (Date.now() - t0 > 60_000) return false;
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  /** Drop an entry from the list entirely (e.g. clearing an exited row). */
  remove(id: string): void {
    if (this.map.delete(id)) this.emit();
  }

  private patch(id: string, fn: (s: ServiceEntry) => void): void {
    const s = this.map.get(id);
    if (!s) return; // event for an id we don't track — ignore
    fn(s);
    this.emit();
  }

  private emit(): void {
    this.snap = [...this.map.values()];
    this.listeners.forEach((l) => l());
  }

  subscribe = (cb: () => void): (() => void) => {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  };
  getSnapshot = (): ServiceEntry[] => this.snap;
}

export const serviceStore = new ServiceStore();

/** Subscribe a component to the live list of managed services. */
export function useServices(): ServiceEntry[] {
  return useSyncExternalStore(serviceStore.subscribe, serviceStore.getSnapshot);
}
