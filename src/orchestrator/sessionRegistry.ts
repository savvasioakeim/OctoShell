import type { ChatMessage } from "../ai/AiClient.ts";
import { parseActions } from "../ai/actions.ts";
import { chatTitle, mergeStoredChats, parseChatRows, readFlags } from "./chatState.ts";
import type { ActionState, ChatSession } from "./chatState.ts";
import { OrchestratorSession } from "./OrchestratorSession.ts";
import type { EngineController, EngineDeps, EngineTab, OrchestratorHost, UnbuiltTab } from "./OrchestratorSession.ts";
import { sentKey } from "./actionPlan.ts";
import { registerOrchestrator, registerOrchestratorControl, registerQaRequester } from "../strategy/orchestratorBridge.ts";
import { deriveStatus, type AgentInput } from "../sessions/sessionStatus.ts";
import type { SessionStore } from "../sessions/sessionStore.ts";
import type { SessionProjects, SessionRow, SessionsSnapshot } from "../sessions/sessionTypes.ts";
import { migrateToSessions, readClosed, readTabs } from "../sessions/migrate.ts";

// Every orchestrator chat, and which one is in front. Pure like the session:
// engineDeps.ts builds the one instance the app uses.
//
// A chat that only sits in the list is its stored row and nothing else. Its
// session object (the engine) is built the first time the chat comes to the
// front or something is routed to it, and from then on that object is the
// row's only writer (S2, lightness).
//
// Turns run in their own chat's session, in front or not. The registry holds
// the one pair of backend listeners and hands each event to the session whose
// request it is (H2), and passes settings changes to the live sessions.
//
// It also owns what is one per app, not one per chat: the tabs' Ask AI and
// Stop hooks (H7: set once per controller, routed from here), Stop everything,
// the spend brake (S18: the sum over every tab, one message to the chat in
// front) and the review gate's blocking notice. The review handoff runs here
// too, per chat: the QA offer goes to the chat that owns the reviewed tabs.
//
// Each chat sees only its own tabs (Task 4.4): the app's host lists every
// built tab with its chat, and `hostFor(id)` is that chat's view. Only the
// chat in front selects, or asks to remove, and a worktree a chat makes is its
// own.
//
// A tab is built when it is first shown (Task 4.3b). A chat's view lists its
// other open projects from its row as unbuilt tabs, and builds one through the
// app when an action needs it. The listeners, the status counts, live watch
// and the spend brake cover built tabs only.
//
// Each chat's row for the Chats list (title, time, status, counts, projects)
// goes to the session store (4.1, C10), the one copy the UI reads. A row is
// rebuilt when its chat emits or an agent's state changes in a tab, and the
// store drops a publish that changes nothing, so a background chat's work the
// list doesn't show re-renders nobody. A row's agent counts and status cover
// the live tabs among its own open projects (Task 4.3).
//
// Each chat owns its projects (Task 4.3): App edits them through
// `updateProjects`, which saves the row, and `setActiveTab`, which is saved
// with the chat's next save or when it leaves the front. Its autonomy and live
// watch are its own too (S4), under its own key with the global key as the
// default for new chats.

/** The registry's list, read from the session store (kept for the phone and the tests). */
export interface ChatListRow {
  id: string;
  title: string;
  updatedAt: number;
  foreground: boolean;
}

export interface RegistrySnapshot {
  foregroundId: string;
  chats: ChatListRow[];
}

/** What the app gives the registry: every built tab in every chat (each
 *  names its chat in `session`), and the few things an orchestrator may do to
 *  them. The registry hands each chat a view of its own (`hostFor`). */
export interface AppHost {
  tabs(): EngineTab[];
  /** Build tab `id` (an open project of some chat) and hand it back built, or
   *  null when it isn't open or couldn't start (Task 4.3b). */
  build(id: string): Promise<EngineTab | null>;
  /** The tab on screen (the chat in front's, or home). */
  activeId(): string;
  select(id: string): void;
  /** Branch a worktree off tab `sourceId`; the new tab belongs to chat `sessionId`. */
  createWorktree(sourceId: string, branch: string, sessionId: string): Promise<EngineTab | { error: string } | null>;
  /** Open the Remove dialog for tab `id`, over the chat in front. */
  requestRemove(id: string): void;
}

export interface RegistryDeps extends Omit<EngineDeps, "client" | "isFront" | "flags" | "setFlags" | "overSpend"> {
  /** A fresh client for chat `id`'s session (H1). */
  makeClient(id: string): EngineDeps["client"];
  /** The stored chat rows, or null when the database can't be read. */
  loadChats(): Promise<{ id: string; data: string }[] | null>;
  /** The localStorage keys chats lived under before the database, and the
   *  live-watch set older builds stored (nothing reads it now). */
  legacy: { sessions: string; single: string; actions: string; watch: string };
  /** Where today's app-wide tab lists live, the mark that says they moved
   *  into the chats (Task 4.2), and the mark that says the tabs a 4.2-only
   *  build left there were taken in once more (Task 4.3). */
  projectKeys: { open: string; closed: string; migrated: string; reconciled: string };
  /** Where autonomy and live watch are stored: the global pair (the default
   *  for new chats) and each chat's own (Task 4.3, S4). */
  flagKeys: { global: string; of(id: string): string };
  /** Listen to a backend event (Tauri's `listen`). */
  listen<T>(event: string, cb: (e: { payload: T }) => void): Promise<() => void>;
  /** Call `cb` on every settings change (C17: only engineDeps.ts reads the store). */
  onSettings(cb: () => void): () => void;
  /** Where each chat's row goes for the UI (the app's `sessionStore`). */
  sessions: SessionStore;
  /** Whether chat `id` has unsent text in its box, so an empty chat holding
   *  one isn't cleared out at launch. */
  hasDraft?(id: string): boolean;
}

const NO_ACTIONS: Record<string, ActionState> = {};

/** The status inputs read from one tab's agent. */
function agentOf(t: EngineTab): AgentInput {
  const s = t.controller.getSnapshot();
  return { busy: !!s.agentBusy, needsInput: !!s.agentNeedsInput, waiting: !!s.agentWaiting, blocked: !!s.agentBlocked };
}

const sameAgent = (x: AgentInput, y: AgentInput | undefined): boolean =>
  !!y && x.busy === y.busy && x.needsInput === y.needsInput && x.waiting === y.waiting && x.blocked === y.blocked;

const sameAgents = (a: Map<string, AgentInput>, b: Map<string, AgentInput>): boolean =>
  a.size === b.size && [...a].every(([id, x]) => sameAgent(x, b.get(id)));

/** A fresh empty list each time, so no caller can change a shared one. */
const noProjects = (): SessionProjects => ({ open: [], closed: [] });

const NO_HOST: AppHost = {
  tabs: () => [],
  build: async () => null,
  activeId: () => "",
  select: () => {},
  createWorktree: async () => null,
  requestRemove: () => {},
};

const NO_TABS: EngineTab[] = [];
const NO_UNBUILT: UnbuiltTab[] = [];
const NO_IDS: readonly string[] = [];

export class SessionRegistry {
  private readonly deps: RegistryDeps;
  /** What the sessions get: the same, except no save lands before the stored
   *  chats are read, so an empty first render never overwrites a richer row. */
  private readonly engineDeps: Omit<EngineDeps, "client">;
  /** The list, in the order it shows. */
  private order: string[] = [];
  /** Rows of the chats that have no engine. */
  private readonly rows = new Map<string, ChatSession>();
  private readonly engines = new Map<string, { s: OrchestratorSession; off: () => void }>();
  private fgId: string;
  private hydrated = false;
  /** The stored chats came from the database (false while it's unreadable). */
  private dbRead = false;
  private starting: Promise<void> | null = null;
  private host: AppHost = NO_HOST;
  /** Each chat's built tabs, and each tab's chat, as of the last
   *  `tabsChanged`: a chat's view reads these instead of scanning every tab. */
  private bySession = new Map<string, EngineTab[]>();
  private ownerOf = new Map<string, string>();
  /** Worktrees a chat made that the app's list doesn't show yet. */
  private readonly madeFor = new Map<string, string>();
  /** Each chat's view of the host, built once (`hostFor`). */
  private readonly hosts = new Map<string, OrchestratorHost>();
  /** Controllers whose Ask AI and Stop hooks point here (set once each, H7). */
  private readonly hooked = new WeakSet<EngineController>();
  /** The app-wide checks' listeners, per tab: its controller and its review store. */
  private readonly tabSubs = new Map<string, () => void>();
  private appQueued = false;
  /** The spend brake fired; it re-arms once the total is back under the limit. */
  private spendTripped = false;
  /** Chats the review handoff asked already; each re-arms once its own reviews
   *  run, go or block. */
  private readonly reviewAsked = new Set<string>();
  /** Chats whose reviews are ready while their turn runs: asked when it stops. */
  private readonly reviewWaiting = new Set<string>();
  private readonly blockingSeen = new Set<string>();
  /** Stops counted by sessions that were deleted since, so the total only grows. */
  private retiredStops = 0;
  private readonly store: SessionStore;
  /** The registry's list, derived from the store's snapshot when read. */
  private derived: { from: SessionsSnapshot; snap: RegistrySnapshot } | null = null;
  /** Every live tab's agent by tab id. A row's status reads the ones among
   *  its own open projects. Re-read once per burst of tab changes. */
  private agents = new Map<string, AgentInput>();
  /** Chats whose front tab changed since their row was last saved. */
  private readonly activeDirty = new Set<string>();
  private readonly deleteSubs = new Set<(id: string, projects: SessionProjects) => void>();
  /** How many action cards each message holds, parsed once per message. */
  private readonly cardCount = new WeakMap<ChatMessage, number>();
  /** Each chat's unconfirmed cards, for the messages and states they were counted on. */
  private readonly pending = new Map<string, { m: ChatMessage[]; a: Record<string, ActionState>; auto: boolean; n: number }>();
  /** Whether any chat's turn runs, as last told to `subscribeThinking`. */
  private thinkingNow = false;
  private readonly thinkingSubs = new Set<() => void>();

  constructor(deps: RegistryDeps) {
    this.deps = deps;
    this.store = deps.sessions;
    const { makeClient: _m, loadChats: _l, legacy: _g, projectKeys: _k, flagKeys: fk, listen: _n, onSettings: _o, sessions: _s, ...shared } = deps;
    this.engineDeps = {
      ...shared,
      saveChat: (c) => (this.hydrated ? deps.saveChat(c) : Promise.resolve(false)),
      isFront: (id) => id === this.fgId,
      // Each chat's own pair, else the last one set anywhere (S4).
      flags: (id) => readFlags(deps.storage.load<unknown>(fk.of(id), null), deps.storage.load<unknown>(fk.global, null)),
      // No other chat changes; the global pair is what a new chat starts with.
      setFlags: (id, f) => {
        deps.storage.save(fk.of(id), f);
        deps.storage.save(fk.global, f);
      },
      overSpend: () => this.spendTotal().over,
    };
    // Until the database answers, show what localStorage still has.
    const initial = this.loadLocal();
    for (const r of initial) {
      this.order.push(r.id);
      this.rows.set(r.id, r);
    }
    this.fgId = initial[0].id;
    this.ensure(this.fgId);
    this.sync();
  }

  /** Read the stored chats once, move the localStorage copy over, take the
   *  phone's control, plan handoff and QA requests, and listen for the
   *  backend's mid-turn events. Safe to call again: it starts once. */
  start(host: AppHost): Promise<void> {
    this.host = host;
    if (!this.starting) {
      // Older builds stored the live-watch set on every change. Nothing resumes
      // a watch at launch, so drop the key once (a no-op when it's gone).
      this.deps.storage.remove(this.deps.legacy.watch);
      this.registerControl();
      this.listen();
      this.starting = this.hydrate();
    }
    this.tabsChanged();
    return this.starting;
  }

  /** Whether the chats were read from the database. Until then, or when it
   *  can't be read, what the app shows is a stand-in for the stored chats. */
  readFromDb(): boolean {
    return this.dbRead;
  }

  /** A change to the list: the session store's. */
  subscribe = (fn: () => void): (() => void) => this.store.subscribe(fn);

  getSnapshot = (): RegistrySnapshot => {
    const from = this.store.getSnapshot();
    if (this.derived?.from !== from) {
      const fg = from.foregroundId ?? this.fgId;
      const chats = from.rows.map((r) => ({ id: r.id, title: r.title, updatedAt: r.updatedAt, foreground: r.id === fg }));
      this.derived = { from, snap: { foregroundId: fg, chats } };
    }
    return this.derived.snap;
  };

  /** Called when any chat starts or stops thinking (the taskbar dot and Stop).
   *  A row's status can't say it: a chat that is also waiting reads waiting. */
  subscribeThinking = (fn: () => void): (() => void) => {
    this.thinkingSubs.add(fn);
    return () => {
      this.thinkingSubs.delete(fn);
    };
  };

  foreground(): OrchestratorSession {
    return this.ensure(this.fgId)!;
  }

  /** A chat's session, built on first use. Undefined for an unknown id. */
  get(id: string): OrchestratorSession | undefined {
    return this.ensure(id);
  }

  /** Where a request goes: the chat it names, or else the chat in front. */
  route(sessionId: string | undefined): OrchestratorSession {
    return (sessionId && this.get(sessionId)) || this.foreground();
  }

  /** Chat `sid`'s view of the app (Task 4.4, H10, H22): only its own tabs, so
   *  its prompt, digests, MCP folders and actions never reach another chat's.
   *  One object per chat, reading lists `tabsChanged` keeps, so a call costs
   *  a Map lookup. A deleted chat's view sees nothing. */
  hostFor(sid: string): OrchestratorHost {
    let h = this.hosts.get(sid);
    if (h) return h;
    const live = () => this.hosts.get(sid) === h;
    /** The chat's open projects as its row stores them, built or not. */
    const open = () => this.projectsOf(sid)?.projects.open ?? [];
    const owns = (id: string) =>
      live() && ((this.ownerOf.get(id) ?? this.madeFor.get(id)) === sid || (!this.ownerOf.has(id) && open().some((t) => t.id === id)));
    h = {
      tabs: () => (live() ? (this.bySession.get(sid) ?? NO_TABS) : NO_TABS),
      // The rest of its open projects, as data (4.3b).
      unbuilt: () => (live() ? open().filter((t) => !this.ownerOf.has(t.id)) : NO_UNBUILT),
      order: () => (live() ? open().map((t) => t.id) : NO_IDS),
      build: async (id) => {
        if (!owns(id)) return null;
        const t = await this.host.build(id);
        return t && live() && (!t.session || t.session === sid) ? t : null;
      },
      // In front, the tab on screen; behind, the one it showed last.
      activeId: () => (sid === this.fgId ? this.host.activeId() : (this.projectsOf(sid)?.activeTabId ?? "")),
      // Selection stays with the chat in front, and its own tabs.
      select: (id) => {
        if (sid === this.fgId && owns(id)) this.host.select(id);
      },
      // Only off its own tab, and the new tab is this chat's.
      createWorktree: async (src, branch) => {
        if (!owns(src)) return { error: "that project isn't open in this chat" };
        const wt = await this.host.createWorktree(src, branch, sid);
        if (wt && !("error" in wt) && live() && !this.ownerOf.has(wt.id)) this.madeFor.set(wt.id, sid);
        return wt;
      },
      // The dialog opens over the chat in front, so only that chat may ask
      // (refused, not queued: the caller says so in its own chat).
      requestRemove: (id) => {
        if (!owns(id)) return "notThisChat";
        if (sid !== this.fgId) return "notInFront";
        this.host.requestRemove(id);
        return "asked";
      },
    };
    this.hosts.set(sid, h);
    return h;
  }

  /** A chat's row as it would be stored now. */
  row(id: string): ChatSession | undefined {
    return this.engines.get(id)?.s.toRow() ?? this.rows.get(id);
  }

  /** The chats that have a session object. */
  liveIds(): string[] {
    return [...this.engines.keys()];
  }

  setForeground(id: string): boolean {
    if (!this.order.includes(id)) return false;
    if (id === this.fgId) return true;
    this.saveIfDirty(this.fgId);
    this.fgId = id;
    // Stamped and saved as it comes to the front, as AiSidebar's sync did, so
    // a restart lands back on the chat that was open.
    this.ensure(id)!.touch();
    this.store.setForeground(id);
    return true;
  }

  /** Start a fresh chat in front. The others stay saved in the list. */
  newSession(): OrchestratorSession {
    const row: ChatSession = { id: this.deps.uuid(), title: "New chat", updatedAt: this.deps.now(), messages: [], actionState: {} };
    void this.deps.saveChat(row);
    // The chat it replaces in front keeps running behind it, its live watch
    // included (Task 4.4): a new chat starts clean on its own.
    this.saveIfDirty(this.fgId);
    this.order.unshift(row.id);
    this.rows.set(row.id, row);
    this.fgId = row.id;
    const s = this.ensure(row.id)!;
    this.store.setForeground(row.id);
    return s;
  }

  /** Delete a chat. Its turn, if one runs, is cancelled. If it was in front,
   *  the newest remaining one comes forward; the list is never left empty. */
  deleteSession(id: string): void {
    if (!this.order.includes(id)) return;
    const projects = this.projectsOf(id)?.projects ?? noProjects();
    void this.deps.deleteChat(id);
    this.deps.storage.remove(this.deps.flagKeys.of(id));
    this.activeDirty.delete(id);
    this.drop(id);
    this.order = this.order.filter((x) => x !== id);
    if (!this.order.length) {
      const row: ChatSession = { id: this.deps.uuid(), title: "New chat", updatedAt: this.deps.now(), messages: [], actionState: {} };
      void this.deps.saveChat(row);
      this.order = [row.id];
      this.rows.set(row.id, row);
      this.publish(row.id);
    }
    if (id === this.fgId) {
      // The newest remaining chat (C2), as the list orders them.
      this.fgId = this.store.getSnapshot().rows.find((r) => r.id !== id)?.id ?? this.order[0];
      this.ensure(this.fgId)!.touch();
      this.store.setForeground(this.fgId);
    }
    this.thinkingChanged();
    // App disposes the chat's live tabs and forgets every tab it owned.
    for (const fn of [...this.deleteSubs]) fn(id, projects);
  }

  /** Call `fn` with a deleted chat's id and the projects it owned. */
  onDelete(fn: (id: string, projects: SessionProjects) => void): () => void {
    this.deleteSubs.add(fn);
    return () => {
      this.deleteSubs.delete(fn);
    };
  }

  /** Chat `id`'s projects and the tab it had in front. A row older than the
   *  move reads as no projects. Null for an unknown chat. */
  projectsOf(id: string): { projects: SessionProjects; activeTabId: string | null } | null {
    const e = this.engines.get(id)?.s;
    if (e) return { projects: e.projects ?? noProjects(), activeTabId: e.activeTabId };
    const r = this.rows.get(id);
    return r ? { projects: r.projects ?? noProjects(), activeTabId: r.activeTabId ?? null } : null;
  }

  /** Every chat with its projects, as sessionTabs.ts reads them. */
  owned(): { id: string; projects: SessionProjects }[] {
    return this.order.map((id) => ({ id, projects: this.projectsOf(id)!.projects }));
  }

  /** Chat `id`'s projects changed (App: a tab opened, closed or moved). Saved
   *  at once. Refused until the stored chats are read, since a longer stored
   *  copy replaces the row whole. Emptying is `{ open: [], closed: [] }`. */
  updateProjects(id: string, projects: SessionProjects): Promise<boolean> {
    if (!this.hydrated || !this.order.includes(id)) return Promise.resolve(false);
    const e = this.engines.get(id)?.s;
    if (e) e.setProjects({ projects, activeTabId: e.activeTabId });
    else this.rows.set(id, { ...this.rows.get(id)!, projects });
    this.activeDirty.delete(id);
    this.publish(id);
    return this.save(id);
  }

  /** The tab chat `id` shows. Kept in memory and saved with the chat's next
   *  save, or when it leaves the front: a click on a tab writes nothing. */
  setActiveTab(id: string, tabId: string | null): void {
    if (!this.hydrated) return;
    const cur = this.projectsOf(id);
    if (!cur || cur.activeTabId === tabId) return;
    const e = this.engines.get(id)?.s;
    if (e) e.setActiveTab(tabId);
    else this.rows.set(id, { ...this.rows.get(id)!, activeTabId: tabId });
    this.activeDirty.add(id);
    this.publish(id);
  }

  /** Whether any chat's turn is running, in front or not (the taskbar dot). */
  anyThinking = (): boolean => {
    for (const { s } of this.engines.values()) if (s.getSnapshot().thinking) return true;
    return false;
  };

  /** Every Stop so far, across the chats, deleted ones included. */
  stopCount(): number {
    let n = this.retiredStops;
    for (const { s } of this.engines.values()) n += s.getSnapshot().stops;
    return n;
  }

  /** The open tabs changed (App calls this). Each new controller's Ask AI and
   *  Stop hooks are pointed here once, the app-wide checks listen to each tab,
   *  and every live chat re-subscribes. */
  tabsChanged(): void {
    const tabs = this.host.tabs();
    // Each chat's own list, rebuilt once here rather than on every read.
    const bySession = new Map<string, EngineTab[]>();
    const ownerOf = new Map<string, string>();
    for (const t of tabs) {
      if (!t.session) continue;
      ownerOf.set(t.id, t.session);
      const list = bySession.get(t.session);
      if (list) list.push(t);
      else bySession.set(t.session, [t]);
      this.madeFor.delete(t.id);
    }
    this.bySession = bySession;
    this.ownerOf = ownerOf;
    for (const t of tabs) {
      const c = t.controller;
      if (this.hooked.has(c)) continue;
      this.hooked.add(c);
      const id = t.id;
      // To the tab's own chat (the one on screen when it's clicked).
      c.onAskAi = (block) => {
        const sid = this.ownerOf.get(id);
        ((sid && this.get(sid)) || this.foreground()).askAboutBlock(id, block);
      };
      c.onUserStopped = () => {
        for (const { s } of [...this.engines.values()]) s.userStopped(id);
      };
    }
    const ids = new Set(tabs.map((t) => t.id));
    for (const [id, off] of this.tabSubs) {
      if (ids.has(id)) continue;
      off();
      this.tabSubs.delete(id);
    }
    for (const t of tabs) {
      if (this.tabSubs.has(t.id)) continue;
      const queue = () => this.queueApp();
      const offTab = t.controller.subscribe(queue);
      const offReview = t.controller.review.subscribe(queue);
      this.tabSubs.set(t.id, () => {
        offTab();
        offReview();
      });
    }
    for (const { s } of [...this.engines.values()]) s.tabsChanged();
    this.queueApp();
  }

  /** Emergency stop, like Escape on the whole workspace: every chat's turn,
   *  parked turn and watch, then every running agent and every pause waiting
   *  to resume, once each. Stop means nothing starts again on its own. */
  stopAll(): void {
    for (const { s } of [...this.engines.values()]) s.stopAll();
    for (const t of this.host.tabs()) {
      if (t.controller.getSnapshot().agentBusy) t.controller.cancelAgent();
      t.controller.clearHalt();
    }
  }

  // ---------------------------------------------------------------------------

  /** Load chat sessions, migrating the legacy single-chat storage on first run. */
  private loadLocal(): ChatSession[] {
    const { storage, legacy } = this.deps;
    const saved = storage.load<ChatSession[]>(legacy.sessions, []);
    if (saved.length) return saved;
    const messages = storage.load<ChatMessage[]>(legacy.single, []);
    const actionState = storage.load<Record<string, ActionState>>(legacy.actions, {});
    return [{ id: this.deps.uuid(), title: chatTitle(messages), updatedAt: this.deps.now(), messages, actionState }];
  }

  /** Load the chats from SQLite once, and move any localStorage copy into it.
   *  Merging per id and keeping the longer conversation means a half-written
   *  localStorage copy can never truncate what the database already holds. */
  private async hydrate(): Promise<void> {
    const { deps } = this;
    const rows = await deps.loadChats();
    if (rows === null) {
      this.hydrated = true; // database unavailable: carry on with what we have
      // Today's tabs still show, in memory only: nothing is saved or marked,
      // so the move runs again at the next launch (Task 4.3).
      this.migrate();
      return;
    }
    this.dbRead = true;
    const stored = parseChatRows(rows);
    const local = this.order.map((id) => this.row(id)!);
    if (!stored.length) {
      // First run on the database: carry the localStorage chats over, and only
      // drop the old copy once every row is confirmed written.
      this.hydrated = true;
      const changed = this.migrate();
      const fixed = changed ? null : this.reconcile();
      const ids = [...this.order];
      const ok = await Promise.all(ids.map((id) => this.save(id)));
      if (ok.every(Boolean)) deps.storage.remove(deps.legacy.sessions);
      this.migrated(changed, ids, ok);
      this.reconciled(fixed, ids, ok);
      return;
    }
    const { kept, dead } = mergeStoredChats(stored, local, deps.hasDraft);
    const prev = this.fgId;
    for (const id of dead) void deps.deleteChat(id);
    const keptIds = new Set(kept.map((s) => s.id));
    for (const id of [...this.engines.keys()]) if (!keptIds.has(id)) this.drop(id);
    // The list and the rows first: adopting below emits, and the list is
    // rebuilt from them on every emit.
    this.rows.clear();
    for (const r of kept) if (!this.engines.has(r.id)) this.rows.set(r.id, r);
    this.order = kept.map((s) => s.id);
    // The chat that was open, or else the one used last: a restart lands back
    // where the work was left rather than on an empty composer.
    if (!keptIds.has(this.fgId)) this.fgId = this.order[0];
    let adopted = false;
    for (const r of kept) {
      // Only adopt the stored messages when this chat is still untouched, so a
      // message typed during the read is never thrown away.
      const e = this.engines.get(r.id)?.s;
      if (e) adopted = e.adopt(r) || adopted;
    }
    this.hydrated = true;
    const changed = this.migrate();
    const fixed = changed ? null : this.reconcile();
    const fg = this.ensure(this.fgId)!;
    if (this.fgId !== prev || adopted) fg.touch();
    this.sync();
    // Write every chat back, then drop the localStorage copy. Without this the
    // old copy stays behind for good once the database has rows, and since it
    // is what filled localStorage to its cap, leaving it there means every
    // OTHER setItem in the app keeps failing silently.
    // The rows the projects move changed are among them.
    const ids = [...this.order];
    void Promise.all(ids.map((id) => this.save(id))).then((ok) => {
      if (ok.every(Boolean)) {
        deps.storage.remove(deps.legacy.sessions);
        deps.storage.remove(deps.legacy.single); // the pre-sessions single chat, if any
      }
      this.migrated(changed, ids, ok);
      this.reconciled(fixed, ids, ok);
    });
  }

  /** Move today's app-wide open and closed tabs into the chats (Task 4.2, H20)
   *  unless that is marked done. Returns the chats whose rows the caller must
   *  save before marking it, or null when it was done already. Until the mark
   *  is set every launch runs it again, and each run gives the tabs no chat
   *  owns to the newest chat, so a crash between the saves loses none (B1). */
  private migrate(): string[] | null {
    const { storage, projectKeys: k } = this.deps;
    if (storage.load<unknown>(k.migrated, false)) return null;
    return this.takeStoredTabs();
  }

  /** Once the move is marked done: a 4.2-only build kept writing today's
   *  lists, so any tab there that no chat owns goes to the chat in front, one
   *  time (Task 4.3). Returns the chats to save, or null when done already. */
  private reconcile(): string[] | null {
    const { storage, projectKeys: k } = this.deps;
    if (!storage.load<unknown>(k.migrated, false) || storage.load<unknown>(k.reconciled, false)) return null;
    return this.takeStoredTabs(this.fgId);
  }

  /** Give the stored tabs no chat owns to chat `target`, or else the newest. */
  private takeStoredTabs(target?: string): string[] {
    const { storage, projectKeys: k } = this.deps;
    const { chats, changed } = migrateToSessions(
      this.order.map((id) => this.row(id)!),
      readTabs(storage.load<unknown>(k.open, [])),
      readClosed(storage.load<unknown>(k.closed, [])),
      this.deps.now(),
      this.deps.uuid,
      target,
    );
    for (const c of chats) {
      if (!changed.includes(c.id)) continue;
      const e = this.engines.get(c.id)?.s;
      if (e) e.setProjects(c);
      else this.rows.set(c.id, c);
      // A made chat: only when there were none, which never holds here.
      if (!this.order.includes(c.id)) this.order.unshift(c.id);
      this.publish(c.id);
    }
    return changed;
  }

  /** Mark the move done once every row it changed was saved (`ok` holds the
   *  saves of `ids`, in order). A move that ran in this build took every tab
   *  in the old lists already, so it counts as the reconcile too: the closed
   *  list goes now, or a launch after it would read an entry the user removed
   *  since as unowned and bring it back. The open list stays for a rollback
   *  (risk 11). */
  private migrated(changed: string[] | null, ids: string[], ok: boolean[]): void {
    if (!changed || !changed.every((id) => ok[ids.indexOf(id)])) return;
    const { storage, projectKeys: k } = this.deps;
    storage.save(k.migrated, true);
    storage.save(k.reconciled, true);
    storage.remove(k.closed);
  }

  /** Mark the reconcile done once its rows are saved, and drop the old closed
   *  list: App reads closed projects from the chats now (Task 4.3). */
  private reconciled(changed: string[] | null, ids: string[], ok: boolean[]): void {
    if (!changed || !changed.every((id) => ok[ids.indexOf(id)])) return;
    this.deps.storage.save(this.deps.projectKeys.reconciled, true);
    this.deps.storage.remove(this.deps.projectKeys.closed);
  }

  /** Save every chat whose front tab changed since its last save. Run when the
   *  app quits or loses focus, so a tab picked just before that comes back. */
  saveDirty(): Promise<boolean[]> {
    const ids = [...this.activeDirty];
    this.activeDirty.clear();
    // One that didn't save stays marked, for the next flush.
    return Promise.all(ids.map((id) => this.save(id).then((ok) => (ok || this.activeDirty.add(id), ok))));
  }

  /** Save chat `id` if its front tab changed since its last save. */
  private saveIfDirty(id: string): void {
    if (this.activeDirty.delete(id)) void this.save(id);
  }

  /** Save a chat through its one writer. */
  private save(id: string): Promise<boolean> {
    const e = this.engines.get(id)?.s;
    if (e) return e.flush();
    const r = this.rows.get(id);
    return r ? this.deps.saveChat(r) : Promise.resolve(false);
  }

  private ensure(id: string): OrchestratorSession | undefined {
    const have = this.engines.get(id);
    if (have) return have.s;
    const r = this.rows.get(id);
    if (!r) return undefined;
    const s = new OrchestratorSession(r, this.hostFor(id), { ...this.engineDeps, client: this.deps.makeClient(id) });
    this.rows.delete(id);
    // Its row is rebuilt on every emit; the store keeps it when nothing the
    // list shows changed. A QA offer waiting on this chat's turn goes once the
    // turn stops; no other chat's emit runs the checks.
    const off = s.subscribe(() => {
      this.publish(id);
      this.thinkingChanged();
      if (this.reviewWaiting.has(id) && !s.getSnapshot().thinking) this.queueApp();
    });
    this.engines.set(id, { s, off });
    s.tabsChanged();
    this.publish(id); // it is live now
    return s;
  }

  private drop(id: string): void {
    const e = this.engines.get(id);
    if (e) {
      e.off();
      e.s.dispose();
      this.retiredStops += e.s.getSnapshot().stops;
      this.engines.delete(id);
    }
    this.rows.delete(id);
    this.pending.delete(id);
    this.store.remove(id);
    this.hosts.delete(id);
    for (const [tab, sid] of this.madeFor) if (sid === id) this.madeFor.delete(tab);
    this.reviewAsked.delete(id);
    this.reviewWaiting.delete(id);
    // Its briefs go with it (a key starts with the chat's id, see sentKey).
    const mine = sentKey(id, "");
    for (const k of [...this.deps.sentBriefs.keys()]) if (k.startsWith(mine)) this.deps.sentBriefs.delete(k);
  }

  /** Chat `id`'s row as the list shows it. */
  private rowFor(id: string): SessionRow {
    const e = this.engines.get(id)?.s;
    let title: string, updatedAt: number, projects: ChatSession["projects"], activeTabId: string | null;
    let thinking = false, lastTurnFailed = false, parked = false, pendingConfirms: number;
    if (e) {
      const snap = e.getSnapshot();
      ({ title, thinking, lastTurnFailed } = snap);
      parked = !!snap.parked;
      updatedAt = e.activityAt;
      projects = e.projects;
      activeTabId = e.activeTabId;
      const auto = snap.autonomy !== "confirm";
      pendingConfirms = this.pendingOf(id, snap.messages, snap.actionState, auto ? (k) => e.hasAutoRan(k) : undefined);
    } else {
      const r = this.rows.get(id)!;
      ({ title, updatedAt, projects } = r);
      activeTabId = r.activeTabId ?? null;
      pendingConfirms = this.pendingOf(id, r.messages, r.actionState ?? NO_ACTIONS, undefined);
    }
    const open = projects?.open ?? [];
    const agents: AgentInput[] = [];
    for (const p of open) {
      const a = this.agents.get(p.id);
      if (a) agents.push(a);
    }
    const { status, counts } = deriveStatus({ thinking, lastTurnFailed, parked, pendingConfirms, agents });
    return {
      id,
      title,
      updatedAt,
      status,
      // Every open project counts as a tab, built or not.
      counts: { ...counts, tabs: open.length },
      projects: open.map((p) => (p.worktree ? { id: p.id, name: p.name, cwd: p.cwd, parentId: p.worktree.parentId } : { id: p.id, name: p.name, cwd: p.cwd })),
      tabIds: open.map((p) => p.id),
      // closedRows() inlined: closedProjects.ts pulls in persist.ts, and this
      // module value-imports only pure ones.
      closed: (projects?.closed ?? []).map((c) => ({
        id: c.root.id,
        name: c.root.name,
        cwd: c.root.cwd,
        closedAt: c.closedAt,
        worktrees: c.worktrees.length,
      })),
      activeTabId,
      live: !!e,
    };
  }

  /** The action cards the user can still answer: in replies after their last
   *  message, with no state yet (neither confirmed nor dismissed), and not
   *  already taken by auto-run (`ranAuto`, given for an Auto chat only; its
   *  seeded keys are the old cards that never get a state). Older cards were
   *  ignored by moving on and must not hold the chat on "waiting". Counted
   *  again only when the messages, the states or the mode change. */
  private pendingOf(id: string, m: ChatMessage[], a: Record<string, ActionState>, ranAuto?: (key: string) => boolean): number {
    const auto = !!ranAuto;
    const memo = this.pending.get(id);
    if (memo && memo.m === m && memo.a === a && memo.auto === auto) return memo.n;
    let n = 0;
    let from = 0;
    for (let i = m.length - 1; i >= 0; i--) if (m[i].role === "user") { from = i + 1; break; }
    for (let i = from; i < m.length; i++) {
      const msg = m[i];
      if (msg.role !== "assistant") continue;
      let cards = this.cardCount.get(msg);
      if (cards === undefined) {
        cards = parseActions(msg.content).actions.length;
        this.cardCount.set(msg, cards);
      }
      for (let j = 0; j < cards; j++) {
        const key = `${i}:${j}`;
        if (!a[key] && !ranAuto?.(key)) n++;
      }
    }
    this.pending.set(id, { m, a, auto, n });
    return n;
  }

  private publish(id: string): void {
    this.store.publish(this.rowFor(id));
  }

  /** Every chat's row, the chat in front, and no row for a chat that's gone. */
  private sync(): void {
    const keep = new Set(this.order);
    for (const r of this.store.getSnapshot().rows) if (!keep.has(r.id)) this.store.remove(r.id);
    for (const id of this.order) this.publish(id);
    this.store.setForeground(this.fgId);
    this.thinkingChanged();
  }

  /** Re-read every tab's agent; when one changed, its chat's status may have.
   *  Every row is rebuilt and the store keeps the ones that didn't change. */
  private agentsChanged(): void {
    const next = new Map(this.host.tabs().map((t) => [t.id, agentOf(t)]));
    if (sameAgents(next, this.agents)) return;
    this.agents = next;
    for (const id of this.order) this.publish(id);
  }

  private thinkingChanged(): void {
    const now = this.anyThinking();
    if (now === this.thinkingNow) return;
    this.thinkingNow = now;
    for (const fn of [...this.thinkingSubs]) fn();
  }

  /** The phone reads and steers the conversation through this, Strategy Mode
   *  and the phone hand plans over, and a project's menu asks for QA. Every
   *  field is read at request time. A request that names a chat goes to that
   *  chat and runs there in the background; the chat in front stays. */
  private registerControl(): void {
    registerOrchestrator(({ text, newChat: fresh, sessionId }) => {
      const s = fresh ? this.newSession() : this.route(sessionId);
      s.resetWatchSteps();
      s.receivePlan(text);
    });
    registerQaRequester((r) => this.route(r.sessionId).requestQa(r));
    registerOrchestratorControl({
      // The phone shows the chat in front, but thinking covers every chat, and
      // its Stop stops every chat's turn, as the panel's Stop does: before the
      // chats had their own turns, the phone could see and stop the one turn.
      view: () => {
        const { messages, thinking } = this.foreground().getSnapshot();
        return {
          messages: messages.map((m) => ({ role: m.role, content: m.content })),
          thinking: this.anyThinking(),
          queue: thinking ? messages.filter((m) => m.queued).map((m) => m.content) : [],
          chats: this.getSnapshot().chats.map((c) => ({ id: c.id, title: c.title, updatedAt: c.updatedAt, active: c.foreground })),
        };
      },
      switchChat: (id) => this.setForeground(id),
      newChat: () => {
        this.newSession();
      },
      stop: () => {
        for (const { s } of [...this.engines.values()]) s.stopTurn();
      },
    });
  }

  /** The backend's mid-turn events, each to the session whose turn it is (H2). */
  private listen(): void {
    const owner = (reqId: string) => {
      for (const { s } of this.engines.values()) if (s.ownsRequest(reqId)) return s;
      return undefined;
    };
    void this.deps.listen<{ requestId: string; uuid: string }>("ai://delivered", ({ payload }) => {
      owner(payload.requestId)?.onDelivered(payload.requestId, payload.uuid);
    });
    void this.deps.listen<{ requestId: string; reply: string }>("ai://reply", ({ payload }) => {
      owner(payload.requestId)?.onMidTurnReply(payload.requestId, payload.reply);
    });
    this.deps.onSettings(() => {
      for (const { s } of this.engines.values()) s.settingsChanged();
      this.queueApp();
    });
  }

  /** Run the app-wide checks once after the current burst of tab changes. */
  private queueApp(): void {
    if (this.appQueued) return;
    this.appQueued = true;
    queueMicrotask(() => {
      this.appQueued = false;
      this.agentsChanged();
      this.reviewGate();
      this.spendBrake();
    });
  }

  /** QA handoff (event-driven), per chat: when the review agent is enabled
   *  and EVERY active review among a chat's own tabs has finished with no
   *  blocking findings, ping that chat ONCE to offer QA, in front or not. A
   *  blocking finding (or a review still running) holds only that chat's gate:
   *  the user resolves it in the project's Review view first. */
  private reviewGate(): void {
    const { deps } = this;
    if (!deps.settings().reviewAgent.enabled) return;
    // A chat with no built tabs left has nothing to review: it re-arms.
    for (const sid of [...this.reviewAsked]) if (!this.bySession.has(sid)) this.reviewAsked.delete(sid);
    for (const sid of [...this.reviewWaiting]) if (!this.bySession.has(sid)) this.reviewWaiting.delete(sid);
    for (const [sid, tabs] of this.bySession) {
      const agg = deps.aggregateReviews(tabs.map((t) => t.controller.review.getSnapshot()));
      // A chat without an engine has never been in front, so has no tabs yet.
      const s = this.engines.get(sid)?.s;
      if (agg.readyForQa && !this.reviewAsked.has(sid) && s) {
        if (s.getSnapshot().thinking) {
          this.reviewWaiting.add(sid);
        } else {
          this.reviewWaiting.delete(sid);
          this.reviewAsked.add(sid);
          void s.ask(
            "👁 (review agents) All automated code reviews finished with NO blocking issues. If the dispatched work is complete, tell the user briefly and offer QA — emit an ```octo-qa block for the finished features.",
          );
        }
      } else if (!agg.anyActive || agg.pending > 0 || agg.blocking.length > 0) {
        // Re-arm once this chat's reviews are running, gone or blocking.
        this.reviewAsked.delete(sid);
        this.reviewWaiting.delete(sid);
      }
      // A blocking verdict stops the lane until someone reads it, so say so
      // once per project (app-wide) rather than on every change of the same verdict.
      for (const summary of agg.blocking) {
        if (this.blockingSeen.has(summary)) continue;
        this.blockingSeen.add(summary);
        deps.notify("reviewBlocking", "🔎", "A review found a blocking issue", summary);
      }
    }
  }

  /** Session spend brake. Costs accumulate per agent only when billed per-token
   *  (API key); on a subscription costUsd stays 0, so the brake is effectively
   *  inert there (documented in Settings). One for the app (S18): it sums every
   *  tab, stops everything once, and says so in the chat in front. */
  private spendBrake(): void {
    const { limit, total, over } = this.spendTotal();
    if (limit == null) {
      this.spendTripped = false;
      return;
    }
    if (!over) {
      this.spendTripped = false; // re-arm when back under (e.g. limit raised)
      return;
    }
    if (this.spendTripped) return;
    this.spendTripped = true;
    this.stopAll();
    this.foreground().update((m) => [
      ...m,
      {
        role: "assistant",
        content: `🛑 You hit the session cost limit ($${limit.toFixed(2)} / session, current $${total.toFixed(2)}). Stopped the orchestrator + agents. Raise or remove the limit in Settings to continue.`,
      },
    ]);
  }

  /** The limit, and what every tab in every chat has cost (S18: the brake and
   *  each chat's dispatch check read the same sum). */
  private spendTotal(): { limit: number | null; total: number; over: boolean } {
    const limit = this.deps.settings().spendLimitUsd;
    if (limit == null) return { limit: null, total: 0, over: false };
    const total = this.host.tabs().reduce((sum, t) => sum + (t.controller.getSnapshot().agentTokens?.costUsd ?? 0), 0);
    return { limit, total, over: total >= limit };
  }
}
