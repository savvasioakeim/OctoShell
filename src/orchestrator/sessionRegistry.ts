import type { ChatMessage } from "../ai/AiClient.ts";
import { chatTitle, mergeStoredChats, parseChatRows } from "./chatState.ts";
import type { ActionState, ChatSession, CliState } from "./chatState.ts";
import { OrchestratorSession } from "./OrchestratorSession.ts";
import type { EngineDeps, EngineTab, OrchestratorHost } from "./OrchestratorSession.ts";
import { registerOrchestratorControl } from "../strategy/orchestratorBridge.ts";

// Every orchestrator chat, and which one is in front. Pure like the session:
// engineDeps.ts builds the one instance the app uses.
//
// A chat that only sits in the list is its stored row and nothing else. Its
// session object (the engine) is built the first time the chat comes to the
// front or something is routed to it, and from then on that object is the
// row's only writer (S2, lightness).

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

export interface RegistryDeps extends EngineDeps {
  /** The stored chat rows, or null when the database can't be read. */
  loadChats(): Promise<{ id: string; data: string }[] | null>;
  /** The localStorage keys chats lived under before the database. */
  legacy: { sessions: string; single: string; actions: string };
}

/** What the chat panel still owns until the turn engine moves into the
 *  session (3.2) and live watch follows (3.4). */
export interface ViewBinding {
  thinking(): boolean;
  stop(): void;
  /** A new chat started: the panel resets its live-watch state, as before. */
  onNewSession(): void;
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
  private readonly engineDeps: EngineDeps;
  /** The list, in the order it shows. */
  private order: string[] = [];
  /** Rows of the chats that have no engine. */
  private readonly rows = new Map<string, ChatSession>();
  private readonly engines = new Map<string, { s: OrchestratorSession; off: () => void }>();
  private fgId: string;
  private hydrated = false;
  private starting: Promise<void> | null = null;
  private host: OrchestratorHost = NO_HOST;
  private view: ViewBinding | null = null;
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
    this.engineDeps = { ...deps, saveChat: (c) => (this.hydrated ? deps.saveChat(c) : Promise.resolve(false)) };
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

  /** Read the stored chats once, move the localStorage copy over, and take the
   *  phone's chat list. Safe to call again: it starts once. */
  start(host: OrchestratorHost): Promise<void> {
    this.host = host;
    if (!this.starting) {
      this.registerControl();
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
    this.view?.onNewSession();
    this.changed();
    return s;
  }

  /** Delete a chat. If it was in front, the newest remaining one comes forward;
   *  the list is never left empty. */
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

  /** CLI state for the chat whose turn it was. The whole list also goes to the
   *  legacy localStorage key, as before (H25 stops that in 3.2). */
  rememberCli(id: string, state: CliState): void {
    const s = this.engines.get(id)?.s;
    if (s) s.rememberCli(state);
    else if (this.rows.has(id)) this.rows.set(id, { ...this.rows.get(id)!, ...state });
    else return;
    this.deps.storage.save(this.deps.legacy.sessions, this.order.map((x) => this.row(x)!));
  }

  /** The chat panel's part of the phone's view, until 3.2 moves it here. */
  bindView(v: ViewBinding): () => void {
    this.view = v;
    return () => {
      if (this.view === v) this.view = null;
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
    const s = new OrchestratorSession(r, this.hostProxy, this.engineDeps);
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

  /** The phone reads and steers the conversation through this. Every field is
   *  read at request time. */
  private registerControl(): void {
    registerOrchestratorControl({
      view: () => {
        const messages = this.foreground().getSnapshot().messages;
        const thinking = this.view?.thinking() ?? false;
        return {
          messages: messages.map((m) => ({ role: m.role, content: m.content })),
          thinking,
          queue: thinking ? messages.filter((m) => m.queued).map((m) => m.content) : [],
          chats: this.snap.chats.map((c) => ({ id: c.id, title: c.title, updatedAt: c.updatedAt, active: c.foreground })),
        };
      },
      switchChat: (id) => this.setForeground(id),
      newChat: () => {
        this.newSession();
      },
      stop: () => this.view?.stop(),
    });
  }
}
