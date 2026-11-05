import type { AiClient, ChatMessage, ChatReply } from "../ai/AiClient.ts";
import type { ShellController } from "../shell/ShellController.ts";
import type { ReviewAgentController } from "../review/ReviewAgentController.ts";
import type { Recalled } from "../memory/memoryStore.ts";
import type { SettingsState } from "../settings/settingsStore.ts";
import type { NotifyEventId } from "../notifications/events.ts";
import type { JournalEntry } from "../tasks/taskJournal.ts";
import type { WorktreeQaRequest } from "../strategy/orchestratorBridge.ts";
import type { MemoryInput } from "../memory/memoryDb.ts";
import type { ReviewAggregate, ReviewSnapshot } from "../review/ReviewAgentController.ts";
import type { QaSession } from "../qa/qaHistory.ts";
import type { QaHandlers } from "../qa/qaHost.ts";
import type { QaItem, QaResult } from "../qa/qaTypes.ts";
import type { CommandBlock, PeerLink, ShellSnapshot } from "../shell/ShellController.ts";
import { parseActions, type OrchestratorAction } from "../ai/actions.ts";
import { parseQa, stepsOf } from "../qa/parseQa.ts";
import { briefKey, planAction, sentKey } from "./actionPlan.ts";
import { chatTitle, landing, settledActionState, unqueued, withStoredProjects } from "./chatState.ts";
import { resolveRun, withRun, type ChatRun } from "./chatRun.ts";
import type { ActionState, Autonomy, ChatSession, CliState } from "./chatState.ts";
import {
  buildUpdate as updateOf,
  firstLine,
  lastAgentReport,
  lastDispatchAt,
  REPORT_CAP,
  truncate,
  handoffMessage as handoffOf,
  modesFingerprint as fingerprintOf,
  projectDigests as digestsOf,
} from "./digest.ts";
import type { SystemInput } from "./prompt.ts";
import { WatchState, type WatchTab } from "./liveWatch.ts";
import {
  isWorktreeCwd,
  isWorktreeOf,
  resolveBackend as pickBackend,
  resolveByBranch as pickByBranch,
  resolveProject as pickProject,
  type ResolvableTab,
  type WorktreeCtx,
} from "./resolve.ts";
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
//
// 3.3 runs the chat's action cards here (confirmed, or on their own in Auto)
// and its QA passes. What used to be React effects on the panel's render runs
// in `afterChange`, on a microtask after each change to the chat.
//
// 3.4 moves live watch in: each chat follows the agents it dispatched, in
// front or not, and asks itself the continuation when one finishes. Autonomy
// and live watch are each chat's own (Task 4.3, S4): a chat starts from its
// stored pair, else the last pair set anywhere. The watch set lives in memory
// only. Only the chat in front selects tabs. The app-wide checks (Stop everything, the spend brake, the review
// handoff) are the registry's, and the memory recorder is the app's.
//
// 4.4: a chat's host is the registry's view of its own tabs (`hostFor`), so its
// prompt, digests, MCP folders, actions, QA and watch never see another chat's
// projects. Worktrees are recognised under the root Settings sets (H19).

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
  // Smart dispatch sets a new agent up (deps.applyChoice).
  | "setAgentProvider"
  | "setAgentConfigDir"
  | "setAgentModel"
  | "setAgentEffort"
> & { review: Pick<ReviewAgentController, "getSnapshot" | "subscribe"> };

export interface EngineTab {
  id: string;
  name: string;
  controller: EngineController;
  /** The chat that owns the tab (the app's Tab.session; "" for home). */
  session?: string;
  /** Set on a worktree tab: the checkout it hangs off, and that tab's id. */
  worktree?: { repoRoot: string; parentId: string };
}

/** One of a chat's open projects whose controller isn't built yet (Task
 *  4.3b): what the chat's row stores. */
export interface UnbuiltTab {
  id: string;
  name: string;
  cwd: string;
  worktree?: { repoRoot: string; parentId: string };
}

/** What a chat's orchestrator gets: its own chat's tabs and the few things it
 *  may do to them (the registry's `hostFor`, Task 4.4). */
export interface OrchestratorHost {
  /** The chat's built tabs. Live watch, the listeners and the digests cover these only. */
  tabs(): EngineTab[];
  /** The chat's open projects that aren't built yet (Task 4.3b). Listed by
   *  name and resolved like any other; an action that needs one builds it. */
  unbuilt(): UnbuiltTab[];
  /** Build this chat's tab `id` and hand it back, or null when it isn't this
   *  chat's (any more) or couldn't start. Building is idempotent. */
  build(id: string): Promise<EngineTab | null>;
  /** The ids of the chat's open projects in its row's (the sidebar's) order,
   *  built or not, so the prompt's project list keeps one order. */
  order(): readonly string[];
  /** The tab this chat shows: the one on screen when it is in front, else the
   *  one it showed last. */
  activeId(): string;
  select(id: string): void;
  createWorktree(sourceId: string, branch: string): Promise<EngineTab | { error: string } | null>;
  /** Ask to remove tab `id` (Remove asks first). "asked" when the dialog
   *  opened; else why not: the tab isn't this chat's, or this chat isn't in
   *  front, where the dialog shows. */
  requestRemove(id: string): RemoveAsk;
}

/** What became of a chat's request to remove a tab. */
export type RemoveAsk = "asked" | "notInFront" | "notThisChat";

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
  /** This chat's own picks of model, effort and account. */
  run: ChatRun;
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
  /** Chat `id`'s autonomy and live watch as stored: its own pair, else the
   *  global one, else the defaults (Task 4.3, S4). */
  flags(id: string): { autonomy: Autonomy; liveWatch: boolean };
  /** Store chat `id`'s pair under its own key and as the global default for
   *  new chats. No other chat changes. */
  setFlags(id: string, f: { autonomy: Autonomy; liveWatch: boolean }): void;
  /** Whether chat `id` is the one on screen. Only that one selects tabs: a
   *  chat working behind it must not steal focus. */
  isFront(id: string): boolean;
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
  /** The best account for the orchestrator to move to, leaving out those it has
   *  already run out on; null if its provider has no accounts or none has room. */
  nextOrchestratorAccount(provider: string, except: readonly (string | null)[]): Promise<{ id: string; name: string } | null>;
  /** When an account of that provider next has room, or null if no reading says. */
  orchestratorRoomAt(provider: string): number | null;
  moveOrchestrator(profileId: string): void;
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
  /** Smart dispatch: set a NEW agent up with the provider, account, model and
   *  effort the orchestrator proposed (see dispatchChoice.ts). */
  applyChoice(a: Extract<OrchestratorAction, { kind: "dispatch" }>, c: EngineController): Promise<void>;
  remember(m: MemoryInput): void;
  /** Briefs already sent, by chat, target and text (`sentKey`): when, and to
   *  which tab. One map for the app; each chat reads and writes its own keys. */
  sentBriefs: Map<string, { at: number; tabId: string }>;
  normCwd(cwd: string): string;
  aggregateReviews(snaps: ReviewSnapshot[]): ReviewAggregate;
  /** QA history and the floating QA window. */
  qa: {
    add(p: { items: QaItem[]; key?: string }): string;
    get(id: string): Pick<QaSession, "items" | "results"> | undefined;
    setResults(id: string, r: QaResult[]): void;
    open(items: QaItem[], h: QaHandlers, results?: QaResult[]): Promise<void>;
    /** The QA history key of a message's text. */
    key(text: string): string;
  };
  services: {
    start(o: { name: string; cwd: string; command: string; startedBy?: string }): Promise<{ id: string; url?: string; reused?: boolean; refused?: string }>;
    stop(id: string): Promise<void>;
  };
  /** The dev command pinned in a project's scripts, if any. */
  projectDev(cwd: string): string | undefined;
  /** Where worktrees can be among `tabs` (Settings' root, the tabs' repos,
   *  the known worktree tabs; H19): each tab's folder and worktree, built or not. */
  worktreeCtx(tabs: { cwd: string; worktree?: { repoRoot: string; parentId: string } }[]): WorktreeCtx;
  /** The session cost limit is hit, summed over every tab in every chat: one
   *  brake for the app (S18), so a chat's own tabs being under it don't count. */
  overSpend(): boolean;
}

/** A tab as the resolvers see it, with the built tab it came from (none for a
 *  tab that isn't built yet, Task 4.3b). */
type RefTab = ResolvableTab & { ref?: EngineTab };
const refTab = (t: EngineTab, busy = false): RefTab => ({ id: t.id, name: t.name, cwd: t.controller.getCwd(), busy, repoRoot: t.worktree?.repoRoot, ref: t });
/** An unbuilt tab for the resolvers: its stored folder, and no agent running. */
const lazyRef = (t: UnbuiltTab): RefTab => ({ id: t.id, name: t.name, cwd: t.cwd, busy: false, repoRoot: t.worktree?.repoRoot });
/** Whether a tab's agent is working, read from its controller now. */
const busyNow = (t: EngineTab): boolean => !!t.controller.getSnapshot().agentBusy;

/** A turn the live watch still waits on: the agent is working, or its Done
 *  gate (Settings, Review) is still deciding whether its done counts. */
/** How long the orchestrator waits before trying again when it can't move and no
 *  reset time is known. */
const RETRY_UNKNOWN_RESET_S = 30 * 60;

function inFlight(s: ShellSnapshot | undefined): boolean {
  return !!s?.agentBusy || s?.agentDoneGate?.state === "running" || !!s?.agentLimitCheck;
}

/** A tab as live watch sees it, read from the controller NOW (not from a
 *  render-time snapshot). The report and dispatch time are read lazily: the
 *  watch only asks for them on a busy to idle edge. */
function watchTab(p: EngineTab): WatchTab {
  const snap = p.controller.getSnapshot();
  return {
    id: p.id,
    name: p.name,
    inFlight: inFlight(snap),
    halted: !!snap.agentHalt,
    get report() {
      return lastAgentReport(snap.blocks, REPORT_CAP);
    },
    get lastDispatchAt() {
      return lastDispatchAt(snap.blocks);
    },
  };
}

export class OrchestratorSession {
  readonly id: string;
  /** The stored fields besides messages and actions (title, time, CLI state). */
  private row: ChatSession;
  private snap: SessionSnapshot;
  private readonly subs = new Set<() => void>();
  private saveQueued = false;
  /** See `activityAt`. */
  private activity: number;
  private disposed = false;
  private readonly deps: EngineDeps;
  /** The turn in flight (so Stop can cancel it, and the backend's mid-turn
   *  events find it), and the ids Stop cancelled (their late result is dropped). */
  private currentReq: string | null = null;
  /** Accounts it ran out on since its last good turn: moving can't circle back. */
  private triedAccounts = new Set<string | null>();
  private readonly cancelled = new Set<string>();
  /** Whether the turn in flight can take a message typed meanwhile (the claude
   *  CLI can; the API and the other transports can't). Null until known. */
  private live: { reqId: string; live: boolean } | null = null;
  /** The parked turn's resend, armed only while parked with a reset time. */
  private resendTimer: unknown = null;
  private settleQueued = false;
  /** Replies that landed mid-turn above a queued message, for auto-run: it
   *  otherwise only looks at the last message. */
  private readonly freshReplies = new Set<string>();
  /** The tabs, and the few things the orchestrator may do to them. */
  readonly host: OrchestratorHost;
  /** Action keys being carried out now. This, not the "running" state, is the
   *  double-fire guard: two clicks in one tick (a double-click, or "Run all"
   *  pressed twice) must not both pass. */
  private readonly inFlight = new Set<string>();
  /** Action keys auto-run already, so each fires once. Every key already in the
   *  chat when this object is built counts as run (S2): only replies that land
   *  later run on their own, and nothing re-dispatches at launch. */
  private readonly autoRan = new Set<string>();
  /** Whether auto-run has already taken (or was seeded past) this action card. */
  hasAutoRan(key: string): boolean {
    return this.autoRan.has(key);
  }
  /** Worktrees a dispatch made that the host's tab list may not show yet ("Run
   *  all" fires every dispatch before the app renders the first one's tab). */
  private created: EngineTab[] = [];
  private afterQueued = false;
  /** Each message's QA block, parsed once. */
  private readonly qaParsed = new WeakMap<ChatMessage, { items: QaItem[]; key: string } | null>();
  /** Live watch: the agents this chat dispatched and follows to their end. */
  private readonly watch = new WatchState();
  /** One listener per open tab's controller, while this chat has an engine. */
  private readonly tabSubs = new Map<string, () => void>();
  private watchQueued = false;

  constructor(row: ChatSession, host: OrchestratorHost, deps: EngineDeps) {
    this.id = row.id;
    this.row = row;
    this.activity = row.updatedAt;
    this.host = host;
    this.deps = deps;
    const flags = deps.flags(row.id);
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
      run: row.run ?? {},
      autonomy: flags.autonomy,
      liveWatch: flags.liveWatch,
      watchingNow: 0,
      watchStep: 0,
      lastTurnFailed: false,
      stops: 0,
    };
    this.seedAutoRan();
    // What the panel's effects did when a chat came on screen: its QA blocks
    // go into QA history.
    this.queueAfter();
  }

  subscribe = (fn: () => void): (() => void) => {
    this.subs.add(fn);
    return () => {
      this.subs.delete(fn);
    };
  };

  getSnapshot = (): SessionSnapshot => this.snap;

  /** When this chat was last stamped, coming to the front included (stored,
   *  so a restart lands on the chat that was open). */
  get updatedAt(): number {
    return this.row.updatedAt;
  }

  /** When this chat's messages or actions last changed. The Chats list orders
   *  by this, so viewing a chat doesn't move it. */
  get activityAt(): number {
    return this.activity;
  }

  /** The chat's own projects and the tab it had in front, as stored (the
   *  Chats list shows them). */
  get projects(): ChatSession["projects"] {
    return this.row.projects;
  }

  get activeTabId(): string | null {
    return this.row.activeTabId ?? null;
  }

  /** Take the projects the launch move gave this chat (Task 4.2), or App's
   *  edit of them (Task 4.3). Not saved here: the registry saves the row and
   *  checks that the save landed. */
  setProjects(p: Pick<ChatSession, "projects" | "activeTabId">): void {
    this.row = { ...this.row, projects: p.projects, activeTabId: p.activeTabId };
  }

  /** The tab this chat shows (Task 4.3). Not saved here: the registry decides
   *  when, so a click on a tab writes nothing. */
  setActiveTab(tabId: string | null): void {
    this.row = { ...this.row, activeTabId: tabId };
  }

  /** Whether this chat's live watch follows tab `tabId`. */
  isWatching(tabId: string): boolean {
    return this.watch.watched.has(tabId);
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

  /** A pick on this chat's status row, applied from the next turn. A CLI
   *  conversation belongs to its account, so a new account starts a fresh one,
   *  from a hand-off. A turn paused on the old account goes out again. */
  setRun(patch: { [K in keyof ChatRun]: string | null | undefined }): void {
    const defaults = this.deps.settings().orchestrator;
    const before = resolveRun(this.row.run, defaults).profileId;
    const run = withRun(this.row.run, patch);
    this.row = { ...this.row, run };
    if (resolveRun(run, defaults).profileId !== before) {
      this.rememberCli({ cliSessionId: null, sentDigests: {}, sentModes: "", sentProjects: [], sentMemory: [] });
    } else this.queueSave();
    this.patch({ run });
    this.settingsChanged();
  }

  /** The chat came to the front: stamp it as used now, so a restart lands on it. */
  touch(): void {
    this.set({});
  }

  /** Take a stored copy that is longer than what this chat holds (the read at
   *  launch). Nothing typed meanwhile is thrown away: a shorter copy is ignored. */
  adopt(row: ChatSession): boolean {
    if (this.snap.messages.length >= row.messages.length) {
      // The stored copy's projects still count when its messages don't: this
      // chat may have come from an old local copy that predates them.
      this.row = withStoredProjects(this.row, row);
      return false;
    }
    this.row = row;
    this.activity = row.updatedAt;
    this.snap = { ...this.snap, title: row.title, messages: unqueued(row.messages), actionState: row.actionState ?? {} };
    this.seedAutoRan();
    this.emit();
    this.queueAfter();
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
    for (const off of this.tabSubs.values()) off();
    this.tabSubs.clear();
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
    const { autonomy, liveWatch } = this.snap;
    const aiProvider = settings.orchestrator.provider;
    const run = resolveRun(this.row.run, settings.orchestrator);
    const aiModel = run.model;
    const profileId = run.profileId;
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
      const activeId = host.activeId();
      const active = (host.tabs().find((p) => p.id === activeId) ?? host.unbuilt().find((p) => p.id === activeId))?.name;
      recalled = await deps.recall(userText, active, settings.memory.topK);
    }
    try {
      const tabs = host.tabs();
      // A tab not built yet is still one of the chat's projects (4.3b): named,
      // and its folder counted, but no live digest.
      const lazy = host.unbuilt();
      // In the sidebar's order, so building a tab doesn't reorder the list. A
      // tab the row doesn't hold yet (a worktree made this turn) goes last.
      const order = host.order();
      const at = (id: string) => {
        const k = order.indexOf(id);
        return k < 0 ? order.length : k;
      };
      const names = [...tabs, ...lazy]
        .map((p, i) => ({ name: p.name, key: at(p.id), i }))
        .sort((x, y) => x.key - y.key || x.i - y.i)
        .map((p) => p.name);
      const opts = {
        provider: aiProvider,
        model: aiModel,
        // Only the native CLI takes one.
        effort: aiProvider === "claude" ? run.effort : null,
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
        cwds: [...tabs.map((p) => p.controller.getSnapshot().cwd), ...lazy.map((p) => p.cwd)].filter(Boolean),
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
          names: names.join(", ") || "(none)",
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
          names,
          sent,
          sentProjects,
          memory: r.length ? deps.memorySection(r) : "",
          accounts: settings.dispatchTiers.enabled ? deps.accountsForPrompt() : null,
        });
      /** The first message of a fresh conversation that replaces an old one. */
      const handoffMessage = (chat: ChatMessage[]): ChatMessage =>
        handoffOf(
          chat,
          [...tabs.map((p) => ({ name: p.name, cwd: p.controller.getCwd() })), ...lazy].map((p) => ({ name: p.name, entries: deps.journal(p.cwd) })),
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
      this.triedAccounts.clear();
      // A new account picked mid-turn already cleared this: the conversation that
      // just answered belongs to the old one.
      if (resumable && resolveRun(this.row.run, this.deps.settings().orchestrator).profileId === profileId) {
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
        const reset =
          halt === "limit"
            ? await deps.limitResetFor(aiProvider === "acp-codex" ? "codex" : "claude", activeProfile?.configDir ?? null)
            : null;
        if (this.cancelled.has(reqId)) return; // Stop during the read
        // Smart dispatch's "moves itself": in auto mode nobody is there to switch
        // the account, so it goes to the best one, or else keeps trying at the
        // reset or, with no reset time known, on one timer per pause.
        const self = settings.dispatchTiers;
        const moves = halt === "limit" && autonomy === "auto" && self.enabled && self.moveSelfOnLimit;
        let target: { id: string; name: string } | null = null;
        if (moves) {
          this.triedAccounts.add(activeProfile?.configDir ?? null);
          target = await deps.nextOrchestratorAccount(aiProvider, [...this.triedAccounts]);
          if (this.cancelled.has(reqId)) return; // Stop during the read: nothing parks, nothing moves
        }
        // It waits for the first reset on any account, not just this one's, going
        // by the readings just taken. A reset already past is no time to wait for.
        const nowSec = deps.now() / 1000;
        const own = reset && reset > nowSec ? reset : null;
        const room = moves ? [own, deps.orchestratorRoomAt(aiProvider)].filter((t): t is number => !!t && t > nowSec) : [];
        const until = moves ? (room.length ? Math.min(...room) : nowSec + RETRY_UNKNOWN_RESET_S) : own;
        this.setParked({ text: userText, kind: halt, until, profileId, reason: String(err) });
        if (target) {
          // Its old conversation belongs to the old account, so the resend opens
          // a fresh one, from a hand-off.
          this.rememberCli({ cliSessionId: null, sentDigests: {}, sentModes: "", sentProjects: [], sentMemory: [] });
          // A chat on its own account moves alone; the rest follow Settings.
          const movesAlone = this.row.run?.profileId !== undefined;
          deps.notify("orchestratorFailed", "🔁", `The orchestrator moved to "${target.name}"`, "Its account ran out. It carries on there, with a hand-off.", { project: "Orchestrator" }, { dot: "done" });
          if (movesAlone) this.setRun({ profileId: target.id });
          else deps.moveOrchestrator(target.id);
          this.settingsChanged();
          return;
        }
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

  // -------------------------------------------------------------- actions

  /** Run a confirmed action exactly once. The guard is the whole point: worktree
   *  dispatch is async, so between the click and the result there is a window in
   *  which the card still looks unconfirmed. Re-clicking it (or "Run all") used to
   *  start a second, third, … dispatch of the same task — each one adopting the
   *  same worktree as a fresh tab with its own agent, so eight agents ended up
   *  editing one directory. */
  async runAction(key: string, a: OrchestratorAction): Promise<void> {
    if (this.disposed || this.inFlight.has(key)) return;
    this.inFlight.add(key);
    this.updateActions((st) => ({ ...st, [key]: "running" }));
    try {
      await this.execAction(key, a);
    } catch (e) {
      this.setErr(key, String(e));
      this.updateActions((st) => ({ ...st, [key]: "error" }));
    } finally {
      this.inFlight.delete(key);
      // Belt and braces: an exec path that returned without settling would
      // otherwise leave the card spinning with no way back.
      this.updateActions((st) => (st[key] === "running" ? { ...st, [key]: "error" } : st));
    }
  }

  dismissAction(key: string): void {
    this.updateActions((s) => ({ ...s, [key]: "dismissed" }));
  }

  /** Why an action failed, keyed like actionState. Not stored: a reason is only
   *  meaningful next to the run that produced it. */
  private setErr(key: string, reason: string): void {
    this.snap = { ...this.snap, actionErr: { ...this.snap.actionErr, [key]: reason } };
    this.emit();
  }

  /** The open tabs as they are NOW, plus worktrees made since that the host's
   *  list doesn't show yet. */
  private openTabs(): EngineTab[] {
    const tabs = this.host.tabs();
    this.created = this.created.filter((c) => !tabs.some((t) => t.id === c.id));
    return [...tabs, ...this.created];
  }

  /** Where this chat's worktrees can be, read from its tabs now (H19), the
   *  unbuilt ones included. */
  private worktreeCtx(tabs: EngineTab[] = this.openTabs()): WorktreeCtx {
    return this.deps.worktreeCtx([...tabs.map((t) => ({ cwd: t.controller.getCwd(), worktree: t.worktree })), ...this.host.unbuilt()]);
  }

  /** Every tab of this chat as the resolvers see it: the built ones (busy read
   *  now), then the ones not built yet. */
  private resolvable(tabs: EngineTab[] = this.host.tabs()): RefTab[] {
    return [...tabs.map((t) => refTab(t, busyNow(t))), ...this.host.unbuilt().map(lazyRef)];
  }

  /** Execute a confirmed action against the resolved project's controller. Never
   *  call this directly — `runAction` wraps it with the in-flight guard. */
  private async execAction(key: string, a: OrchestratorAction): Promise<void> {
    const { deps, host } = this;
    // Every failure path records WHY (rendered on the card) — a dispatch that
    // doesn't land must never look like a no-op.
    const fail = (reason: string) => {
      this.setErr(key, reason);
      this.updateActions((st) => ({ ...st, [key]: "error" }));
    };
    /** Resolve the orchestrator's peer list to real worktrees, so the agent gets
     *  paths it can actually read. A peer that isn't open stays listed by name. */
    const resolvePeers = (): PeerLink[] => {
      if (a.kind !== "dispatch" || !a.peers?.length) return [];
      const open = this.openTabs();
      const wt = this.worktreeCtx(open);
      // A peer not built yet is found too, by its stored folder (4.3b).
      const lazy = host.unbuilt().map(lazyRef);
      return a.peers.map((p) => {
        // A peer is looked up by name only; whether its agent is busy is irrelevant here.
        const tab = p.branch
          ? [...open.map((t) => refTab(t)), ...lazy].find((t) => isWorktreeOf(t, p.project, p.branch!, wt))
          : pickProject(this.resolvable(), p.project, "idle");
        return {
          name: tab?.name ?? (p.branch ? `${p.project} (${p.branch})` : p.project),
          cwd: tab?.cwd,
          branch: p.branch,
          project: p.project,
        };
      });
    };
    /** Give `target` its peers, then make every link run both ways. An open
     *  peer named here learns about `target`, and a tab dispatched earlier that
     *  named `target` before its worktree existed (what "Run all" does when it
     *  creates both sides) gets the path now. Without that, a declared contract
     *  change reached nobody. */
    const linkPeers = (target: EngineTab) => {
      if (a.kind !== "dispatch") return;
      const mine = resolvePeers();
      target.controller.setPeers(mine);
      const cwd = target.controller.getCwd();
      if (!cwd) return;
      const self: PeerLink = { name: target.name, cwd, branch: a.branch, project: a.project };
      const open = this.openTabs();
      const wt = this.worktreeCtx(open);
      const isTarget = (l: PeerLink) =>
        !!l.project &&
        (l.branch && a.branch
          ? isWorktreeOf(refTab(target), l.project, l.branch, wt)
          : !l.branch && !a.branch && l.project.toLowerCase().trim() === target.name.toLowerCase().trim());
      for (const t of open) {
        if (t.id === target.id) continue;
        const theirs = t.controller.getCwd();
        if (!theirs) continue;
        const namedByMe = mine.some((l) => l.cwd && deps.normCwd(l.cwd) === deps.normCwd(theirs));
        const namesMe = t.controller
          .getPeers()
          .some((l) => (l.cwd ? deps.normCwd(l.cwd) === deps.normCwd(cwd) : isTarget(l)));
        if (!namedByMe && !namesMe) continue;
        t.controller.addPeer(self, isTarget);
        target.controller.addPeer({ name: t.name, cwd: theirs });
      }
    };
    /** Record what was asked for. The agent's own report (stored separately when
     *  its turn ends) says what happened; this says what the intent was — which
     *  is what "why did we do this?" questions are actually asking about. */
    const rememberDispatch = (target: string, cwd: string) => {
      if (a.kind !== "dispatch") return;
      deps.remember({
        kind: "dispatch",
        project: a.project,
        branch: a.branch ?? null,
        cwd,
        text: `Task dispatched to ${target}:\n${a.prompt}`,
      });
    };
    const noteSent = (t: EngineTab) => {
      if (a.kind === "dispatch") deps.sentBriefs.set(sentKey(this.id, briefKey(a)), { at: deps.now(), tabId: t.id });
    };
    // The decision (which tab, create a worktree, or why not) is planAction's;
    // what follows carries it out. Busy is read from each controller now, not
    // from a render's snapshot.
    const tabs = host.tabs();
    // A tab that isn't built yet resolves like the others (4.3b): no agent
    // runs there, so it is idle, with no pause and no report.
    const lazy = host.unbuilt();
    const plan = planAction(a, {
      tabs: [
        ...tabs.map((t) => {
          const snap = t.controller.getSnapshot();
          return { ...refTab(t, !!snap.agentBusy), halt: snap.agentHalt, report: lastAgentReport(snap.blocks, 200) };
        }),
        ...lazy.map((t) => ({ ...lazyRef(t), halt: null, report: null })),
      ],
      overSpend: deps.overSpend(),
      canCreateWorktree: true,
      sentBriefs: { get: (k) => deps.sentBriefs.get(sentKey(this.id, k)) },
      now: deps.now(),
      fmtResume: deps.fmtResume,
      worktree: this.worktreeCtx(tabs),
    });
    if (plan.kind === "fail") {
      fail(plan.reason);
      return;
    }
    /** The planned tab, built: the one listed, else built now (4.3b). Fails
     *  the action when it couldn't start. */
    const live = async (id: string): Promise<EngineTab | null> => {
      const t = tabs.find((x) => x.id === id) ?? (await host.build(id));
      if (!t) fail(`couldn't start "${lazy.find((x) => x.id === id)?.name ?? id}": it was closed or removed meanwhile, or its shell didn't start (then it's in the Closed list). Open it, then retry.`);
      return t;
    };
    if (plan.kind === "createWorktree") {
      // The source only lends its folder: a repo tab not built yet stays so.
      const src = [...tabs, ...lazy].find((t) => t.id === plan.sourceId)!;
      if (a.kind !== "dispatch") return;
      const wt = await host.createWorktree(src.id, plan.branch);
      if (!wt || "error" in wt) {
        fail(`couldn't create worktree "${plan.branch}" in ${src.name}: ${wt ? wt.error : "unknown error"}`);
        return;
      }
      this.created = [...this.created, wt];
      wt.controller.setMode("agent");
      await deps.applyChoice(a, wt.controller);
      linkPeers(wt);
      wt.controller.runAgent(a.prompt, { orchestrated: true });
      noteSent(wt);
      this.watchDispatched(wt.id);
      this.select(wt.id);
      rememberDispatch(wt.name, wt.controller.getCwd());
      this.updateActions((st) => ({ ...st, [key]: "done" }));
      return;
    }
    if (plan.kind === "dispatch") {
      if (a.kind !== "dispatch") return;
      const p = await live(plan.tabId);
      if (!p) return;
      p.controller.setMode("agent");
      if (plan.worktree) {
        await deps.applyChoice(a, p.controller);
        linkPeers(p);
      } else {
        linkPeers(p);
        await deps.applyChoice(a, p.controller);
      }
      // runAgent refuses (returns false) when that agent is already busy — an
      // orchestrated dispatch never preempts. Surface it instead of dropping it
      // silently (that's how QA fixes went missing before).
      if (!p.controller.runAgent(a.prompt, { orchestrated: true })) {
        fail(plan.worktree ? `the agent in worktree "${p.name}" is still busy — stop it, then retry.` : `the agent in "${p.name}" is still busy — stop it, then retry.`);
        return;
      }
      noteSent(p);
      this.watchDispatched(p.id);
      if (plan.worktree) this.select(p.id);
      rememberDispatch(p.name, p.controller.getCwd());
      if (!plan.worktree) this.select(p.id);
      this.updateActions((st) => ({ ...st, [key]: "done" }));
      return;
    }
    if (plan.kind === "review") {
      // Fire the independent built-in review agent on this project's diff.
      const p = await live(plan.tabId);
      if (!p) return;
      void p.controller.requestReview();
      this.select(plan.tabId);
    } else {
      // A tab not built yet has no agent to stop.
      for (const id of plan.tabIds) tabs.find((t) => t.id === id)?.controller.cancelAgent();
      this.select(plan.selectId);
    }
    this.updateActions((st) => ({ ...st, [key]: "done" }));
  }

  // ----------------------------------------------------------- live watch

  setAutonomy(a: Autonomy): void {
    this.setFlags({ autonomy: a, liveWatch: this.snap.liveWatch });
  }

  setLiveWatch(on: boolean): void {
    this.setFlags({ autonomy: this.snap.autonomy, liveWatch: on });
  }

  /** The toggle in this chat: what the panel's flags effect did. The pair is
   *  stored (this chat's key, and the global default), live watch on adopts the
   *  agents already running into this chat's watch, and switching to Auto runs
   *  the newest reply's open cards. */
  private setFlags(f: { autonomy: Autonomy; liveWatch: boolean }): void {
    if (f.autonomy === this.snap.autonomy && f.liveWatch === this.snap.liveWatch) return;
    this.deps.setFlags(this.id, f);
    this.syncFlags(f);
    this.watch.setEnabled(f.liveWatch, f.liveWatch ? this.host.tabs().map(watchTab) : []);
    this.refreshWatch();
    this.queueAfter();
  }

  /** This chat's pair changed. Watch off forgets every agent this chat
   *  followed, as the one toggle did for the one panel. */
  private syncFlags(f: { autonomy: Autonomy; liveWatch: boolean }): void {
    if (this.disposed || (f.autonomy === this.snap.autonomy && f.liveWatch === this.snap.liveWatch)) return;
    this.snap = { ...this.snap, autonomy: f.autonomy, liveWatch: f.liveWatch };
    if (!f.liveWatch) this.watch.setEnabled(false, []);
    this.emit();
    this.refreshWatch();
  }

  /** The open tabs changed: listen to each one's controller (one listener per
   *  tab, dropped when the tab goes or this chat is disposed), then look again. */
  tabsChanged(): void {
    if (this.disposed) return;
    const tabs = this.host.tabs();
    const ids = new Set(tabs.map((t) => t.id));
    for (const [id, off] of this.tabSubs) {
      if (ids.has(id)) continue;
      off();
      this.tabSubs.delete(id);
    }
    for (const t of tabs) {
      if (this.tabSubs.has(t.id)) continue;
      const id = t.id;
      // O(1) per emit: only a tab this chat watches is worth a look.
      this.tabSubs.set(id, t.controller.subscribe(() => this.watch.watched.has(id) && this.queueWatch()));
    }
    this.queueWatch();
  }

  /** "Ask AI" on a block in tab `tabId` (the registry routes it to the chat in front). */
  askAboutBlock(tabId: string, block: CommandBlock): void {
    const p = this.host.tabs().find((t) => t.id === tabId);
    if (!p || this.disposed) return;
    this.select(p.id);
    const q =
      block.status === "error"
        ? `In project "${p.name}" this command failed (exit ${block.exitCode}). What went wrong and how do I fix it?\n\n$ ${block.command}\n${truncate(block.outputText)}`
        : `In project "${p.name}", explain this output:\n\n$ ${block.command}\n${truncate(block.outputText)}`;
    this.resetWatchSteps();
    void this.ask(q);
  }

  /** Stop pressed on tab `tabId`'s agent: drop it from live watch so the busy
   *  to idle edge the cancel produces doesn't fire a continuation that re-drives it. */
  userStopped(tabId: string): void {
    this.watch.userStopped(tabId);
    this.refreshWatch();
  }

  /** A message from you (or a plan) starts the step count again. */
  resetWatchSteps(): void {
    this.watch.resetSteps();
    this.refreshWatch();
  }

  /** Forget the watched agents (part of Stop everything). */
  clearWatch(): void {
    this.watch.clear();
    this.refreshWatch();
  }

  /** This chat's part of Stop everything: its turn, its parked turn and its
   *  watch. The registry stops the agents, once each. */
  stopAll(): void {
    this.stopTurn();
    this.dismissParked();
    // Halt the autonomy loop so a finished agent can't re-ping the orchestrator.
    this.clearWatch();
  }

  /** Select a tab, only from the chat on screen. */
  private select(id: string): void {
    if (this.deps.isFront(this.id)) this.host.select(id);
  }

  /** Start watching a freshly-dispatched agent in live watch (follow to finish). */
  private watchDispatched(id: string): void {
    if (!this.snap.liveWatch) return;
    this.watch.dispatched(id, true);
    this.refreshWatch();
  }

  /** The watched tabs, read live from their controllers. */
  private watchedTabs(): WatchTab[] {
    return this.host.tabs().filter((t) => this.watch.watched.has(t.id)).map(watchTab);
  }

  /** Bring `watchingNow` and `watchStep` up to date; emits only on a change.
   *  `watched`: the watched tabs, when the caller has just read them. */
  private refreshWatch(watched?: WatchTab[]): void {
    if (this.disposed) return;
    const watchingNow = this.snap.liveWatch && this.watch.watched.size ? this.watch.watchingNow(watched ?? this.watchedTabs()) : 0;
    const watchStep = this.watch.steps;
    if (watchingNow === this.snap.watchingNow && watchStep === this.snap.watchStep) return;
    this.snap = { ...this.snap, watchingNow, watchStep };
    this.emit();
  }

  /** Run the watch scan once after the current burst of tab changes. */
  private queueWatch(): void {
    if (this.watchQueued || this.disposed) return;
    this.watchQueued = true;
    queueMicrotask(() => {
      this.watchQueued = false;
      this.scanWatch();
    });
  }

  /** Live watch: when a watched agent goes busy to idle, continue the plan.
   *  Reads the controllers live (see WatchState.scan for why that matters). */
  private scanWatch(): void {
    if (this.disposed) return;
    const watched = this.watchedTabs();
    const name = this.watch.scan(watched, { enabled: this.snap.liveWatch, thinking: this.snap.thinking });
    this.refreshWatch(watched);
    if (name !== null) this.continueAfterAgent(name);
  }

  /** A watched agent finished a turn: ping this chat to continue the plan. */
  private continueAfterAgent(name: string): void {
    // While the orchestrator is parked a ping would hit the same limit and
    // push the parked message out; the resend reads fresh digests anyway.
    if (this.snap.parked) return;
    const begun = this.watch.beginContinuation();
    this.refreshWatch();
    if (!begun.ok) {
      this.update((m) => [...m, { role: "assistant", content: begun.stopMessage }]);
      return;
    }
    // Keep this message SHORT — the agent's actual report lives in the freshly
    // rebuilt system digest below (which never accumulates), so embedding it
    // here would bloat the thread every turn (and overflow the CLI prompt).
    void this.ask(
      `👁 (live watch) The agent in "${name}" finished a turn. Read its latest report in the projects context, TRUST it, and advance the plan: dispatch ONLY the real next step — or, if everything is complete, reply briefly to the user WITHOUT an actions block.`,
    );
  }

  /** A watch continuation that proposes no new step usually just means "nothing
   *  more to dispatch right now". Only treat it as plan-complete when NO watched
   *  agent is still running — otherwise the agents still in flight must stay in
   *  the watch set so their completion re-pings us. (Clearing it unconditionally
   *  here was the bug where remaining parallel agents finished into silence.)
   *  The continuation flag is this chat's own, so only its reply counts. */
  private planCompleteCheck(actions: number): void {
    const watch = this.watch;
    if (!watch.consumedContinuation) return;
    let stillRunning = false;
    if (actions === 0) {
      // A paused agent is still in flight: it resumes on its own, and its
      // report must still ping when it lands.
      const tabs = this.host.tabs();
      stillRunning = [...watch.watched].some((id) => {
        const snap = tabs.find((t) => t.id === id)?.controller.getSnapshot();
        return inFlight(snap) || !!snap?.agentHalt;
      });
    }
    watch.afterReply(actions, stillRunning);
    if (actions === 0 && !stillRunning) {
      this.refreshWatch();
    }
  }

  // ------------------------------------------------------------------- QA

  /** Resolve the open worktree/project a QA item refers to (by branch, then
   *  project name). Worktree tabs are named after the sanitized branch. */
  private resolveByBranch(item: QaItem): RefTab | undefined {
    const tabs = this.host.tabs();
    return pickByBranch(this.resolvable(tabs), item, this.worktreeCtx(tabs));
  }

  /** Resolve which open project a feature's BACKEND should run from: prefer a
   *  worktree on the SAME branch that belongs to the backend repo (matched via its
   *  working dir), else fall back to the backend repo's base project. */
  private resolveBackend(item: QaItem): RefTab | undefined {
    const tabs = this.host.tabs();
    return pickBackend(this.resolvable(tabs), item, this.worktreeCtx(tabs));
  }

  /** Open the floating QA window for these items, wiring server-start (both the
   *  feature's own server and any backend it needs) and the finish handler. */
  startQa(passed: QaItem[], qaId?: string): void {
    const { deps } = this;
    // Every QA runs as a history session. Reopening one uses the items it was
    // saved with (ids included), so the verdicts restored below still line up.
    const sid = qaId ?? deps.qa.add({ items: passed });
    const session = deps.qa.get(sid);
    const items = session?.items ?? passed;
    // Servers this pass started, stopped when it closes. One you already had
    // running is reused and left alone.
    const qaServers = new Set<string>();
    void deps.qa.open(items, {
      onStartServer: async (item, role) => {
        if (role === "backend") {
          if (!item.backend) throw new Error("This item has no backend configured.");
          const tab = this.resolveBackend(item);
          const wantBranch = item.backend.branch || item.branch;
          if (!tab) {
            throw new Error(
              `No open project/worktree for backend "${item.backend.project}"` +
                (wantBranch ? ` (branch "${wantBranch}")` : "") +
                ". Open it in OctoShell, then retry.",
            );
          }
          // A server needs only the folder: a tab not built yet stays so (4.3b).
          const cwd = tab.cwd;
          // A user-pinned dev command wins over the orchestrator's guess.
          const command = deps.projectDev(cwd) || item.backend.command;
          const { id: svc, url, reused, refused } = await deps.services.start({ name: `${tab.name} (backend)`, cwd, command, startedBy: "QA" });
          if (!reused) qaServers.add(svc);
          if (refused) throw new Error(refused);
          // LOUD fallback: a branch was expected but we resolved to a base checkout.
          const warning =
            wantBranch && !isWorktreeCwd(cwd, this.worktreeCtx())
              ? `⚠️ Backend started from the BASE checkout (${tab.name}), not a worktree for "${wantBranch}". If that branch isn't merged into base yet, its new API is MISSING and the QA will test stale code. Open the backend worktree (or set backend.branch), then restart this server.`
              : undefined;
          return { url, warning };
        }
        const tab = this.resolveByBranch(item);
        if (!tab) {
          throw new Error(
            `No open project/worktree for "${item.project}"` +
              (item.branch ? ` (branch "${item.branch}")` : "") +
              ". Open it in OctoShell, then retry.",
          );
        }
        const cwd = tab.cwd;
        const command = deps.projectDev(cwd) || item.startCommand;
        if (!command) {
          throw new Error(
            `No start command for "${item.title}". Set a dev script (right-click the project → Project scripts) or add startCommand to the QA block.`,
          );
        }
        const { id: svc, url, reused, refused } = await deps.services.start({ name: tab.name, cwd, command, startedBy: "QA" });
        if (!reused) qaServers.add(svc);
        if (refused) throw new Error(refused);
        const warning =
          item.branch && !isWorktreeCwd(cwd, this.worktreeCtx())
            ? `⚠️ Started from the BASE checkout (${tab.name}), not a worktree for "${item.branch}". You may be testing stale code — open the feature's worktree, then restart this server.`
            : undefined;
        return { url, warning };
      },
      onClosed: (results) => {
        for (const svc of qaServers) void deps.services.stop(svc);
        deps.qa.setResults(sid, results);
        this.finishQa(results, items);
      },
    }, session?.results ?? undefined);
  }

  /** Reviewer finished: batch the outcomes into fresh dispatches — declines (and
   *  approvals that carry a note) become a fix task on that feature's branch agent;
   *  clean approvals and skips do nothing. Then post a summary to the chat. */
  private finishQa(results: QaResult[], items: QaItem[]): void {
    const byId = new Map(items.map((i) => [i.id, i]));
    const cleaned: string[] = [];
    /** Clean approvals whose worktree stays, by why: the Remove dialog only
     *  opens over the chat in front, and only for this chat's own tab (Task 4.4). */
    const notInFront: string[] = [];
    const notThisChat: string[] = [];
    const failed: string[] = [];
    const autoClean = this.deps.settings().workspace.autoClean;
    // Several QA items usually live on the SAME worktree (one branch, many
    // tickets). Dispatching them one-by-one only landed the FIRST — the agent
    // was then busy and every later orchestrated runAgent was refused. So
    // group all fix prompts per tab and send ONE combined dispatch.
    const perTab = new Map<string, { tab: RefTab; prompts: string[]; titles: string[] }>();
    for (const r of results) {
      const item = byId.get(r.id);
      if (!item) continue;
      const notes = r.notes?.trim();
      let prompt: string | null = null;
      // Screenshots the reviewer dropped in, as paths the agent can open.
      const shots = r.images?.length
        ? ` Screenshots from QA (open these image files to see exactly what the reviewer saw): ${r.images.join(", ")}.`
        : "";
      // What was being checked: the steps when the QA has them. An item written
      // with steps may carry no whatToCheck at all, and the agent needs the checks.
      const steps = stepsOf(item);
      const checked = steps.length ? steps.map((s, n) => `${n + 1}) ${s}`).join(" ") : item.whatToCheck;
      if (r.verdict === "decline") {
        prompt = `The feature "${item.title}" did NOT pass QA.${notes ? ` Problem: ${notes}.` : ""}${shots} Fix it completely. What was being checked: ${checked}`;
      } else if (r.verdict === "approve" && (notes || r.images?.length)) {
        prompt = `The feature "${item.title}" passed QA with one note: ${notes || "see the screenshots"}.${shots} Apply that tweak and nothing else.`;
      }
      if (prompt) {
        const tab = this.resolveByBranch(item);
        if (!tab) {
          failed.push(`${item.title} (no worktree found)`);
          continue;
        }
        const g = perTab.get(tab.id) ?? { tab, prompts: [], titles: [] };
        g.prompts.push(prompt);
        g.titles.push(item.title);
        perTab.set(tab.id, g);
        continue;
      }
      // CLEAN approve (no fix follow-up) → optionally remove its worktree. Since
      // 2.3 that is Remove, which asks first (H13).
      if (r.verdict === "approve" && autoClean === "onApprove") {
        const tab = this.resolveByBranch(item);
        if (tab && item.branch) {
          const asked = this.host.requestRemove(tab.id);
          (asked === "asked" ? cleaned : asked === "notInFront" ? notInFront : notThisChat).push(item.title);
        }
      }
    }
    const dispatched: string[] = [];
    const send = (tab: EngineTab, prompt: string, titles: string[]) => {
      tab.controller.setMode("agent");
      if (tab.controller.runAgent(prompt, { orchestrated: true })) {
        this.watchDispatched(tab.id);
        dispatched.push(...titles);
      } else {
        failed.push(...titles.map((t) => `${t} (the agent in "${tab.name}" was busy)`));
      }
    };
    /** Fixes for tabs not built yet: each is built first, then sent (4.3b). */
    const later: Promise<void>[] = [];
    for (const { tab, prompts, titles } of perTab.values()) {
      const prompt =
        prompts.length === 1
          ? prompts[0]
          : `QA produced ${prompts.length} fixes — do ALL of them:\n\n` +
            prompts.map((p, i) => `${i + 1}. ${p}`).join("\n\n");
      if (tab.ref) send(tab.ref, prompt, titles);
      else {
        later.push(
          this.host.build(tab.id).then((built) => {
            if (built) send(built, prompt, titles);
            else failed.push(...titles.map((t) => `${t} (couldn't start "${tab.name}")`));
          }),
        );
      }
    }
    if (later.length) void Promise.all(later).then(() => this.postQaSummary(results, byId, { dispatched, failed, cleaned, notInFront, notThisChat }));
    else this.postQaSummary(results, byId, { dispatched, failed, cleaned, notInFront, notThisChat });
  }

  /** The QA summary, once its fixes went out. */
  private postQaSummary(
    results: QaResult[],
    byId: Map<string, QaItem>,
    o: { dispatched: string[]; failed: string[]; cleaned: string[]; notInFront: string[]; notThisChat: string[] },
  ): void {
    if (this.disposed) return;
    const { dispatched, failed, cleaned, notInFront, notThisChat } = o;
    // The summary doubles as the orchestrator's ONLY record of the QA: it
    // reads the chat history, so verdicts AND the reviewer's notes must be in
    // it (they used to vanish — the orchestrator never saw the notes).
    const lines = results
      .map((r) => {
        const item = byId.get(r.id);
        if (!item) return null;
        const v = r.verdict === "approve" ? "✓ approve" : r.verdict === "decline" ? "✗ decline" : "— no verdict";
        const notes = r.notes?.trim();
        return `- **${item.title}** — ${v}${notes ? ` · note: ${notes}` : ""}`;
      })
      .filter(Boolean)
      .join("\n");
    const summary =
      `🔍 _(automated system note — not an orchestrator reply)_ QA finished:\n${lines || "- (no results)"}` +
      (dispatched.length ? `\n\n🚀 Dispatched fixes: ${dispatched.join(", ")}.` : "") +
      (failed.length ? `\n\n⚠️ NOT dispatched: ${failed.join(", ")}.` : "") +
      (cleaned.length ? `\n\n🧹 Cleaned up worktrees: ${cleaned.join(", ")}.` : "") +
      (notInFront.length ? `\n\n🧹 Not cleaned up (this chat wasn't in front): ${notInFront.join(", ")}. Remove them from the sidebar.` : "") +
      (notThisChat.length ? `\n\n🧹 Not cleaned up (another chat has the worktree open): ${notThisChat.join(", ")}. Remove it from that chat.` : "");
    this.update((m) => [...m, { role: "assistant", content: summary }]);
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
      if (parked.profileId !== resolveRun(this.row.run, this.deps.settings().orchestrator).profileId) {
        void this.ask(parked.text, { resend: true });
        return;
      }
      if (parked.until) {
        const ms = Math.max(0, parked.until * 1000 - this.deps.now()) + 60_000;
        this.resendTimer = this.deps.timers.set(() => {
          this.resendTimer = null;
          // The wait is over, so the accounts it ran out on are candidates again.
          this.triedAccounts.clear();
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
  private patch(p: Partial<Pick<SessionSnapshot, "thinking" | "thinkingSince" | "nextTurn" | "parked" | "lastTurnFailed" | "stops" | "run">>): void {
    this.snap = { ...this.snap, ...p };
    this.emit();
    this.schedule();
    // A busy to idle edge held while this chat thought fires now.
    if (p.thinking === false && this.watch.watched.size) this.queueWatch();
  }

  private set(p: Partial<Pick<SessionSnapshot, "messages" | "actionState">>): void {
    const messages = p.messages ?? this.snap.messages;
    const title = chatTitle(messages);
    const now = this.deps.now();
    this.row = { ...this.row, title, updatedAt: now };
    // `touch` is set({}): it stamps the row, not the activity.
    if (p.messages || p.actionState) this.activity = now;
    this.snap = { ...this.snap, ...p, title };
    this.queueSave();
    this.emit();
    this.queueAfter();
  }

  /** Run `afterChange` once after the current burst of changes. */
  private queueAfter(): void {
    if (this.afterQueued || this.disposed) return;
    this.afterQueued = true;
    queueMicrotask(() => {
      this.afterQueued = false;
      this.afterChange();
    });
  }

  /** What follows a change to the chat, in the order the panel's effects ran:
   *  QA blocks go into QA history, new cards run on their own in Auto, and a
   *  reply goes to live watch's plan-complete check. */
  private afterChange(): void {
    if (this.disposed) return;
    const { messages, actionState } = this.snap;
    // Every QA block the orchestrator writes goes into QA history as it arrives,
    // so it stays reachable from the header after the chat scrolls on or is
    // replaced. Keyed by the message text: running again, or this chat coming
    // back, finds the session it already made.
    for (const m of messages) {
      const qa = this.qaOf(m);
      if (qa) this.deps.qa.add(qa);
    }
    // Auto-run proposed actions (when enabled). Each action fires at most once.
    let auto: boolean | null = null;
    const runFrom = (i: number) => {
      const m = messages[i];
      if (!m || m.role !== "assistant") return;
      auto ??= this.snap.autonomy !== "confirm";
      if (!auto) return;
      parseActions(m.content).actions.forEach((a, j) => {
        const key = `${i}:${j}`;
        if (!actionState[key] && !this.autoRan.has(key)) {
          this.autoRan.add(key);
          void this.runAction(key, a);
        }
      });
    };
    // A reply that landed mid-turn above a still-queued message isn't last.
    if (this.freshReplies.size) {
      messages.forEach((x, i) => {
        if (x.id && this.freshReplies.delete(x.id)) runFrom(i);
      });
    }
    const i = messages.length - 1;
    const last = messages[i];
    if (!last || last.role !== "assistant") return;
    runFrom(i);
    this.planCompleteCheck(parseActions(last.content).actions.length);
  }

  /** A message's QA block, or null. Parsed once per message. */
  private qaOf(m: ChatMessage): { items: QaItem[]; key: string } | null {
    if (m.role !== "assistant") return null;
    let qa = this.qaParsed.get(m);
    if (qa === undefined) {
      const { items } = parseQa(parseActions(m.content).clean);
      qa = items.length ? { items, key: this.deps.qa.key(m.content) } : null;
      this.qaParsed.set(m, qa);
    }
    return qa;
  }

  /** Count every action already in the chat as run (S2). */
  private seedAutoRan(): void {
    this.snap.messages.forEach((m, i) => {
      if (m.role !== "assistant") return;
      parseActions(m.content).actions.forEach((_, j) => this.autoRan.add(`${i}:${j}`));
    });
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
