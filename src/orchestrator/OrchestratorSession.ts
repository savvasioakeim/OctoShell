import type { ChatMessage } from "../ai/AiClient.ts";
import type { ShellController } from "../shell/ShellController.ts";
import type { ReviewAgentController } from "../review/ReviewAgentController.ts";
import { chatTitle, settledActionState, unqueued } from "./chatState.ts";
import type { ActionState, Autonomy, ChatSession, CliState } from "./chatState.ts";

// One orchestrator chat. Lane 3 moves the turn engine out of AiSidebar into
// one of these per chat, owned by the SessionRegistry. This module stays pure:
// it value-imports only sibling pure modules, and everything Tauri-backed comes
// in through `deps` (see engineDeps.ts), so node tests can load it.
//
// 3.1 holds the chat's state and its stored row. A chat's row has one writer:
// this object while it exists, otherwise the registry. That is what keeps a
// reply that lands after a chat switch out of the chat on screen (H3).

/** The slice of a tab's controller the engine drives. */
export type EngineController = Pick<
  ShellController,
  | "getSnapshot"
  | "subscribe"
  | "getCwd"
  | "setMode"
  | "runAgent"
  | "cancelAgent"
  | "clearHalt"
  | "requestReview"
  | "setPeers"
  | "getPeers"
  | "addPeer"
  | "dismissWaiting"
  | "onAskAi"
  | "onUserStopped"
> & { review: Pick<ReviewAgentController, "getSnapshot" | "subscribe"> };

export interface EngineTab {
  id: string;
  name: string;
  controller: EngineController;
}

/** What the app gives the orchestrator: its tabs and the few things it may do to them. */
export interface OrchestratorHost {
  tabs(): EngineTab[];
  activeId(): string;
  select(id: string): void;
  createWorktree(sourceId: string, branch: string): Promise<EngineTab | { error: string } | null>;
  requestRemove(id: string): void;
}

/** A turn stopped by a usage limit or a lost login, waiting to go out again. */
export interface Parked {
  text: string;
  kind: "limit" | "login";
  until: number | null;
  profileId: string | null;
  reason: string;
}

export interface SessionSnapshot {
  id: string;
  title: string;
  messages: ChatMessage[];
  actionState: Record<string, ActionState>;
  actionErr: Record<string, string>;
  thinking: boolean;
  thinkingSince: number | null;
  nextTurn: string[];
  parked: Parked | null;
  autonomy: Autonomy;
  liveWatch: boolean;
  watchingNow: number;
  watchStep: number;
  /** The last turn failed; cleared by the next turn that lands. */
  lastTurnFailed: boolean;
}

/** What a session needs from outside. 3.1 needs storage only; the turn,
 *  action and watch tasks (3.2 to 3.4) add their members. */
export interface EngineDeps {
  saveChat(c: ChatSession): Promise<boolean>;
  deleteChat(id: string): Promise<void>;
  storage: { load<T>(k: string, f: T): T; save(k: string, v: unknown): void; remove(k: string): void };
  now(): number;
  uuid(): string;
}

export class OrchestratorSession {
  readonly id: string;
  /** The stored fields besides messages and actions (title, time, CLI state). */
  private row: ChatSession;
  private snap: SessionSnapshot;
  private readonly subs = new Set<() => void>();
  private saveQueued = false;
  private disposed = false;
  private readonly deps: EngineDeps;
  /** Kept for the turn, action and watch tasks, which act on the tabs. */
  readonly host: OrchestratorHost;

  constructor(row: ChatSession, host: OrchestratorHost, deps: EngineDeps) {
    this.id = row.id;
    this.row = row;
    this.host = host;
    this.deps = deps;
    // A chat saved mid-turn can hold "queued" marks no turn will clear: drop them on load.
    this.snap = {
      id: row.id,
      title: row.title,
      messages: unqueued(row.messages ?? []),
      actionState: row.actionState ?? {},
      actionErr: {},
      thinking: false,
      thinkingSince: null,
      nextTurn: [],
      parked: null,
      autonomy: "confirm",
      liveWatch: false,
      watchingNow: 0,
      watchStep: 0,
      lastTurnFailed: false,
    };
  }

  subscribe = (fn: () => void): (() => void) => {
    this.subs.add(fn);
    return () => {
      this.subs.delete(fn);
    };
  };

  getSnapshot = (): SessionSnapshot => this.snap;

  /** When this chat last changed (the list and the phone show it). */
  get updatedAt(): number {
    return this.row.updatedAt;
  }

  /** The chat as stored. In-flight action marks are dropped: a dispatch cannot
   *  survive a reload, so a stored "running" would be a card frozen forever. */
  toRow(): ChatSession {
    return { ...this.row, messages: this.snap.messages, actionState: settledActionState(this.snap.actionState) };
  }

  /** Change this chat's messages. Saved, with a fresh title and time. */
  update(fn: (m: ChatMessage[]) => ChatMessage[]): void {
    const next = fn(this.snap.messages);
    if (next === this.snap.messages) return;
    this.set({ messages: next });
  }

  /** Change this chat's action states. Saved like a message change. */
  updateActions(fn: (s: Record<string, ActionState>) => Record<string, ActionState>): void {
    const next = fn(this.snap.actionState);
    if (next === this.snap.actionState) return;
    this.set({ actionState: next });
  }

  /** Record which CLI conversation this chat continues and what it was last told. */
  rememberCli(state: CliState): void {
    this.row = { ...this.row, ...state };
    this.queueSave();
  }

  /** The chat came to the front: stamp it as used now, so a restart lands on it. */
  touch(): void {
    this.set({});
  }

  /** Take a stored copy that is longer than what this chat holds (the read at
   *  launch). Nothing typed meanwhile is thrown away: a shorter copy is ignored. */
  adopt(row: ChatSession): boolean {
    if (this.snap.messages.length >= row.messages.length) return false;
    this.row = row;
    this.snap = { ...this.snap, title: row.title, messages: unqueued(row.messages), actionState: row.actionState ?? {} };
    this.emit();
    return true;
  }

  /** Save now. False when the save failed or this chat was deleted. */
  flush(): Promise<boolean> {
    return this.disposed ? Promise.resolve(false) : this.deps.saveChat(this.toRow());
  }

  /** The chat was deleted: nothing it receives later is stored. */
  dispose(): void {
    this.disposed = true;
    this.subs.clear();
  }

  private set(p: Partial<Pick<SessionSnapshot, "messages" | "actionState">>): void {
    const messages = p.messages ?? this.snap.messages;
    const title = chatTitle(messages);
    this.row = { ...this.row, title, updatedAt: this.deps.now() };
    this.snap = { ...this.snap, ...p, title };
    this.queueSave();
    this.emit();
  }

  /** One save per tick, however many changes it held (React batched them the same way). */
  private queueSave(): void {
    if (this.saveQueued || this.disposed) return;
    this.saveQueued = true;
    queueMicrotask(() => {
      this.saveQueued = false;
      void this.flush();
    });
  }

  private emit(): void {
    for (const fn of [...this.subs]) fn();
  }
}
