// The browser that agents test with: one window per project, that the user sees and can use
// too. An agent works in the tab OctoShell opened and in what comes out of it; tabs that the
// user opens stay the user's. Pages of this computer open freely, for others the user is asked.
import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { Shot } from "../recording/film";
import { recordingStore } from "../recording/recordingStore";
import { KEY, loadJSON, saveJSON } from "../util/persist";
import { Cdp } from "./cdp";
import { loginsOf, profileOf, saveLogins, savedLogins, type Login } from "./logins";
import inPage from "./inPage.js?raw";
import { readKey } from "./keys";
import { isLocal, readAddress } from "./sites";

/** Who asks for it: the agent of a project, and how to ask its user about a site. */
export interface Tester {
  id: string;
  cwd: string;
  /** It tests for a QA that the user asked for: in a browser of its own, as a new visitor. */
  apart?: true;
  ask: (host: string, kept: boolean) => Promise<boolean>;
  /** Ask its user to sign in. `settle` is for when that ended elsewhere. */
  askSignIn: (where: string, why: string) => { answer: Promise<boolean>; settle: (yes: boolean) => void };
}
/** With the profile it uses: the project's own, or that of a sign-in. */
type Placed = Tester & { key: string; login?: Login };
interface Signing {
  over: Promise<boolean>;
  finish: (yes: boolean) => void;
}

type Args = Record<string, unknown>;
type Said = { at: number; kind: "console" | "error" | "network" | "dialog" | "tab" | "site"; text: string };
type Box = { x: number; y: number; width: number; height: number };
/** `words` is where the words of it are, when it is nothing but words. */
type Point = { x: number; y: number; ref?: string; name: string; box: Box; words?: Box };

const WORLD = "octo";
const IDLE_MS = 20 * 60_000;
/** The agent's question waits for 90 s at most. */
const PATIENCE_MS = 70_000;
const PAGE_CHARS = 6000;
const CHANGE_CHARS = 2500;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const words = (e: unknown) => (e instanceof Error ? e.message : String(e));
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
const str = (v: unknown) => (typeof v === "string" ? v : "");
const num = (v: unknown, least: number, most: number) => (typeof v === "number" && isFinite(v) ? Math.min(most, Math.max(least, v)) : undefined);
const js = JSON.stringify;

interface Page {
  target: string;
  session: string;
  /** Our world in the page that is loaded now. */
  world: number | null;
  loading: Map<string, { what: string; at: number }>;
  /** How much larger than its own size it is drawn. */
  scale: number;
  /** Where the mouse was left. */
  at: { x: number; y: number } | null;
}

class Browser {
  pages: Page[] = [];
  said: Said[] = [];
  told = 0;
  dialogs: "accept" | "dismiss" = "accept";
  /** The size that pages are told, when it is not that of the window. */
  shape: { width?: number; height?: number; phone: boolean } | null = null;
  waitingFor = new Map<string, Promise<boolean>>();
  /** The user has the window, to sign in. */
  signing: Signing | null = null;
  drag: ((data: unknown) => void) | null = null;
  /** It is filmed for others to see: slower, on the whole screen, with a camera that goes along. */
  promo = false;
  /** The step that is being filmed. */
  shot: Partial<Shot> | null = null;
  /** Nothing has moved in it yet. */
  opening = false;
  /** What came up on the page, with its place in the video. */
  seen: { line: string; at?: number }[] = [];
  constructor(readonly cdp: Cdp, readonly allowed: Set<string>, public tester: Placed) {}

  get page(): Page {
    const p = this.pages[this.pages.length - 1];
    if (!p) throw new Error("the tab was closed. Open the page again");
    return p;
  }

  say(kind: Said["kind"], text: string) {
    if (this.signing) return;
    this.said.push({ at: Date.now(), kind, text: cut(text, 500) });
    if (this.said.length > 400) this.told = Math.max(0, this.told - this.said.splice(0, 100).length);
    if (kind !== "console") recordingStore.note(this.tester.id, `${kind}: ${cut(text, 160)}`);
  }

  saw(lines: string[]) {
    const at = recordingStore.now(this.tester.id);
    this.seen.push(...lines.map((line) => ({ line, at })));
    if (this.seen.length > 3000) this.seen.splice(0, 1000);
  }

  /** What was not told yet. */
  news(): string[] {
    const fresh = this.said.slice(this.told).filter((s) => s.kind !== "console");
    this.told = this.said.length;
    return fresh.slice(-15).map((s) => `${s.kind}: ${s.text}`);
  }

  ask(method: string, params: Args = {}) {
    return this.cdp.ask(method, params, this.page.session);
  }

  /** Something in our world of the page, which may just be loading. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async inPage(expression: string): Promise<any> {
    for (let i = 0; ; i++) {
      const contextId = this.page.world;
      if (contextId === null) {
        if (i > 100) throw new Error("the page does not load");
        await sleep(100);
        continue;
      }
      try {
        const { result, exceptionDetails } = await this.ask("Runtime.evaluate", { expression, contextId, awaitPromise: true, returnByValue: true });
        if (exceptionDetails) throw new Error(cut((exceptionDetails.exception?.description ?? exceptionDetails.text).split("\n")[0].replace(/^Error: /, ""), 700));
        return result.value;
      } catch (e) {
        // It went to another page meanwhile.
        if (!/context|navigated|Cannot find/i.test(words(e)) || i > 100) throw e;
        if (this.page.world === contextId) this.page.world = null;
        await sleep(100);
      }
    }
  }

  /** Whether something loads that began not long ago. Of some, such as what other sites put in a page, the end is never told. */
  busy(most: number): boolean {
    return [...this.page.loading.values()].some((l) => Date.now() - l.at < most);
  }

  /** Until nothing loads and nothing changes, or it is clear that it never stops. */
  async settle(most = 3000): Promise<void> {
    await sleep(60);
    for (const end = Date.now() + most; Date.now() < end; await sleep(60)) {
      if (this.waitingFor.size) return;
      if (!this.busy(most) && (await this.inPage("document.readyState !== 'loading' && octo.quietFor() > 200"))) return;
    }
  }

  /** Whether the user says yes to all, if the answer comes in time. */
  async answered(asked: Promise<boolean>[], most: number): Promise<boolean> {
    const said = await Promise.race([Promise.all(asked), sleep(Math.max(0, most)).then(() => null)]);
    if (!said) throw new Error("the user has not answered yet whether you may open that site. The question goes away when your turn ends, so go on with something else and try again, or say what you wait for");
    return said.every(Boolean);
  }

  async may(url: string): Promise<boolean> {
    if (isLocal(url) || this.signing) return true;
    const { host } = new URL(url);
    if (this.allowed.has(host)) return true;
    let asked = this.waitingFor.get(host);
    if (!asked) {
      this.say("site", `the user is asked whether you may open ${host}`);
      const { login } = this.tester;
      asked = this.tester.ask(host, !!login).catch(() => false).then((yes) => {
        if (yes) this.allowed.add(host);
        if (yes && login) browserStore.allow(login, host);
        this.waitingFor.delete(host);
        this.say("site", yes ? `the user allowed ${host}` : `the user did not allow ${host}. Do not try to reach it another way`);
        return yes;
      });
      this.waitingFor.set(host, asked);
    }
    return asked;
  }
}

/** What was done, for the user, who has no use for refs. */
const plain = (text: string) => cut(text.replace(/\[e\d+ (\S+(?: field)? ".*?")[^\]]*\]/g, "$1"), 160);

class BrowserStore {
  private on = loadJSON<boolean>(KEY.agentsBrowse, false);
  private listeners = new Set<() => void>();
  private open = new Map<string, Promise<Browser>>();
  /** Sites the user allowed, by project, until OctoShell closes. */
  private allowed = new Map<string, Set<string>>();
  private idle = new Map<string, ReturnType<typeof setTimeout>>();
  private turns = new Map<string, Promise<unknown>>();

  constructor() {
    if (this.on) void invoke("agents_may_browse", { on: true }).catch(() => {});
  }
  getSnapshot = () => this.on;
  subscribe = (cb: () => void) => {
    this.listeners.add(cb);
    return () => { this.listeners.delete(cb); };
  };
  setOn(on: boolean) {
    this.on = on;
    saveJSON(KEY.agentsBrowse, on);
    void invoke("agents_may_browse", { on }).catch(() => {});
    this.listeners.forEach((l) => l());
    if (!on) for (const cwd of this.open.keys()) void this.close(cwd);
  }

  // ---- the window ----

  private async start(tester: Placed): Promise<Browser> {
    const { key: cwd, login } = tester;
    const { port, path, fresh } = await invoke<{ port: number; path: string; fresh: boolean }>("browser_start", { project: cwd, origin: location.origin });
    if (login || !this.allowed.has(cwd)) this.allowed.set(cwd, new Set(login?.sites));
    let browser: Browser | null = null;
    const early: [string, Args, string | undefined][] = [];
    const cdp = await Cdp.connect(port, path, {
      event: (m, p, s) => (browser ? void this.event(browser, m, p, s).catch(() => {}) : void early.push([m, p, s])),
      closed: () => {
        this.open.delete(cwd);
        browser?.signing?.finish(false);
      },
    });
    browser = new Browser(cdp, this.allowed.get(cwd)!, tester);
    const { targetInfos } = await cdp.ask("Target.getTargets");
    const blank = targetInfos.find((t: { type: string; url: string }) => t.type === "page" && t.url === "about:blank");
    const targetId: string = blank?.targetId ?? (await cdp.ask("Target.createTarget", { url: "about:blank" })).targetId;
    const { sessionId } = await cdp.ask("Target.attachToTarget", { targetId, flatten: true });
    await this.adopt(browser, targetId, sessionId);
    await cdp.ask("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: [{ type: "page" }] });
    // A test starts where the last one can't disturb it, but keeps who is logged in.
    await cdp.ask("Browser.setDownloadBehavior", { behavior: "deny", eventsEnabled: true }).catch(() => {});
    if (fresh) await this.enlarge(browser);
    for (const [m, p, s] of early) void this.event(browser, m, p, s).catch(() => {});
    return browser;
  }

  private async adopt(b: Browser, target: string, session: string): Promise<void> {
    const page: Page = { target, session, world: null, loading: new Map(), scale: 1, at: null };
    b.pages.push(page);
    const ask = (m: string, p: Args = {}) => b.cdp.ask(m, p, session);
    await Promise.all([
      ask("Page.enable"), ask("Runtime.enable"), ask("Network.enable"), ask("Log.enable"),
      ask("Page.addScriptToEvaluateOnNewDocument", { source: inPage, worldName: WORLD, runImmediately: true }),
      // Before it asks for a page that the user has not allowed.
      ask("Fetch.enable", { patterns: [{ urlPattern: "*", resourceType: "Document" }] }),
      // As if it were in front, also while the user writes elsewhere.
      ask("Emulation.setFocusEmulationEnabled", { enabled: true }),
      // A new tab stands still until here, and answers some of these only when it goes on.
      ask("Runtime.runIfWaitingForDebugger"),
    ]);
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async event(b: Browser, method: string, p: any, session: string | undefined): Promise<void> {
    if (method === "Target.attachedToTarget") {
      const { targetInfo, sessionId, waitingForDebugger } = p;
      if (!waitingForDebugger || !b.pages.some((x) => x.target === targetInfo.openerId)) {
        await b.cdp.ask("Runtime.runIfWaitingForDebugger", {}, sessionId).catch(() => {});
        if (!b.pages.some((x) => x.session === sessionId)) await b.cdp.ask("Target.detachFromTarget", { sessionId }).catch(() => {});
        return;
      }
      b.say("tab", "a new tab opened, and you are in it now. When it closes, you are back in the one before");
      await this.adopt(b, targetInfo.targetId, sessionId);
      if (b.shape) await this.reshape(b);
      return;
    }
    if (method === "Target.detachedFromTarget") {
      b.pages = b.pages.filter((x) => x.session !== p.sessionId);
      return;
    }
    if (method === "Browser.downloadWillBegin") b.say("tab", `a download of ${p.suggestedFilename} began. It is not kept`);
    const page = b.pages.find((x) => x.session === session);
    if (!page) return;
    switch (method) {
      case "Runtime.executionContextCreated":
        if (p.context.name === WORLD && p.context.auxData?.frameId === page.target) page.world = p.context.id;
        break;
      case "Runtime.executionContextDestroyed":
        if (p.executionContextId === page.world) page.world = null;
        break;
      case "Runtime.executionContextsCleared":
        page.world = null;
        break;
      case "Runtime.consoleAPICalled": {
        const text = p.args.map((a: { value?: unknown; description?: string }) => (a.value !== undefined ? (typeof a.value === "string" ? a.value : js(a.value)) : a.description ?? "")).join(" ");
        b.say(p.type === "error" || p.type === "assert" ? "error" : "console", p.type === "log" ? text : `${p.type}: ${text}`);
        break;
      }
      case "Runtime.exceptionThrown":
        b.say("error", `uncaught ${p.exceptionDetails.exception?.description ?? p.exceptionDetails.text}`);
        break;
      case "Log.entryAdded":
        // Those of the network come as such, with the method.
        if (p.entry.level === "error" && p.entry.source !== "network") b.say("error", p.entry.text);
        break;
      case "Network.requestWillBeSent":
        if (!["EventSource", "WebSocket", "Ping", "Preflight"].includes(p.type)) page.loading.set(p.requestId, { what: `${p.request.method} ${cut(p.request.url, 200)}`, at: Date.now() });
        break;
      case "Network.responseReceived":
        if (p.response.status >= 400) b.say("network", `${p.response.status} ${page.loading.get(p.requestId)?.what ?? p.response.url}`);
        break;
      case "Network.loadingFinished":
        page.loading.delete(p.requestId);
        break;
      case "Network.loadingFailed":
        if (!p.canceled && page.loading.has(p.requestId)) b.say("network", `failed (${p.errorText}) ${page.loading.get(p.requestId)!.what}`);
        page.loading.delete(p.requestId);
        break;
      case "Page.javascriptDialogOpening":
        b.say("dialog", `${p.type} "${p.message}", ${b.dialogs}ed`);
        await b.cdp.ask("Page.handleJavaScriptDialog", { accept: b.dialogs === "accept" || p.type === "beforeunload" }, session);
        break;
      case "Input.dragIntercepted":
        b.drag?.(p.data);
        break;
      case "Fetch.requestPaused": {
        // What a page shows inside itself is its own matter.
        const free = p.frameId !== page.target || (await b.may(p.request.url));
        await b.cdp.ask(free ? "Fetch.continueRequest" : "Fetch.failRequest", { requestId: p.requestId, ...(free ? {} : { errorReason: "Aborted" }) }, session).catch(() => {});
        break;
      }
    }
  }

  private async reach(tester: Placed, start: boolean): Promise<Browser> {
    let opening = this.open.get(tester.key);
    if (!opening) {
      if (!start) throw new Error("the browser is not open. Call browser_open first");
      opening = this.start(tester);
      this.open.set(tester.key, opening);
      opening.catch(() => this.open.delete(tester.key));
    }
    const browser = await opening;
    if (tester.id) browser.tester = tester;
    return browser;
  }

  async close(cwd: string): Promise<void> {
    const opening = this.open.get(cwd);
    this.open.delete(cwd);
    clearTimeout(this.idle.get(cwd));
    const b = await opening;
    if (b) await this.keep(b);
    await b?.cdp.ask("Browser.close").catch(() => {});
  }

  private rest(cwd: string) {
    clearTimeout(this.idle.get(cwd));
    this.idle.set(cwd, setTimeout(() => void this.idled(cwd), IDLE_MS));
  }

  private async idled(key: string) {
    const b = await this.open.get(key);
    if (recordingStore.getSnapshot().live || b?.signing) this.rest(key);
    else await this.close(key);
  }

  // ---- sign-ins ----

  private logins = { all: savedLogins(), signing: new Set<string>() };
  /** The sign-in that each agent uses now. */
  private uses = new Map<string, string>();
  getLogins = () => this.logins;
  private setLogins(all: Login[], signing = this.logins.signing) {
    this.logins = { all, signing };
    saveLogins(all);
    this.listeners.forEach((l) => l());
  }

  addLogin(name: string, cwd: string, url: string): Login {
    if (loginsOf(cwd, this.logins.all).some((l) => l.name.toLowerCase() === name.toLowerCase())) throw new Error(`This project already has a sign-in named ${name}`);
    const login: Login = { id: crypto.randomUUID(), name, cwd, url, sites: [new URL(url).host] };
    this.setLogins([...this.logins.all, login]);
    return login;
  }
  async removeLogin(login: Login): Promise<void> {
    const key = profileOf(login.cwd, login);
    await this.close(key);
    await invoke("browser_forget", { project: key });
    this.setLogins(this.logins.all.filter((l) => l.id !== login.id));
  }
  allow(login: Login, host: string) {
    this.setLogins(this.logins.all.map((l) => (l.id === login.id && !l.sites.includes(host) ? { ...l, sites: [...l.sites, host] } : l)));
  }

  /** The user opens it to sign in. It ends with `signedIn`, or when the window is closed. */
  async signIn(login: Login): Promise<void> {
    const key = profileOf(login.cwd, login);
    const fresh = !this.open.has(key);
    const b = await this.reach({ id: "", key, cwd: login.cwd, login, ask: async () => false, askSignIn: () => ({ answer: new Promise(() => {}), settle: () => {} }) }, true);
    this.rest(key);
    if (b.signing) return;
    this.handOver(b);
    if (fresh) await b.ask("Page.navigate", { url: login.url });
  }
  signedIn(login: Login) {
    void this.open.get(profileOf(login.cwd, login))?.then(async (b) => {
      b.signing?.finish(true);
      // Nobody else needs the window.
      if (!b.tester.id) await this.close(b.tester.key);
    });
  }

  /** The window is the user's until `finish`: nothing is asked, noted or filmed, and agents wait. */
  private handOver(b: Browser): Signing {
    const { login, id } = b.tester;
    let finish = (_: boolean) => {};
    const over = new Promise<boolean>((ok) => { finish = ok; });
    void recordingStore.hold(id, "signIn");
    // The user can also just close the window.
    const keeping = setInterval(() => void this.keep(b), 3000);
    const mark = (on: boolean) => {
      if (!login) return;
      const signing = new Set(this.logins.signing);
      if (on) signing.add(login.id);
      else signing.delete(login.id);
      this.setLogins(this.logins.all, signing);
    };
    b.signing = {
      over: over.then(async (yes) => {
        clearInterval(keeping);
        await this.keep(b);
        // Signing in can end on a site that is not for the agent.
        const { currentIndex, entries } = await b.ask("Page.getNavigationHistory").catch(() => ({ currentIndex: 0, entries: [] }));
        const at: string | undefined = entries[currentIndex]?.url;
        if (at && !isLocal(at) && !b.allowed.has(new URL(at).host)) await b.ask("Page.navigate", { url: login?.url ?? "about:blank" }).catch(() => {});
        b.signing = null;
        mark(false);
        if (yes && login) this.setLogins(this.logins.all.map((l) => (l.id === login.id ? { ...l, at: Date.now() } : l)));
        await recordingStore.release("signIn");
        return yes;
      }),
      finish,
    };
    mark(true);
    void this.raise(b).catch(() => {});
    return b.signing;
  }

  /** In front of the user. */
  private async raise(b: Browser) {
    await b.ask("Page.bringToFront");
    const { windowId, bounds } = await b.cdp.ask("Browser.getWindowForTarget", { targetId: b.page.target });
    const { windowState } = bounds;
    await b.cdp.ask("Browser.setWindowBounds", { windowId, bounds: { windowState: "minimized" } });
    await b.cdp.ask("Browser.setWindowBounds", { windowId, bounds: { windowState: windowState === "minimized" ? "normal" : windowState } });
  }

  /** Many apps sign a user out when the browser closes, and this one closes often. */
  private async keep(b: Browser): Promise<void> {
    if (!b.tester.login) return;
    try {
      const { cookies } = await b.cdp.ask("Storage.getCookies");
      const short = cookies.filter((c: { session: boolean }) => c.session);
      if (!short.length) return;
      const expires = Date.now() / 1000 + 30 * 86400;
      await b.cdp.ask("Storage.setCookies", {
        cookies: short.map((c: Record<string, unknown>) => ({
          name: c.name, value: c.value, path: c.path, secure: c.secure, httpOnly: c.httpOnly, sameSite: c.sameSite, priority: c.priority, partitionKey: c.partitionKey, expires,
          // A cookie of one host only is given by address. With a domain it would count for those under it too.
          ...(String(c.domain).startsWith(".") ? { domain: c.domain } : { url: `http${c.secure ? "s" : ""}://${c.domain}${c.path}` }),
        })),
      });
    } catch { /* the window is closed */ }
  }

  private async signInFor(b: Browser, args: Args): Promise<Args> {
    if (!b.signing) {
      const signing = this.handOver(b);
      const where = b.tester.login?.name ?? "the page in its browser";
      const { answer, settle } = b.tester.askSignIn(where, cut(str(args.why), 300));
      void answer.then(signing.finish);
      void signing.over.then(settle);
    }
    const yes = await Promise.race([b.signing!.over, sleep(PATIENCE_MS).then(() => null)]);
    if (yes === null) return { waiting: true, note: "The user has not finished yet. Call browser_sign_in again at once to go on waiting: the question goes away when your turn ends." };
    if (!yes) throw new Error("the user did not sign in. Say in your report what you could not test");
    await b.settle();
    return { user_is_done: true, ...(await this.read(b, {})) };
  }

  /** A number for each thing an agent does, so that an older wait knows it is over. */
  private doing = new Map<string, number>();
  private begin(key: string): number {
    const n = (this.doing.get(key) ?? 0) + 1;
    this.doing.set(key, n);
    return n;
  }
  /** While the agent thinks and the page rests, a video of it stands still. */
  private async rests(b: Browser): Promise<void> {
    const { key, id } = b.tester;
    const n = this.begin(key);
    const now = () => this.doing.get(key) === n && this.open.has(key) && !b.signing && recordingStore.skipsThinking(id);
    let still = false;
    while (now()) {
      await sleep(still ? 200 : 400);
      if (!now()) return;
      const quiet: number = b.busy(8000) ? 0 : await b.inPage("octo.quietFor()").catch(() => 0);
      if (!now()) return;
      const rest: boolean = quiet > (still ? 300 : 1200);
      if (rest === still) continue;
      still = rest;
      await (still ? recordingStore.hold(id, "thinking") : recordingStore.release("thinking"));
      if (!now() && still) await recordingStore.release("thinking");
    }
  }

  /** Give the window a title that no other has while `look` finds it among all windows. */
  async named<T extends Args>(who: Tester, look: (title: string, promo?: { width: number; height: number }) => Promise<T>, promo = false): Promise<T> {
    const b = await this.reach(this.place(who), false);
    const title = `octo ${crypto.randomUUID().slice(0, 8)}`;
    const main = (expression: string) => b.ask("Runtime.evaluate", { expression, returnByValue: true });
    const before = (await main("document.title")).result.value;
    // A small window would be blurred by whoever watches the video on the whole screen.
    const leave = promo ? await this.stage(b) : null;
    if (promo) { /* it is as large as it gets */ }
    else if (b.shape) await this.reshape(b);
    else await this.enlarge(b);
    // Only the tab in front gives the window its title.
    await b.ask("Page.bringToFront");
    await main(`document.title = ${js(title)}`);
    let filmed = false;
    try {
      const said = await look(title, leave?.size);
      filmed = said.ok === true;
      return said;
    } finally {
      if (filmed && leave) {
        const off = recordingStore.subscribe(() => {
          if (recordingStore.getSnapshot().live) return;
          off();
          void leave.stage().catch(() => {});
        });
      } else await leave?.stage().catch(() => {});
      void this.rests(b).catch(() => {});
      await main(`if (document.title === ${js(title)}) document.title = ${js(before)}`).catch(() => {});
    }
  }

  /** The whole screen for the page, without the browser around it, until `stage` is called. */
  private async stage(b: Browser) {
    const { shape } = b;
    const width = shape?.width ?? 1600;
    b.shape = { width, height: shape?.height ?? Math.round((width * 9) / 16), phone: !!shape?.phone };
    const full = async (windowState: "fullscreen" | "normal") => {
      const { windowId } = await b.cdp.ask("Browser.getWindowForTarget", { targetId: b.page.target });
      await b.cdp.ask("Browser.setWindowBounds", { windowId, bounds: { windowState } });
      await sleep(600);
    };
    await this.enlarge(b);
    await full("fullscreen");
    const size = await this.reshape(b);
    b.promo = true;
    b.opening = true;
    await b.ask("Emulation.setScrollbarsHidden", { hidden: true }).catch(() => {});
    return {
      size,
      stage: async () => {
        b.promo = false;
        b.shape = shape;
        await b.ask("Emulation.setScrollbarsHidden", { hidden: false }).catch(() => {});
        await full("normal");
        await this.reshape(b);
      },
    };
  }

  /** What part of the page it is, for a promo. */
  private part(b: Browser, { x, y, width, height }: Point["box"]): Point["box"] {
    const [w, h] = [b.shape?.width ?? 1, b.shape?.height ?? 1];
    // A place without an element of its own.
    const more = width && height ? 0 : 30;
    return { x: (x - more) / w, y: (y - more) / h, width: (width + 2 * more) / w, height: (height + 2 * more) / h };
  }

  // ---- what an agent asks ----

  /** Which window it uses. */
  private place(who: Tester, wanted?: string): Placed {
    const mine = loginsOf(who.cwd, this.logins.all);
    if (wanted !== undefined) {
      const login = mine.find((l) => l.name.toLowerCase() === wanted.trim().toLowerCase());
      if (wanted.trim() && !login) throw new Error(`there is no sign-in named ${wanted}. ${mine.length ? `There are: ${mine.map((l) => l.name).join(", ")}` : "The user can add one in OctoShell's Recording workspace"}`);
      if (login) this.uses.set(who.id, login.id);
      else this.uses.delete(who.id);
    }
    const login = mine.find((l) => l.id === this.uses.get(who.id));
    return { ...who, login, key: who.apart && !login ? `${who.cwd}#qa` : profileOf(who.cwd, login) };
  }

  async answer(op: string, args: Args, who: Tester): Promise<Args> {
    if (!this.on && !who.apart) return { ok: false, error: "The user does not let agents use a browser. It is a switch in OctoShell's Recording workspace." };
    let tester: Placed;
    try {
      tester = this.place(who, op === "br_open" && typeof args.login === "string" ? args.login : undefined);
    } catch (e) {
      return { ok: false, error: words(e) };
    }
    this.begin(tester.key);
    if (recordingStore.skipsThinking(who.id)) await recordingStore.release("thinking");
    // Two agents of one project share the window, one after the other.
    const before = this.turns.get(tester.key) ?? Promise.resolve();
    const work = before.then(() => this.carryOut(op, args, tester));
    this.turns.set(tester.key, work.catch(() => {}));
    try {
      return { ok: true, ...(await work) };
    } catch (e) {
      return { ok: false, error: words(e) };
    } finally {
      if (this.open.has(tester.key)) this.rest(tester.key);
      if (recordingStore.skipsThinking(who.id)) void this.open.get(tester.key)?.then((b) => this.rests(b)).catch(() => {});
    }
  }

  private async carryOut(op: string, args: Args, tester: Placed): Promise<Args> {
    if (op === "br_close") {
      if (args.forget === true && tester.login) throw new Error("the user signed in there for you, so only the user can clear it. Close it without forget, or open it with login: \"\" to be a new visitor");
      if ((await this.open.get(tester.key))?.signing) throw new Error("the user is signing in there now");
      await this.close(tester.key);
      if (args.forget === true) await invoke("browser_forget", { project: tester.key });
      return { closed: true };
    }
    const b = await this.reach(tester, op === "br_open");
    if (op === "br_sign_in") return this.signInFor(b, args);
    if (b.signing) throw new Error("the user is signing in there now. Call browser_sign_in to wait for it");
    try {
      return await this.use(b, op, args);
    } finally {
      void this.keep(b);
    }
  }

  private async use(b: Browser, op: string, args: Args): Promise<Args> {
    if (op === "br_open") {
      const others = b.tester.login ? [] : loginsOf(b.tester.cwd, this.logins.all).map((l) => l.name);
      return { ...(b.tester.login ? { signed_in_as: b.tester.login.name } : {}), ...(await this.go(b, args)), ...(others.length ? { logins: others } : {}) };
    }
    if (op === "br_read") return this.read(b, args);
    if (op === "br_act") return this.act(b, args);
    if (op === "br_picture") return this.picture(b, args);
    if (op === "br_log") {
      const lines = num(args.lines, 1, 200) ?? 50;
      return { log: b.said.slice(-lines).map((s) => `${new Date(s.at).toISOString().slice(11, 23)} ${s.kind}: ${s.text}`), loading: [...b.page.loading.values()].slice(0, 10).map((l) => l.what) };
    }
    throw new Error(`unknown request ${op}`);
  }

  /** Whether the page shows these words, or did since the test began: with where in the video. */
  async showed(who: Tester, said: string): Promise<{ at?: number } | null> {
    const b = await this.reach(this.place(who), false);
    const plain = (s: string) => s.replace(/\[e\d+ /g, "[").replace(/\s+/g, " ").trim().toLowerCase();
    const about = plain(said);
    if (about.length < 2) return null;
    const now: string[] = await b.inPage("octo.lines()");
    // Also words that go over some lines.
    if (plain(now.join(" ")).includes(about)) return { at: recordingStore.now(who.id) };
    return b.seen.filter((s) => plain(s.line).includes(about)).pop() ?? null;
  }
  /** What went wrong on its pages by itself. */
  async problems(who: Tester): Promise<string[]> {
    const b = await this.open.get(this.place(who).key);
    return [...new Set(b?.said.filter((s) => s.kind === "error" || s.kind === "network").map((s) => `${s.kind}: ${s.text}`))].slice(0, 5);
  }
  /** The test is over. As a new visitor it leaves nothing behind. */
  async leave(who: Tester): Promise<void> {
    const { key, login } = this.place(who);
    this.uses.delete(who.id);
    await this.close(key).catch(() => {});
    if (!login) await invoke("browser_forget", { project: key }).catch(() => {});
  }

  private async go(b: Browser, args: Args): Promise<Args> {
    await this.size(b, args);
    if (args.url !== undefined) {
      const url = readAddress(str(args.url));
      if (!url) throw new Error("url must be an http or https address");
      if (!(await b.answered([b.may(url)], PATIENCE_MS))) throw new Error("the user did not allow this site");
      recordingStore.note(b.tester.id, `open ${cut(url, 120)}`);
      b.page.loading.clear();
      const { errorText } = await b.ask("Page.navigate", { url });
      if (errorText) throw new Error(`${url} did not open: ${errorText}${isLocal(url) ? ". Is its server running?" : ""}`);
      await sleep(100);
      await b.settle(8000);
    }
    return this.read(b, {});
  }

  private async size(b: Browser, args: Args): Promise<void> {
    const phone = args.phone === true;
    const width = num(args.width, 240, 3840) ?? (phone ? 390 : undefined);
    const height = num(args.height, 240, 2160) ?? (phone ? 844 : undefined);
    if (args.dark !== undefined) await b.ask("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: args.dark ? "dark" : "light" }] });
    if (width || height) b.shape = { width, height, phone };
    else if (args.phone === false) b.shape = null;
    else return;
    await this.reshape(b);
  }

  /** The window as large as the screen, without taking the keyboard from the user. */
  private async enlarge(b: Browser): Promise<void> {
    const { windowId, bounds } = await b.cdp.ask("Browser.getWindowForTarget", { targetId: b.page.target });
    if (bounds.windowState === "maximized" || bounds.windowState === "fullscreen") return;
    if (bounds.windowState === "minimized") await b.cdp.ask("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } });
    const { value } = (await b.ask("Runtime.evaluate", { expression: "({ left: screen.availLeft, top: screen.availTop, width: screen.availWidth, height: screen.availHeight })", returnByValue: true })).result;
    await b.cdp.ask("Browser.setWindowBounds", { windowId, bounds: value });
    await sleep(200);
  }

  /** The page in the size asked for, drawn as large as the window allows: letters stay sharp, as they are drawn anew. */
  private async reshape(b: Browser): Promise<{ width: number; height: number } | undefined> {
    const { page, shape } = b;
    await b.ask("Emulation.clearDeviceMetricsOverride");
    await b.ask("Emulation.setTouchEmulationEnabled", { enabled: !!shape?.phone });
    page.scale = 1;
    page.at = null;
    await this.enlarge(b);
    if (!shape) return;
    const { w, h, dw, dh, d } = (await b.ask("Runtime.evaluate", { expression: "({ w: innerWidth, h: innerHeight, dw: outerWidth - innerWidth, dh: outerHeight - innerHeight, d: devicePixelRatio })", returnByValue: true })).result.value;
    const [width, height] = [shape.width ?? w, shape.height ?? h];
    page.scale = Math.min(w / width, h / height);
    await b.ask("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 0, mobile: shape.phone, scale: page.scale, dontSetVisibleSize: true });
    // Nothing empty beside it, also in a video.
    const { windowId, bounds } = await b.cdp.ask("Browser.getWindowForTarget", { targetId: page.target });
    if (bounds.windowState === "normal") await b.cdp.ask("Browser.setWindowBounds", { windowId, bounds: { width: Math.ceil(width * page.scale + dw), height: Math.ceil(height * page.scale + dh) } });
    await sleep(150);
    return { width: width * page.scale * d, height: height * page.scale * d };
  }

  private async read(b: Browser, args: Args): Promise<Args> {
    const all: string[] = await b.inPage("octo.lines()");
    if (b.tester.apart) b.saw(all.filter((l) => !b.seen.some((s) => s.line === l)));
    const about = str(args.find).toLowerCase();
    const lines = about ? all.filter((l) => l.toLowerCase().includes(about)) : all;
    const from = num(args.from, 0, 1e6) ?? 0;
    let size = 0;
    let to = from;
    while (to < lines.length && (size += lines[to].length + 1) < PAGE_CHARS) to++;
    if (to === from && to < lines.length) to++;
    return {
      ...(await this.where(b)),
      page: lines.slice(from, to).join("\n") || (about ? "nothing visible says that" : "the page shows no text"),
      ...(to < lines.length ? { more: `${lines.length - to} more lines: read again with from: ${to}` } : {}),
      ...this.news(b),
    };
  }

  private news(b: Browser): Args {
    const news = b.news();
    return news.length ? { happened: news } : {};
  }

  private async where(b: Browser): Promise<Args> {
    const { title, url, width, height, scrolled, long } = await b.inPage("octo.page()");
    return { url, title, size: `${width}x${height}`, ...(long > height ? { scrolled: `${scrolled} of ${long - height}` } : {}), ...(b.pages.length > 1 ? { tabs: b.pages.length } : {}) };
  }

  private async picture(b: Browser, args: Args): Promise<Args> {
    let clip: Args | undefined;
    if (args.ref || args.text) {
      const { box } = await b.inPage(`octo.show(${js({ ref: args.ref, text: args.text })})`);
      const { scrolled } = await b.inPage("octo.page()");
      clip = { x: Math.max(0, box.x - 8), y: Math.max(0, box.y + scrolled - 8), width: box.width + 16, height: box.height + 16, scale: 1 };
    }
    const { data } = await b.ask("Page.captureScreenshot", { format: "jpeg", quality: 90, ...(clip || args.whole === true ? { captureBeyondViewport: true, clip } : {}) });
    return { picture: await invoke<string>("save_dropped_file", { name: "page.jpg", data }) };
  }

  // ---- as a person would ----

  private async act(b: Browser, args: Args): Promise<Args> {
    const steps = Array.isArray(args.steps) ? (args.steps as Args[]).slice(0, 30) : [];
    if (!steps.length) throw new Error("steps is a list of what to do, such as [{\"do\": \"click\", \"text\": \"Save\"}]");
    b.dialogs = args.dialogs === "dismiss" ? "dismiss" : "accept";
    const [before, url] = [new Set<string>(await b.inPage("octo.lines()")), (await b.inPage("octo.page()")).url];
    const did: string[] = [];
    let failed: string | undefined;
    const end = Date.now() + PATIENCE_MS;
    // Whoever watches sees first where they are.
    if (b.promo && b.opening) await sleep(600);
    b.opening = false;
    for (const step of steps) {
      const clock = new Date().toISOString().slice(11, 23);
      try {
        if (Date.now() > end) throw new Error("there was no time left for this and what follows");
        const began = Date.now();
        const [since, at] = [await b.inPage("Date.now()"), b.promo ? (await b.inPage("octo.page()")).url : ""];
        b.shot = b.promo ? { do: str(step.do), from: this.filmed(b) } : null;
        const done = await this.step(b, step, end);
        did.push(`${clock} ${done}`);
        await b.settle();
        if (b.promo) await this.follow(b, done, since, at, step.do === "press" || step.do === "wait" ? 0 : began + 1800);
        if (b.waitingFor.size) {
          const hosts = [...b.waitingFor.keys()].join(", ");
          const may = await b.answered([...b.waitingFor.values()], end - Date.now());
          if (!may) throw new Error(`the user did not allow ${hosts}`);
          await b.settle(8000);
        }
      } catch (e) {
        failed = `${str(step.do) || "a step"}${step.text || step.ref ? ` ${js(step.ref ?? step.text)}` : ""}: ${words(e)}`;
        recordingStore.note(b.tester.id, `failed: ${cut(failed, 140)}`);
        break;
      }
    }
    if (failed && b.waitingFor.size) return { did, failed, ...this.news(b) };
    const now: string[] = await b.inPage("octo.lines()");
    const where = await this.where(b);
    const left = new Set(now);
    const some = (lines: string[]) => {
      let size = 0;
      const shown = lines.filter((l) => (size += l.length + 1) < CHANGE_CHARS);
      return shown.length < lines.length ? [...shown, `… and ${lines.length - shown.length} more lines: browser_read has them`] : shown;
    };
    const appeared = now.filter((l) => !before.has(l));
    b.saw(appeared);
    const gone = where.url === url ? [...before].filter((l) => !left.has(l)) : [];
    return {
      did,
      ...(failed ? { failed: `${failed}. The steps after it were not done` } : {}),
      ...where,
      ...(appeared.length ? { appeared: some(appeared) } : {}),
      ...(gone.length ? { gone: some(gone).map((l) => cut(l, 160)) } : {}),
      ...(!appeared.length && !gone.length ? { page: "nothing changed on the page" } : {}),
      ...this.news(b),
    };
  }

  private async mouse(b: Browser, type: string, x: number, y: number, more: Args = {}) {
    const { scale } = b.page;
    await b.ask("Input.dispatchMouseEvent", { type, x: x * scale, y: y * scale, ...more });
  }

  private filmed(b: Browser): number {
    return recordingStore.now(b.tester.id) ?? 0;
  }

  /** After a step of a promo: keep what came of it, and leave time to see it. */
  private async follow(b: Browser, said: string, since: number, url: string, until: number): Promise<void> {
    const changed: Point["box"] | null = await b.inPage(`octo.changedSince(${since})`);
    const moved = (await b.inPage("octo.page()")).url !== url || /^(scroll|back|forward|reload)$/.test(b.shot?.do ?? "");
    const { shot } = b;
    b.shot = null;
    if (shot && !/^(wait|script)$/.test(shot.do ?? "")) {
      const done = this.filmed(b);
      recordingStore.shot(b.tester.id, { do: "", from: done, at: done, ...shot, text: plain(said), done, ...(changed ? { changed: this.part(b, changed) } : {}), ...(moved ? { moved: true } : {}) });
    }
    // An even pace, whatever the step was.
    await sleep(Math.max(300, until - Date.now()));
  }

  /** The mouse goes there as a hand moves it, over all that lies between, and is seen in the page. */
  private async glide(b: Browser, x: number, y: number, move = (x: number, y: number) => this.mouse(b, "mouseMoved", x, y)): Promise<void> {
    const { page } = b;
    page.at ??= await b.inPage("octo.page()").then((p) => ({ x: p.width / 2, y: p.height / 2 }));
    const from = page.at!;
    if (b.promo) {
      const ms = Math.min(600, Math.max(280, Math.hypot(x - from.x, y - from.y) * 0.7));
      const began = performance.now();
      if (page.world !== null) void b.ask("Runtime.evaluate", { expression: `octo.travel(${from.x}, ${from.y}, ${x}, ${y}, ${ms})`, contextId: page.world }).catch(() => {});
      for (let t = 0; t < 1; await sleep(25)) {
        t = Math.min(1, (performance.now() - began) / ms);
        const part = t * t * (3 - 2 * t);
        await move(from.x + (x - from.x) * part, from.y + (y - from.y) * part);
      }
      page.at = { x, y };
      return sleep(60);
    }
    const steps = Math.min(18, Math.max(5, Math.round(Math.hypot(x - from.x, y - from.y) / 50)));
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const part = t * t * (3 - 2 * t);
      const [px, py] = [from.x + (x - from.x) * part, from.y + (y - from.y) * part];
      this.showMouse(b, `${px}, ${py}, ${i === 1}`);
      await move(px, py);
      await sleep(14);
    }
    page.at = { x, y };
  }

  private showMouse(b: Browser, args: string) {
    if (b.page.world !== null) void b.ask("Runtime.evaluate", { expression: `octo.mouse(${args})`, contextId: b.page.world }).catch(() => {});
  }

  /** Where a step points: at an element, at a place in it, or at a place of the page. */
  private async aim(b: Browser, step: Args, what: string): Promise<Point> {
    const [dx, dy] = [num(step.x, -1e5, 1e5), num(step.y, -1e5, 1e5)];
    if (dx === undefined || dy === undefined) return b.inPage(`octo.target(${what})`);
    if (!step.ref && !step.text) return { x: dx, y: dy, name: `at ${dx}, ${dy}`, box: { x: dx, y: dy, width: 0, height: 0 } };
    const p: Point = await b.inPage(`octo.target(${what})`);
    return { ...p, x: p.box.x + dx, y: p.box.y + dy };
  }

  /** Move onto it. What comes under the mouse can move, so look again on arrival. */
  private async reachFor(b: Browser, step: Args, what: string): Promise<Point> {
    if (b.promo && (step.ref || step.text)) await this.bring(b, what);
    let p = await this.aim(b, step, what);
    for (let i = 0; i < 3; i++) {
      if (b.shot && !i) b.shot.from = this.filmed(b);
      await this.glide(b, p.x, p.y);
      if (b.shot) Object.assign(b.shot, { box: this.part(b, p.words ?? p.box), at: this.filmed(b) });
      if (!p.ref) return p;
      const again = await this.aim(b, { ...step, ref: p.ref }, js({ ref: p.ref }));
      if (Math.hypot(again.x - p.x, again.y - p.y) < 3) return p;
      p = { ...again, name: p.name };
    }
    return p;
  }

  /** Scroll there as a person would. */
  private async bring(b: Browser, what: string): Promise<void> {
    if (!(await b.inPage(`octo.far(${what})`).catch(() => false))) return;
    if (b.shot) b.shot.far = this.filmed(b);
    await b.inPage(`octo.far(${what}, true)`);
  }

  private async tap(b: Browser, { x, y }: { x: number; y: number }, button = "left", times = 1) {
    for (let clickCount = 1; clickCount <= times; clickCount++) {
      this.showMouse(b, `${x}, ${y}, false, true`);
      await this.mouse(b, "mousePressed", x, y, { button, clickCount });
      await sleep(50);
      await this.mouse(b, "mouseReleased", x, y, { button, clickCount });
    }
  }

  private async press(b: Browser, said: string) {
    const { text, commands, ...key } = readKey(said);
    await b.ask("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", ...key, text, unmodifiedText: text, commands });
    await b.ask("Input.dispatchKeyEvent", { type: "keyUp", ...key });
  }

  /** One thing, and how to say that it was done. */
  private async step(b: Browser, step: Args, end: number): Promise<string> {
    const what = js({ ref: step.ref, text: step.do === "type" ? step.into : step.text });
    const point = (w = what): Promise<Point> => b.inPage(`octo.target(${w})`);
    // With the video it is for the user too, who has no use for refs.
    const note = (text: string) => { recordingStore.note(b.tester.id, plain(text)); return text; };
    switch (step.do) {
      case "click": case "double_click": case "right_click": case "hover": {
        const p = await this.reachFor(b, step, what);
        const said = note(`${step.do} ${p.name}`);
        // Many hints come only after a while.
        if (step.do === "hover") await sleep(num(step.ms, 0, 10_000) ?? (b.promo ? 700 : 600));
        else await this.tap(b, p, step.do === "right_click" ? "right" : "left", step.do === "double_click" ? 2 : 1);
        return said;
      }
      case "type": {
        const value = str(step.value);
        let into = "";
        if (step.ref || step.into) {
          const p = await this.reachFor(b, { ref: step.ref, text: step.into }, what);
          into = ` into ${p.name}`;
          await this.tap(b, p);
          if (step.keep !== true) {
            await b.inPage(`octo.clear(${what})`);
            if (!value) await this.press(b, "Backspace");
          }
        }
        // Not what a password is: this is kept with the video.
        const said = note(`type ${/field "[^"]*(passw|κωδικ)/i.test(into) ? "•••" : js(cut(value, 60))}${into}`);
        const letters = [...value];
        // Key by key, as pages listen to keys. A long text at once.
        if (letters.length > 300) await b.ask("Input.insertText", { text: value });
        else for (const c of letters) {
          await this.press(b, c === "\n" ? "Enter" : c === " " ? "Space" : c);
          if (b.promo && letters.length < 80) await sleep(Math.min(40, 500 / letters.length) * (0.6 + Math.random() * 0.8));
        }
        if (step.enter === true) await this.press(b, "Enter");
        return said;
      }
      case "press": {
        const key = str(step.key);
        const said = note(`press ${key}`);
        await this.press(b, key);
        return said;
      }
      case "select": {
        if (b.promo) await this.reachFor(b, step, what);
        const name = await b.inPage(`octo.choose(${what}, ${js(str(step.value))})`);
        return note(`select ${js(step.value)} in ${name}`);
      }
      case "scroll": {
        if (step.to === "top" || step.to === "bottom") {
          await b.inPage(`octo.scroll(${js(step.to)}, ${b.promo})`);
          return note(`scroll to the ${step.to}`);
        }
        const deltaY = num(step.by, -20_000, 20_000) ?? 600;
        const over = step.ref || step.text ? await point() : await b.inPage("octo.page()").then((p) => ({ x: p.width / 2, y: p.height / 2 }));
        if (step.ref || step.text) await this.glide(b, over.x, over.y);
        const parts = b.promo ? 24 : 1;
        for (let i = 0, done = 0; i < parts; i++) {
          const t = (i + 1) / parts;
          const to = Math.round(deltaY * t * t * (3 - 2 * t));
          await this.mouse(b, "mouseWheel", over.x, over.y, { deltaX: 0, deltaY: to - done });
          done = to;
          if (b.promo) await sleep(16);
        }
        await sleep(150);
        return note(`scroll by ${deltaY}`);
      }
      case "drag": {
        const from = await point();
        const by = step.to as Args | undefined;
        const to = by && (by.ref || by.text) ? await point(js(by)) : { x: from.x + (num(step.x, -4000, 4000) ?? 0), y: from.y + (num(step.y, -4000, 4000) ?? 0), name: "there" };
        const said = note(`drag ${from.name} to ${to.name}`);
        // A page that uses the system's own drag and drop would take the user's mouse.
        await b.ask("Input.setInterceptDrags", { enabled: true });
        try {
          let data: unknown;
          b.drag = (d) => { data = d; };
          await this.glide(b, from.x, from.y);
          this.showMouse(b, `${from.x}, ${from.y}, false, true`);
          await this.mouse(b, "mousePressed", from.x, from.y, { button: "left", clickCount: 1 });
          // Unlike the mouse, these count in the page's own size.
          const over = (type: string, x: number, y: number) => b.ask("Input.dispatchDragEvent", { type, x, y, data });
          let entered = false;
          await this.glide(b, to.x, to.y, async (x, y) => {
            if (!data) return this.mouse(b, "mouseMoved", x, y, { button: "left", buttons: 1 });
            await over(entered ? "dragOver" : "dragEnter", x, y);
            entered = true;
          });
          if (data) for (const type of entered ? ["dragOver", "drop"] : ["dragEnter", "dragOver", "drop"]) await over(type, to.x, to.y);
          await this.mouse(b, "mouseReleased", to.x, to.y, { button: "left", clickCount: 1 });
        } finally {
          b.drag = null;
          await b.ask("Input.setInterceptDrags", { enabled: false }).catch(() => {});
        }
        return said;
      }
      case "wait": {
        const text = str(step.text);
        const most = Math.min(end - Date.now(), num(step.ms, 0, 30_000) ?? (text ? 10_000 : 1000));
        if (!text) {
          await sleep(most);
          return `wait ${most} ms`;
        }
        const from = Date.now();
        while ((await b.inPage(`octo.says(${js(text)})`)) === (step.gone === true)) {
          if (Date.now() - from > most) throw new Error(`after ${most} ms the page ${step.gone === true ? "still says" : "does not say"} it`);
          await sleep(50);
        }
        return note(`${js(text)} ${step.gone === true ? "went away" : "was there"} after ${Date.now() - from} ms`);
      }
      case "back": case "forward": {
        const { currentIndex, entries } = await b.ask("Page.getNavigationHistory");
        const entry = entries[currentIndex + (step.do === "back" ? -1 : 1)];
        if (!entry) throw new Error("there is no page to go to");
        await b.ask("Page.navigateToHistoryEntry", { entryId: entry.id });
        await sleep(200);
        return note(step.do);
      }
      case "reload":
        await b.ask("Page.reload");
        await sleep(200);
        return note("reload");
      case "upload": {
        await this.ownPage(b, "upload a file");
        const { result } = await b.ask("Runtime.evaluate", { expression: `octo.element(${what})`, contextId: b.page.world });
        if (!result.objectId) throw new Error(`there is no such field`);
        const files = (Array.isArray(step.files) ? step.files : [step.files]).map(str).filter(Boolean);
        await b.ask("DOM.setFileInputFiles", { files, objectId: result.objectId });
        return note(`upload ${files.map((f) => f.replace(/^.*[\\/]/, "")).join(", ")}`);
      }
      case "script": {
        await this.ownPage(b, "run a script");
        const { result, exceptionDetails } = await b.ask("Runtime.evaluate", { expression: str(step.code), awaitPromise: true, returnByValue: true, userGesture: true, replMode: true, timeout: 15_000 });
        if (exceptionDetails) throw new Error(cut(exceptionDetails.exception?.description ?? exceptionDetails.text, 700));
        return `script: ${cut(js(result.value) ?? "undefined", 3000)}`;
      }
      default:
        throw new Error("do is one of click, double_click, right_click, hover, type, press, select, scroll, drag, wait, back, forward, reload, upload, script");
    }
  }

  private async ownPage(b: Browser, what: string) {
    if (!isLocal((await b.inPage("octo.page()")).url)) throw new Error(`you can ${what} only in pages of this computer`);
  }
}

export const browserStore = new BrowserStore();
export const useLogins = () => useSyncExternalStore(browserStore.subscribe, browserStore.getLogins);
export const useAgentsBrowse = () => useSyncExternalStore(browserStore.subscribe, browserStore.getSnapshot);
