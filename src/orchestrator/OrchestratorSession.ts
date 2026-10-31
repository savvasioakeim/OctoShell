import type { AiClient, ChatMessage, ChatReply } from "../ai/AiClient.ts";
import type { ShellController } from "../shell/ShellController.ts";
import type { ReviewAgentController } from "../review/ReviewAgentController.ts";
import type { Recalled } from "../memory/memoryStore.ts";
import type { SettingsState } from "../settings/settingsStore.ts";
import type { NotifyEventId } from "../notifications/events.ts";
import type { JournalEntry } from "../tasks/taskJournal.ts";
import type { WorktreeQaRequest } from "../strategy/orchestratorBridge.ts";
import { parseActions } from "../ai/actions.ts";
import { chatTitle, landing, settledActionState, unqueued } from "./chatState.ts";
import type { ActionState, Autonomy, ChatSession, CliState } from "./chatState.ts";
import {
  buildUpdate as updateOf,
  firstLine,
  handoffMessage as handoffOf,
  modesFingerprint as fingerprintOf,
  projectDigests as digestsOf,
} from "./digest.ts";
import type { SystemInput } from "./prompt.ts";
import {
  appendReply,
  chooseSend,
  endOfTurnNotice,
  insertMidTurnReply,
  looksLikeLostSession,
  markDelivered,
  resendDecision,
  steerRoute,
} from "./turn.ts";

// One orchestrator chat. Lane 3 moves the turn engine out of AiSidebar into
// one of these per chat, owned by the SessionRegistry. This module stays pure:
// it value-imports only sibling pure modules, and everything Tauri-backed comes
// in through `deps` (see engineDeps.ts), so node tests can load it.
//
// 3.1 holds the chat's state and its stored row. A chat's row has one writer:
// this object while it exists, otherwise the registry. That is what keeps a
// reply that lands after a chat switch out of the chat on screen (H3).
//
// 3.2 runs the chat's turns here: ask, the queue for the next turn, steering a
// running turn, Send now, Stop, parking on a usage limit and the resend. Each
// session has its own AiClient (H1), and the registry routes the backend's
// mid-turn events to the session that owns the request (H2).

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
  /** How many times Stop ended this chat's turn (or its delete did). The
   *  taskbar dot clears, rather than paints a result, after a stop. */
  stops: number;
}

/** What a session needs from outside. Everything Tauri-backed comes in here;
 *  the action and watch tasks (3.3, 3.4) add their members. */
export interface EngineDeps {
  saveChat(c: ChatSession): Promise<boolean>;
  deleteChat(id: string): Promise<void>;
  storage: { load<T>(k: string, f: T): T; save(k: string, v: unknown): void; remove(k: string): void };
  now(): number;
  uuid(): string;
  /** This chat's own client (H1). */
  client: Pick<AiClient, "chatSession" | "liveInput" | "steer" | "sendNow" | "cancel">;
  settings(): SettingsState;
  /** Autonomy and live watch. Global, as today, until 3.4 makes them per chat. */
  flags(): { autonomy: Autonomy; liveWatch: boolean };
  buildSystem(i: SystemInput): string;
  memorySection(items: Recalled[]): string;
  accountsForPrompt(): string;
  /** The model guide's `<date ISO>:<length>`, for the modes fingerprint. */
  guideStamp(): string;
  supportsProfile(provider: string): boolean;
  osName(): string;
  shellLabel(): string;
  recall(q: string, project: string | undefined, k: number): Promise<Recalled[]>;
  ensureUsageFresh(ms: number): Promise<void>;
  haltKind(e: string): "limit" | "login" | null;
  limitResetFor(kind: "claude" | "codex", configDir: string | null): Promise<number | null>;
  fmtResume(until: number): string;
  notify(
    id: NotifyEventId,
    icon: string,
    title: string,
    body: string,
    meta?: { project?: string },
    opts?: { dot?: "done" | "error"; announce?: boolean },
  ): void;
  journal(cwd: string): JournalEntry[];
  modMcp(): Record<string, unknown>;
  timers: { set(fn: () => void, ms: number): unknown; clear(h: unknown): void };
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
  /** The turn in flight (so Stop can cancel it, and the backend's mid-turn
   *  events find it), and the ids Stop cancelled (their late result is dropped). */
  private currentReq: string | null = null;
  private readonly cancelled = new Set<string>();
  /** Whether the turn in flight can take a message typed meanwhile (the claude
   *  CLI can; the API and the other transports can't). Null until known. */
  private live: { reqId: string; live: boolean } | null = null;
  /** The parked turn's resend, armed only while parked with a reset time. */
  private resendTimer: unknown = null;
  private settleQueued = false;
  /** Replies that landed mid-turn above a queued message, for auto-run: it
   *  otherwise only looks at the last message. The panel's auto-run reads and
   *  empties it until 3.3 moves auto-run here. */
  readonly freshReplies = new Set<string>();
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
      stops: 0,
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

  /** The chat was deleted: its turn is cancelled, its resend dropped, and
   *  nothing it receives later is stored or sent on. */
  dispose(): void {
    if (this.currentReq) this.stopTurn();
    this.clearResend();
    this.disposed = true;
    this.subs.clear();
  }

  // ---------------------------------------------------------------- turns

  /** Whether `reqId` is this chat's turn in flight. */
  ownsRequest(reqId: string): boolean {
    return !!reqId && this.currentReq === reqId;
  }

  /** The composer's Enter: a turn while idle; while one runs, into it or the next. */
  send(text: string, now: boolean): void {
    if (this.snap.thinking) this.sendDuringTurn(text, now);
    else void this.ask(text);
  }

  /** A plan handed over from Strategy Mode or the phone. */
  receivePlan(text: string): void {
    void this.ask(text);
  }

  /** "QA this worktree" from a project's right-click menu. The orchestrator gets the
   *  worktree's task journal and answers with a one-item octo-qa block, which lands
   *  in QA history like any other. */
  requestQa(r: WorktreeQaRequest): void {
    const journal =
      r.journal.trim() ||
      "(No task journal was recorded for this worktree. Work out what it does from its branch name, commits and diff before writing the checks.)";
    const where = r.branch ? `worktree "${r.project}" (branch "${r.branch}")` : `project "${r.project}"`;
    void this.ask(
      [
        `🔍 QA request for ONE ${where}, at ${r.cwd}.`,
        "",
        "Its task journal (what its agent was asked, and what it reported):",
        journal,
        "",
        "Write QA for THIS work only. Reply in one or two sentences, then append a ```octo-qa block with exactly ONE item for it:",
        "title, project, branch, startCommand, whatToCheck (ONE sentence: what this work should now do), and steps.",
        "steps is a JSON ARRAY of strings, one step per element, in order: each is ONE concrete action and what the person should see",
        "(exact page/URL, button or field, the input to use, the expected result). Never several steps in one string, never numbered by you, never a paragraph.",
        "Base the steps on what the journal says changed and how to verify it. Do NOT dispatch anything.",
      ].join("\n"),
    );
  }

  /** One orchestrator turn. A second ask while one runs takes the turn over:
   *  the first one's reply still lands, but its mid-turn events and its end no
   *  longer belong to this chat's turn (H4, kept as today). */
  async ask(userText: string, opts0?: { resend?: boolean }): Promise<void> {
    if (this.disposed) return;
    const { deps, host } = this;
    const base = this.snap.messages;
    // A resend is a parked turn going out again: its user message is already
    // the last one in the chat, so it must not be added twice.
    // Something newer went out since it parked: that turn replaced it, and
    // sending the old one now would be the duplicate this guards against.
    const decision = resendDecision(base[base.length - 1], userText, !!opts0?.resend);
    if (decision === "drop") {
      this.setParked(null);
      return;
    }
    const next = decision === "resendAsIs" ? base : [...base, { role: "user" as const, content: userText }];
    this.update(() => next);
    const settings = deps.settings();
    const { autonomy, liveWatch } = deps.flags();
    const aiProvider = settings.orchestrator.provider;
    const aiModel = settings.orchestrator.model;
    const profileId = settings.orchestrator.profileId;
    const activeProfile = settings.profiles.find((p) => p.id === profileId) ?? null;
    const reqId = deps.uuid();
    this.clearResend();
    this.currentReq = reqId;
    this.live = aiProvider === "claude" ? null : { reqId, live: false };
    this.patch({ parked: null, thinking: true, thinkingSince: deps.now() });
    if (aiProvider === "claude") {
      void deps.client.liveInput(aiProvider, activeProfile?.configDir ?? null).then((live) => {
        if (this.currentReq === reqId) this.live = { reqId, live };
      });
    }
    // Recall BEFORE the turn: every orchestrator transport takes one flattened
    // prompt string (see AiClient), so there is no tool the model could call
    // mid-turn to look something up. Pre-retrieval is what makes memory work
    // on all four transports instead of only the Claude CLI.
    // Internal live-watch continuations are skipped — they're machine pings,
    // not questions, and recalling against them would be noise.
    let recalled: Recalled[] = [];
    if (settings.memory.enabled && !userText.startsWith("👁")) {
      const active = host.tabs().find((p) => p.id === host.activeId())?.name;
      recalled = await deps.recall(userText, active, settings.memory.topK);
    }
    try {
      const tabs = host.tabs();
      const opts = {
        provider: aiProvider,
        model: aiModel,
        // A profile (config/account dir) applies to any provider that has one
        // (Claude native + Claude/Codex/Cursor/Copilot/OpenCode via ACP).
        configDir: deps.supportsProfile(aiProvider) ? activeProfile?.configDir ?? null : null,
        requestId: reqId,
        // Local orchestrator (acp-ollama): talk straight to Ollama's HTTP API.
        baseUrl: aiProvider === "acp-ollama" ? settings.ollama.baseUrl : null,
        numCtx: aiProvider === "acp-ollama" ? settings.ollama.contextWindow : null,
        temperature: aiProvider === "acp-ollama" ? settings.ollama.temperature : null,
        // MCP servers the user allowed the orchestrator to use (Settings → MCP).
        allowedMcp: settings.orchestratorMcp,
        // Where those servers get resolved from. The authenticated definition
        // of a server (auth header, tokens in `env`) normally sits in the
        // project-scoped part of the Claude config rather than the user-level
        // one, so the backend needs the open projects' dirs to find it.
        cwds: tabs.map((p) => p.controller.getSnapshot().cwd).filter(Boolean),
        modMcp: deps.modMcp(),
        // Read-only inspection tools (verify instead of guess; never write code).
        readonly: settings.orchestratorReadonly,
      };
      /** One live digest per project worth the bytes (see digest.ts). */
      const projectDigests = () =>
        digestsOf(
          tabs.map((p) => ({ id: p.id, name: p.name, snap: p.controller.getSnapshot(), review: p.controller.review.getSnapshot() })),
          host.activeId(),
          { fmtResume: deps.fmtResume },
        );
      const buildSystem = (r: Recalled[]): string =>
        deps.buildSystem({
          digests: projectDigests()
            .map((d) => d.text)
            .join("\n\n"),
          // Names list still covers EVERY open project so the orchestrator can dispatch to
          // any of them by exact name, even ones we didn't digest.
          names: tabs.map((p) => p.name).join(", ") || "(none)",
          autonomy,
          liveWatch,
          recalled: r,
          settings,
          os: deps.osName(),
          shell: deps.shellLabel(),
        });
      /** The context for a RESUMED turn: only the project digests that changed since
       *  the conversation last saw them (plus this turn's recalled memory). */
      const buildUpdate = (r: Recalled[], sent: Record<string, string>, sentProjects: string[] | undefined): string =>
        updateOf({
          digests: projectDigests(),
          names: tabs.map((p) => p.name),
          sent,
          sentProjects,
          memory: r.length ? deps.memorySection(r) : "",
          accounts: settings.dispatchTiers.enabled ? deps.accountsForPrompt() : null,
        });
      /** The first message of a fresh conversation that replaces an old one. */
      const handoffMessage = (chat: ChatMessage[]): ChatMessage =>
        handoffOf(
          chat,
          tabs.map((p) => ({ name: p.name, entries: deps.journal(p.controller.getCwd()) })),
        );
      // The native claude CLI keeps the conversation, so after the first turn we
      // resume it and send only the new message plus what changed in the
      // workspace. Everything else the model needs is already in that
      // conversation — and in the API's prompt cache. The other transports are
      // stateless: they get the whole chat and the whole context, as before.
      // Smart dispatch plans with the accounts' usage: read it if it's old.
      if (settings.dispatchTiers.enabled) await deps.ensureUsageFresh(5 * 60_000);
      const session = this.toRow();
      const resumable = aiProvider === "claude";
      const modes = fingerprintOf({
        autonomy,
        liveWatch,
        readonly: settings.orchestratorReadonly,
        worktrees: settings.workspace.orchestratorWorktrees,
        review: settings.reviewAgent.enabled,
        tiers: settings.dispatchTiers.enabled,
        preference: settings.dispatchTiers.preference,
        guideStamp: deps.guideStamp(),
      });
      const projectNames = tabs.map((p) => p.name);
      const digestsNow = () => Object.fromEntries(projectDigests().map((d) => [d.name, d.text]));
      const latest = next[next.length - 1];
      const plan = chooseSend({ resumable, session, modes, chatLength: next.length });
      const tooBig = plan.kind === "full" && plan.tooBig;
      // Full instructions + full digests; `resume` set = inside the existing
      // conversation (a mode changed, its rules must be restated), unset = a
      // fresh conversation. A fresh claude conversation gets a hand-off, never
      // the whole chat: replaying 155k chars is what the epic did on a limit.
      // Stateless transports still need the chat itself, every turn.
      const sendFull = async (resume: string | null, handoff: boolean) => {
        const digests = digestsNow();
        const msgs = resume ? [latest] : handoff ? [handoffMessage(next)] : next;
        const r = await deps.client.chatSession(msgs, buildSystem(recalled), { ...opts, resume });
        return { r, digests, memory: recalled.map((m) => m.id) };
      };
      const sendDelta = async (resume: string, s0: ChatSession) => {
        const digests = digestsNow();
        // A memory already shown in this conversation is still in it.
        const seen = new Set(s0.sentMemory ?? []);
        const fresh = recalled.filter((m) => !seen.has(m.id));
        const r = await deps.client.chatSession([latest], buildUpdate(fresh, s0.sentDigests ?? {}, s0.sentProjects), { ...opts, resume });
        return { r, digests, memory: [...seen, ...fresh.map((m) => m.id)] };
      };
      let out: { r: ChatReply; digests: Record<string, string>; memory: string[] };
      if (plan.kind === "full") {
        out = await sendFull(plan.resume, plan.handoff);
      } else {
        try {
          out = await sendDelta(plan.resume, session);
        } catch (err) {
          if (this.cancelled.has(reqId)) return;
          // The CLI no longer has that conversation (cleared history, another
          // profile, a reinstall): start a fresh one from a hand-off, once.
          if (!looksLikeLostSession(err)) throw err;
          const fresh = chooseSend({ resumable, modes, chatLength: next.length });
          out = await sendFull(null, fresh.kind === "full" && fresh.handoff);
        }
      }
      if (this.cancelled.has(reqId)) return; // user pressed Stop
      const handoffNote: ChatMessage[] = tooBig
        ? [{ role: "assistant", content: `🔁 _(automated system note — not an orchestrator reply)_ The orchestrator's conversation passed ${Math.round((session?.cliContext ?? 0) / 1000)}k tokens, so this turn started a fresh one from a hand-off (recent messages, task journals, live project state).` }]
        : [];
      this.update((cur) => appendReply(cur, next, out.r.reply, handoffNote));
      this.patch({ lastTurnFailed: false });
      if (resumable) {
        // CLI state goes into this chat's row and nowhere else (H25).
        this.rememberCli({
          cliSessionId: out.r.sessionId ?? null,
          sentDigests: out.digests,
          sentModes: modes,
          sentProjects: projectNames,
          sentMemory: out.memory,
          cliContext: out.r.contextTokens ?? undefined,
        });
      }
      // A turn that proposed nothing is the orchestrator saying "your move":
      // either the plan is done or it is asking you something. The pending
      // strip announces the cards, so this only covers the quiet ending.
      // Either way the turn landed, so the taskbar dot goes green through the
      // same call; a turn that dispatched work only paints the dot.
      const actionCount = parseActions(out.r.reply).actions.length;
      const notice = endOfTurnNotice(out.r.reply, actionCount);
      deps.notify(
        notice.event,
        notice.event === "orchestratorQuestion" ? "❓" : "✅",
        notice.title,
        actionCount === 0 ? firstLine(out.r.reply) : "",
        { project: "Orchestrator" },
        { dot: "done", announce: notice.announce },
      );
    } catch (err) {
      if (this.cancelled.has(reqId)) return;
      // A usage limit or a lost login is not a failed turn to retry: park it.
      // It goes out again, once, at the reset time or when the orchestrator's
      // account changes. The user message stays as the chat's last line.
      const halt = deps.haltKind(String(err));
      if (halt) {
        const until =
          halt === "limit"
            ? await deps.limitResetFor(aiProvider === "acp-codex" ? "codex" : "claude", activeProfile?.configDir ?? null)
            : null;
        this.setParked({ text: userText, kind: halt, until, profileId, reason: String(err) });
        deps.notify(
          "orchestratorFailed",
          "⏸",
          halt === "limit" ? "The orchestrator is paused on a usage limit" : "The orchestrator's account is not logged in",
          halt === "limit"
            ? until ? `It resends its turn at ${deps.fmtResume(until)}, or when you switch its account.` : "Switch its account to carry on."
            : "Log in or switch its account; the turn goes out again then.",
          { project: "Orchestrator" },
          // Red: nothing moves until someone switches the account or logs in.
          { dot: "error" },
        );
        return;
      }
      this.update((cur) => [...landing(cur, next), { role: "assistant", content: `⚠️ ${err}` }]);
      this.patch({ lastTurnFailed: true });
      deps.notify("orchestratorFailed", "🛑", "The orchestrator's turn failed", String(err), { project: "Orchestrator" }, { dot: "error" });
    } finally {
      this.cancelled.delete(reqId);
      // Anything still marked queued was never read (the turn was stopped).
      // A turn that took this one over has its own marks.
      if (this.currentReq === reqId || this.currentReq === null) this.update(unqueued);
      if (this.currentReq === reqId) {
        this.currentReq = null;
        this.patch({ thinking: false });
      }
    }
  }

  /** Cancel just the orchestrator's in-flight turn, leaving every agent alone.
   *
   *  Split out from the emergency stop so the phone has something safe to
   *  press: stopping a turn you started is undoing your own action, while
   *  stopping every agent in the workspace is not, and the two should not share
   *  a button on a small screen. */
  stopTurn(): void {
    const id = this.currentReq;
    if (id) {
      this.cancelled.add(id);
      void this.deps.client.cancel(id);
      this.currentReq = null;
    }
    // Stop means nothing starts again on its own, the messages waiting for the
    // next turn included.
    this.patch({ nextTurn: [], thinking: false, stops: this.snap.stops + 1 });
  }

  /** Drop the parked turn: it won't go out again by itself. */
  dismissParked(): void {
    this.setParked(null);
  }

  /** The settings changed: a parked turn goes out again if the orchestrator
   *  moved to another account. */
  settingsChanged(): void {
    this.schedule();
  }

  /** Send now on a queued message: end the turn's current step so it reads it. */
  sendNow(): void {
    const id = this.currentReq;
    if (id) void this.deps.client.sendNow(id);
  }

  /** The CLI read a queued message: drop its mark. */
  onDelivered(reqId: string, uuid: string): void {
    if (!this.ownsRequest(reqId)) return;
    this.update((m) => markDelivered(m, uuid));
  }

  /** An answer the CLI gave before reading a queued message goes above it, so
   *  the chat reads in the order things happened. */
  onMidTurnReply(reqId: string, text: string): void {
    if (!this.ownsRequest(reqId)) return;
    const reply: ChatMessage = { role: "assistant", content: text, id: this.deps.uuid() };
    this.freshReplies.add(reply.id!);
    this.update((m) => insertMidTurnReply(m, reply));
  }

  // A message typed while the orchestrator thinks, as in an agent tab. The
  // claude CLI takes it into the running turn: at its next step, or at once
  // with `now`. The API and the other transports can't take input mid-turn,
  // so the running turn is cancelled and asked again with this message added.
  // Until the turn's transport is known (a few ms after it starts), the
  // message waits for the next turn.
  private sendDuringTurn(text: string, now: boolean): void {
    const reqId = this.currentReq;
    const route = steerRoute(reqId, this.live);
    if (route === "next" || !reqId) {
      this.patch({ nextTurn: [...this.snap.nextTurn, text] });
      return;
    }
    if (route === "restart") {
      this.cancelled.add(reqId);
      void this.deps.client.cancel(reqId);
      this.currentReq = null;
      void this.ask(text);
      return;
    }
    const uuid = this.deps.uuid();
    this.update((m) => [...m, { role: "user", content: text, id: uuid, queued: true }]);
    const stops = this.snap.stops;
    // The turn ended just before the message got there: it goes out next. If
    // Stop was pressed meanwhile, it stays in the chat unread and nothing starts.
    const runNext = () => {
      if (this.snap.stops !== stops || this.disposed) return;
      this.update((m) => m.filter((x) => x.id !== uuid));
      this.patch({ nextTurn: [...this.snap.nextTurn, text] });
    };
    this.deps.client.steer(reqId, text, uuid, now).then((inTurn) => !inTurn && runNext(), runNext);
  }

  private setParked(parked: Parked | null): void {
    if (parked === this.snap.parked) return;
    this.patch({ parked });
  }

  private clearResend(): void {
    if (this.resendTimer === null) return;
    this.deps.timers.clear(this.resendTimer);
    this.resendTimer = null;
  }

  /** Run `settle` once after the current burst of changes (React ran the same
   *  checks as effects after the render). */
  private schedule(): void {
    if (this.settleQueued || this.disposed) return;
    this.settleQueued = true;
    queueMicrotask(() => {
      this.settleQueued = false;
      this.settle();
    });
  }

  /** What follows a change to the turn state. A parked turn goes out again by
   *  itself: at the reset time, or as soon as the orchestrator is moved to
   *  another account. Once; if that fails the same way it parks again with
   *  the new reset time. And a message that missed its turn goes out once the
   *  chat is idle, unless parked: sending now would hit the limit again. */
  private settle(): void {
    if (this.disposed) return;
    const { thinking, parked, nextTurn } = this.snap;
    this.clearResend();
    if (parked && !thinking) {
      if (parked.profileId !== this.deps.settings().orchestrator.profileId) {
        void this.ask(parked.text, { resend: true });
        return;
      }
      if (parked.until) {
        const ms = Math.max(0, parked.until * 1000 - this.deps.now()) + 60_000;
        this.resendTimer = this.deps.timers.set(() => {
          this.resendTimer = null;
          void this.ask(parked.text, { resend: true });
        }, ms);
      }
      return;
    }
    if (thinking || nextTurn.length === 0) return;
    this.patch({ nextTurn: nextTurn.slice(1) });
    void this.ask(nextTurn[0]);
  }

  /** Change the turn state (not stored), then settle. */
  private patch(p: Partial<Pick<SessionSnapshot, "thinking" | "thinkingSince" | "nextTurn" | "parked" | "lastTurnFailed" | "stops">>): void {
    this.snap = { ...this.snap, ...p };
    this.emit();
    this.schedule();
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
