import type { ChatMessage } from "../ai/AiClient.ts";
import { chatTitle, mergeStoredChats, parseChatRows } from "./chatState.ts";
import type { ActionState, ChatSession } from "./chatState.ts";
import { OrchestratorSession } from "./OrchestratorSession.ts";
import type { EngineDeps, EngineTab, OrchestratorHost, WatchHooks } from "./OrchestratorSession.ts";
import { registerOrchestrator, registerOrchestratorControl, registerQaRequester } from "../strategy/orchestratorBridge.ts";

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

export interface RegistryDeps extends Omit<EngineDeps, "client" | "watch"> {
  /** A fresh client for chat `id`'s session (H1). */
  makeClient(id: string): EngineDeps["client"];
  /** The stored chat rows, or null when the database can't be read. */
  loadChats(): Promise<{ id: string; data: string }[] | null>;
  /** The localStorage keys chats lived under before the database. */
  legacy: { sessions: string; single: string; actions: string };
  /** Listen to a backend event (Tauri's `listen`). */
  listen<T>(event: string, cb: (e: { payload: T }) => void): Promise<() => void>;
  /** Call `cb` on every settings change (C17: only engineDeps.ts reads the store). */
  onSettings(cb: () => void): () => void;
}

/** The chat panel's live-watch state: a plan or a new chat resets it, and the
 *  sessions report dispatches and replies to it. Live watch moves into the
 *  session in 3.4, and this goes with it. */
export interface WatchBinding extends WatchHooks {
  /** A new chat started: forget the watched agents. */
  clear(): void;
  /** A plan came in: the step counter starts again. */
  resetSteps(): void;
}

const NO_HOST: OrchestratorHost = {
  tabs: () => [],
  activeId: () => "",
  select: () => {},
  createWorktree: async () => null,
  requestRemove: () => {},
};

export class SessionRegistry {
  private readonly deps: RegistryDeps;
  /** What the sessions get: the same, except no save lands before the stored
   *  chats are read, so an empty first render never overwrites a richer row. */
  private readonly engineDeps: Omit<EngineDeps, "client">;
  /** Hands the sessions the panel's live watch, whenever one is bound. */
  private readonly watchProxy: WatchHooks = {
    dispatched: (id) => this.watch?.dispatched(id),
    afterReply: (chat, n) => this.watch?.afterReply(chat, n),
  };
  /** The list, in the order it shows. */
  private order: string[] = [];
  /** Rows of the chats that have no engine. */
  private readonly rows = new Map<string, ChatSession>();
  private readonly engines = new Map<string, { s: OrchestratorSession; off: () => void }>();
  private fgId: string;
  private hydrated = false;
  private starting: Promise<void> | null = null;
  private host: OrchestratorHost = NO_HOST;
  private watch: WatchBinding | null = null;
  /** Stops counted by sessions that were deleted since, so the total only grows. */
  private retiredStops = 0;
  private snap: RegistrySnapshot;
  private readonly subs = new Set<() => void>();
  /** Hands the sessions the host passed to `start`, whenever they read it. */
  private readonly hostProxy: OrchestratorHost = {
    tabs: () => this.host.tabs(),
    activeId: () => this.host.activeId(),
    select: (id) => this.host.select(id),
    createWorktree: (src, branch): Promise<EngineTab | { error: string } | null> => this.host.createWorktree(src, branch),
    requestRemove: (id) => this.host.requestRemove(id),
  };

  constructor(deps: RegistryDeps) {
    this.deps = deps;
    const { makeClient: _m, loadChats: _l, legacy: _g, listen: _n, onSettings: _o, ...shared } = deps;
    this.engineDeps = {
      ...shared,
      saveChat: (c) => (this.hydrated ? deps.saveChat(c) : Promise.resolve(false)),
      watch: this.watchProxy,
    };
    // Until the database answers, show what localStorage still has.
    const initial = this.loadLocal();
    for (const r of initial) {
      this.order.push(r.id);
      this.rows.set(r.id, r);
    }
    this.fgId = initial[0].id;
    this.ensure(this.fgId);
    this.snap = this.build();
  }

  /** Read the stored chats once, move the localStorage copy over, take the
   *  phone's control, plan handoff and QA requests, and listen for the
   *  backend's mid-turn events. Safe to call again: it starts once. */
  start(host: OrchestratorHost): Promise<void> {
    this.host = host;
    if (!this.starting) {
      this.registerControl();
      this.listen();
      this.starting = this.hydrate();
    }
    return this.starting;
  }

  subscribe = (fn: () => void): (() => void) => {
    this.subs.add(fn);
    return () => {
      this.subs.delete(fn);
    };
  };

  getSnapshot = (): RegistrySnapshot => this.snap;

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
    this.fgId = id;
    // Stamped and saved as it comes to the front, as AiSidebar's sync did, so
    // a restart lands back on the chat that was open.
    this.ensure(id)!.touch();
    this.changed();
    return true;
  }

  /** Start a fresh chat in front. The others stay saved in the list. */
  newSession(): OrchestratorSession {
    const row: ChatSession = { id: this.deps.uuid(), title: "New chat", updatedAt: this.deps.now(), messages: [], actionState: {} };
    void this.deps.saveChat(row);
    this.order.unshift(row.id);
    this.rows.set(row.id, row);
    this.fgId = row.id;
    const s = this.ensure(row.id)!;
    // Reset orchestration runtime state so a fresh chat starts clean.
    this.watch?.clear();
    this.changed();
    return s;
  }

  /** Delete a chat. Its turn, if one runs, is cancelled. If it was in front,
   *  the newest remaining one comes forward; the list is never left empty. */
  deleteSession(id: string): void {
    if (!this.order.includes(id)) return;
    void this.deps.deleteChat(id);
    this.drop(id);
    this.order = this.order.filter((x) => x !== id);
    if (!this.order.length) {
      const row: ChatSession = { id: this.deps.uuid(), title: "New chat", updatedAt: this.deps.now(), messages: [], actionState: {} };
      void this.deps.saveChat(row);
      this.order = [row.id];
      this.rows.set(row.id, row);
    }
    if (id === this.fgId) {
      this.fgId = this.order[0];
      this.ensure(this.fgId)!.touch();
    }
    this.changed();
  }

  /** Whether any chat's turn is running, in front or not (the taskbar dot). */
  anyThinking(): boolean {
    for (const { s } of this.engines.values()) if (s.getSnapshot().thinking) return true;
    return false;
  }

  /** Every Stop so far, across the chats, deleted ones included. */
  stopCount(): number {
    let n = this.retiredStops;
    for (const { s } of this.engines.values()) n += s.getSnapshot().stops;
    return n;
  }

  /** The chat panel's live watch, until 3.4 moves it into the session. */
  bindWatch(w: WatchBinding): () => void {
    this.watch = w;
    return () => {
      if (this.watch === w) this.watch = null;
    };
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
      return;
    }
    const stored = parseChatRows(rows);
    const local = this.order.map((id) => this.row(id)!);
    if (!stored.length) {
      // First run on the database: carry the localStorage chats over, and only
      // drop the old copy once every row is confirmed written.
      this.hydrated = true;
      const ok = await Promise.all(this.order.map((id) => this.save(id)));
      if (ok.every(Boolean)) deps.storage.remove(deps.legacy.sessions);
      return;
    }
    const { kept, dead } = mergeStoredChats(stored, local);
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
    const fg = this.ensure(this.fgId)!;
    if (this.fgId !== prev || adopted) fg.touch();
    this.changed();
    // Write every chat back, then drop the localStorage copy. Without this the
    // old copy stays behind for good once the database has rows, and since it
    // is what filled localStorage to its cap, leaving it there means every
    // OTHER setItem in the app keeps failing silently.
    void Promise.all(this.order.map((id) => this.save(id))).then((ok) => {
      if (ok.every(Boolean)) {
        deps.storage.remove(deps.legacy.sessions);
        deps.storage.remove(deps.legacy.single); // the pre-sessions single chat, if any
      }
    });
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
    const s = new OrchestratorSession(r, this.hostProxy, { ...this.engineDeps, client: this.deps.makeClient(id) });
    this.rows.delete(id);
    // The list shows its title, so a change to it is a change to the list.
    const off = s.subscribe(() => this.changed());
    this.engines.set(id, { s, off });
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
  }

  private build(): RegistrySnapshot {
    return {
      foregroundId: this.fgId,
      chats: this.order.map((id) => {
        const e = this.engines.get(id)?.s;
        if (e) return { id, title: e.getSnapshot().title, updatedAt: e.updatedAt, foreground: id === this.fgId };
        const r = this.rows.get(id)!;
        return { id, title: r.title, updatedAt: r.updatedAt, foreground: id === this.fgId };
      }),
    };
  }

  private changed(): void {
    this.snap = this.build();
    for (const fn of [...this.subs]) fn();
  }

  /** The phone reads and steers the conversation through this, Strategy Mode
   *  and the phone hand plans over, and a project's menu asks for QA. Every
   *  field is read at request time. A request that names a chat goes to that
   *  chat and runs there in the background; the chat in front stays. */
  private registerControl(): void {
    registerOrchestrator(({ text, newChat: fresh, sessionId }) => {
      const s = fresh ? this.newSession() : this.route(sessionId);
      this.watch?.resetSteps();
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
          chats: this.snap.chats.map((c) => ({ id: c.id, title: c.title, updatedAt: c.updatedAt, active: c.foreground })),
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
    });
  }
}
