// The one place agent turns wait for room (Settings → System, "Agents and
// machine load"). A turn asks to start; it goes at once when the cap, the start
// burst and the machine allow it, and otherwise waits in line, its tab saying
// why, with Start now to skip the line.
//
// Cost: one cheap machine read (`machine_load`) when a turn asks to start. Only
// while a turn waits on the machine does it look again, every 5 s. With nothing
// waiting nothing runs.

import { invoke } from "@tauri-apps/api/core";
import { settingsStore } from "../settings/settingsStore";
import { machineBusy, readGuard, sleepOrder, slotsFull, type Idle, type MachineLoad } from "./machineGuard";

const RECHECK_MS = 5_000;

interface Waiter {
  id: string;
  go: () => void;
  forced: boolean;
}

export interface QueueSnapshot {
  /** Tabs waiting, in the order they'll start. */
  queued: readonly string[];
  /** Why the first one waits, in words. */
  reason: string | null;
}

let queue: Waiter[] = [];
/** Turns in flight: let through and not yet finished. */
const running = new Set<string>();
/** Let through and no output yet (a CLI and its MCP servers coming up). */
const starting = new Set<string>();
/** Put to sleep for memory and not run since, so they aren't picked twice. */
const slept = new Set<string>();
let reason: string | null = null;
let recheck: ReturnType<typeof setTimeout> | null = null;
let pumping = false;
let again = false;
let idleSource: () => Idle[] = () => [];

let snap: QueueSnapshot = { queued: [], reason: null };
const subs = new Set<() => void>();

function publish(): void {
  const queued = queue.map((w) => w.id);
  const r = queued.length ? reason : null;
  if (r === snap.reason && queued.length === snap.queued.length && queued.every((id, i) => id === snap.queued[i])) return;
  snap = { queued, reason: r };
  subs.forEach((f) => f());
}

export const agentQueue = {
  subscribe(fn: () => void): () => void {
    subs.add(fn);
    return () => {
      subs.delete(fn);
    };
  },
  getSnapshot(): QueueSnapshot {
    return snap;
  },
  /** Where idle sessions come from, for sleeping some when memory is short (App). */
  setIdleSource(fn: () => Idle[]): void {
    idleSource = fn;
  },
  /** Run `go` once tab `id` may start a turn. A tab already holding a turn
   *  (a retried resume) goes at once. */
  request(id: string, go: () => void): void {
    slept.delete(id);
    if (running.has(id)) {
      go();
      return;
    }
    queue = queue.filter((w) => w.id !== id);
    queue.push({ id, go, forced: false });
    publish();
    void pump();
  },
  isQueued(id: string): boolean {
    return queue.some((w) => w.id === id);
  },
  /** Skip the line for tab `id`, whatever the machine says. */
  startNow(id: string): void {
    const w = queue.find((x) => x.id === id);
    if (!w) return;
    w.forced = true;
    void pump();
  },
  /** Stop pressed, or the tab closed, while it waited. */
  cancel(id: string): void {
    const before = queue.length;
    queue = queue.filter((w) => w.id !== id);
    if (queue.length !== before) {
      publish();
      void pump();
    }
  },
  /** The turn's first output: it is up, and no longer counts as starting. */
  started(id: string): void {
    if (starting.delete(id)) void pump();
  },
  /** The turn ended, however it ended. */
  finished(id: string): void {
    const had = running.delete(id);
    starting.delete(id);
    if (had) void pump();
  },
};

async function readLoad(): Promise<MachineLoad | null> {
  try {
    return await invoke<MachineLoad>("machine_load");
  } catch {
    return null; // can't tell: don't hold work back on a failed read
  }
}

function later(): void {
  if (recheck) return;
  recheck = setTimeout(() => {
    recheck = null;
    void pump();
  }, RECHECK_MS);
}

/** Put one idle session to sleep to give memory back: the coldest first. */
function sleepOne(load: MachineLoad): void {
  const s = readGuard(settingsStore.getSnapshot().system.agents);
  const busy = new Set([...running, ...queue.map((w) => w.id)]);
  const pick = sleepOrder(
    s,
    load.pressure,
    idleSource().filter((i) => !busy.has(i.id) && !slept.has(i.id)),
    Date.now(),
  )[0];
  if (!pick) return;
  slept.add(pick);
  void invoke("agent_close", { id: pick }).catch(() => {});
}

async function pump(): Promise<void> {
  if (pumping) {
    again = true;
    return;
  }
  pumping = true;
  try {
    do {
      again = false;
      while (queue.length) {
        const s = readGuard(settingsStore.getSnapshot().system.agents);
        const w = queue.find((x) => x.forced) ?? queue[0];
        if (!w.forced) {
          const full = slotsFull(s, running.size, starting.size);
          if (full) {
            reason = full;
            break; // a turn finishing or starting pumps again
          }
          if (s.guard !== "off") {
            const load = await readLoad();
            // Stop, a close or a newer request may have taken it out meanwhile.
            if (!queue.includes(w)) continue;
            const busy = load ? machineBusy(s, load) : null;
            if (busy && load) {
              reason = `${busy}`;
              sleepOne(load);
              later();
              break;
            }
          }
        }
        queue = queue.filter((x) => x !== w);
        running.add(w.id);
        starting.add(w.id);
        reason = null;
        publish();
        w.go();
      }
    } while (again);
  } finally {
    pumping = false;
    publish();
  }
}
