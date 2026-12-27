// Reactive registry of OctoShell-managed services, shared app-wide as a module
// singleton (like AiClient) so the InputBar can start one and the bottom
// ServiceBar can render them without threading props through the tree. Backed by
// the Rust ServiceManager via ServiceClient; subscribes to its event stream once.

import { useSyncExternalStore } from "react";
import { KEY, loadJSON, saveJSON } from "../util/persist";
import { looksSecret } from "../util/secretFilter";
import {
  onServiceExit,
  onServiceLog,
  onServiceReady,
  startService,
  stopService,
  type Consent,
  type PortBusy,
  type StartError,
} from "./ServiceClient";

export type ServiceStatus = "starting" | "running" | "exited";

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
  /** The port it was asked to use, for the next start. */
  portHint?: number;
  /** It did not start, because something else has its port. */
  busy?: PortBusy;
  /** `busy` waits for your answer in a window. Not for an agent's server: its row
   *  says so, and nothing pops up over what you are doing. */
  asking?: boolean;
}

/** What it takes to start a server again after OctoShell has closed. */
export type SavedServer = Pick<ServiceEntry, "id" | "name" | "cwd" | "command" | "portHint" | "startedBy">;

/** How long a server that ended by itself still counts as running. When the
 *  computer shuts down, the servers can end a moment before OctoShell does. */
const LEAVING_MS = 10_000;

/** Keep at most this many log lines per service (a dev server is chatty). */
const MAX_LOG = 500;

class ServiceStore {
  private map = new Map<string, ServiceEntry>();
  private listeners = new Set<() => void>();
  private snap: ServiceEntry[] = [];
  private started = false;
  /** Ran when OctoShell closed, and not taken back yet. */
  private left: SavedServer[] = [];
  private leaving = new Set<string>();
  /** Being stopped by you or an agent, so not to be offered again. */
  private stopping = new Set<string>();
  private saved = "";

  /** Attach the backend event listeners once (call on app mount). */
  init(): void {
    if (this.started) return;
    this.started = true;
    const left = loadJSON<SavedServer[]>(KEY.runningServers, []);
    this.left = Array.isArray(left) ? left : [];
    this.emit();
    void onServiceReady((e) =>
      this.patch(e.id, (s) => {
        s.status = "running";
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
        if (s.pid !== e.pid) return; // the run a restart replaced
        if (s.status !== "exited" && !this.stopping.has(e.id)) {
          this.leaving.add(e.id);
          setTimeout(() => {
            this.leaving.delete(e.id);
            this.save();
          }, LEAVING_MS);
        }
        s.status = "exited";
        s.exitCode = e.code;
      }),
    );
  }

  /** Start a managed service and track it. Returns its id, and its base URL or why
   *  it did not start. With `ask`, a busy port opens a window that asks you. */
  async start(meta: {
    name: string;
    cwd: string;
    command: string;
    portHint?: number;
    startedBy?: string;
    ask?: boolean;
  }): Promise<{ id: string; url?: string; error?: string }> {
    const { ask, ...rest } = meta;
    const id = crypto.randomUUID();
    this.map.set(id, { id, ...rest, status: "exited", logs: [] });
    return { id, ...(await this.run(id, { ask })) };
  }

  private async run(id: string, { ask, ...consent }: Consent & { ask?: boolean }): Promise<{ url?: string; error?: string }> {
    const s = this.map.get(id);
    if (!s) return { error: "that server is not in the list any more" };
    const before = { ...s };
    Object.assign(s, { status: "starting", exitCode: undefined, port: undefined, url: undefined, pid: undefined, busy: undefined, asking: false, logs: [] });
    this.emit();
    try {
      const port = await startService(id, s.cwd, s.command, s.portHint, consent);
      const url = `http://localhost:${port}`;
      this.patch(id, (e) => {
        if (e.status === "starting") {
          e.port = port;
          e.url = url;
        }
      });
      return { url };
    } catch (err) {
      const { message, busy } = err as StartError;
      this.patch(id, (e) => {
        // Refused before anything was stopped, so what ran still runs.
        if (busy && before.status !== "exited") Object.assign(e, before);
        else e.status = "exited";
        if (busy) Object.assign(e, { busy, asking: ask });
        e.logs.push(`OctoShell: ${message ?? err}`);
      });
      return { error: message ?? String(err) };
    }
  }

  /** Your answer about a busy port. */
  answer(id: string, consent: Consent | null): void {
    if (consent) void this.run(id, { ...consent, ask: true });
    else this.patch(id, (s) => { s.asking = false; });
  }

  /** Stop a running service (the exit event flips it to "exited"). */
  async stop(id: string): Promise<void> {
    this.stopping.add(id);
    this.leaving.delete(id);
    this.save();
    await stopService(id).catch(() => {});
    this.stopping.delete(id);
    this.patch(id, (s) => {
      if (s.status !== "exited") s.status = "exited";
    });
  }

  /** Stop (if needed) and start the same command again under the same id/row, so
   *  the user can retry a server that failed (e.g. a transient port clash). */
  async restart(id: string, ask = false): Promise<void> {
    await this.run(id, { ask });
  }

  /** Drop an entry from the list entirely (e.g. clearing an exited row). */
  remove(id: string): void {
    if (this.map.delete(id)) this.emit();
  }

  /** Put the servers that ran when OctoShell closed back in the list, and start
   *  these. They keep their ids, so one that still runs is replaced, not doubled. */
  takeBack(start: string[], ask = false): void {
    for (const s of this.left) if (!this.map.has(s.id)) this.map.set(s.id, { ...s, status: "exited", logs: [] });
    this.left = [];
    for (const id of start) void this.run(id, { ask });
    this.emit();
  }

  /** Written as it changes, so a crash or a shutdown loses nothing. */
  private save(): void {
    const running = [...this.map.values()].filter(
      (s) => (s.status !== "exited" || this.leaving.has(s.id)) && !this.stopping.has(s.id) && !looksSecret(s.command),
    );
    const list = [...running, ...this.left].map(({ id, name, cwd, command, portHint, startedBy }) => ({ id, name, cwd, command, portHint, startedBy }));
    const now = JSON.stringify(list);
    if (now === this.saved) return;
    this.saved = now;
    saveJSON(KEY.runningServers, list);
  }

  private patch(id: string, fn: (s: ServiceEntry) => void): void {
    const s = this.map.get(id);
    if (!s) return; // event for an id we don't track — ignore
    fn(s);
    this.emit();
  }

  private emit(): void {
    this.snap = [...this.map.values()];
    this.save();
    this.listeners.forEach((l) => l());
  }

  subscribe = (cb: () => void): (() => void) => {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  };
  getSnapshot = (): ServiceEntry[] => this.snap;
  leftRunning = (): SavedServer[] => this.left;
}

export const serviceStore = new ServiceStore();

/** Subscribe a component to the live list of managed services. */
export function useServices(): ServiceEntry[] {
  return useSyncExternalStore(serviceStore.subscribe, serviceStore.getSnapshot);
}

/** The servers that ran when OctoShell closed, until they are taken back. */
export function useLeftRunning(): SavedServer[] {
  return useSyncExternalStore(serviceStore.subscribe, serviceStore.leftRunning);
}
