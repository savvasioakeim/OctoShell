// Checks the steps of a QA that a command can prove. Claude, which can only read the
// feature's folder, writes the commands. You see them before OctoShell runs them, or
// not, when Settings says that a QA is checked by itself. It ticks steps and never
// approves a feature.
import { invoke } from "@tauri-apps/api/core";
import { AiClient } from "../ai/AiClient";
import { isWindows } from "../platform/platform";
import { normKey } from "../projects/projectConfig";
import { serviceStore } from "../services/serviceStore";
import { settingsStore } from "../settings/settingsStore";
import { notify } from "../util/notify";
import { checksLine, parsePlan, planPrompt, type CheckPoint } from "./checkPlan";
import { pointsIn } from "./parseQa";
import { qaHistory } from "./qaHistory";
import type { QaChecks, QaItem } from "./qaTypes";

const SECONDS = 60;
const OUTPUT = 1500;
/** How long a dev server has to answer. */
const SERVER_MS = 60_000;

/** Where a feature runs: its folder, and its dev server when it has a command for one. */
export interface Place {
  cwd: string;
  /** Its code was put together anew, under a dev server that may still run the old. */
  remade?: boolean;
  start?: () => Promise<{ error?: string }>;
}

interface Job {
  checks: QaChecks;
  folders: Set<string>;
  stopped: boolean;
  /** The turn or the command that runs. */
  id: string;
}

const client = new AiClient();
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

class Checks {
  /** The ones under way. A finished one is in the QA history. */
  private live = new Map<string, Job>();
  private listeners = new Set<() => void>();
  private last: Promise<unknown> = Promise.resolve();
  /** Set by the orchestrator's panel, which knows the open projects. */
  place: ((item: QaItem) => Place) | null = null;

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  private emit = () => this.listeners.forEach((l) => l());

  get(session: string): QaChecks | undefined {
    return this.live.get(session)?.checks ?? qaHistory.get(session)?.checks;
  }

  /** A new QA: check it by itself, if that is on. */
  auto(session: string): void {
    if (settingsStore.getSnapshot().reviewAgent.checkQa) void this.write(session, true);
  }

  /** Have the commands written, and with `run` run them too. One QA at a time. */
  async write(session: string, run = false): Promise<void> {
    if (this.live.has(session)) return;
    const job: Job = { checks: { state: "writing", items: {} }, folders: new Set(), stopped: false, id: "" };
    this.live.set(session, job);
    this.emit();
    const mine = this.last.then(async () => {
      try {
        if (!job.stopped) await this.plan(session, job, run);
        if (!job.stopped && run && job.checks.state === "ready") await this.execute(session, job);
      } catch (e) {
        job.checks = { ...job.checks, state: "stopped", note: message(e) };
      } finally {
        this.finish(session, job);
      }
      if (run && !job.stopped) notify("🐙 QA checked", `${qaHistory.get(session)?.title ?? "QA"}: ${[job.checks.note, checksLine(Object.values(job.checks.items).flat())].filter(Boolean).join(" ")}`);
    });
    this.last = mine;
    await mine;
  }

  /** Run the commands you have seen. */
  async run(session: string): Promise<void> {
    const checks = this.get(session);
    if (this.live.has(session) || checks?.state !== "ready") return;
    const job: Job = { checks: { ...checks, state: "running" }, folders: new Set(Object.values(checks.folders ?? {}).map(normKey)), stopped: false, id: "" };
    this.live.set(session, job);
    this.emit();
    const mine = this.last.then(async () => {
      try {
        if (!job.stopped) await this.execute(session, job);
      } catch (e) {
        job.checks = { ...job.checks, state: "stopped", note: message(e) };
      } finally {
        this.finish(session, job);
      }
    });
    this.last = mine;
    await mine;
  }

  /** End what is under way, or drop the commands that wait for you. */
  stop(session: string): void {
    const job = this.live.get(session);
    if (!job) {
      qaHistory.setChecks(session, undefined);
      return this.emit();
    }
    job.stopped = true;
    if (job.id) {
      void client.cancel(job.id);
      void invoke("stop_check", { id: job.id }).catch(() => {});
    }
  }

  /** The code in this folder is about to change, so what is found there means nothing. */
  stopIn(cwd: string): void {
    for (const [session, job] of this.live) if (job.folders.has(normKey(cwd))) this.stop(session);
  }

  private finish(session: string, job: Job): void {
    this.live.delete(session);
    qaHistory.setChecks(session, job.stopped ? undefined : job.checks);
    this.emit();
  }

  private async plan(session: string, job: Job, fresh: boolean): Promise<void> {
    const items = qaHistory.get(session)?.items ?? [];
    const found: Record<string, CheckPoint[]> = {};
    const folders: Record<string, string> = {};
    const urls: Record<string, string> = {};
    const notes = new Set<string>();
    const groups = new Map<string, { place: Place; items: QaItem[] }>();
    for (const item of items) {
      const leave = (why: string) => { found[item.id] = pointsIn(item).map(() => ({ why })); };
      if (item.fork) {
        leave("Its code comes from a fork, so nothing about it runs by itself.");
        continue;
      }
      try {
        const place = this.place?.(item);
        if (!place) throw new Error("The orchestrator's panel is not open.");
        const key = normKey(place.cwd);
        folders[item.id] = place.cwd;
        job.folders.add(key);
        const group = groups.get(key) ?? { place, items: [] };
        group.items.push(item);
        groups.set(key, group);
      } catch (e) {
        leave(message(e));
      }
    }
    for (const { place, items } of groups.values()) {
      const { url, error } = await this.server(place, fresh, job);
      if (error) notes.add(`The dev server did not start, so nothing was asked of it. ${error}`);
      if (job.stopped) return;
      const asked = items.map((it) => ({ title: it.title, steps: pointsIn(it) }));
      const { orchestrator: o } = settingsStore.getSnapshot();
      const own = o.provider === "claude";
      job.id = crypto.randomUUID();
      const reply = await client.chat([{ role: "user", content: planPrompt({ items: asked, folder: place.cwd, url, windows: isWindows() }) }], undefined, {
        provider: "claude",
        model: own ? o.model : null,
        configDir: own ? settingsStore.configDirFor(o.profileId, "claude") : null,
        requestId: job.id,
        folder: place.cwd,
        keepOut: true,
      });
      if (job.stopped) return;
      const plan = parsePlan(reply, asked);
      if (!plan) throw new Error("Claude's answer had no list of checks. Try again.");
      items.forEach((it, i) => {
        found[it.id] = plan[i];
        if (url) urls[it.id] = url;
      });
    }
    const any = Object.values(found).flat().some((p) => p.command);
    job.checks = { state: any ? "ready" : "done", items: found, folders, urls, note: [...notes].join(" ") || undefined };
    this.emit();
  }

  /** The address of the place's dev server, once it answers. `fresh`: one that ran
   *  before its code was put together starts again. */
  private async server(place: Place, fresh: boolean, job: Job): Promise<{ url?: string; error?: string }> {
    const here = () => serviceStore.getSnapshot().find((s) => normKey(s.cwd) === normKey(place.cwd) && s.status !== "exited");
    const old = here();
    if (old && fresh && place.remade) await serviceStore.restart(old.id);
    else if (!old) {
      if (!place.start) return {};
      // Without one, the steps that need no server can still be checked.
      const { error } = await place.start();
      if (error) return { error };
    }
    for (const end = Date.now() + SERVER_MS; Date.now() < end && !job.stopped; await new Promise((r) => setTimeout(r, 300))) {
      const s = here();
      if (!s) return { error: "It ended by itself. Its output is in Services." };
      if (s.status === "running") return { url: s.url };
    }
    return { error: `It was not up after ${SERVER_MS / 1000} seconds.` };
  }

  private async execute(session: string, job: Job): Promise<void> {
    for (const item of qaHistory.get(session)?.items ?? []) {
      const url = job.checks.urls?.[item.id];
      if (!url || !job.checks.items[item.id]?.some((p) => p.command)) continue;
      const place = this.place?.(item);
      const now = place && (await this.server(place, false, job));
      if (job.stopped) return;
      if (now?.error) throw new Error(`The dev server did not start. ${now.error}`);
      if (now?.url !== url) throw new Error("The dev server is not where these commands look for it. Have them written again.");
    }
    const items = Object.fromEntries(Object.entries(job.checks.items).map(([id, points]) => [id, points.map((p) => ({ ...p }))]));
    job.checks = { ...job.checks, state: "running", items };
    for (const [item, points] of Object.entries(items)) {
      for (const p of points) {
        if (!p.command) continue;
        if (job.stopped) return;
        this.emit();
        job.id = crypto.randomUUID();
        const end = await invoke<{ output: string; code: number | null; timedOut: boolean }>("run_check", {
          id: job.id, cwd: job.checks.folders?.[item], command: p.command, seconds: SECONDS,
        }).catch((e) => ({ output: message(e), code: null, timedOut: false }));
        const out = end.output.trim();
        p.state = end.code === 0 ? "passed" : "failed";
        p.output = `${out.length > OUTPUT ? `…${out.slice(-OUTPUT)}` : out}${end.timedOut ? `\n(it did not end within ${SECONDS} seconds)` : ""}`.trim();
      }
    }
    job.checks = { ...job.checks, state: "done" };
  }
}

export const qaChecks = new Checks();
