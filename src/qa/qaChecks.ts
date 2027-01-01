// Checks the steps of a QA that a command can prove. Claude, which can only read the
// feature's folder, writes the commands. You see them before OctoShell runs them, or
// not, when Settings says that a QA is checked by itself. The steps that need clicks an
// agent can try in a browser (qaTester.ts). They tick steps and never approve a feature.
import { invoke } from "@tauri-apps/api/core";
import { AiClient } from "../ai/AiClient";
import { isWindows } from "../platform/platform";
import { normKey } from "../projects/projectConfig";
import { browserStore } from "../browser/browserStore";
import { loginsOf } from "../browser/logins";
import { isLocal } from "../browser/sites";
import { serviceStore } from "../services/serviceStore";
import { settingsStore } from "../settings/settingsStore";
import { notify } from "../util/notify";
import { checksLine, parsePlan, planPrompt, type CheckPoint } from "./checkPlan";
import { pointsIn, stepsOf } from "./parseQa";
import { qaHistory } from "./qaHistory";
import { tryInBrowser } from "./qaTester";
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
  /** The other server it needs, when it has one. */
  backend?: () => Promise<{ error?: string }>;
}

interface Job {
  checks: QaChecks;
  folders: Set<string>;
  stopped: boolean;
  /** The turn or the command that runs. */
  id: string;
  /** You answer what the agent waits for. */
  reply?: (yes: boolean) => void;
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
    if (!settingsStore.getSnapshot().reviewAgent.checkQa) return;
    void this.write(session, true);
    // The user lets agents use a browser, so what is left goes there.
    if (browserStore.getSnapshot()) void this.last.then(() => this.get(session) && this.tryIt(session));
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

  /** The sign-ins that fit a server of this computer. */
  logins(session: string): string[] {
    const names = (qaHistory.get(session)?.items ?? []).flatMap((item) => {
      try {
        return loginsOf(this.place!(item).cwd, browserStore.getLogins().all).filter((l) => isLocal(l.url)).map((l) => l.name);
      } catch {
        return [];
      }
    });
    return [...new Set(names)];
  }

  /** Have an agent try the steps in a browser that no command proved or refuted. */
  async tryIt(session: string, login?: string): Promise<void> {
    const before = this.get(session);
    if (this.live.has(session) || before?.state === "ready") return;
    const job: Job = { checks: { ...before, state: "trying", note: undefined, items: { ...before?.items } }, folders: new Set(), stopped: false, id: "" };
    this.live.set(session, job);
    this.emit();
    const mine = this.last.then(async () => {
      try {
        await this.trials(session, job, login);
        job.checks = { ...job.checks, state: "done" };
      } catch (e) {
        job.checks = { ...job.checks, state: "stopped", note: message(e) };
      } finally {
        const { trying: _, asks: __, ...checks } = job.checks;
        // What was found before you stopped it still holds.
        job.checks = job.stopped ? { ...checks, state: "done" } : checks;
        this.live.delete(session);
        qaHistory.setChecks(session, job.checks);
        this.emit();
      }
      if (!job.stopped) notify("🐙 QA tried in a browser", `${qaHistory.get(session)?.title ?? "QA"}: ${checksLine(Object.values(job.checks.items).flat())}`);
    });
    this.last = mine;
    await mine;
  }

  private async trials(session: string, job: Job, login?: string): Promise<void> {
    const change = (part: Partial<QaChecks>) => {
      job.checks = { ...job.checks, ...part };
      this.emit();
    };
    const notes = new Set<string>();
    const fresh = new Set<string>();
    for (const item of qaHistory.get(session)?.items ?? []) {
      if (job.stopped) return;
      const texts = pointsIn(item);
      const points: CheckPoint[] = texts.map((_, i) => ({ ...job.checks.items[item.id]?.[i] }));
      const open = points.flatMap((p, i) => (p.state && p.by !== "browser" ? [] : [i]));
      const save = () => change({ items: { ...job.checks.items, [item.id]: points.map((p) => ({ ...p })) } });
      const leave = (why: string) => {
        for (const i of open) if (!points[i].state) points[i] = { why };
        save();
      };
      if (!open.length) continue;
      for (const i of open) points[i] = {};
      if (item.fork) {
        leave("Its code comes from a fork, so nothing about it runs by itself.");
        continue;
      }
      let place: Place;
      try {
        if (!this.place) throw new Error("The orchestrator's panel is not open.");
        place = this.place(item);
      } catch (e) {
        leave(message(e));
        continue;
      }
      job.folders.add(normKey(place.cwd));
      change({ trying: item.id });
      save();
      const back = (await place.backend?.().catch((e) => ({ error: message(e) })))?.error;
      if (back) notes.add(`The backend of "${item.title}" did not start as it should. ${back}`);
      const { url, error } = await this.server(place, !fresh.has(normKey(place.cwd)), job);
      fresh.add(normKey(place.cwd));
      if (job.stopped) return;
      if (!url) {
        leave(error ? `The dev server did not start. ${error}` : "It has no dev server to open in a browser.");
        continue;
      }
      const { orchestrator: o } = settingsStore.getSnapshot();
      const own = o.provider === "claude";
      job.id = `qa:${crypto.randomUUID()}`;
      const mine = login && loginsOf(place.cwd, browserStore.getLogins().all).some((l) => l.name === login) ? login : undefined;
      const ask = (kind: "site" | "signIn", what: string, why: string) => {
        const answer = new Promise<boolean>((ok) => {
          job.reply = (yes) => {
            job.reply = undefined;
            change({ asks: undefined });
            ok(yes);
          };
        });
        change({ asks: { kind, what, why } });
        notify("🐙 The QA waits for you", kind === "site" ? `May the agent open ${what}?` : `Sign in: ${what}`);
        return { answer, settle: (yes: boolean) => job.reply?.(yes) };
      };
      const outcome = await tryInBrowser(job.id, {
        title: item.title, about: stepsOf(item).length ? item.whatToCheck : "", steps: open.map((i) => ({ n: i + 1, text: texts[i] })),
        cwd: place.cwd, url, project: item.project ?? item.title, login: mine,
        model: own ? o.model : null, configDir: own ? settingsStore.configDirFor(o.profileId, "claude") : null,
        ask: (host) => ask("site", host, "").answer,
        askSignIn: (where, why) => ask("signIn", where, why),
        found: (n, point) => {
          points[n - 1] = point;
          save();
        },
      }, () => job.stopped);
      job.reply?.(false);
      if (outcome.error) notes.add(`The test of "${item.title}" ended early. ${outcome.error}`);
      if (outcome.unfilmed) notes.add(`There is no video. ${outcome.unfilmed}`);
      change({
        videos: { ...job.checks.videos, ...(outcome.video ? { [item.id]: outcome.video } : {}) },
        problems: { ...job.checks.problems, [item.id]: outcome.problems },
      });
      if (job.stopped) return;
      for (const i of open) if (!points[i].state && !points[i].why) points[i] = { why: outcome.error ? "The agent did not get to it." : "The agent did not say how it went." };
      save();
    }
    change({ note: [...notes].join(" ") || undefined });
  }

  /** Your answer to what the agent waits for. */
  reply(session: string, yes: boolean): void {
    this.live.get(session)?.reply?.(yes);
  }

  /** End what is under way, or drop the commands that wait for you. */
  stop(session: string): void {
    const job = this.live.get(session);
    if (!job) {
      qaHistory.setChecks(session, undefined);
      return this.emit();
    }
    job.stopped = true;
    job.reply?.(false);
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
