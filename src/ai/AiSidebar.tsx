import { useCallback, useEffect, useId, useReducer, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { AiClient, type ChatMessage, type ChatOpts, type ChatReply } from "./AiClient";
import { OrchestratorRow } from "./OrchestratorRow";
import { accountKey, noteLimits, parseLimits, parseUsageReport } from "../agents/planLimits";
import { CODEX, codexNote, limitNote, type TaskChoice } from "../agents/taskChoice";
import type { Block, CommandBlock, ShellController, ShellSnapshot } from "../shell/ShellController";
import { KEY, loadJSON, removeKey, saveJSON } from "../util/persist";
import { useUnsent } from "../util/unsent";
import { deleteChatDb, loadChatsDb, saveChatDb } from "../util/db";
import { Markdown } from "../blocks/Markdown";
import { CommandBlockView } from "../blocks/CommandBlock";
import { OptionList } from "../blocks/OptionList";
import { WorkingNode } from "../blocks/WorkingNode";
import { Neon } from "../ui/Neon";
import strategyIcon from "../assets/strategy.png";
import { parseActions, type OrchestratorAction } from "./actions";
import { afterCommand, carryOver, compacted, fullContext, goesOn, isLost, loginAdvice, started, updateContext, type Context, type Conversation } from "./conversation";
import { fitReports } from "./reports";
import type { PeerLink } from "../shell/ShellController";
import { normCwd } from "../agents/contracts";
import { parseQa, pointsIn, stepsOf } from "../qa/parseQa";
import { qaChecks, type Place } from "../qa/qaChecks";
import { qaHistory, qaKey } from "../qa/qaHistory";
import { QaHistoryButton } from "../qa/QaHistoryButton";
import { openQaWindow } from "../qa/qaHost";
import { ticked, type QaChecks, type QaItem, type QaResult } from "../qa/qaTypes";
import { FIX, findPrs, noteWantsFix, report, wantsFix } from "../qa/together";
import { openPrs, qaOf, runTogether } from "../qa/runTogether";
import { aggregateReviews, type ReviewSnapshot } from "../review/ReviewAgentController";
import { checkLines } from "../review/newWork";
import { serviceStore } from "../services/serviceStore";
import { projectConfigStore } from "../projects/projectConfig";
import { fmtTime } from "../blocks/AgentBlock";
import { CLAUDE_MODELS, CODEX_MODELS, EFFORT_LEVELS, PROVIDER_DEFS, supportsProfile, type ModelOption } from "../agents/providers";
import { isCommand, isCompact, isReport, isUpkeep, matchCommands, offered, parseContextUsage, pickModel } from "../agents/slash";
import { modStore } from "../mods/modStore";
import { registerOrchestrator, registerOrchestratorControl, registerQaOpener, registerQaRequester } from "../strategy/orchestratorBridge";
import { profilesFor, settingsStore, useSettings } from "../settings/settingsStore";
import { dragHasFiles, filesFromDrop, filesFromPaste, saveDroppedFile } from "../util/drop";
import { memoryStore, type Recalled } from "../memory/memoryStore";
import { platform, shellLabel } from "../platform/platform";
import { setTaskbarDot } from "../util/taskbarDot";
import { notify } from "../util/notify";
import {
  statusOf,
  STATUS_COLOR,
  STATUS_SHORT,
  STATUS_ORDER,
  type AgentStatus,
  atWork,
} from "../shell/agentStatus";
import { useAdapt } from "../util/usePalette";
import { AttachIcon, AutoIcon, CheckIcon, CloseIcon, ConfirmIcon, DownIcon, FixIcon, HaltIcon, ListIcon, MergeIcon, PlusIcon, QaIcon, ReviewIcon, RightIcon, SendIcon, StartIcon, StopIcon, SystemIcon, WarningIcon, WatchIcon } from "../ui/icons";

/** Per-action lifecycle once the model proposed it (keyed `msgIndex:actionIndex`). */
/** `running` is the in-flight state. Worktree dispatch awaits `git worktree add`
 *  plus a dependency copy — seconds, and far longer on a loaded machine. Without a
 *  state to occupy that window the card kept offering Confirm and "Run all" kept
 *  counting the action as pending, so every impatient re-click started ANOTHER
 *  dispatch. It is deliberately NOT persisted (see the session-sync effect): a
 *  reload must never resurrect a card stuck mid-flight. */
/** "waiting": see `Waiting`. */
type ActionState = "running" | "waiting" | "done" | "dismissed" | "error";

/** A confirmed task that can't start yet, and goes by itself when it can. */
interface Waiting {
  action: OrchestratorAction;
  since: number;
  hold: Hold;
}
interface Hold {
  /** Shown on the card, and told to the orchestrator. */
  why: string;
  /** Its agent is at work, and two turns can't run in one conversation. */
  busy?: boolean;
  /** It goes only when you say so. */
  stuck?: boolean;
}

/** A Claude Code profile = a named `CLAUDE_CONFIG_DIR` (its own logged-in account). */
/** One saved assistant conversation. The active session's content is the live
 *  `messages`/`actionState`; the rest sit in storage until switched to. */
interface ChatSession {
  id: string;
  title: string;
  updatedAt: number;
  messages: ChatMessage[];
  actionState: Record<string, ActionState>;
}

/** The OS, as the orchestrator's system prompt names it. */
function osName(): string {
  return { windows: "Windows", macos: "macOS", linux: "Linux" }[platform().os];
}

/** First real user line → a short title (skips internal live-watch breadcrumbs). */
function chatTitle(messages: ChatMessage[]): string {
  const first = messages.find((m) => m.role === "user" && !m.aside && !m.content.startsWith("👁"));
  return first ? first.content.replace(/\s+/g, " ").slice(0, 40) : "New chat";
}

/** Load chat sessions, migrating the legacy single-chat storage on first run. */
function loadSessions(): ChatSession[] {
  const saved = loadJSON<ChatSession[]>(KEY.assistantSessions, []);
  if (saved.length) return saved;
  const messages = loadJSON<ChatMessage[]>(KEY.assistant, []);
  const actionState = loadJSON<Record<string, ActionState>>(KEY.actions, {});
  return [{ id: crypto.randomUUID(), title: chatTitle(messages), updatedAt: Date.now(), messages, actionState }];
}

const client = new AiClient();

/** What live watch follows for one chat. */
interface Run {
  /** The projects it sent work to. */
  watched: Set<string>;
  /** Pull requests tested together conflicted or failed, and it has not gone on yet. */
  tested?: boolean;
  /** Which of them were busy when last looked at. A chat that is not open does not
   *  look, so what ended meanwhile is taken up when it opens again. */
  busy: Map<string, boolean>;
  /** Automatic steps since the last message of the user's own. */
  steps: number;
  /** An automatic step was asked for and its answer has not been read yet. */
  asked: boolean;
}

/** Max consecutive auto-continuations in live watch before pausing — a backstop
 *  against an agent/assistant ping-pong that never settles. Reset by any manual
 *  message. */
const MAX_AUTO_STEPS = 15;

/** Per-project digest cap (chars) so one busy project can't eat the whole budget. */
const PROJECT_DIGEST_CAP = 12000;
/** Budget for recalled memories. Taken OUT of CONTEXT_CAP, never added on
 *  top of it, so enabling memory can never grow the total context. */
const MEMORY_CHAR_CAP = 12000;
/** Per-memory slice, so six memories fit the budget with room for their stamps. */
const MEMORY_ITEM_CAP = 1500;

export interface ProjectRef {
  id: string;
  name: string;
  controller: ShellController;
}

interface Props {
  /** The projects of the open chat. The orchestrator knows of no others. */
  tabs: ProjectRef[];
  /** Every open project, in whichever chat. */
  all: ProjectRef[];
  /** The chat that was open last time. */
  lastChat: string | null;
  /** The projects of a chat that was given its own. */
  projectsIn: (chat: string) => string[];
  onOpenChat: (chat: string) => void;
  /** A new chat is on screen, with the projects of the one before it. */
  onNewChat: (chat: string) => void;
  /** Ask which projects a new chat gets, and then start it. */
  onPickNew: () => void;
  onDeleteChat: (chat: string) => void;
  activeId: string;
  onSelect: (id: string) => void;
  /** Branch a fresh worktree off `sourceProjectId` and return it as its own
   *  session (its own controller/agent), or `{error}` with the git failure reason.
   *  Lets the orchestrator dispatch isolated work into a real, visible per-worktree
   *  agent. */
  onCreateWorktree?: (
    sourceProjectId: string,
    branch: string,
    chat: string,
  ) => Promise<ProjectRef | { error: string } | null>;
  /** Close + git-remove a project/worktree by id (used by QA auto-clean). */
  onCloseProject?: (id: string) => void;
  /** Open the Strategy Mode planning workspace (overlay owned by App). */
  onOpenStrategy?: () => void;
  /** Width in px (user-resizable). */
  width: number;
}

function truncate(s: string, n = 400): string {
  return s.length > n ? s.slice(0, n) + "\n…(truncated)…" : s;
}

/** Canonical form for matching a branch against a worktree tab name: lowercased,
 *  trimmed, and slashes folded to dashes — the same transform App.createWorktree
 *  applies to name a worktree tab. Without this, "fix/x" never matches "fix-x". */
function norm(s: string): string {
  return s.toLowerCase().trim().replace(/\//g, "-");
}

/** Is this cwd an OctoShell worktree checkout (vs. the repo's base/dev checkout)?
 *  Used to warn LOUDLY when QA resolves to a base checkout instead of the feature
 *  worktree — the silent version of that fallback made QA test stale code. */
function isWorktreeCwd(cwd: string): boolean {
  return /\.octoshell[\\/]worktrees[\\/]/i.test(cwd);
}

/** Is this tab the worktree of `project` on `branch`? Worktree tabs are named
 *  after the sanitized branch, and never the base checkout. */
function isWorktreeOf(p: ProjectRef, project: string, branch: string): boolean {
  const proj = project.toLowerCase().trim();
  const b = norm(branch);
  if (!proj || !b) return false;
  const cwd = p.controller.getCwd().toLowerCase();
  const n = norm(p.name);
  return (n === b || n.includes(b)) && isWorktreeCwd(cwd) && cwd.includes(proj);
}

/** Which agent a task is for. */
const placeOf = (a: OrchestratorAction) => `${a.project.toLowerCase().trim()}/${a.branch ? norm(a.branch) : ""}`;

/** An agent at work, its tests running or its review being written. */
const working = (p: ProjectRef): boolean => atWork(p.controller.getSnapshot()) || p.controller.review.getSnapshot().busy;

const OFFER_QA = "All automated code reviews finished with NO blocking issues. If the dispatched work is complete, tell the user briefly and offer QA — emit an ```octo-qa block for the finished features.";

/** A compact, model-readable digest of a project's recent activity. */
function summarizeBlocks(blocks: Block[], reportId?: string, max = 8): string {
  const recent = blocks.slice(-max).map((b) => {
    if (b.kind === "command") {
      return `$ ${b.command}  [${b.status}${b.exitCode ? ` ${b.exitCode}` : ""}]\n${truncate(b.outputText, 300)}`;
    }
    if (b.kind === "agentText") {
      const who = b.role === "user" ? "🧑 user" : `🤖 ${b.provider ?? "agent"}`;
      if (b.id === reportId) return `${who}: (its last report, below)`;
      return `${who}: ${truncate(b.text, 500)}`;
    }
    if (b.kind === "agentApproval") {
      return `🛡 approval (${b.status}) ${b.toolName}: ${truncate(b.toolInput, 160)}`;
    }
    return `🔧 ${b.toolName}: ${truncate(b.toolInput, 160)}${b.result ? `\n→ ${truncate(b.result, 300)}` : ""}`;
  });
  return recent.join("\n");
}

/** The agent's last written reply in a project — its own report of what it just
 *  did (PR URLs, commit hashes, "done" claims) — plus WHEN it was produced. The
 *  timestamp lets the caller tell a fresh result from one left over from a
 *  PREVIOUS task (the report is "the last assistant message", which stays the old
 *  one until a freshly-dispatched turn writes its own). */
function lastAgentReport(blocks: Block[]): { id: string; text: string; at: number } | null {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i];
    if (b.kind === "agentText" && b.role === "assistant" && !b.command) return { id: b.id, text: b.text, at: b.startedAt };
  }
  return null;
}

/** When the agent was last handed a prompt (user/orchestrator dispatch). If this
 *  is newer than {@link lastAgentReport}, the report predates the in-flight task
 *  and must NOT be read as that task's result. */
function lastDispatchAt(blocks: Block[]): number {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i];
    if (b.kind === "agentText" && b.role === "user" && !isUpkeep(b.text)) return b.startedAt;
  }
  return 0;
}

/** Compact relative age ("12s ago" / "3m ago" / "1h ago") for context labels. */
function fmtAge(ts: number): string {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  return `${Math.round(m / 60)}h ago`;
}

/** Stands for a report's age until the digest is sent. */
const AGE = "<age>";

/** Subscribe to every project's store and re-render on any change. */
function useAllSnapshots(projects: ProjectRef[]): Map<string, ShellSnapshot> {
  const [, force] = useReducer((x) => x + 1, 0);
  const ids = projects.map((p) => p.id).join(",");
  useEffect(() => {
    const unsubs = projects.map((p) => p.controller.subscribe(force));
    return () => unsubs.forEach((u) => u());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ids]);
  const map = new Map<string, ShellSnapshot>();
  for (const p of projects) map.set(p.id, p.controller.getSnapshot());
  return map;
}

/** Subscribe to every project's REVIEW-agent store and re-render on any change —
 *  so the QA-handoff watcher sees verdicts land in real time. */
function useAllReviews(projects: ProjectRef[]): Map<string, ReviewSnapshot> {
  const [, force] = useReducer((x) => x + 1, 0);
  const ids = projects.map((p) => p.id).join(",");
  useEffect(() => {
    const unsubs = projects.map((p) => p.controller.review.subscribe(force));
    return () => unsubs.forEach((u) => u());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ids]);
  const map = new Map<string, ReviewSnapshot>();
  for (const p of projects) map.set(p.id, p.controller.review.getSnapshot());
  return map;
}

/**
 * Workspace-wide AI assistant. It has live context of EVERY open project — the
 * terminal blocks and the agent's messages/tool-calls — so the user can ask
 * about and coordinate work across all of them from one place. The "Agents"
 * overview lets the user jump to a project or cancel a running agent.
 */
export function AiSidebar({ tabs, all, lastChat, projectsIn, onOpenChat, onNewChat, onPickNew, onDeleteChat, activeId, onSelect, onCreateWorktree, onCloseProject, onOpenStrategy, width }: Props) {
  // The status colours are drawn through inline styles, so they are adapted
  // here rather than by the light-mode rules in styles.css.
  const adapt = useAdapt();
  const snaps = useAllSnapshots(all);
  useAllReviews(all); // draws again as they go on
  // Chat sessions: the active session's content IS the live messages/actionState,
  // so "New chat" clears the view without losing history.
  const [sessions, setSessions] = useState<ChatSession[]>(loadSessions);
  // Chats are stored in SQLite (see loadChatsDb). Until that read comes back we
  // show whatever localStorage still has, and we do NOT write: an empty first
  // render must never overwrite a richer stored chat.
  const hydrated = useRef(false);
  const [chatId, setChatId] = useState<string>(() => sessions[0].id);
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const chatIdRef = useRef(chatId);
  chatIdRef.current = chatId;
  const [sessionMenu, setSessionMenu] = useState(false);
  const [chatSearch, setChatSearch] = useState("");
  const [messages, setMessages] = useState<ChatMessage[]>(() => sessions[0].messages);
  const [input, setInput] = useUnsent(KEY.assistantUnsent);
  // The turn each chat waits for, by its request id. Chats do not wait for each other.
  const asksRef = useRef(new Map<string, string>());
  const [asking, setAsking] = useState<string[]>([]);
  const thinking = asking.includes(chatId);
  // Files dropped onto the composer. Every orchestrator transport is text-only
  // (the claude/gemini CLIs and the ACP one-shot all take a single prompt
  // string), so an attachment rides along as its scratch-file PATH — which those
  // CLIs can actually open — rather than as inline image data.
  const [drops, setDrops] = useState<string[]>([]);
  const [dropping, setDropping] = useState(false);
  const [dropErr, setDropErr] = useState<string | null>(null);
  const onDropFiles = async (e: React.DragEvent) => {
    if (!dragHasFiles(e.dataTransfer)) return;
    e.preventDefault();
    setDropping(false);
    await attachFiles(filesFromDrop(e.dataTransfer));
  };
  const onPasteFiles = (e: React.ClipboardEvent) => {
    const files = filesFromPaste(e.clipboardData);
    if (!files.length) return;
    e.preventDefault();
    void attachFiles(files);
  };
  const attachFiles = async (files: File[]) => {
    if (!files.length) return;
    setDropErr(null);
    try {
      const paths = await Promise.all(files.map(saveDroppedFile));
      setDrops((d) => [...d, ...paths.filter((p) => p && !d.includes(p))]);
      inputRef.current?.focus();
    } catch (err) {
      setDropErr(`Couldn't attach the file: ${err}`);
    }
  };
  /** Append the dropped paths to the outgoing text (quoted if they have spaces). */
  const withDrops = (text: string): string => {
    if (!drops.length) return text;
    const atts = drops.map((p) => (/\s/.test(p) ? `"${p}"` : p)).join(" ");
    return text ? `${text}\n\n${atts}` : atts;
  };
  // A plan handed over from Strategy Mode, queued to be asked once (see effects
  // below). Kept in state so the newChat-clear lands before ask() runs.
  const [pendingPlan, setPendingPlan] = useState<string | null>(null);
  // Which proposed actions the user already confirmed/dismissed — persisted so a
  // restart never re-shows a handled action as pending (and risks re-dispatch).
  const [actionState, setActionState] = useState<Record<string, ActionState>>(() => sessions[0].actionState);
  // Why an action failed, keyed like actionState. Session-local (not persisted):
  // a reason is only meaningful next to the run that produced it.
  const [actionErr, setActionErr] = useState<Record<string, string>>({});
  // Autonomy toggles (persisted). `autoRun`: proposed actions run without a click.
  // `liveWatch`: after a dispatch, keep driving the plan — each time a watched
  // agent finishes a turn, the assistant is auto-pinged to take the next step.
  const flags0 = loadJSON<{ autoRun?: boolean; liveWatch?: boolean }>(KEY.orchestrator, {});
  const [autoRun, setAutoRun] = useState(!!flags0.autoRun);
  const [liveWatch, setLiveWatch] = useState(!!flags0.liveWatch);
  // Orchestrator model + Claude Code profile come from the shared settings store
  // (so the Settings page and this picker stay in sync).
  const settings = useSettings();
  const profiles = settings.profiles;
  const aiProvider = settings.orchestrator.provider;
  const aiModel = settings.orchestrator.model;
  const profileId = settings.orchestrator.profileId;
  // Height of the Agents status panel — drag the divider below it to resize, so a
  // long agent list and the chat can share the column however the user wants.
  const [agentsPanelH, setAgentsPanelH] = useState<number>(() => loadJSON(KEY.agentsPanelH, 180));
  // The agents pane doubles as a machine monitor: same box, two views. Agents
  // are heavy neighbours, and the question "why is everything crawling?" is
  // answered a few pixels from the list of what is running.
  const [pane, setPane] = useState<"agents" | "system">("agents");
  // Status filter for the Agents panel ("all" = no filter).
  const [agentFilter, setAgentFilter] = useState<AgentStatus | "all">("all");
  useEffect(() => { saveJSON(KEY.agentsPanelH, agentsPanelH); }, [agentsPanelH]);
  // The orchestrator's account (CLAUDE_CONFIG_DIR) for the claude transport — its
  // provider/model/profile are configured in Settings, not from a header picker.
  const activeProfile = profilesFor(profiles, aiProvider).find((p) => p.id === profileId) ?? null;

  const logRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  /** The picked line of the command list, or null while it is closed. */
  const [pick, setPick] = useState<number | null>(null);
  const listId = useId();
  const runsRef = useRef(new Map<string, Run>());
  const runOf = (chat: string): Run => {
    let run = runsRef.current.get(chat);
    if (!run) runsRef.current.set(chat, (run = { watched: new Set(), busy: new Map(), steps: 0, asked: false }));
    return run;
  };
  const run = runOf(chatId);
  // Answers that arrived since the app started, as `chat:index`, until Auto has run
  // their actions. An older chat that is only opened again starts nothing.
  const freshRef = useRef<Set<string>>(new Set());
  // Action keys currently executing. This ref, not the `running` state, is the
  // real double-fire guard: setState only lands on the next render, so two clicks
  // inside one tick (a double-click, or "Run all" pressed twice) both read the
  // stale map and both pass. A ref is written and read synchronously, so the
  // second caller sees the first immediately.
  const inFlightRef = useRef<Set<string>>(new Set());
  /** By chat and card, in the order they came. */
  const waitingRef = useRef(new Map<string, Waiting>());
  /** Worktrees being made for a task: their agent does not work yet, but will. */
  const makingRef = useRef(new Set<string>());
  /** What you chose on a card instead of what the orchestrator proposed. */
  const [choices, setChoices] = useState<Record<string, TaskChoice>>({});
  // Latest liveWatch, read inside the stable runAction callback.
  const liveWatchRef = useRef(liveWatch);
  liveWatchRef.current = liveWatch;
  // The turns the user stopped, so what still arrives from them is dropped.
  const cancelledReqRef = useRef<Set<string>>(new Set());
  // Latest "over the spend limit" flag, read inside the stable runAction to block
  // new dispatches once the brake has tripped.
  const overSpendRef = useRef(false);
  // One-shot guard so the spend brake fires stopAll once (re-arms when back under).
  const spendTrippedRef = useRef(false);

  useEffect(() => {
    saveJSON(KEY.orchestrator, { autoRun, liveWatch });
    if (!liveWatch) {
      runsRef.current.clear();
      return;
    }
    // Turning watch on mid-flight: adopt any agent that's already running, so a
    // task dispatched before flipping the toggle still gets followed.
    for (const p of tabs) {
      if (!working(p)) continue;
      run.watched.add(p.id);
      run.busy.set(p.id, true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoRun, liveWatch]);

  // Keep the newest orchestrator message in view. Markdown/code highlighting can
  // grow the content a frame or two AFTER this runs, so scroll now and again on
  // the next frame + a short delay, otherwise we land short of the real bottom.
  useEffect(() => {
    const el = logRef.current;
    if (!el) return;
    const toBottom = () => el.scrollTo({ top: el.scrollHeight });
    toBottom();
    const raf = requestAnimationFrame(toBottom);
    const t = setTimeout(toBottom, 140);
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(t);
    };
  }, [messages, thinking]);

  // Auto-grow the input like the main InputBar (chat-style, capped then scrolls).
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 330)}px`;
  }, [input]);

  // Load the chats from SQLite once, and move any localStorage copy into it.
  // Merging per id and keeping the longer conversation means a half-written
  // localStorage copy can never truncate what the database already holds.
  useEffect(() => {
    let live = true;
    void (async () => {
      const rows = await loadChatsDb();
      if (!live) return;
      if (rows === null) {
        hydrated.current = true; // database unavailable — carry on with what we have
        onOpenChat(chatIdRef.current);
        return;
      }
      const stored: ChatSession[] = [];
      for (const r of rows) {
        try {
          const s = JSON.parse(r.data) as ChatSession;
          if (s && typeof s.id === "string") stored.push(s);
        } catch {
          /* a corrupt row is skipped, not fatal */
        }
      }
      if (stored.length) {
        const byId = new Map(stored.map((s) => [s.id, s]));
        for (const local of sessionsRef.current) {
          const db = byId.get(local.id);
          // Skip the placeholder `loadSessions` mounts us with: it has no messages
          // and no row, and adopting it is what used to open a blank chat on every
          // launch. Its `updatedAt` is now, so it sorted first, became the active
          // chat, and got written back -- one dead "New chat" row per start.
          if (!db && !local.messages.length) continue;
          if (!db || local.messages.length > db.messages.length) byId.set(local.id, local);
        }
        const merged = [...byId.values()].sort((a, b) => b.updatedAt - a.updatedAt);
        // Clear out the empty chats earlier versions left behind. An empty chat
        // holds nothing to lose, and leaving them means the chat list is mostly
        // "New chat". Keep one if that is all there is, so the list is never bare.
        // One that was given projects is in use, with its agents only.
        const used = merged.filter((s) => s.messages.length || projectsIn(s.id).length);
        const kept = used.length ? used : merged;
        for (const dead of merged.filter((s) => !kept.includes(s))) void deleteChatDb(dead.id);
        setSessions(kept);
        // Write every chat back, then drop the localStorage copy. Without this the
        // old copy stays behind for good once the database has rows -- and since it
        // is what filled localStorage to its cap, leaving it there means every
        // OTHER setItem in the app keeps failing silently.
        void (async () => {
          const ok = await Promise.all(kept.map((s) => saveChatDb(s)));
          if (ok.every(Boolean)) {
            removeKey(KEY.assistantSessions);
            removeKey(KEY.assistant); // the pre-sessions single chat, if any
          }
        })();
        // The chat that was open, or else the one used last: a restart lands back
        // where the work was left rather than on an empty composer.
        const active = kept.find((s) => s.id === chatIdRef.current) ?? kept.find((s) => s.id === lastChat) ?? kept[0];
        if (active) {
          chatIdRef.current = active.id;
          setChatId(active.id);
          // Only adopt the stored messages when this chat is still untouched, so a
          // message typed during the read is never thrown away.
          if (messagesRef.current.length < active.messages.length) {
            setMessages(active.messages);
            setActionState(active.actionState ?? {});
          }
        }
      } else {
        // First run on the database: carry the localStorage chats over, and only
        // drop the old copy once every row is confirmed written.
        const ok = await Promise.all(sessionsRef.current.map((s) => saveChatDb(s)));
        if (ok.every(Boolean)) removeKey(KEY.assistantSessions);
      }
      hydrated.current = true;
      onOpenChat(chatIdRef.current);
    })();
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Sync the live messages/actionState into the active session and store that one
  // chat. Only the active row is written, so a long conversation costs one small
  // upsert per message instead of rewriting every chat.
  useEffect(() => {
    if (!hydrated.current) return;
    // Drop in-flight marks on the way to storage: a dispatch cannot survive a
    // reload, so a persisted "running" would be a card frozen forever.
    const settled = Object.fromEntries(Object.entries(actionState).filter(([, v]) => v !== "running" && v !== "waiting"));
    setSessions((prev) => {
      const next = prev.map((s) =>
        s.id === chatId
          ? { ...s, messages, actionState: settled, updatedAt: Date.now(), title: chatTitle(messages) }
          : s,
      );
      const active = next.find((s) => s.id === chatId);
      if (active) void saveChatDb(active);
      return next;
    });
  }, [messages, actionState, chatId]);

  // Keep the memory store in step with settings. It owns the resident index, so
  // switching the toggle off frees the RAM rather than merely stopping writes.
  useEffect(() => {
    memoryStore.configure({
      enabled: settings.memory.enabled,
      retentionMonths: settings.memory.retentionMonths,
    });
  }, [settings.memory.enabled, settings.memory.retentionMonths]);

  /** Put a chat on screen. The one that was there is already in storage. */
  const show = (s: ChatSession) => {
    chatIdRef.current = s.id; // at once: an answer can land before the next render
    setChatId(s.id);
    setMessages(s.messages);
    // What still runs is not stored as running (see the sync effect).
    const running = [...inFlightRef.current].filter((k) => k.startsWith(`${s.id}/`)).map((k) => [k.slice(s.id.length + 1), "running" as const]);
    const waiting = [...waitingRef.current].filter(([k]) => k.startsWith(`${s.id}/`)).map(([k, w]) => [k.slice(s.id.length + 1), w] as const);
    setActionState({ ...s.actionState, ...Object.fromEntries(running), ...Object.fromEntries(waiting.map(([k]) => [k, "waiting" as const])) });
    setActionErr(Object.fromEntries(waiting.map(([k, w]) => [k, w.hold.why])));
    setChoices({});
    setSessionMenu(false);
  };

  /** Start a fresh conversation (the current one stays saved in the list). */
  const newChat = () => {
    const s: ChatSession = { id: crypto.randomUUID(), title: "New chat", updatedAt: Date.now(), messages: [], actionState: {} };
    void saveChatDb(s);
    setSessions((prev) => [s, ...prev]);
    show(s);
    onNewChat(s.id);
  };

  /** Switch to an existing session (the current one is already synced to storage). */
  const switchChat = (id: string) => {
    setSessionMenu(false);
    const target = sessions.find((s) => s.id === id);
    if (!target || id === chatId) return;
    show(target);
    onOpenChat(id);
  };

  /** Delete a session; if it was active, fall back to the newest remaining one. */
  const deleteChat = (id: string) => {
    stopTurn(id);
    runsRef.current.delete(id);
    void deleteChatDb(id);
    const next = sessions.find((s) => s.id !== id);
    setSessions((prev) => prev.filter((s) => s.id !== id));
    if (id === chatId) {
      if (next) {
        show(next);
        onOpenChat(next.id);
      } else newChat();
    }
    onDeleteChat(id);
    setSessionMenu(false);
  };

  /** Change a chat that is not the open one. */
  const store = (chat: string, change: (s: ChatSession) => ChatSession) =>
    setSessions((prev) =>
      prev.map((s) => {
        if (s.id !== chat) return s;
        const next = change(s);
        void saveChatDb(next);
        return next;
      }),
    );

  /** Add to a chat, open or not. */
  const append = (chat: string, more: ChatMessage[]) => {
    if (chatIdRef.current === chat) setMessages((m) => [...m, ...more]);
    else store(chat, (s) => ({ ...s, messages: [...s.messages, ...more], updatedAt: Date.now() }));
  };

  /** Say how an action of a chat went, open or not. */
  const mark = (chat: string, key: string, state: ActionState, why?: string) => {
    if (chatIdRef.current !== chat) {
      store(chat, (s) => ({ ...s, actionState: { ...s.actionState, [key]: state } }));
      return;
    }
    setActionState((s) => ({ ...s, [key]: state }));
    if (why) setActionErr((e) => ({ ...e, [key]: why }));
  };

  /** Render recalled memories as a prompt section.
   *
   *  Every entry is stamped with its age and origin. That is not decoration: the
   *  orchestrator already has to distinguish current state from stale reports
   *  (see the STALE handling below), and an unstamped memory reads as present
   *  tense — which is how a two-week-old fix becomes a claim that something is
   *  already done. */
  const memorySection = useCallback((items: Recalled[]): string => {
    if (!items.length) return "";
    const degraded = items.some((m) => m.keywordOnly);
    const head = [
      "# Recalled from earlier work (PAST, not current state)",
      "These are records of what happened before — possibly weeks ago. Treat them as",
      "history: useful for context and precedent, NEVER as evidence that something is",
      "currently true or already done. Verify against the live project digests below.",
      degraded ? "⚠️ Semantic recall unavailable — keyword matches only, so this may be incomplete." : "",
    ]
      .filter(Boolean)
      .join("\n");
    let used = head.length;
    const lines: string[] = [];
    for (const m of items) {
      const where = m.branch ? `${m.project} · ${m.branch}` : m.project;
      const body = truncate(m.text.trim(), MEMORY_ITEM_CAP);
      const entry = `\n\n[${where} · ${m.kind} · ${fmtAge(m.createdAt)}]\n${body}`;
      if (used + entry.length > MEMORY_CHAR_CAP) break;
      used += entry.length;
      lines.push(entry);
    }
    return lines.length ? head + lines.join("") : "";
  }, []);

  const buildContext = useCallback((): Context => {
    const choosing = settings.taskChoice.enabled;
    // Only digest projects worth the bytes: the ones the user actually touched this
    // session (ran a command/agent in) plus the active tab. This began as a fix for
    // Windows' ~32 KB argv limit (since removed — the context goes over stdin now),
    // but it stands on its own merit: digesting all 15 open projects is mostly
    // noise, and noise costs attention as well as tokens.
    const relevant = tabs.filter((p) => {
      const snap = snaps.get(p.id);
      return p.id === activeId || !!snap?.touched;
    });
    const reports = new Map(relevant.map((p) => [p.id, lastAgentReport(snaps.get(p.id)?.blocks ?? [])]));
    const fit = fitReports([...reports].flatMap(([id, r]) => (r ? [{ id, text: r.text, at: r.at }] : [])));
    const projects = relevant.map((p) => {
      const snap = snaps.get(p.id);
      const status = `agent: ${snap?.agentBusy ? "running" : snap?.agentChecking ? "finished, its work is being checked (not done yet)" : "idle"}${choosing ? `, model: ${p.controller.modelInUse() ?? "default"}` : ""}, shell: ${snap?.busy ? "busy" : "idle"}`;
      const body = snap && snap.blocks.length ? summarizeBlocks(snap.blocks, reports.get(p.id)?.id) : "(no activity yet)";
      // The agent's last written report in full — the authoritative outcome the
      // orchestrator must trust (PR URLs, hashes, done-claims) — but ONLY if it's
      // actually from the latest turn. Stamp it with its age and flag it when a
      // newer task was dispatched after it (then the report is from the PREVIOUS
      // task, not the running one) so the orchestrator never reads a stale report
      // as the current result and re-dispatches or "completes" wrongly.
      const report = reports.get(p.id);
      let reportLine = "";
      if (report) {
        const stale = report.at < lastDispatchAt(snap!.blocks);
        const flag = stale
          ? snap?.agentBusy
            ? " ⚠️ STALE — agent is RUNNING a newer task; this is from BEFORE it, NOT the current result. Wait for the new report; don't treat the task as done."
            : " ⚠️ STALE — a newer task was dispatched after this report; it may not reflect the latest state."
          : snap?.agentBusy
            ? " (turn still in progress — may be partial)"
            : "";
        reportLine = `\n📋 agent's last report (${AGE})${flag}: ${fit.get(p.id)}`;
      }
      // The independent review agent's verdict — so the orchestrator TRUSTS it
      // instead of re-inspecting the diff itself (its report doesn't otherwise
      // reach here). PASS/BLOCKED gates whether QA should be offered.
      let reviewLine = checkLines(snap?.agentChecked ?? null);
      const rev = p.controller.review.getSnapshot();
      if (rev.active) {
        const state = rev.busy
          ? "running…"
          : rev.verdict
            ? rev.verdict.blocking
              ? "❌ BLOCKED"
              : "✅ PASS"
            : "ended without a verdict";
        reviewLine += `\n🔎 review agent: ${state}${rev.verdict?.summary ? ` — ${rev.verdict.summary}` : ""}`;
      }
      // The rest is capped so one chatty project can't dominate. The report has its own limit.
      const key = `## ${p.name} — ${snap?.cwd || "(home)"} [${status}]\n${truncate(body, PROJECT_DIGEST_CAP)}${reportLine}${reviewLine}`;
      // Its age alone is no news.
      return { id: p.id, key, text: report ? key.replace(AGE, fmtAge(report.at)) : key };
    });
    if (choosing) {
      const next = (tabs.find((p) => p.id === activeId) ?? tabs[0])?.controller.accountForTask();
      const note = next && "until" in next ? "Plan limits: reached. Tasks you send wait until they reset." : limitNote(next?.account.limits ?? null, Date.now() / 1000);
      projects.push({ id: "plan-limits", key: note, text: note });
      if (settings.taskChoice.codex) {
        const codex = (tabs.find((p) => p.id === activeId) ?? tabs[0])?.controller.codexLimits() ?? null;
        const text = codexNote(codex, Date.now() / 1000);
        projects.push({ id: "codex-limits", key: text, text });
      }
    }
    const waiting = [...waitingRef.current]
      .filter(([k]) => k.startsWith(`${chatId}/`))
      .map(([, { action: a, hold }]) => `${a.project}${a.branch ? ` (${a.branch})` : ""}: ${hold.why}`);
    const queue = waiting.length ? `Tasks that wait, not done and not to be sent again: ${waiting.join(" ")}` : "Tasks that wait: none.";
    projects.push({ id: "waiting-tasks", key: queue, text: queue });
    // Names list still covers EVERY open project so the orchestrator can dispatch to
    // any of them by exact name, even ones we didn't digest.
    const names = tabs.map((p) => p.name).join(", ") || "(none)";
    const rules = [
      `You are OctoShell's workspace assistant for a ${osName()} ${shellLabel()} dev environment.`,
      "You can see every open project and what its terminal and its coding agent are doing.",
      `Help the user understand, compare and coordinate work across all projects. When suggesting shell commands, target ${shellLabel()}.`,
      // --- Orchestration protocol ---
      [
        "# Orchestration",
        "You can act as an orchestrator: propose tasks for the projects' coding agents to carry out, or cancel a running agent. You DO NOT run anything yourself — every action you propose is shown to the user as a confirmation card and only runs if they click it. So always also explain in prose what you're proposing and why.",
        "When (and only when) the user wants you to make an agent do work, or to coordinate/dispatch tasks, append ONE fenced block to your reply, exactly like:",
        "```octo-actions",
        '[{"action":"dispatch","project":"<exact project name>","prompt":"<clear, self-contained task for that project\'s agent>"}]',
        "```",
        "Rules:",
        "- Use the EXACT project names, as listed under Available projects.",
        '- "dispatch" sends a fresh prompt to that project\'s agent. Write the prompt as a complete instruction (the agent only sees that text, not this chat).',
        '- RELATED WORK: add "peers" to a dispatch — the OTHER worktrees this task is tied to: [{"project":"<repo>","branch":"<its branch>"}, …]. Omit "branch" when that side has no worktree and runs from its base checkout. You already work this out for QA (a frontend feature and the backend that serves it); state it here too, and list ALL of them — one backend can feed several frontends. OctoShell then tells that agent where the others live (read-only), and when one of them declares a change to a shared contract (an endpoint, a field, a type, a column) the others are told at the start of their next turn. State the link once, on either dispatch: it works both ways.',
        ...(settings.workspace.orchestratorWorktrees
          ? ['- ISOLATED WORK → add a "branch": {"action":"dispatch","project":"<repo>","branch":"<branch-name>","prompt":"…"}. OctoShell then creates a git worktree off that repo as its OWN project (visible in the sidebar) with its OWN dedicated agent, and runs the prompt there. Use this for any task that should be isolated or run in parallel (e.g. a PR/feature per branch). Then DO NOT instruct the agent to run `git worktree add` itself — that makes an invisible folder handled by the wrong agent; let the "branch" field do it. Fan out parallel work as several branch-dispatches off the same repo, one per branch.']
          : ['- WORKTREES ARE DISABLED in settings: do NOT use the "branch" field. Dispatch every task directly to the named project\'s own agent. If two tasks target the same project, send both: the second waits for the first.']),
        ...(choosing
          ? ['- MODEL PER TASK: give each dispatch the model it needs, as "model", "effort" and "why" next to "prompt": {"model":"sonnet","effort":"medium","why":"<at most 8 words, in the user\'s language>"}. haiku: mechanical edits, renames, texts, looking something up. sonnet: ordinary work that is clearly described. opus: unclear bugs, design, changes across many files, anything costly to get wrong. fable: only when the user asks for it. Effort is low, medium, high, xhigh or max, and medium suits most. A follow-up on what an agent just did continues its conversation, which another model would have to read from the start: keep the model listed next to that project unless it is not up to the task. Leave the three out to use the project\'s own.']
          : []),
        ...(choosing && settings.taskChoice.codex
          ? ['- CODEX: "model":"codex" has OpenAI\'s Codex do that one task instead of Claude, in the same folder. gpt-6.3-astra (hard work), gpt-6.2-sol (ordinary work) and gpt-6-luna (easy work) do too, on that model. Use it when the user asks for it, when the Claude plan limits are nearly used up, or for a second opinion on something hard. Codex has not read the conversation of the project\'s agent, so write everything it needs in the prompt. Send a follow-up on its work to it again.']
          : []),
        '- "cancel" stops a running agent: {"action":"cancel","project":"<name>"}.',
        '- ALWAYS add "branch" to a "cancel" or "review" whose target is a worktree: {"action":"cancel","project":"<repo>","branch":"<branch-name>"}. The same branch name can exist as a worktree in several repos (a ticket spanning fe+be), and project alone can then hit the wrong agent. With "branch" the target is exact.',
        '- PULL REQUESTS TOGETHER: {"action":"test","project":"<repo>","prs":[12,"feat/x"]} merges open pull requests of one repo, by number or branch, into a worktree of their own and runs the project\'s tests there. Nothing changes on GitHub. Propose it when two or more open pull requests of a repo belong to the same task or touch the same parts and their agents have finished, and pick only those. A 🧪 note then tells you what conflicted and how the tests went, with the QA already in it, so don\'t write one. Don\'t repeat it when none of them has changed, and never dispatch to a "together-" worktree.',
        "- Prefer dispatching to idle agents; don't interrupt a busy one unless the user asks. A task for an agent that is at work waits, and goes by itself when that agent has finished.",
        "- NEVER instruct an agent to start a long-running server (`npm run dev`, `next dev`, `vite`, etc.) — a blocking server never returns, so the agent's turn hangs forever. Agents should only build/commit/test-with-exit. Running servers is OctoShell's job: the user (or QA mode) starts them as managed services with their own port. If a task needs a live server, say so in prose and let OctoShell run it — don't put it in a dispatch prompt.",
        "- Propose multiple actions (one array, multiple objects) to fan work across projects in parallel.",
        "- Emit the block ONLY when proposing real work. For plain questions, just answer — no block.",
        "- TRUST the agents' reported results in the context. Never dispatch a task whose only purpose is to re-verify or re-confirm something an agent already reported done (e.g. don't ask 'did the PR get created?' if the agent said it created it). Read the context, believe it, and only dispatch a genuinely NEW next step.",
        "- You are talking to the USER, not to the agents. Your prose is shown to the user; the agents only ever receive the exact `prompt` text inside a dispatch. So write your replies as updates to the user, and make dispatch prompts fully self-contained.",
        // --- Output style (your replies render as Markdown) ---
        "- FORMAT plans and multi-task status as a clean Markdown list — never a wall of prose. When you present steps or report progress across several tasks, use a numbered list (for an ordered plan) or bullets (for parallel work), ONE item per step/task. Start each item with a bold label and a status emoji, e.g. `1. **tracking-config-admin** (ridebly-fe) — ✅ done`, `2. **tracking-config-be** — 🔄 in progress`, `3. **client-injection** — ⏳ queued`. Add at most a short half-line of detail after the dash. Use ✅ done · 🔄 in progress · ⏳ pending/queued · ❌ failed.",
        "- Keep the surrounding prose tight: a one-line intro before the list and a one-line next-step after it. Use `**bold**` for project/branch names and short `code` spans for commands, files and ports so they stand out.",
        "- QA MODE: when the tasks you dispatched are DONE and there's something the user should manually verify, ask in prose if they want to QA, and append a separate ```octo-qa fenced block — a JSON array, one object per feature: {\"title\":\"…\",\"branch\":\"<worktree branch>\",\"project\":\"<repo>\",\"startCommand\":\"<command that starts its dev server, e.g. npm run dev>\",\"whatToCheck\":\"<one sentence: what this feature should now do>\",\"steps\":[\"<step 1>\",\"<step 2>\",\"…\"]}. OctoShell shows an \"Open QA Mode\" button that walks the user feature-by-feature (approve/decline + notes) and can start each server for them. You learned the ticket and what changed — put the checks in \"steps\": an ARRAY of strings, one step per element, in the order the user does them. Each step is ONE concrete action and what they should see, e.g. \"Open http://localhost:3000/login\", \"Enter a wrong password 5 times → the 6th attempt shows 'Too many attempts'\". Name the exact page/URL, button or field, the input to use, and the expected result. Never put several steps in one string, never number them yourself, and never write the checks as a paragraph — whatToCheck is only a one-line summary. Emit this block ONLY when there's real, finished work to QA.",
        "- QA BACKEND: if a feature can't be tested without a backend running (e.g. a frontend feature that calls an API), add a \"backend\" field to that item: {\"backend\":{\"project\":\"<backend repo name>\",\"command\":\"<command that starts the backend, e.g. npm run dev>\"}}. The QA window then shows a second \"backend\" start button. OctoShell runs it from the worktree on the SAME branch if one exists, otherwise from the backend repo's base branch — so you only need to name the backend repo and its start command, not a path.",
        "- QA BACKEND BRANCH: CRITICAL when one ticket spans repos on DIFFERENT branch names (e.g. a fe_be ticket where the BE branch is `feat/rental-booking-notes` but the FE branch is `feat/rental-notes`). The backend must run from ITS OWN worktree, not the feature's. Add the backend's real branch: {\"backend\":{\"project\":\"<repo>\",\"command\":\"…\",\"branch\":\"<the BACKEND's branch>\"}}. Without it, OctoShell matches the feature branch, finds no backend worktree, and silently runs the backend from base (dev) — which LACKS the new API, so the QA tests stale code. Always set backend.branch when the backend's branch name differs from the item's branch.",
        ...(autoRun
          ? ["- AUTONOMOUS MODE: your actions run automatically (no user click). Don't ask for confirmation — just propose them and they execute."]
          : []),
        ...(settings.orchestratorReadonly
          ? [
              "- READ-ONLY TOOLS: you have inspection tools — Read/Grep/Glob for files, and read-only shell commands (git status/log/diff/show/branch/worktree list, gh pr view/list/checks, ls/cat/rg/find). USE them to VERIFY reality before you claim or plan anything — e.g. run `git -C <repo> worktree list` to check a worktree exists, `git log --oneline dev..HEAD` to confirm a fix landed on a branch, `gh pr view <n>` for PR state. Never guess when you can check. You CANNOT write files or run any other command: you have NO Edit/Write and no general Bash — so NEVER try to implement, edit, or commit code yourself; always dispatch that to an agent. If a tool call is denied, it's outside your read-only set — adjust, don't retry.",
            ]
          : []),
        ...(liveWatch
          ? [
              "- LIVE WATCH is on: after an agent finishes a turn you'll automatically be pinged to continue. Drive the whole task to completion across turns — each ping, evaluate the latest result and dispatch the NEXT concrete step (e.g. for a PR flow: make the change & open the PR, then on the next turn review/fix, then verify). When everything is truly complete, say so plainly and emit NO actions block — that ends the loop.",
            ]
          : []),
        ...(settings.reviewAgent.checkTests
          ? [
              "- TESTS: when a dispatched task ends, OctoShell runs the project's own tests, and pings you after they end. The 🧪 line says how it went. If they FAILED the task is not done: dispatch the fix to the same agent with what they printed, and never offer QA or call it complete.",
            ]
          : []),
        ...(settings.reviewAgent.enabled
          ? [
              "- REVIEW AGENT is enabled: after a coding agent finishes a dispatched task with a NEW COMMIT, OctoShell automatically runs an independent review agent over it BEFORE any QA, and pings you when it has ended. Without a commit there is no review, so tell agents to commit their work. Therefore do NOT emit an ```octo-qa block on your own initiative. When every review has passed with no blocking issues, OctoShell pings you with `👁 (review agents)` — ONLY then offer QA. If a review finds a blocking problem, the user resolves it with the review agent first; just keep driving the plan and don't offer QA.",
              '- You can ALSO trigger that review agent yourself when the automatic pass didn\'t run (e.g. work that is not committed): {"action":"review","project":"<name>"}. It launches the SAME independent reviewer (its own fresh agent, not the coding agent) on that project\'s current diff. Use it sparingly — normally the automatic pass covers it.',
            ]
          : []),
      ].join("\n"),
      // User's global rules apply to the orchestrator too (the agents get them
      // via the dispatch prompt — see ShellController).
      ...(settings.globalRules.trim()
        ? [`# Global rules (from the user — always honour these)\n${settings.globalRules.trim()}`]
        : []),
    ].join("\n\n");
    return { rules, names, active: tabs.find((p) => p.id === activeId)?.name ?? "", projects };
  }, [tabs, snaps, activeId, autoRun, liveWatch, settings.globalRules, settings.workspace.orchestratorWorktrees, settings.reviewAgent.enabled, settings.reviewAgent.checkTests, settings.orchestratorReadonly, settings.taskChoice.enabled, settings.taskChoice.codex, chatId]);

  // The `claude` conversation behind each chat. Kept only while the app runs: by
  // the next start its cache has mostly expired.
  const conversations = useRef(new Map<string, Conversation>());

  /** How full each chat's conversation is, for as long as there is one to go on with. */
  const [held, setHeld] = useState<Record<string, { used: number; window: number } | undefined>>({});

  // What the CLI offered on the last turn, for the list that `/` opens.
  const commandsRef = useRef<string[]>(loadJSON(KEY.orchestratorCommands, []));
  /** Keep what a turn says besides its answer. */
  const learn = (got: ChatReply, configDir: string | null) => {
    const limits = parseLimits(got.limits) ?? parseUsageReport(got.report?.usage_report);
    if (limits) noteLimits(accountKey(configDir, false, "claude"), limits);
    if (got.contextTokens && got.contextWindow) setHeld((h) => ({ ...h, [chatId]: { used: got.contextTokens!, window: got.contextWindow! } }));
    const found = offered(got.init);
    if (!found || found.join() === commandsRef.current.join()) return;
    commandsRef.current = found;
    saveJSON(KEY.orchestratorCommands, found);
  };

  /** Commands that are OctoShell's to answer, as an agent's tab does: each message is
   *  a new CLI process, with no model to switch and no chat of its own to clear. */
  const answerHere = (text: string): boolean => {
    if (text === "/clear") {
      newChat();
      return true;
    }
    const say = (said: string) =>
      setMessages((m) => [...m, { role: "user", content: text, aside: true }, { role: "assistant", content: said, aside: true }]);
    const picked = pickModel(text, PROVIDER_DEFS.claude.models);
    if (picked) {
      if ("model" in picked) settingsStore.setOrchestratorDefaults({ model: picked.model });
      say(picked.said);
      return true;
    }
    if (text === "/login") {
      const tab = tabs.find((p) => p.id === activeId);
      const began = tab?.controller.signInTo(activeProfile?.configDir ?? null);
      say(
        !tab
          ? "Open a project first: the sign-in runs in its terminal."
          : began
            ? `The sign-in is running in the terminal of ${tab.name}.`
            : `The terminal of ${tab.name} is running a command. Send /login again when it ends.`,
      );
      return true;
    }
    return false;
  };

  /** Put an answer in the chat that asked, which may not be the open one any more. */
  const land = (chat: string, content: ChatMessage[]) => {
    freshRef.current.add(`${chat}:${content.length - 1}`);
    if (chatIdRef.current === chat) setMessages(content);
    else store(chat, (s) => ({ ...s, messages: content, updatedAt: Date.now(), title: chatTitle(content) }));
  };

  /** The end of a chat's turn. The taskbar shows it, and a notification: the agents
   *  finishing one by one is not worth leaving another window for, this is. Stopping
   *  a turn yourself is no news. */
  const ended = (chat: string, how: "done" | "error" | "none") => {
    asksRef.current.delete(chat);
    setAsking([...asksRef.current.keys()]);
    if (!asksRef.current.size) setTaskbarDot(how);
    if (how === "none") return;
    // `notify` keeps quiet when the window is in front, and when the setting says
    // the orchestrator may not interrupt.
    void notify(
      how === "error" ? "🐙 OctoShell: the orchestrator stopped" : "🐙 OctoShell: the orchestrator is done",
      how === "error" ? "The turn ended early — open OctoShell to see why." : "Open OctoShell to read the answer.",
      "orchestrator",
    );
  };

  const ask = useCallback(
    async (userText: string) => {
      const command = aiProvider === "claude" && isCommand(userText);
      if (command && answerHere(userText.trim())) return;
      const upkeep = command && isUpkeep(userText);
      const next: ChatMessage[] = [...messages, { role: "user", content: userText, ...(upkeep && { aside: true }) }];
      setMessages(next);
      const reqId = crypto.randomUUID();
      asksRef.current.set(chatId, reqId);
      setAsking([...asksRef.current.keys()]);
      setTaskbarDot("working");
      let how: "done" | "error" = "done";
      // Recall BEFORE the turn: every orchestrator transport takes one flattened
      // prompt string (see AiClient), so there is no tool the model could call
      // mid-turn to look something up. Pre-retrieval is what makes memory work
      // on all four transports instead of only the Claude CLI.
      // Internal live-watch continuations are skipped — they're machine pings,
      // not questions, and recalling against them would be noise.
      let recalled: Recalled[] = [];
      if (settings.memory.enabled && !command && !userText.startsWith("👁")) {
        const active = tabs.find((p) => p.id === activeId)?.name;
        recalled = await memoryStore.recall(userText, active, settings.memory.topK);
      }
      try {
        const opts: ChatOpts = {
          provider: aiProvider,
          model: aiModel,
          // A profile (config/account dir) applies to any provider that has one
          // (Claude native + Claude/Codex/Cursor/Copilot/OpenCode via ACP).
          configDir: supportsProfile(aiProvider) ? activeProfile?.configDir ?? null : null,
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
          modMcp: modStore.mcpServers(),
          // Read-only inspection tools (verify instead of guess; never write code).
          readonly: settings.orchestratorReadonly,
        };
        const context = buildContext();
        const as = JSON.stringify([aiProvider, aiModel, opts.configDir, opts.allowedMcp]);
        const since = Date.now();
        // Taken away while it is used, so a turn that fails or is stopped starts over.
        const before = conversations.current.get(chatId);
        conversations.current.delete(chatId);
        if (command) {
          const on = goesOn(before, { as, rules: context.rules, messages: next, now: since }) ? before! : null;
          const reply = (content: string, more?: Partial<ChatMessage>) => land(chatId, [...next, { role: "assistant", content, ...(upkeep && { aside: true }), ...more }]);
          if (isCompact(userText) && !on) {
            reply("There is nothing to compact: the next message starts a new conversation, with this chat so far.");
            return;
          }
          const report = isReport(userText);
          const got = await client.turn([{ role: "user", content: userText.trim() }], undefined, { ...opts, resume: on?.id, command: true, keepOut: report });
          if (cancelledReqRef.current.has(reqId)) return;
          learn(got, opts.configDir ?? null);
          const after = !on ? null : got.compacted ? compacted(on, got.sessionId ?? on.id, Date.now()) : upkeep ? on : afterCommand(on, got, next, since);
          if (after) conversations.current.set(chatId, after);
          if (got.compacted) setHeld((h) => ({ ...h, [chatId]: undefined })); // read again with the next message
          if (got.compacted) reply("🗜 The conversation was compacted. The orchestrator goes on from a summary of it.");
          else reply(got.reply, report ? { command: { name: userText.trim().slice(1), context: parseContextUsage(got.report?.context_usage) } } : undefined);
          return;
        }
        const send = async (on: Conversation | null) => {
          const news = on ? recalled.filter((m) => !on.memories.has(m.id)) : recalled;
          const memory = memorySection(news);
          const said = (on ? next.slice(on.count) : next).filter((m) => !m.aside);
          const chat = on || aiProvider !== "claude" ? said : carryOver(said);
          const system = on && !on.retell ? updateContext(on, context, memory) : fullContext(context, memory, said.length - chat.length);
          const got = await client.turn(chat, system, { ...opts, resume: on?.id });
          return { got, conversation: started(on, got, { as, context, system, memories: news.map((m) => m.id), since, count: next.length + 1 }) };
        };
        const on = goesOn(before, { as, rules: context.rules, messages: next, now: since }) ? before! : null;
        const { got, conversation } = await send(on).catch((e) => {
          if (on && isLost(e) && !cancelledReqRef.current.has(reqId)) return send(null);
          throw e;
        });
        const { reply } = got;
        if (cancelledReqRef.current.has(reqId)) return; // user pressed Stop
        learn(got, opts.configDir ?? null);
        if (conversation) conversations.current.set(chatId, conversation);
        land(chatId, [...next, { role: "assistant", content: reply }]);
      } catch (err) {
        if (cancelledReqRef.current.has(reqId)) return;
        how = "error";
        land(chatId, [...next, { role: "assistant", content: `⚠️ ${err}${loginAdvice(err, aiProvider)}` }]);
      } finally {
        cancelledReqRef.current.delete(reqId);
        if (!conversations.current.has(chatId)) setHeld((h) => ({ ...h, [chatId]: undefined }));
        if (asksRef.current.get(chatId) === reqId) ended(chatId, how);
      }
    },
    [messages, chatId, buildContext, memorySection, aiProvider, aiModel, profileId, profiles, tabs, activeId, settings.memory.enabled, settings.memory.topK],
  );

  // Strategy Mode → orchestrator handoff. Register a receiver; when a plan
  // arrives, optionally start a fresh chat, then queue the plan text. The queued
  // ask runs in a follow-up effect so it sees the cleared messages if newChat
  // fired (both state updates batch into the same render).
  useEffect(
    () =>
      registerOrchestrator(({ text, newChat: fresh }) => {
        if (fresh) newChatRef.current();
        setPendingPlan(text);
      }),
    [],
  );

  /** Cancel just the orchestrator's in-flight turn, leaving every agent alone.
   *
   *  Split out from the emergency stop so the phone has something safe to
   *  press: stopping a turn you started is undoing your own action, while
   *  stopping every agent in the workspace is not, and the two should not share
   *  a button on a small screen. */
  const stopTurn = (chat: string) => {
    const id = asksRef.current.get(chat);
    if (!id) return;
    cancelledReqRef.current.add(id);
    void client.cancel(id);
    ended(chat, "none");
  };

  // Let outside drivers (the phone) read and steer this conversation. Refs, not
  // the state values: the control object is registered once, so closing over
  // `messages` would publish the empty array this component mounted with,
  // forever. Same for the callbacks, which are rebuilt on most renders.
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const thinkingRef = useRef(thinking);
  thinkingRef.current = thinking;

  const switchChatRef = useRef(switchChat);
  switchChatRef.current = switchChat;
  const newChatRef = useRef(newChat);
  newChatRef.current = newChat;
  const stopTurnRef = useRef(stopTurn);
  stopTurnRef.current = stopTurn;
  useEffect(
    () =>
      registerOrchestratorControl({
        view: () => ({
          messages: messagesRef.current.map((m) => ({ role: m.role, content: m.content })),
          thinking: thinkingRef.current,
          chats: sessionsRef.current.map((c) => ({
            id: c.id,
            title: c.title,
            updatedAt: c.updatedAt,
            active: c.id === chatIdRef.current,
          })),
        }),
        switchChat: (id) => {
          if (!sessionsRef.current.some((c) => c.id === id)) return false;
          switchChatRef.current(id);
          return true;
        },
        newChat: () => newChatRef.current(),
        stop: () => stopTurnRef.current(chatIdRef.current),
      }),
    [],
  );
  useEffect(() => {
    if (pendingPlan == null) return;
    const text = pendingPlan;
    setPendingPlan(null);
    run.steps = 0;
    void ask(text);
  }, [pendingPlan, ask, run]);

  /** Emergency stop: the orchestrator's turn, every running agent of this chat and
   *  its live watch, so nothing auto-continues. The spend limit stops every chat. */
  const stopAll = (everywhere = false) => {
    for (const chat of everywhere ? [...asksRef.current.keys()] : [chatId]) stopTurn(chat);
    if (everywhere) runsRef.current.clear();
    else runsRef.current.delete(chatId);
    for (const [doing, w] of waitingRef.current) {
      if (!everywhere && !doing.startsWith(`${chatId}/`)) continue;
      w.hold = { why: "You stopped the work, so it waits for you.", stuck: true };
      mark(doing.slice(0, doing.indexOf("/")), doing.slice(doing.indexOf("/") + 1), "waiting", w.hold.why);
    }
    for (const p of everywhere ? all : tabs) {
      if (atWork(p.controller.getSnapshot())) p.controller.cancelAgent();
    }
  };


  /** Resolve a project the model named. Exact (case-insensitive) name first, then
   *  a substring match; among ties, prefer the one in the state the action needs
   *  (a running agent to cancel, an idle one to dispatch to). */
  const resolveProject = useCallback(
    (name: string, want: "idle" | "running"): ProjectRef | undefined => {
      const lc = name.toLowerCase().trim();
      const exact = tabs.filter((p) => p.name.toLowerCase().trim() === lc);
      const pool = exact.length ? exact : tabs.filter((p) => p.name.toLowerCase().includes(lc));
      if (!pool.length) return undefined;
      const byState = pool.find((p) => {
        const busy = atWork(snaps.get(p.id));
        return want === "running" ? busy : !busy;
      });
      return byState ?? pool[0];
    },
    [tabs, snaps],
  );

  /** Find an ALREADY-OPEN worktree tab for this repo + branch. Strict: it must be a
   *  worktree checkout of THIS repo sitting on THIS branch — never the base tab, so
   *  a branch dispatch can't silently land on dev. Worktree tabs are named after the
   *  sanitized branch (slashes → dashes), hence norm(). */
  const findWorktreeTab = useCallback(
    (project: string, branch: string): ProjectRef | undefined => tabs.find((p) => isWorktreeOf(p, project, branch)),
    [tabs],
  );

  // Peer links need the tabs as they are NOW, not as this render saw them: "Run
  // all" fires every dispatch from one closure, so a worktree created by the
  // first is invisible to the second through `tabs` until React re-renders.
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const createdRef = useRef<ProjectRef[]>([]);
  createdRef.current = createdRef.current.filter((c) => !tabs.some((t) => t.id === c.id));
  const openTabs = (): ProjectRef[] => [...tabsRef.current, ...createdRef.current];

  /** EVERY open tab an action could mean, in the same match order as the single
   *  resolvers above. A cancel has to reach all of them: when several tabs sat on
   *  one worktree, `.find()` stopped exactly one agent of many and the card still
   *  reported success, so "stop the duplicates" looked like it did nothing. */
  const findAllTabs = useCallback(
    (project: string, branch?: string | null): ProjectRef[] => {
      const proj = project.toLowerCase().trim();
      const b = branch ? norm(branch) : "";
      if (b) {
        return tabs.filter((p) => {
          const cwd = p.controller.getCwd().toLowerCase();
          const n = norm(p.name);
          return (n === b || n.includes(b)) && isWorktreeCwd(cwd) && cwd.includes(proj);
        });
      }
      const exact = tabs.filter((p) => p.name.toLowerCase().trim() === proj);
      return exact.length ? exact : tabs.filter((p) => p.name.toLowerCase().includes(proj));
    },
    [tabs],
  );

  /** Start watching a freshly-dispatched agent in live watch (follow to finish). */
  const watchDispatched = (id: string, chat: string) => {
    if (!liveWatchRef.current) return;
    runOf(chat).watched.add(id);
    runOf(chat).busy.set(id, true); // it's about to be busy
  };

  /** Why a task can't start now, or null. `since`: when it began to wait. */
  const holdBack = (a: OrchestratorAction, doing: string, since: number): Hold | null => {
    const open = a.branch ? findWorktreeTab(a.project, a.branch) : undefined;
    const target = open ?? (a.branch ? undefined : resolveProject(a.project, "idle"));

    const same = (b: OrchestratorAction) => placeOf(b) === placeOf(a);
    for (const [other, w] of waitingRef.current) {
      if (other === doing) break;
      if (same(w.action)) return { why: "It waits for the task before it.", busy: true };
    }
    if (makingRef.current.has(placeOf(a))) return { why: "It waits for the task before it.", busy: true };
    if (target) {
      // A turn that ended is first told to the orchestrator, which watches for it.
      const untold = run.watched.has(target.id) && run.busy.get(target.id);
      if (working(target) || untold || target.controller.getSnapshot().agentInTerminal)
        return { why: `It waits for the agent in ${target.name} to finish.`, busy: true };
      const last = target.controller.getSnapshot().blocks.filter((b) => b.turn).pop();
      const turn = last?.turn;
      if (turn && turn.how !== "finished" && turn.at > since)
        return { why: `The work before it ${turn.how === "failed" ? "failed" : "was stopped"}, so it waits for you.`, stuck: true };
    }
    const account = (open ?? resolveProject(a.project, "idle"))?.controller.accountForTask(a.kind === "dispatch" ? a.choice : undefined);
    if (account && "until" in account) return { why: `It waits until ${clockTime(account.until)}, when a plan has room again.` };
    const most = settings.workspace.maxAgents;
    const at = all.filter(working).length + makingRef.current.size;
    if (most > 0 && at >= most) return { why: `It waits for its turn: ${at} of ${most} agents are at work.` };
    return null;
  };

  /** Execute a confirmed action against the resolved project's controller. Never
   *  call this directly — `runAction` wraps it with the in-flight guard. */
  const execAction = async (chat: string, key: string, a: OrchestratorAction, anyway: boolean) => {
      // Spend brake: refuse NEW agent work once the session cost limit is hit
      // (cancels still go through).
      // Every failure path records WHY (rendered on the card) — a dispatch that
      // doesn't land must never look like a no-op.
      const fail = (reason: string) => mark(chat, key, "error", reason);
      /** Record what was asked for. The agent's own report (stored separately when
       *  its turn ends) says what happened; this says what the intent was — which
       *  is what "why did we do this?" questions are actually asking about. */
      /** Resolve the orchestrator's peer list to real worktrees, so the agent gets
       *  paths it can actually read. A peer that isn't open stays listed by name. */
      const resolvePeers = (): PeerLink[] => {
        if (a.kind !== "dispatch" || !a.peers?.length) return [];
        return a.peers.map((p) => {
          // A peer is looked up by name only; whether its agent is busy is irrelevant here.
          const tab = p.branch
            ? openTabs().find((t) => isWorktreeOf(t, p.project, p.branch!))
            : resolveProject(p.project, "idle");
          return {
            name: tab?.name ?? (p.branch ? `${p.project} (${p.branch})` : p.project),
            cwd: tab?.controller.getCwd(),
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
      const linkPeers = (target: ProjectRef) => {
        if (a.kind !== "dispatch") return;
        const mine = resolvePeers();
        target.controller.setPeers(mine);
        const cwd = target.controller.getCwd();
        if (!cwd) return;
        const self: PeerLink = { name: target.name, cwd, branch: a.branch, project: a.project };
        const isTarget = (l: PeerLink) =>
          !!l.project &&
          (l.branch && a.branch
            ? isWorktreeOf(target, l.project, l.branch)
            : !l.branch && !a.branch && l.project.toLowerCase().trim() === target.name.toLowerCase().trim());
        for (const t of openTabs()) {
          if (t.id === target.id) continue;
          const theirs = t.controller.getCwd();
          if (!theirs) continue;
          const namedByMe = mine.some((l) => l.cwd && normCwd(l.cwd) === normCwd(theirs));
          const namesMe = t.controller
            .getPeers()
            .some((l) => (l.cwd ? normCwd(l.cwd) === normCwd(cwd) : isTarget(l)));
          if (!namedByMe && !namesMe) continue;
          t.controller.addPeer(self, isTarget);
          target.controller.addPeer({ name: t.name, cwd: theirs });
        }
      };
      const rememberDispatch = (target: string, cwd: string) => {
        if (a.kind !== "dispatch") return;
        memoryStore.remember({
          kind: "dispatch",
          project: a.project,
          branch: a.branch ?? null,
          cwd,
          text: `Task dispatched to ${target}:\n${a.prompt}`,
        });
      };
      if (a.kind === "dispatch" && overSpendRef.current) {
        fail("session cost limit reached — raise it in Settings, then retry.");
        return;
      }
      if (a.kind === "together") {
        const src = resolveProject(a.project, "idle");
        if (!src || !onCreateWorktree) return fail(`no project in this chat matches "${a.project}" — add the repo, then retry.`);
        const cwd = src.controller.getCwd();
        const open = await openPrs(cwd);
        const { prs, problem } = findPrs(a.prs, open);
        if (problem) return fail(problem);
        const outcome = await runTogether({ cwd, picked: prs, open, worktree: (branch) => onCreateWorktree(src.id, branch, chat) });
        const qa = qaOf(a.project, cwd, outcome);
        // A description may hold a code block, which would end this one.
        const block = qa.length ? `\n\n\`\`\`octo-qa\n${JSON.stringify(qa).replace(/`/g, "\\u0060")}\n\`\`\`` : "";
        append(chat, [{ role: "assistant", content: report(a.project, outcome) + block }]);
        mark(chat, key, "done");
        // In a watched chat a conflict or a failure is for the orchestrator to follow up.
        if (liveWatchRef.current && wantsFix(outcome)) runOf(chat).tested = true;
        return;
      }
      const choice = a.kind === "dispatch" ? a.choice : undefined;
      if (a.kind === "dispatch") {
        const doing = `${chat}/${key}`;
        const since = (!anyway && waitingRef.current.get(doing)?.since) || Date.now();
        const hold = holdBack(a, doing, since);
        // You can send it past a limit, but not into a turn that runs.
        if (hold && (!anyway || hold.busy)) {
          waitingRef.current.set(doing, { action: a, since, hold });
          mark(chat, key, "waiting", hold.why);
          return;
        }
        waitingRef.current.delete(doing);
      }
      // Worktree dispatch: branch a fresh, isolated session off the named project
      // and run the agent THERE — so it shows in the bar and gets its OWN agent,
      // instead of the named project's single agent doing work across worktrees.
      if (a.kind === "dispatch" && a.branch) {
        // RE-DISPATCH FIRST: if a worktree for this repo+branch is already open, run
        // the task THERE. Creating is only for the first dispatch — `git worktree add`
        // fails once the worktree exists, which used to sink every follow-up task
        // (post-review fixes landed nowhere and the card lied about the reason).
        const open = findWorktreeTab(a.project, a.branch);
        if (open) {
          open.controller.setMode("agent");
          linkPeers(open);
          if (!open.controller.runAgent(a.prompt, { orchestrated: true, choice })) {
            fail(`the agent in worktree "${open.name}" is still busy — stop it, then retry.`);
            return;
          }
          watchDispatched(open.id, chat);
          onSelect(open.id);
          rememberDispatch(open.name, open.controller.getCwd());
          mark(chat, key, "done");
          return;
        }
        const src = resolveProject(a.project, "idle");
        if (!src) {
          fail(`no project in this chat matches "${a.project}" — add the repo, then retry.`);
          return;
        }
        if (!onCreateWorktree) {
          fail("worktree creation is unavailable in this window.");
          return;
        }
        const place = placeOf(a);
        makingRef.current.add(place);
        const wt = await onCreateWorktree(src.id, a.branch, chat).finally(() => makingRef.current.delete(place));
        if (!wt || "error" in wt) {
          fail(`couldn't create worktree "${a.branch}" in ${src.name}: ${wt ? wt.error : "unknown error"}`);
          return;
        }
        createdRef.current = [...createdRef.current, wt];
        wt.controller.setMode("agent");
        linkPeers(wt);
        wt.controller.runAgent(a.prompt, { orchestrated: true, choice });
        watchDispatched(wt.id, chat);
        onSelect(wt.id);
        rememberDispatch(wt.name, wt.controller.getCwd());
        mark(chat, key, "done");
        return;
      }

      // cancel/review may carry a branch to pin down WHICH worktree they mean —
      // "feat-x" can exist in both the fe and be repo, and by name alone the target
      // was a coin flip. With a branch the match is exact; without one, fall back to
      // name resolution as before.
      const byBranch = a.kind !== "dispatch" && a.branch ? findWorktreeTab(a.project, a.branch) : undefined;
      if (a.kind !== "dispatch" && a.branch && !byBranch) {
        fail(`no open worktree for "${a.project}" on branch "${a.branch}" — open it, then retry.`);
        return;
      }
      const p = byBranch ?? resolveProject(a.project, a.kind === "cancel" ? "running" : "idle");
      if (!p) {
        fail(`no project in this chat matches "${a.project}" — add it, then retry.`);
        return;
      }
      if (a.kind === "dispatch") {
        p.controller.setMode("agent");
        linkPeers(p);
        // runAgent refuses (returns false) when that agent is already busy — an
        // orchestrated dispatch never preempts. Surface it instead of dropping it
        // silently (that's how QA fixes went missing before).
        const ok = p.controller.runAgent(a.prompt, { orchestrated: true, choice });
        if (!ok) {
          fail(`the agent in "${p.name}" is still busy — stop it, then retry.`);
          return;
        }
        watchDispatched(p.id, chat);
        rememberDispatch(p.name, p.controller.getCwd());
      } else if (a.kind === "review") {
        // Fire the independent built-in review agent on this project's diff.
        void p.controller.requestReview();
      } else {
        // Stop every agent the action names. Cancelling is idempotent, so hitting
        // an already-idle tab costs nothing, and a partial stop is the worse
        // failure by far: it reads as "cancelled" while the work keeps running.
        const targets = findAllTabs(a.project, a.branch);
        for (const t of targets.length ? targets : [p]) t.controller.cancelAgent();
      }
      onSelect(p.id);
      mark(chat, key, "done");
  };

  /** Whose models a task can have: those of the CLI that its project runs. */
  const modelsOf = (a: OrchestratorAction): "claude" | "codex" | "both" => {
    const own = ((a.branch && findWorktreeTab(a.project, a.branch)) || resolveProject(a.project, "idle"))?.controller.ownProvider();
    return own === "acp-codex" ? "codex" : own === "claude" && settings.taskChoice.codex ? "both" : "claude";
  };

  const chosen = (key: string, a: OrchestratorAction): OrchestratorAction => (a.kind === "dispatch" && choices[key] ? { ...a, choice: choices[key] } : a);

  /** Run a confirmed action exactly once. The guard is the whole point: worktree
   *  dispatch is async, so between the click and the result there is a window in
   *  which the card still looks unconfirmed. Re-clicking it (or "Run all") used to
   *  start a second, third, … dispatch of the same task — each one adopting the
   *  same worktree as a fresh tab with its own agent, so eight agents ended up
   *  editing one directory. */
  const runAction = async (key: string, a: OrchestratorAction, anyway = false) => {
    const chat = chatId;
    const doing = `${chat}/${key}`;
    if (inFlightRef.current.has(doing)) return;
    inFlightRef.current.add(doing);
    // It keeps its place in the queue until it goes, or fails before that.
    const queued = waitingRef.current.get(doing);
    mark(chat, key, "running");
    try {
      await execAction(chat, key, a, anyway);
    } catch (e) {
      mark(chat, key, "error", String(e));
    } finally {
      if (queued && waitingRef.current.get(doing) === queued) waitingRef.current.delete(doing);
      inFlightRef.current.delete(doing);
    }
  };

  // Send what waited, once its time has come. A chat that is not open sends its own
  // when you go back to it, as its projects may be closed.
  const sendWaiting = useRef(() => {});
  sendWaiting.current = () => {
    for (const [doing, w] of waitingRef.current) {
      if (!doing.startsWith(`${chatId}/`) || w.hold.stuck) continue;
      const key = doing.slice(chatId.length + 1);
      const hold = holdBack(w.action, doing, w.since);
      if (!hold) void runAction(key, w.action);
      else if (hold.why !== w.hold.why) {
        w.hold = hold;
        mark(chatId, key, "waiting", hold.why);
      }
    }
  };
  useEffect(() => {
    const t = setInterval(() => sendWaiting.current(), 1000);
    return () => clearInterval(t);
  }, []);

  const dismissAction = useCallback((key: string) => {
    waitingRef.current.delete(`${chatIdRef.current}/${key}`);
    setActionState((s) => ({ ...s, [key]: "dismissed" }));
  }, []);

  /** Resolve the open worktree/project a QA item refers to (by branch, then
   *  project name). Worktree tabs are named after the sanitized branch. */
  const resolveByBranch = useCallback(
    (item: QaItem): ProjectRef | undefined => {
      // Worktree tabs are named after the SANITIZED branch (slashes → dashes, see
      // App.createWorktree), so compare on that canonical form — "fix/x" must match
      // its "fix-x" tab. But the branch alone isn't unique across repos: a branch
      // worktree may exist in a DIFFERENT repo (e.g. a backend-only fix has a BE
      // worktree but no FE one). So scope the branch match to THIS item's project
      // repo (via cwd), and only then fall back to the project's base checkout.
      const proj = item.project?.toLowerCase().trim();
      const branch = item.branch ? norm(item.branch) : "";
      // 1. A worktree of THIS project, on the branch.
      if (branch && proj) {
        const wt = tabs.find((p) => {
          const n = norm(p.name);
          return (n === branch || n.includes(branch)) && p.controller.getCwd().toLowerCase().includes(proj);
        });
        if (wt) return wt;
      }
      // 2. The project's base checkout (its own tab).
      if (proj) {
        const base =
          tabs.find((p) => p.name.toLowerCase().trim() === proj) ??
          tabs.find((p) => p.name.toLowerCase().includes(proj));
        if (base) return base;
      }
      // 3. Last resort: any tab on the branch (branch given but project absent).
      if (branch) {
        return tabs.find((p) => norm(p.name) === branch) ?? tabs.find((p) => norm(p.name).includes(branch));
      }
      return undefined;
    },
    [tabs],
  );

  /** Reviewer finished: batch the outcomes into fresh dispatches — declines (and
   *  approvals that carry a note) become a fix task on that feature's branch agent;
   *  clean approvals and skips do nothing. Then post a summary to the chat. */
  const finishQa = useCallback(
    (results: QaResult[], items: QaItem[], chat: string, checks?: QaChecks) => {
      const byId = new Map(items.map((i) => [i.id, i]));
      const cleaned: string[] = [];
      const failed: string[] = [];
      const later: { action: "dispatch"; project: string; prompt: string }[] = [];
      const autoClean = settings.workspace.autoClean;
      // Several QA items usually live on the SAME worktree (one branch, many
      // tickets). Dispatching them one-by-one only landed the FIRST — the agent
      // was then busy and every later orchestrated runAgent was refused. So
      // group all fix prompts per tab and send ONE combined dispatch.
      const perTab = new Map<string, { tab: ProjectRef; prompts: string[]; titles: string[] }>();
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
          const points = checks?.items[r.id];
          const problems = checks?.problems?.[r.id] ?? [];
          const fine = steps.flatMap((_, n) => (ticked(r, points, n) ? [n + 1] : []));
          const failing = (points ?? []).flatMap((p, n) => (p.state === "failed" && !ticked(r, points, n) ? [p.by === "browser" ? `\n\nAn agent tried step ${n + 1} in a browser and it failed: ${p.output}${p.at !== undefined && checks?.videos?.[r.id] ? ` It is at ${p.at} s in the video ${checks.videos[r.id]}` : ""}` : `\n\nThe check of step ${n + 1} failed. The command:\n${p.command}\nWhat it printed:\n${p.output || "(nothing)"}`] : []));
          prompt = `The feature "${item.title}" did NOT pass QA.${notes ? ` Problem: ${notes}.` : ""}${shots} Fix it completely. What was being checked: ${checked}${fine.length ? ` These steps were fine: ${fine.join(", ")}.` : ""}${failing.join("")}${problems.length ? `\n\nThe pages also reported by themselves, which may have to do with it:\n${problems.join("\n")}` : ""}`;
        } else if (r.verdict === "approve" && (notes || r.images?.length)) {
          prompt = `The feature "${item.title}" passed QA with one note: ${notes || "see the screenshots"}.${shots} Apply that tweak and nothing else.`;
        }
        if (prompt) {
          // What was tried together is fixed in its own branch, never in another one.
          const tab = item.runIn ? findWorktreeTab(item.project ?? "", item.branch ?? "") : resolveByBranch(item);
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
        // CLEAN approve (no fix follow-up) → optionally auto-remove its worktree.
        if (r.verdict === "approve" && !item.runIn && autoClean === "onApprove" && onCloseProject) {
          const tab = resolveByBranch(item);
          if (tab && item.branch) {
            onCloseProject(tab.id);
            cleaned.push(item.title);
          }
        }
      }
      const dispatched: string[] = [];
      for (const { tab, prompts, titles } of perTab.values()) {
        const prompt =
          prompts.length === 1
            ? prompts[0]
            : `QA produced ${prompts.length} fixes — do ALL of them:\n\n` +
              prompts.map((p, i) => `${i + 1}. ${p}`).join("\n\n");
        tab.controller.setMode("agent");
        if (tab.controller.runAgent(prompt, { orchestrated: true })) {
          watchDispatched(tab.id, chat);
          dispatched.push(...titles);
        } else {
          later.push({ action: "dispatch", project: tab.name, prompt });
        }
      }
      // The summary doubles as the orchestrator's ONLY record of the QA: it
      // reads the chat history, so verdicts AND the reviewer's notes must be in
      // it (they used to vanish — the orchestrator never saw the notes).
      const lines = results
        .map((r) => {
          const item = byId.get(r.id);
          if (!item) return null;
          const v = r.verdict === "approve" ? "✓ approve" : r.verdict === "decline" ? "✗ decline" : "no verdict";
          const notes = r.notes?.trim();
          const n = pointsIn(item).length;
          const done = Array.from({ length: n }, (_, i) => ticked(r, checks?.items[r.id], i)).filter(Boolean).length;
          return `- **${item.title}** — ${v}${done ? ` · ${done} of ${n} steps ticked` : ""}${notes ? ` · note: ${notes}` : ""}`;
        })
        .filter(Boolean)
        .join("\n");
      const summary =
        `🔍 _(automated system note — not an orchestrator reply)_ QA finished:\n${lines || "- (no results)"}` +
        (dispatched.length ? `\n\n🚀 Dispatched fixes: ${dispatched.join(", ")}.` : "") +
        (failed.length ? `\n\n⚠️ NOT dispatched: ${failed.join(", ")}.` : "") +
        (cleaned.length ? `\n\n🧹 Cleaned up worktrees: ${cleaned.join(", ")}.` : "") +
        (later.length ? `\n\nThese agents are at work. Confirm their fixes, and they go when each has finished.\n\`\`\`octo-actions\n${JSON.stringify(later)}\n\`\`\`` : "");
      append(chat, [{ role: "assistant", content: summary }]);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the helpers read refs
    [resolveByBranch, settings.workspace.autoClean, onCloseProject],
  );

  /** Resolve which open project a feature's BACKEND should run from: prefer a
   *  worktree on the SAME branch that belongs to the backend repo (matched via its
   *  working dir), else fall back to the backend repo's base project. */
  const resolveBackend = useCallback(
    (item: QaItem): ProjectRef | undefined => {
      const be = item.backend?.project?.toLowerCase().trim();
      if (!be) return undefined;
      // Match on the SANITIZED branch (slashes → dashes) so the backend worktree is
      // actually found; the raw "fix/x" never equalled its "fix-x" tab name, which
      // silently ran the backend from its base (dev) branch instead. Prefer the
      // backend's OWN branch when the ticket spans repos with different branch names
      // (e.g. BE feat/rental-booking-… vs FE feat/rental-notes-…).
      const branch = norm(item.backend?.branch || item.branch || "");
      if (branch) {
        const wt = tabs.find((p) => {
          const n = norm(p.name);
          const cwd = p.controller.getCwd().toLowerCase();
          return (n === branch || n.includes(branch)) && cwd.includes(be);
        });
        if (wt) return wt;
      }
      return (
        tabs.find((p) => p.name.toLowerCase().trim() === be) ??
        tabs.find((p) => p.name.toLowerCase().includes(be))
      );
    },
    [tabs],
  );

  /** The open project a QA item runs in. */
  const qaTab = useCallback(
    (item: QaItem): ProjectRef => {
      const tab = item.runIn ? findWorktreeTab(item.project ?? "", item.runIn) : resolveByBranch(item);
      if (tab) return tab;
      throw new Error(
        `No open project/worktree for "${item.project}"` +
          (item.branch ? ` (branch "${item.runIn ?? item.branch}")` : "") +
          ". Open it in OctoShell, then retry.",
      );
    },
    [findWorktreeTab, resolveByBranch],
  );

  const startBackend = useCallback(
    async (item: QaItem): Promise<{ url?: string; warning?: string }> => {
      if (!item.backend) throw new Error("This item has no backend configured.");
      const tab = resolveBackend(item);
      const wantBranch = item.backend.branch || item.branch;
      if (!tab) {
        throw new Error(
          `No open project/worktree for backend "${item.backend.project}"` +
            (wantBranch ? ` (branch "${wantBranch}")` : "") +
            ". Open it in OctoShell, then retry.",
        );
      }
      const cwd = tab.controller.getCwd();
      // A user-pinned dev command wins over the orchestrator's guess.
      const command = projectConfigStore.get(cwd).dev || item.backend.command;
      const { url, error } = await serviceStore.start({ name: `${tab.name} (backend)`, cwd, command });
      if (error) throw new Error(`${error} The Services panel can stop it.`);
      // LOUD fallback: a branch was expected but we resolved to a base checkout.
      const warning =
        wantBranch && !isWorktreeCwd(cwd)
          ? `⚠️ Backend started from the BASE checkout (${tab.name}), not a worktree for "${wantBranch}". If that branch isn't merged into base yet, its new API is MISSING and the QA will test stale code. Open the backend worktree (or set backend.branch), then restart this server.`
          : undefined;
      return { url, warning };
    },
    [resolveBackend],
  );

  qaChecks.place = (item): Place => {
    const tab = qaTab(item);
    const cwd = tab.controller.getCwd();
    // From the base checkout they would prove things about other code.
    if (item.branch && !isWorktreeCwd(cwd)) throw new Error(`The worktree of "${item.runIn ?? item.branch}" is not open, so there is nothing to check it in.`);
    const command = projectConfigStore.get(cwd).dev || item.startCommand;
    return {
      cwd, remade: !!item.runIn,
      start: command ? () => serviceStore.start({ name: tab.name, cwd, command }) : undefined,
      backend: item.backend && (() => startBackend(item).then(({ warning }) => ({ error: warning }))),
    };
  };

  /** Open the floating QA window for these items, wiring server-start (both the
   *  feature's own server and any backend it needs) and the finish handler. */
  const startQa = useCallback(
    (passed: QaItem[], sessionId?: string) => {
      // Every QA runs as a history session. Reopening one uses the items it was
      // saved with (ids included), so the verdicts restored below still line up.
      const sid = sessionId ?? qaHistory.add({ items: passed });
      const session = qaHistory.get(sid);
      const items = session?.items ?? passed;
      void openQaWindow(items, {
        onStartServer: async (item, role) => {
          if (role === "backend") return startBackend(item);
          const tab = qaTab(item);
          const cwd = tab.controller.getCwd();
          const command = projectConfigStore.get(cwd).dev || item.startCommand;
          if (!command) {
            throw new Error(
              `No start command for "${item.title}". Set a dev script (right-click the project → Project scripts) or add startCommand to the QA block.`,
            );
          }
          const { url, error } = await serviceStore.start({ name: tab.name, cwd, command });
          if (error) throw new Error(`${error} The Services panel can stop it.`);
          const warning =
            item.branch && !isWorktreeCwd(cwd)
              ? `⚠️ Started from the BASE checkout (${tab.name}), not a worktree for "${item.branch}". You may be testing stale code — open the feature's worktree, then restart this server.`
              : undefined;
          return { url, warning };
        },
        onClosed: (results) => {
          qaHistory.setResults(sid, results);
          finishQa(results, items, chatId, qaChecks.get(sid));
        },
        checks: {
          get: () => qaChecks.get(sid),
          subscribe: qaChecks.subscribe,
          logins: () => qaChecks.logins(sid),
          act: ({ act, login }) => {
            if (act === "write") void qaChecks.write(sid);
            else if (act === "run") void qaChecks.run(sid);
            else if (act === "try") void qaChecks.tryIt(sid, login);
            else if (act === "stop") qaChecks.stop(sid);
            else qaChecks.reply(sid, act === "yes");
          },
        },
      }, session?.results ?? undefined);
    },
    [qaTab, startBackend, finishQa, chatId],
  );

  useEffect(() => registerQaOpener((id) => startQa(qaHistory.get(id)?.items ?? [], id)), [startQa]);

  /** Let a watched chat go on by itself, up to a number of steps. */
  const goOn = (text: string) => {
    if (run.steps >= MAX_AUTO_STEPS) {
      run.watched.clear();
      append(chatId, [
        {
          role: "assistant",
          content: `⏹️ Stopped live watch (limit of ${MAX_AUTO_STEPS} automatic steps). Say "continue" if you want more.`,
        },
      ]);
      return;
    }
    run.steps += 1;
    run.asked = true;
    void ask(`👁 (live watch) ${text}`);
  };

  /** Watched agents finished a turn — ping the assistant to continue the plan. */
  const continueAfterAgents = (names: string[], offerQa: boolean) => {
    // Keep this message SHORT — the agent's actual report lives in the freshly
    // rebuilt system digest below (which never accumulates), so embedding it
    // here would bloat the thread every turn (and overflow the CLI prompt).
    const who = names.length === 1 ? `The agent in "${names[0]}" finished a turn. Read its latest report` : `The agents in ${names.map((n) => `"${n}"`).join(", ")} finished a turn. Read their latest reports`;
    goOn(
      `${who} in the projects context, TRUST it, and advance the plan: dispatch ONLY the real next step — or, if everything is complete, reply briefly to the user WITHOUT an actions block.${offerQa ? ` 👁 (review agents) ${OFFER_QA}` : ""}`,
    );
  };

  // "QA this worktree" from a project's right-click menu. The orchestrator gets the
  // worktree's task journal and answers with a one-item octo-qa block, which lands
  // in QA history like any other.
  useEffect(
    () =>
      registerQaRequester((r) => {
        const journal =
          r.journal.trim() ||
          "(No task journal was recorded for this worktree. Work out what it does from its branch name, commits and diff before writing the checks.)";
        const where = r.branch ? `worktree "${r.project}" (branch "${r.branch}")` : `project "${r.project}"`;
        void ask(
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
      }),
    [ask],
  );

  // Every QA block the orchestrator writes goes into QA history as it arrives, so
  // it stays reachable from the header after the chat scrolls on or is replaced.
  // Keyed by the message text: re-rendering, or switching back to this chat, finds
  // the session it already made.
  useEffect(() => {
    for (const msg of messages) {
      if (msg.role !== "assistant") continue;
      const { items } = parseQa(parseActions(msg.content).clean);
      if (!items.length) continue;
      const key = qaKey(msg.content);
      const known = qaHistory.getSnapshot().some((s) => s.key === key);
      const id = qaHistory.add({ items, key });
      // Once this render is over, when a worktree made for it is among the projects.
      if (!known && msg === messages[messages.length - 1]) setTimeout(() => qaChecks.auto(id), 500);
    }
  }, [messages]);

  // Auto-run proposed actions (when enabled) and detect plan completion. Runs on
  // every new assistant message; each action fires at most once (freshRef).
  useEffect(() => {
    const i = messages.length - 1;
    const m = messages[i];
    if (!m || m.role !== "assistant") return;
    const { actions } = parseActions(m.content);

    if (autoRun && freshRef.current.delete(`${chatId}:${i}`)) {
      actions.forEach((a, j) => {
        if (!actionState[`${i}:${j}`]) void runAction(`${i}:${j}`, a);
      });
    }

    // A watch continuation that proposes no new step usually just means "nothing
    // more to dispatch right now". Only treat it as plan-complete when NO watched
    // agent is still running — otherwise the agents still in flight must stay in
    // the watch set so their completion re-pings us. (Clearing it unconditionally
    // here was the bug where remaining parallel agents finished into silence.)
    if (run.asked && !thinking) {
      run.asked = false;
      if (actions.length === 0) {
        const stillRunning = [...run.watched].some((id) => tabs.some((t) => t.id === id && working(t)));
        if (!stillRunning) {
          run.watched.clear();
          run.steps = 0;
        }
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the helpers read refs
  }, [messages, thinking, autoRun, actionState, tabs]);

  // Live watch: when a watched agent goes busy→idle, continue the plan. No dep
  // array — it inspects the freshest snapshots on each render (the snapshot store
  // re-renders us whenever an agent's busy state flips).
  useEffect(() => {
    const finished: string[] = [];
    for (const p of tabs) {
      if (!run.watched.has(p.id)) continue;
      // Read the controller LIVE, not the render-time `snaps` map. A dispatch is
      // fired from the auto-run effect in THIS SAME commit, and runAgent flips
      // agentBusy synchronously — but `snaps` was captured before that and still
      // says idle. Combined with watchDispatched's optimistic prev=true, the stale
      // map manufactured a busy→idle edge the instant a task was sent, so every
      // dispatch was immediately followed by a continuation about the PREVIOUS
      // turn ("the dispatch didn't execute, re-sending" → "couldn't dispatch:
      // agent busy"). The orchestrator was permanently one step behind.
      // Its tests and its review are part of the task: one message for all of it.
      const busy = working(p);
      const prev = run.busy.get(p.id) ?? false;
      // Preserve a busy→idle edge we can't act on yet: while the orchestrator is
      // mid-turn (thinking) we can't fire a continuation, so DON'T overwrite prev
      // — otherwise the edge is lost and that agent's completion goes unnoticed.
      // When thinking clears, this effect re-runs and the edge fires then.
      if (prev && !busy && thinking) continue;
      run.busy.set(p.id, busy);
      if (prev && !busy && liveWatch) finished.push(p.name);
    }
    const tested = run.tested && !thinking;
    if (tested) run.tested = false;
    if (finished.length) continueAfterAgents(finished, takeOffer()); // one for all that settled
    else if (tested && liveWatch) goOn(`The 🧪 note above says how the pull requests did together. ${FIX}`);
  });

  // Record every finished agent turn into workspace memory. Separate from live
  // watch on purpose: that only tracks agents the orchestrator dispatched, while
  // memory should capture ALL work — including tasks the user ran by hand, which
  // are exactly the ones nothing else in the app remembers. It counts ended turns
  // rather than watching for idle: with a message queued the agent never is.
  const memTurnsRef = useRef(new Map<string, number>());
  const memSeenRef = useRef(new Set<string>());
  useEffect(() => {
    if (!settings.memory.enabled) return;
    for (const p of all) {
      const snap = snaps.get(p.id);
      if (!snap) continue;
      const prev = memTurnsRef.current.get(p.id) ?? snap.agentTurns;
      memTurnsRef.current.set(p.id, snap.agentTurns);
      if (snap.agentTurns === prev) continue;
      const report = lastAgentReport(snap.blocks);
      if (!report) continue;
      // A turn that ends without producing a new report (cancelled, or a no-op)
      // must not re-store the previous one on every settle.
      const key = `${p.id}:${report.at}`;
      if (memSeenRef.current.has(key)) continue;
      memSeenRef.current.add(key);
      const cwd = snap.cwd || "";
      memoryStore.remember({
        kind: "report",
        project: p.name,
        branch: isWorktreeCwd(cwd) ? p.name : null,
        cwd,
        text: truncate(report.text, 4000),
        createdAt: report.at,
      });
    }
  });

  // Record review verdicts. Kept separate from reports because a verdict is a
  // judgement about the work ("this was blocked because X"), which is what a
  // later "did we ever hit this problem?" question needs — and it's ranked higher.
  const memVerdictRef = useRef(new Set<string>());
  useEffect(() => {
    if (!settings.memory.enabled) return;
    for (const p of all) {
      const rev = p.controller.review.getSnapshot();
      if (!rev.active || rev.busy || !rev.verdict) continue;
      const summary = rev.verdict.summary?.trim();
      if (!summary) continue;
      const key = `${p.id}:${rev.verdict.blocking ? "block" : "pass"}:${summary.slice(0, 80)}`;
      if (memVerdictRef.current.has(key)) continue;
      memVerdictRef.current.add(key);
      const cwd = p.controller.getCwd();
      memoryStore.remember({
        kind: "review",
        project: p.name,
        branch: isWorktreeCwd(cwd) ? p.name : null,
        cwd,
        text: `Review ${rev.verdict.blocking ? "BLOCKED" : "PASSED"}: ${summary}`,
        meta: { blocking: rev.verdict.blocking },
      });
    }
  });

  // QA handoff (event-driven): when the review agent is enabled and EVERY active
  // review has finished with no blocking findings, ping the orchestrator ONCE to
  // offer QA. A blocking finding (or a review still running) holds the gate — the
  // user resolves it in the project's Review view first. No dep array: it reads the
  // freshest review snapshots (the review store re-renders us on every change).
  const offeredRef = useRef(new Set<string>());
  /** Whether QA is to be offered now. Answers yes once for the same reviews. */
  const takeOffer = (): boolean => {
    if (!settings.reviewAgent.enabled) return false;
    // Live, like the watch: it may ask in the same breath as the last one ends.
    const of = (p: ProjectRef) => p.controller.review.getSnapshot();
    // One that runs again, is gone or blocks can be offered again when it passes.
    for (const p of all) if (!aggregateReviews([of(p)]).readyForQa) offeredRef.current.delete(p.id);
    const passed = tabs.filter((p) => of(p).active).map((p) => p.id);
    const unproven = tabs.some((p) => { const s = p.controller.getSnapshot(); return !!s.agentChecking || s.agentChecked?.tests === "failed"; });
    if (thinking || unproven || !aggregateReviews(tabs.map(of)).readyForQa || passed.every((id) => offeredRef.current.has(id))) return false;
    passed.forEach((id) => offeredRef.current.add(id));
    return true;
  };
  useEffect(() => {
    if (takeOffer()) void ask(`👁 (review agents) ${OFFER_QA}`);
  });

  // Route every project's per-block "Ask AI" button to this one assistant.
  useEffect(() => {
    for (const p of all) {
      // Stop pressed on this agent → drop it from live watch so the busy→idle edge
      // the cancel produces doesn't fire a continuation that re-drives it.
      p.controller.onUserStopped = () => {
        for (const r of runsRef.current.values()) {
          r.watched.delete(p.id);
          r.busy.set(p.id, false); // consume the pending edge
        }
      };
      p.controller.onAskAi = (block: CommandBlock) => {
        onSelect(p.id);
        const q =
          block.status === "error"
            ? `In project "${p.name}" this command failed (exit ${block.exitCode}). What went wrong and how do I fix it?\n\n$ ${block.command}\n${truncate(block.outputText)}`
            : `In project "${p.name}", explain this output:\n\n$ ${block.command}\n${truncate(block.outputText)}`;
        runOf(chatIdRef.current).steps = 0;
        void ask(q);
      };
    }
  }, [all, ask, onSelect]);

  // How many watched agents are currently working — the compact live status.
  const watchingNow = liveWatch
    ? tabs.filter((p) => run.watched.has(p.id) && working(p)).length
    : 0;
  const watchStep = run.steps;
  // Anything in flight to stop: the orchestrator is thinking or any agent is busy.
  const anyAgentBusy = tabs.some((p) => atWork(snaps.get(p.id)));
  const canStop = thinking || anyAgentBusy;

  // Session spend brake. Costs accumulate per agent only when billed per-token
  // (API key); on a subscription costUsd stays 0, so the brake is effectively
  // inert there (documented in Settings).
  const totalCostUsd = all.reduce((sum, p) => sum + (snaps.get(p.id)?.agentTokens?.costUsd ?? 0), 0);
  const spendLimit = settings.spendLimitUsd;
  const overSpend = spendLimit != null && totalCostUsd >= spendLimit;
  overSpendRef.current = overSpend;
  useEffect(() => {
    if (overSpend && !spendTrippedRef.current) {
      spendTrippedRef.current = true;
      stopAll(true);
      setMessages((m) => [
        ...m,
        {
          role: "assistant",
          content: `🛑 You hit the session cost limit ($${spendLimit?.toFixed(2)} / session, current $${totalCostUsd.toFixed(2)}). Stopped the orchestrator + agents. Raise or remove the limit in Settings to continue.`,
        },
      ]);
    } else if (!overSpend) {
      spendTrippedRef.current = false; // re-arm when back under (e.g. limit raised)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the helpers read refs
  }, [overSpend, spendLimit, totalCostUsd]);

  // Agents panel: tag each project with its status, count per status (for the
  // filter tabs), then filter + float the important ones up (waiting → active → error →
  // done → idle). Idle rows render dimmed so the working ones read first.
  const agentRows = tabs.map((p) => ({ p, status: statusOf(snaps.get(p.id)) }));
  const agentCounts = agentRows.reduce(
    (acc, r) => ((acc[r.status] += 1), acc),
    { waiting: 0, active: 0, error: 0, done: 0, idle: 0 } as Record<AgentStatus, number>,
  );
  const visibleAgents = agentRows
    .filter((r) => agentFilter === "all" || r.status === agentFilter)
    .sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status]);
  const agentTabs: { id: AgentStatus | "all"; label: string; count: number }[] = [
    { id: "all", label: "All", count: agentRows.length },
    { id: "waiting", label: "Waiting for you", count: agentCounts.waiting },
    { id: "active", label: "Working", count: agentCounts.active },
    { id: "error", label: "Error", count: agentCounts.error },
    { id: "done", label: "Done", count: agentCounts.done },
    { id: "idle", label: "Idle", count: agentCounts.idle },
  ];

  const commands = pick !== null && aiProvider === "claude" ? matchCommands(input, commandsRef.current) : [];
  const picked = commands.length ? Math.min(pick!, commands.length - 1) : -1;
  const accept = (i: number) => {
    setInput(commands[i].name);
    setPick(null);
  };
  /** Keys the open command list takes, as in an agent's input. */
  const listKey = (e: React.KeyboardEvent): boolean => {
    if (picked < 0) return false;
    const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
    if (step) setPick((picked + step + commands.length) % commands.length);
    // A command typed in full is sent; one picked from the list is written first.
    else if (e.key === "Tab" || (e.key === "Enter" && commands[picked].name !== input)) accept(picked);
    else if (e.key === "Escape") setPick(null);
    else return false;
    e.preventDefault();
    return true;
  };

  return (
    <aside
      className="flex shrink-0 flex-col gap-2 overflow-hidden rounded-xl border border-edge bg-panel p-2"
      style={{ width }}
    >
      {/* Title, then a compact single-row button strip beneath it. */}
      <div className="px-1">
        <div className="flex items-center gap-1.5">
          <span className="text-grad text-sm font-semibold">Orchestrator</span>
          {thinking && <WorkingNode />}
        </div>
        {/* One panel split by a single centre divider: Strategy (the primary
            planning entry) on the left, the run-controls cluster on the right,
            reading as two glued panels joined by that vertical line. In a narrow
            panel (232px is the least) Strategy has the first line to itself, and
            the rest are one line below it, as icons where the words do not fit. */}
        <div className="@container/side mt-1 overflow-hidden rounded-lg border border-edge bg-card">
        <div className="flex items-stretch @max-[25rem]/side:flex-col">
          {onOpenStrategy && (
            <div className="flex items-center px-1 py-1 @max-[25rem]/side:*:flex-1 @max-[25rem]/side:*:justify-center">
              <button
                onClick={onOpenStrategy}
                title="Strategy Mode — plan complex work with a moderated multi-agent discussion before coding"
                className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-semibold text-accent hover:bg-accent/15"
              >
                <Neon src={strategyIcon} className="h-6 w-6 object-contain" />
                Strategy
              </button>
            </div>
          )}
          <div className="w-px self-stretch bg-edge @max-[25rem]/side:h-px @max-[25rem]/side:w-auto" />
          <div className="flex min-w-0 flex-1 flex-wrap items-center justify-end gap-1 px-1.5 py-1 @max-[25rem]/side:flex-nowrap">
          <button
            onClick={() => stopAll()}
            disabled={!canStop}
            title="Stop everything — orchestrator + all agents (like Escape)"
            className={`inline-flex h-6 items-center gap-1 rounded-sm border border-transparent px-1.5 text-[10px] font-semibold ${
              canStop
                ? "bg-red-500/25 text-red-200 hover:bg-red-500/35"
                : "border border-edge text-muted/50"
            }`}
          >
            <StopIcon /> <span className="@max-[17.5rem]/side:hidden">Stop</span>
          </button>
          <QaHistoryButton onOpen={(s) => startQa(s.items, s.id)} />
          <button
            onClick={() => {
              setChatSearch("");
              setSessionMenu(true);
            }}
            title="Chats — new chat + switch/search existing"
            className="inline-flex h-6 items-center gap-1 rounded-sm border border-accent/50 px-1.5 text-[10px] text-muted hover:bg-accent/15 hover:text-gray-200"
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="url(#chat-grad)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4 shrink-0" aria-hidden>
              <defs>
                <linearGradient id="chat-grad" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="0" y2="24">
                  <stop offset="0%" style={{ stopColor: "var(--icon-from)" }} />
                  <stop offset="100%" style={{ stopColor: "var(--icon-to)" }} />
                </linearGradient>
              </defs>
              <path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z" />
            </svg>
            {sessions.length}
          </button>
          <button
            onClick={() => setAutoRun((v) => !v)}
            title={autoRun ? "Auto-run: actions run without confirmation" : "Confirm: every action needs a click"}
            className={`inline-flex h-6 items-center gap-1 rounded-sm border border-transparent px-1.5 text-[10px] font-medium ${
              autoRun ? "bg-amber-500/20 text-amber-300" : "text-muted hover:bg-edge/50 hover:text-gray-200"
            }`}
          >
            {autoRun ? <AutoIcon /> : <ConfirmIcon />} <span className="@max-[17.5rem]/side:hidden">{autoRun ? "Auto" : "Confirm"}</span>
          </button>
          <button
            onClick={() => setLiveWatch((v) => !v)}
            title={
              liveWatch
                ? "Live watch: continues on its own when an agent finishes"
                : "Live watch off"
            }
            className={`inline-flex h-6 min-w-0 items-center gap-1 rounded-sm border border-transparent px-1.5 text-[10px] font-medium ${
              liveWatch ? "bg-emerald-500/20 text-emerald-300" : "text-muted hover:bg-edge/50 hover:text-gray-200"
            }`}
          >
            {liveWatch && watchingNow > 0 && <WorkingNode />}
            <WatchIcon />
            <span className="truncate @max-[17.5rem]/side:hidden">
              {liveWatch
                ? watchingNow > 0
                  ? `${watchingNow} working${watchStep > 0 ? ` · #${watchStep}` : ""}`
                  : "Watch"
                : "Watch"}
            </span>
          </button>
          </div>
        </div>
        </div>
      </div>

      {/* Chats modal — new chat at the top, searchable list below (replaces the
          old clipped dropdown). */}
      {sessionMenu && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          onClick={() => setSessionMenu(false)}
        >
          <div
            className="flex max-h-[70vh] w-full max-w-md flex-col overflow-hidden rounded-xl border border-edge bg-panel shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center gap-2 border-b border-edge px-3 py-2">
              <span className="text-sm font-semibold text-gray-100">Chats</span>
              <span className="text-[11px] text-muted">{sessions.length}</span>
              <button
                onClick={() => setSessionMenu(false)}
                aria-label="Close the list of chats"
                className="ml-auto rounded-sm px-2 py-0.5 text-sm text-muted hover:bg-edge hover:text-gray-200"
              >
                <CloseIcon />
              </button>
            </div>
            <button
              onClick={() => { setSessionMenu(false); onPickNew(); }}
              className="flex items-center gap-2 border-b border-edge px-3 py-2.5 text-left text-sm font-medium text-accent hover:bg-edge/50"
            >
              <PlusIcon /> New chat
            </button>
            <div className="border-b border-edge p-2">
              <input
                value={chatSearch}
                onChange={(e) => setChatSearch(e.target.value)}
                autoFocus
                placeholder="Search chats…"
                className="w-full rounded-lg border border-edge bg-card px-3 py-1.5 text-sm text-gray-100 outline-hidden placeholder:text-muted focus:border-accent"
              />
            </div>
            <ul className="min-h-0 flex-1 overflow-y-auto py-1">
              {sessions
                .filter((s) => (s.title || "New chat").toLowerCase().includes(chatSearch.toLowerCase().trim()))
                .map((s) => {
                  const ids = s.id === chatId ? tabs.map((p) => p.id) : projectsIn(s.id);
                  const working = ids.filter((id) => atWork(snaps.get(id))).length;
                  return (
                  <li key={s.id} className="flex items-center hover:bg-edge/50">
                    <button
                      onClick={() => switchChat(s.id)}
                      className={`flex-1 truncate px-3 py-2 text-left text-sm ${s.id === chatId ? "text-accent" : "text-gray-200"}`}
                    >
                      {s.id === chatId && "● "}
                      {s.title || "New chat"}
                    </button>
                    {(working > 0 || asking.includes(s.id)) && (
                      <span className="flex shrink-0 items-center gap-1.5 text-[11px]" style={{ color: adapt(STATUS_COLOR.active, 4.5) }}>
                        <span aria-hidden className="h-1.5 w-1.5 animate-pulse rounded-full bg-current" />
                        {working > 0 ? `${working} working` : "thinking"}
                      </span>
                    )}
                    <button
                      onClick={() => deleteChat(s.id)}
                      title="Delete chat"
                      className="px-3 py-2 text-muted hover:text-red-300"
                    >
                      <CloseIcon />
                    </button>
                  </li>
                  );
                })}
              {sessions.filter((s) => (s.title || "New chat").toLowerCase().includes(chatSearch.toLowerCase().trim())).length === 0 && (
                <li className="px-3 py-6 text-center text-xs text-muted">No matching chats.</li>
              )}
            </ul>
          </div>
        </div>
      )}

      {/* Agents pane — status tabs (filter + live counts) + jump + cancel. */}
      <div className="shrink-0 overflow-hidden rounded-lg border border-edge bg-card px-2 pt-2">
        <div className="mb-1.5 flex flex-wrap items-center gap-1">
          {agentTabs.map((t) => {
            const active = agentFilter === t.id;
            // A status nobody has is no choice. The one you filter by stays, to leave it.
            if (t.count === 0 && t.id !== "all" && !active) return null;
            const dot = t.id === "all" ? null : STATUS_COLOR[t.id];
            return (
              <button
                key={t.id}
                onClick={() => setAgentFilter(t.id)}
                className={`flex items-center gap-1 rounded-sm px-1.5 py-0.5 text-[10px] font-medium transition-colors ${
                  active ? "bg-edge text-gray-100" : "text-muted hover:bg-edge/50"
                }`}
              >
                {dot && <span className="h-1.5 w-1.5 rounded-full" style={{ background: dot }} />}
                {t.label}
                <span className={active ? "text-accent" : "text-muted"}>{t.count}</span>
              </button>
            );
          })}
          <button
            onClick={() => setPane((p) => (p === "agents" ? "system" : "agents"))}
            title={pane === "agents" ? "Show this machine's CPU, memory and disk" : "Back to the agent list"}
            className={`ml-auto flex items-center gap-1 rounded-sm px-1.5 py-0.5 text-[10px] font-medium transition-colors ${
              pane === "system" ? "bg-edge text-gray-100" : "text-muted hover:bg-edge/50"
            }`}
          >
            {pane === "agents" ? <><SystemIcon /> System</> : <><ListIcon /> Agents</>}
          </button>
        </div>
        {pane === "system" ? (
          <SystemPane height={agentsPanelH} />
        ) : (
        <div className="space-y-0.5 overflow-y-auto pr-0.5" style={{ height: agentsPanelH }}>
          {visibleAgents.length === 0 && (
            <div className="px-1.5 py-2 text-[11px] text-muted">No agents here.</div>
          )}
          {visibleAgents.map(({ p, status }) => {
            const running = status === "active";
            return (
              <div
                key={p.id}
                className={`flex items-center gap-2 rounded-sm px-1.5 py-1 text-xs hover:bg-edge/50 ${
                  status === "idle" ? "opacity-55" : ""
                }`}
              >
                <span
                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${running ? "animate-pulse" : ""}`}
                  style={{ background: adapt(STATUS_COLOR[status], 2.2) }}
                />
                <button onClick={() => onSelect(p.id)} className="flex-1 truncate text-left text-gray-200">
                  {p.name}
                </button>
                {run.watched.has(p.id) && (
                  <span title="Being watched (live watch)" className="text-[10px] text-emerald-300/80">
                    <WatchIcon />
                  </span>
                )}
                {/* 10px text, so it asks for the ratio text needs rather than
                    the lower one that suits the dot above. */}
                <span className="text-[10px]" style={{ color: adapt(STATUS_COLOR[status], 4) }}>
                  {STATUS_SHORT[status]}
                </span>
                {(running || status === "waiting") && (
                  <button
                    onClick={() => p.controller.cancelAgent()}
                    title="Cancel agent"
                    className="rounded-sm px-1 text-red-300 hover:bg-red-500/20"
                  >
                    <CloseIcon />
                  </button>
                )}
              </div>
            );
          })}
        </div>
        )}
        {/* Drag to resize the agents panel vs. the chat below it. */}
        <div
          onMouseDown={(e) => {
            e.preventDefault();
            const startY = e.clientY;
            const startH = agentsPanelH;
            const onMove = (ev: MouseEvent) =>
              setAgentsPanelH(Math.max(60, Math.min(600, startH + (ev.clientY - startY))));
            const onUp = () => {
              window.removeEventListener("mousemove", onMove);
              window.removeEventListener("mouseup", onUp);
            };
            window.addEventListener("mousemove", onMove);
            window.addEventListener("mouseup", onUp);
          }}
          title="Drag to resize"
          className="group -mx-2 mt-0.5 flex h-3 cursor-row-resize items-center justify-center"
        >
          <span className="h-0.5 w-8 rounded-full bg-edge group-hover:bg-accent/60" />
        </div>
      </div>

      {/* Chat pane — log (scrolls) with the prompt pinned as its footer. */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-edge bg-card">
      <div ref={logRef} className="flex-1 space-y-3 overflow-y-auto px-2.5 py-2.5 font-chat text-sm">
        {messages.length === 0 && (
          <div className="text-muted">
            Ask me about the projects of this chat — I can see what's running in every terminal and agent.
          </div>
        )}
        {messages.map((m, i) => {
          if (m.role === "user") {
            // Live-watch continuations are internal plumbing — collapse them to a
            // tiny breadcrumb (expandable for debugging) so they aren't noise.
            if (m.content.startsWith("👁")) {
              return <WatchTick key={i} content={m.content} />;
            }
            return (
              <div
                key={i}
                className="whitespace-pre-wrap break-words rounded-lg bg-edge/35 px-3 py-2"
              >
                {m.content}
              </div>
            );
          }
          if (m.command) return <CommandBlockView key={i} text={m.content} command={m.command} />;
          const parsed = parseActions(m.content);
          const qa = parseQa(parsed.clean);
          const clean = qa.clean;
          const actions = parsed.actions;
          const pending = actions.filter((_, j) => !actionState[`${i}:${j}`]);
          return (
            <div key={i} className="px-0.5 leading-relaxed">
              {clean && <Markdown text={clean} />}
              {qa.items.length > 0 && (
                <button
                  onClick={() => startQa(qa.items, qaHistory.add({ items: qa.items, key: qaKey(m.content) }))}
                  className="mt-2 w-full rounded-sm bg-emerald-500/20 px-2 py-1.5 text-xs font-medium text-emerald-200 hover:bg-emerald-500/30"
                >
                  <QaIcon /> Open QA Mode ({qa.items.length} feature{qa.items.length > 1 ? "s" : ""})
                </button>
              )}
              {i === messages.length - 1 && !thinking && !liveWatch && noteWantsFix(m.content) && (
                <button
                  onClick={() => void ask(FIX)}
                  title="It sends the fix to the agent of the later pull request, which pushes it to that pull request. You confirm it first, unless Auto is on."
                  className="mt-2 w-full rounded-sm bg-accent/20 px-2 py-1.5 text-xs font-medium text-accent hover:bg-accent/30"
                >
                  <FixIcon /> Have the orchestrator fix it
                </button>
              )}
              {actions.length > 0 && (
                <div className="mt-2 space-y-1.5">
                  {actions.map((a, j) => {
                    const key = `${i}:${j}`;
                    return (
                      <ActionCard
                        key={key}
                        action={a}
                        state={actionState[key]}
                        reason={actionErr[key]}
                        canSend={!waitingRef.current.get(`${chatId}/${key}`)?.hold.busy}
                        choice={settings.taskChoice.enabled && a.kind === "dispatch" ? choices[key] ?? a.choice ?? NO_CHOICE : undefined}
                        models={modelsOf(a)}
                        onChoice={(c) => setChoices((all) => ({ ...all, [key]: c }))}
                        onConfirm={(anyway) => runAction(key, chosen(key, a), anyway)}
                        onDismiss={() => dismissAction(key)}
                      />
                    );
                  })}
                  {pending.length > 1 && (
                    <button
                      onClick={() =>
                        actions.forEach((a, j) => {
                          const key = `${i}:${j}`;
                          if (!actionState[key]) runAction(key, chosen(key, a));
                        })
                      }
                      className="w-full rounded-sm bg-accent/20 px-2 py-1 text-xs font-medium text-accent hover:bg-accent/30"
                    >
                      <StartIcon /> Run all ({pending.length})
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })}
        {thinking && (
          <div className="px-0.5">
            <WorkingNode />
          </div>
        )}
      </div>

      <div
        className="border-t border-edge p-2"
        onDragOver={(e) => {
          if (!dragHasFiles(e.dataTransfer)) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = "copy";
          setDropping(true);
        }}
        onDragLeave={(e) => {
          if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
          setDropping(false);
        }}
        onDrop={(e) => void onDropFiles(e)}
        onPaste={onPasteFiles}
      >
        <OrchestratorRow
          context={held[chatId]}
          idle={!thinking}
          onCompact={() => {
            void ask("/compact");
            inputRef.current?.focus();
          }}
        />
        {dropErr && (
          <div className="mb-1.5 flex items-center gap-2 rounded-sm border border-red-500/40 bg-red-500/10 px-2 py-1 text-[11px] text-red-300">
            <span className="flex-1">{dropErr}</span>
            <button onClick={() => setDropErr(null)} title="Dismiss" className="text-red-300/70 hover:text-red-200">
              <CloseIcon />
            </button>
          </div>
        )}
        {drops.length > 0 && (
          <div className="mb-1.5 flex flex-wrap gap-1.5">
            {drops.map((p, i) => (
              <span
                key={`${p}-${i}`}
                className="flex items-center gap-1 rounded-sm border border-edge bg-card px-1.5 py-0.5 text-[11px] text-gray-200"
              >
                <AttachIcon />
                <span className="max-w-[160px] truncate" title={p}>{p.split(/[\\/]/).pop() || p}</span>
                <button
                  onClick={() => setDrops((d) => d.filter((_, j) => j !== i))}
                  title="Remove"
                  className="text-muted hover:text-red-300"
                >
                  <CloseIcon />
                </button>
              </span>
            ))}
          </div>
        )}
        <div
          className={`relative flex items-start gap-2 rounded-lg border bg-panel px-3 py-2.5 focus-within:border-accent ${
            dropping ? "border-accent bg-accent/5" : "border-accent/40"
          }`}
        >
          {picked >= 0 && (
            <OptionList id={listId} commands items={commands.map((c) => ({ label: c.name, note: c.what }))} index={picked} onPick={accept} />
          )}
          {/* Same font-size + line-height as the textarea: the icon's line box
              equals the text's first line, so they align by construction
              instead of by a hand-tuned offset (which drifted between WebView2
              and WebKit). */}
          <span className="select-none text-sm font-semibold leading-relaxed text-accent">✦</span>
          <textarea
            ref={inputRef}
            rows={1}
            value={input}
            onChange={(e) => {
              setInput(e.target.value);
              setPick(0);
            }}
            onBlur={() => setPick(null)}
            aria-controls={picked >= 0 ? listId : undefined}
            aria-activedescendant={picked >= 0 ? `${listId}-${picked}` : undefined}
            onKeyDown={(e) => {
              if (listKey(e)) return;
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                const v = withDrops(input.trim());
                // A command waits for the turn to end: it is about that conversation.
                if (thinking && aiProvider === "claude" && isCommand(v)) return;
                setPick(null);
                if (v) { run.steps = 0; void ask(v); setInput(""); setDrops([]); }
              }
            }}
            placeholder="Ask about the projects of this chat…"
            className="max-h-[330px] min-h-[2.85rem] flex-1 resize-none overflow-y-auto bg-transparent font-chat text-sm leading-relaxed text-gray-100 caret-accent outline-hidden placeholder:text-muted"
          />
        </div>
      </div>
      </div>
    </aside>
  );
}

/** A collapsed breadcrumb for an internal live-watch continuation — one muted
 *  line, click to reveal the full prompt (debugging only). */
/** One sample of the machine's vitals, from the `system_stats` command. */
interface SystemStats {
  cpu: number;
  memUsed: number;
  memTotal: number;
  swapUsed: number;
  swapTotal: number;
  diskUsed: number;
  diskTotal: number;
  load1: number;
  uptimeSecs: number;
  cores: number;
}

/** Bytes as the largest unit that still reads as a small number. */
function fmtBytes(n: number): string {
  const GB = 1024 ** 3;
  if (n >= GB) return `${(n / GB).toFixed(n >= 10 * GB ? 0 : 1)}G`;
  return `${Math.round(n / 1024 ** 2)}M`;
}

function fmtUptime(secs: number): string {
  const d = Math.floor(secs / 86400);
  const h = Math.floor((secs % 86400) / 3600);
  const m = Math.floor((secs % 3600) / 60);
  return d > 0 ? `${d}d ${h}h` : h > 0 ? `${h}h ${m}m` : `${m}m`;
}

/** Green below the first threshold, amber below the second, red above it. */
function pressure(pct: number, warn: number, bad: number): string {
  return pct >= bad ? "#f87171" : pct >= warn ? "#fbbf24" : "#4ade80";
}

/** One labelled bar: the number that matters, drawn as well as written. */
function Meter({ label, pct, detail, warn = 75, bad = 90 }: {
  label: string;
  pct: number;
  detail: string;
  warn?: number;
  bad?: number;
}) {
  const color = pressure(pct, warn, bad);
  return (
    <div className="px-1.5 py-1">
      <div className="flex items-baseline gap-2 text-[11px]">
        <span className="w-10 shrink-0 text-muted">{label}</span>
        <span className="font-medium tabular-nums" style={{ color }}>
          {Math.round(pct)}%
        </span>
        <span className="ml-auto truncate text-[10px] text-muted">{detail}</span>
      </div>
      <div className="mt-1 h-1 overflow-hidden rounded-full bg-edge">
        <div
          className="h-full rounded-full transition-[width] duration-500"
          style={{ width: `${Math.min(100, Math.max(0, pct))}%`, background: color }}
        />
      </div>
    </div>
  );
}

/**
 * The machine, in the same box as the agents that are loading it.
 *
 * Polls only while it is the visible pane and the window has focus — this sits
 * next to a list of agents that are already competing for the CPU, so a monitor
 * that keeps sampling behind a game would be part of the problem it reports.
 */
function SystemPane({ height }: { height: number }) {
  const [s, setS] = useState<SystemStats | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    const tick = () => {
      if (!document.hasFocus()) return;
      invoke<SystemStats>("system_stats")
        .then((v) => live && (setS(v), setErr(null)))
        .catch((e) => live && setErr(String(e)));
    };
    tick();
    const id = setInterval(tick, 2000);
    return () => {
      live = false;
      clearInterval(id);
    };
  }, []);

  const pct = (used: number, total: number) => (total > 0 ? (used / total) * 100 : 0);

  return (
    <div className="overflow-y-auto pr-0.5" style={{ height }}>
      {err && <div className="px-1.5 py-2 text-[11px] text-red-300">Couldn't read system stats: {err}</div>}
      {!err && !s && <div className="px-1.5 py-2 text-[11px] text-muted">Sampling…</div>}
      {s && (
        <>
          <Meter
            label="CPU"
            pct={s.cpu}
            detail={s.cores > 0 ? `${s.cores} cores` : ""}
          />
          <Meter
            label="RAM"
            pct={pct(s.memUsed, s.memTotal)}
            detail={`${fmtBytes(s.memUsed)} / ${fmtBytes(s.memTotal)}`}
          />
          {s.swapTotal > 0 && (
            // Swap is the one that actually predicts a stalled machine, so it
            // turns amber far earlier than memory does.
            <Meter
              label="Swap"
              pct={pct(s.swapUsed, s.swapTotal)}
              detail={`${fmtBytes(s.swapUsed)} / ${fmtBytes(s.swapTotal)}`}
              warn={25}
              bad={60}
            />
          )}
          <Meter
            label="Disk"
            pct={pct(s.diskUsed, s.diskTotal)}
            detail={`${fmtBytes(s.diskTotal - s.diskUsed)} free`}
            warn={85}
            bad={95}
          />
          <div className="flex items-center gap-3 px-1.5 pt-1.5 text-[10px] text-muted">
            <span>up {fmtUptime(s.uptimeSecs)}</span>
            {/* Windows has no load average; a permanent 0 would only mislead. */}
            {s.load1 > 0 && <span>load {s.load1.toFixed(2)}</span>}
          </div>
        </>
      )}
    </div>
  );
}

function WatchTick({ content }: { content: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="px-1">
      <button
        onClick={() => setOpen((o) => !o)}
        className="text-[10px] text-muted hover:text-muted"
        title="Internal live-watch step — click for details"
      >
        <WatchIcon /> live watch · continuation {open ? <DownIcon /> : <RightIcon />}
      </button>
      {open && (
        <div className="mt-1 whitespace-pre-wrap break-words rounded-sm bg-well/40 px-2 py-1 text-[10px] text-muted">
          {content}
        </div>
      )}
    </div>
  );
}

const PICK = "rounded-sm border border-edge bg-well px-1.5 py-0.5 text-[11px] text-gray-300 outline-none";
const modelOptions = (models: ModelOption[], own = "") => models.map((m) => <option key={m.label} value={m.value ?? own}>{m.value ? m.label : own ? "Codex's own choice" : "Project's model"}</option>);
const NO_CHOICE: TaskChoice = { model: null, effort: null, why: "" };

function clockTime(epochSec: number): string {
  const at = new Date(epochSec * 1000);
  const time = fmtTime(epochSec * 1000);
  return at.toDateString() === new Date().toDateString() ? time : `${at.toLocaleDateString([], { weekday: "long" })} ${time}`;
}

/** A single proposed orchestration action — a confirm/dismiss card, or its
 *  resolved outcome. Nothing runs until the user clicks Confirm. */
function ActionCard({
  action,
  state,
  reason,
  canSend,
  choice,
  models,
  onChoice,
  onConfirm,
  onDismiss,
}: {
  action: OrchestratorAction;
  /** The model and effort of a task, when they are chosen for each. */
  choice?: TaskChoice;
  /** Whose models it can have. */
  models: "claude" | "codex" | "both";
  onChoice: (c: TaskChoice) => void;
  state?: ActionState;
  /** Why it failed or waits, when known — shown verbatim so a dead dispatch is diagnosable. */
  reason?: string;
  /** A waiting task may be sent before its time. */
  canSend: boolean;
  onConfirm: (anyway?: boolean) => void;
  onDismiss: () => void;
}) {
  const isDispatch = action.kind === "dispatch";
  const isReview = action.kind === "review";
  const isTogether = action.kind === "together";
  // Show the branch alongside the project so the user can see exactly which
  // worktree an action targets before confirming it.
  const target = isTogether
    ? `${action.project} (${action.prs.map((p) => (/^\d+$/.test(p) ? `#${p}` : p)).join(", ")})`
    : action.branch ? `${action.project} (${action.branch})` : action.project;
  const doneLabel = isTogether ? "Tested pull requests together in" : isDispatch ? "Sent a task to" : isReview ? "Started review on" : "Stopped the agent in";
  const dismissLabel = isTogether ? "Test together" : isDispatch ? "Dispatch →" : isReview ? "Review" : "Cancel";
  const verbLabel = isTogether ? "Test pull requests together in" : isDispatch ? "Send task to" : isReview ? "Start review on" : "Stop the agent in";
  const [VerbIcon, tone] = isTogether ? [MergeIcon, "text-emerald-300"] : isDispatch ? [SendIcon, "text-accent"] : isReview ? [ReviewIcon, "text-sky-300"] : [HaltIcon, "text-red-300"];

  // In flight. Worktree dispatch can sit here for seconds (git + dependency copy),
  // and silence is what made people click Confirm again, so say so plainly.
  if (state === "running") {
    return (
      <div className="flex items-center gap-1.5 rounded-sm border border-accent/30 bg-accent/10 px-2 py-1.5 text-xs text-accent">
        <span className="animate-pulse">●</span>
        <span>
          {isTogether ? "Merging and testing together in" : isDispatch ? "Dispatching to" : isReview ? "Starting review on" : "Stopping"} <b>{target}</b>…
        </span>
      </div>
    );
  }
  if (state === "waiting") {
    return (
      <div className="rounded-sm border border-amber-500/30 bg-amber-500/10 px-2 py-1.5 text-xs text-amber-200">
        <div>
          Task for <b>{target}</b>. {reason}
        </div>
        <div className="mt-1.5 flex gap-2">
          {canSend && (
            <button onClick={() => onConfirm(true)} className="rounded-sm border border-amber-500/40 px-2 py-0.5 hover:bg-amber-500/20">
              Send now
            </button>
          )}
          <button onClick={onDismiss} className="rounded-sm border border-edge px-2 py-0.5 text-muted hover:bg-edge/50">
            Dismiss
          </button>
        </div>
      </div>
    );
  }
  if (state === "done") {
    return (
      <div className="rounded-sm border border-emerald-500/30 bg-emerald-500/10 px-2 py-1.5 text-xs text-emerald-300">
        <CheckIcon /> {doneLabel} <b>{target}</b>
      </div>
    );
  }
  if (state === "dismissed") {
    return (
      <div className="rounded-sm border border-edge bg-edge/30 px-2 py-1.5 text-xs text-muted line-through">
        {dismissLabel} {target}
      </div>
    );
  }
  if (state === "error") {
    return (
      <div className="rounded-sm border border-red-500/30 bg-red-500/10 px-2 py-1.5 text-xs text-red-300">
        <div>
          <WarningIcon /> Couldn't {isTogether ? "test together" : isDispatch ? "dispatch to" : isReview ? "review" : "cancel"} "{target}".
        </div>
        {reason && <div className="mt-0.5 break-words text-[11px] text-red-300/80">{reason}</div>}
      </div>
    );
  }
  return (
    <div className="rounded-lg border border-accent/40 bg-card px-2.5 py-2">
      <div className="flex items-center gap-1.5 text-xs font-semibold">
        <VerbIcon className={tone} />
        <span className="text-grad">
          {verbLabel} {target}
        </span>
      </div>
      {isDispatch && (
        <div className="mt-1 max-h-40 overflow-y-auto whitespace-pre-wrap break-words rounded-sm bg-well/60 px-2 py-1 text-xs text-gray-300">
          {action.prompt}
        </div>
      )}
      {choice && (
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px] text-muted">
          <select aria-label="Model for this task" value={choice.model ?? ""} onChange={(e) => onChoice({ ...choice, model: e.target.value || null, why: "" })} className={PICK}>
            {modelOptions(models === "codex" ? CODEX_MODELS : CLAUDE_MODELS)}
            {models === "both" && <optgroup label="Codex">{modelOptions(CODEX_MODELS, CODEX)}</optgroup>}
          </select>
          <select aria-label="Effort for this task" value={choice.effort ?? ""} onChange={(e) => onChoice({ ...choice, effort: e.target.value || null })} className={PICK}>
            {EFFORT_LEVELS.map((l) => <option key={l.label} value={l.value ?? ""}>{l.value ? `${l.label} effort` : "Project's effort"}</option>)}
          </select>
          {choice.why && <span className="min-w-0 flex-1 truncate" title={choice.why}>{choice.why}</span>}
        </div>
      )}
      <div className="mt-2 flex gap-2">
        <button
          onClick={() => onConfirm()}
          className="rounded-sm bg-accentfill px-2.5 py-1 text-xs font-medium text-onaccent hover:bg-accent/80"
        >
          <CheckIcon /> Confirm
        </button>
        <button
          onClick={onDismiss}
          className="rounded-sm border border-edge px-2.5 py-1 text-xs text-muted hover:bg-edge/50"
        >
          Dismiss
        </button>
      </div>
    </div>
  );
}
