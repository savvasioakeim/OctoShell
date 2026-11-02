import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { AiClient, type ChatMessage, type ChatReply } from "./AiClient";
import type { Block, CommandBlock, ShellController, ShellSnapshot } from "../shell/ShellController";
import { KEY, loadJSON, removeKey, saveJSON } from "../util/persist";
import { deleteChatDb, loadChatsDb, saveChatDb } from "../util/db";
import { Markdown } from "../blocks/Markdown";
import { WorkingNode } from "../blocks/WorkingNode";
import { AgentVitals, useNow } from "../blocks/Vitals";
import { parseActions, type OrchestratorAction } from "./actions";
import type { PeerLink } from "../shell/ShellController";
import { normCwd } from "../agents/contracts";
import { parseQa, stepsOf } from "../qa/parseQa";
import { isOpen as isQaOpen, qaHistory, qaKey, tally as qaTally, useQaHistory } from "../qa/qaHistory";
import { QaHistoryButton } from "../qa/QaHistoryButton";
import { usePromptHistory } from "../util/promptHistory";
import { HoverHint, HintRow } from "./HoverHint";
import { OrchestratorStatus } from "../blocks/StatusRow";
import { PendingStrip, type PendingItem } from "./PendingStrip";
// Savvas's Strategy artwork, cropped and scaled to 96px (23 KB) so its detail
// stays sharp at the button's size; the 1254px original stays in assets.
// Savvas's artwork at exactly 2x its 32 px box, so no resampling blurs it.
import strategyArt from "../assets/strategy-32.png";
import { Icon, type IconName } from "../ui/icons";
import { UsagePane } from "./UsagePane";
import { notifyEvent } from "../notifications/notify";
import { openQaWindow } from "../qa/qaHost";
import type { QaItem, QaResult } from "../qa/qaTypes";
import { aggregateReviews, type ReviewSnapshot } from "../review/ReviewAgentController";
import { serviceStore } from "../services/serviceStore";
import { projectConfigStore } from "../projects/projectConfig";
import { modelsFor, supportsProfile } from "../agents/providers";
import { modelLabelFor } from "../agents/modelLabel";
import { accountsForPrompt, resolveChoice } from "./dispatchChoice";
import { guideDate, guideForPrompt, guideText } from "./modelGuide";
import { usageStore } from "./usageStore";
import { modStore } from "../mods/modStore";
import { registerOrchestrator, registerOrchestratorControl, registerQaRequester } from "../strategy/orchestratorBridge";
import { settingsStore, useSettings } from "../settings/settingsStore";
import { dragHasFiles, filesFromDrop, filesFromPaste, saveDroppedFile } from "../util/drop";
import { memoryStore, type Recalled } from "../memory/memoryStore";
import { fmtResume, haltKind, limitResetFor } from "./limits";
import { taskJournal } from "../tasks/taskJournal";
import { platform, shellLabel } from "../platform/platform";
import { setTaskbarDot } from "../util/taskbarDot";
import {
  statusOf,
  STATUS_COLOR,
  STATUS_SHORT,
  STATUS_LABEL,
  STATUS_ORDER,
  isRunning,
  needsYou,
  type AgentStatus,
} from "../shell/agentStatus";
import { useAdapt } from "../util/usePalette";
import { FoldButton, type FoldControl } from "../chrome/Rails";
import { MARK_CONTRAST, TEXT_CONTRAST } from "../util/theme";
import { SEND_NOW_KEYS, keyText } from "../settings/shortcuts";

/** Per-action lifecycle once the model proposed it (keyed `msgIndex:actionIndex`). */
/** `running` is the in-flight state. Worktree dispatch awaits `git worktree add`
 *  plus a dependency copy — seconds, and far longer on a loaded machine. Without a
 *  state to occupy that window the card kept offering Confirm and "Run all" kept
 *  counting the action as pending, so every impatient re-click started ANOTHER
 *  dispatch. It is deliberately NOT persisted (see the session-sync effect): a
 *  reload must never resurrect a card stuck mid-flight. */
type ActionState = "running" | "done" | "dismissed" | "error";
type Autonomy = "confirm" | "auto";

/** A Claude Code profile = a named `CLAUDE_CONFIG_DIR` (its own logged-in account). */
/** One saved assistant conversation. The active session's content is the live
 *  `messages`/`actionState`; the rest sit in storage until switched to. */
interface ChatSession {
  id: string;
  title: string;
  updatedAt: number;
  messages: ChatMessage[];
  actionState: Record<string, ActionState>;
  /** The native `claude` CLI conversation this chat continues, once it has one.
   *  Every later turn resumes it and sends only what is new, so the orchestration
   *  rules and the earlier workspace digests are read from the CLI's own history
   *  (and its prompt cache) instead of being re-sent and re-billed each turn. */
  cliSessionId?: string | null;
  /** What that conversation was last told, keyed by project name, so the next
   *  turn can send only the digests that changed. */
  sentDigests?: Record<string, string>;
  /** The modes fingerprint the conversation was last told. Any change re-sends
   *  the full instructions (a mode's rules live there). */
  sentModes?: string;
  /** The project names it was last told. A change goes out as a one-line
   *  delta; it used to re-send the whole 10k-char instruction block. */
  sentProjects?: string[];
  /** Recalled memories already shown to it, so a resumed turn never repeats one. */
  sentMemory?: string[];
  /** Its context size on the last turn, in tokens (the CLI's last request).
   *  Past HANDOFF_TOKENS the next turn starts a fresh conversation. */
  cliContext?: number;
}

/** What `rememberCliSession` records after a resumable turn. */
type CliState = Pick<ChatSession, "cliSessionId" | "sentDigests" | "sentModes" | "sentProjects" | "sentMemory" | "cliContext">;

/** The OS, as the orchestrator's system prompt names it. */
function osName(): string {
  return { windows: "Windows", macos: "macOS", linux: "Linux" }[platform().os];
}

/** First real user line → a short title (skips internal live-watch breadcrumbs). */
function chatTitle(messages: ChatMessage[]): string {
  const first = messages.find((m) => m.role === "user" && !m.content.startsWith("👁"));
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

/** A message without its "queued" mark. Its id stays. */
function read(x: ChatMessage): ChatMessage {
  return x.id ? { role: x.role, content: x.content, id: x.id } : { role: x.role, content: x.content };
}

/** The messages without their "queued" marks: the turn they were typed into
 *  has read them, or has ended. */
function unqueued(m: ChatMessage[]): ChatMessage[] {
  return m.some((x) => x.queued) ? m.map((x) => (x.queued ? read(x) : x)) : m;
}

/** The chat a turn's answer goes into: the one on screen, which holds what the
 *  turn sent plus whatever was typed meanwhile. If the chat was switched under
 *  the turn, it's what the turn sent, as before. */
function landing(cur: ChatMessage[], sent: ChatMessage[]): ChatMessage[] {
  const at = sent.length - 1;
  return unqueued(cur[at] === sent[at] ? cur : sent);
}

/** A turn the live watch still waits on: the agent is working, or its Done
 *  gate (Settings, Review) is still deciding whether its done counts. */
function inFlight(s: ShellSnapshot | undefined): boolean {
  return !!s?.agentBusy || s?.agentDoneGate?.state === "running";
}

/** An agent that has not started a conversation yet. Smart dispatch sets up
 *  only these: switching one mid-conversation would throw its context away. */
function isNewAgent(c: ShellController): boolean {
  const s = c.getSnapshot();
  return !s.agentBusy && !s.agentSessionId && !s.blocks.some((b) => b.kind === "agentText" && b.role === "user");
}

/** Smart dispatch: set a NEW agent up with the provider, account, model and
 *  effort the orchestrator proposed, after OctoShell has checked them (see
 *  dispatchChoice.ts). An agent already in a conversation keeps its own. */
async function applyChoice(a: Extract<OrchestratorAction, { kind: "dispatch" }>, c: ShellController): Promise<void> {
  const s = settingsStore.getSnapshot();
  if (!s.dispatchTiers.enabled || !isNewAgent(c)) return;
  // Numbers a few minutes old are fine; hours old would pick a full account.
  await usageStore.ensureFresh(5 * 60_000);
  const snap = c.getSnapshot();
  const ch = resolveChoice(a, { provider: snap.agentProvider, configDir: snap.agentConfigDir }, settingsStore.getSnapshot());
  if (ch.provider !== snap.agentProvider) c.setAgentProvider(ch.provider);
  if (ch.configDir !== c.getSnapshot().agentConfigDir) c.setAgentConfigDir(ch.configDir);
  // Nothing named (or nothing valid): keep the tab's own model and effort,
  // unless the provider changed, where the old model means nothing.
  if (ch.model || ch.provider !== snap.agentProvider) c.setAgentModel(ch.model);
  if (ch.effort) c.setAgentEffort(ch.effort);
}

/** What the orchestrator asked for, for the card ("codex · work · gpt-6-sol ·
 *  medium"); OctoShell may adjust it when it runs, and the tab's pills show the
 *  result. "" when the dispatch carries no choice. */
function turnLabel(a: OrchestratorAction): string {
  if (a.kind !== "dispatch") return "";
  const parts = [a.provider, a.account, a.model ?? a.tier, a.effort].filter(Boolean);
  return parts.join(" · ");
}

/** The `claude` CLI could not find the conversation we asked it to resume.
 *  Narrow on purpose: it used to match any error with "session" in it, which
 *  includes "session limit" and the JSON's own `session_id`, so a usage limit
 *  replayed the whole chat into a fresh conversation that hit the same limit. */
function looksLikeLostSession(err: unknown): boolean {
  return /no conversation found/i.test(String(err));
}

/** Max consecutive auto-continuations in live watch before pausing — a backstop
 *  against an agent/assistant ping-pong that never settles. Reset by any manual
 *  message. */
const MAX_AUTO_STEPS = 15;

/** Per-project digest cap (chars) so one busy project can't eat the whole budget.
 *  Sized for status + a few recent lines + the agent's last report; the tool-call
 *  log that used to fill it is no longer sent. */
const PROJECT_DIGEST_CAP = 3500;
/** The agent's last report, the part of a digest the orchestrator acts on. Big
 *  enough that a test summary isn't cut mid-list. */
const REPORT_CAP = 2000;
/** Ceiling for a resumed turn's update: only what changed goes in it. */
const DELTA_CHAR_CAP = 24000;
/** Past this context size (tokens) the orchestrator's next turn starts a fresh
 *  conversation from a hand-off instead of resuming. Every turn re-reads the
 *  whole context, so a 800k conversation costs 800k per live-watch ping. */
const HANDOFF_TOKENS = 250_000;
/** Chat messages carried into a fresh conversation, newest last. */
const HANDOFF_MESSAGES = 8;
const HANDOFF_MESSAGE_CAP = 2500;
/** An identical brief to the same target inside this window is refused unless
 *  the earlier one failed. The epic sent one brief four times around a limit. */
const DUPLICATE_DISPATCH_MS = 30 * 60_000;
/** Hard ceiling on the assembled `system` string (~22K tokens).
 *
 *  These caps were originally sized against Windows' ~32 KB command-line limit,
 *  back when the context rode on argv and overflowing it killed claude.exe with
 *  os error 206. That constraint is GONE: ai.rs sends the whole context over
 *  stdin, which has no length limit. What's left is a cost/attention budget, so
 *  it's set from what the model can actually use well rather than from an OS
 *  limit that no longer applies. Still far below the smallest window (200K). */
const SYSTEM_CHAR_CAP = 90000;
/** Budget for recalled memories. Taken OUT of SYSTEM_CHAR_CAP, never added on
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
  tabs: ProjectRef[];
  activeId: string;
  onSelect: (id: string) => void;
  /** Branch a fresh worktree off `sourceProjectId` and return it as its own
   *  session (its own controller/agent), or `{error}` with the git failure reason.
   *  Lets the orchestrator dispatch isolated work into a real, visible per-worktree
   *  agent. */
  onCreateWorktree?: (
    sourceProjectId: string,
    branch: string,
  ) => Promise<ProjectRef | { error: string } | null>;
  /** Close + git-remove a project/worktree by id (used by QA auto-clean). */
  onCloseProject?: (id: string) => void;
  /** Open the Strategy Mode planning workspace (overlay owned by App). */
  onOpenStrategy?: () => void;
  /** Width in px (user-resizable). */
  width: number;
  /** The header's fold button; absent when the column can't fold or unfold. */
  fold?: FoldControl;
}

/** The first line with something on it, for a notification body: headings,
 *  list bullets and bold markers stripped so a banner reads as a sentence. */
function firstLine(text: string, n = 160): string {
  const line = text
    .split("\n")
    .map((l) => l.replace(/^[#>\s*-]+/, "").replace(/\*\*/g, "").trim())
    .find((l) => l !== "" && !l.startsWith("```")) ?? "";
  return line.length > n ? `${line.slice(0, n - 1)}…` : line;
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

/** A compact, model-readable digest of a project's recent activity.
 *
 *  What it leaves out is the point. The agent's tool calls (`🔧 Bash: grep …`)
 *  were 40% of everything the epic's orchestrator was sent and it never acted on
 *  one. A prompt the agent received is shown by its first line only: when the
 *  orchestrator wrote it, the full text is already in its own conversation.
 *  The last report is left out here because the caller shows it in full. */
function summarizeBlocks(blocks: Block[], max = 5, skipId?: string): string {
  const kept = blocks.filter(
    (b) =>
      b.id !== skipId &&
      (b.kind === "command" || b.kind === "agentText" || (b.kind === "agentApproval" && b.status === "pending")),
  );
  const recent = kept.slice(-max).map((b) => {
    if (b.kind === "command") {
      return `$ ${b.command}  [${b.status}${b.exitCode ? ` ${b.exitCode}` : ""}]\n${truncate(b.outputText, 300)}`;
    }
    if (b.kind === "agentText") {
      if (b.role === "user") return `🧑 brief: ${firstLine(b.text, 140)}`;
      return `🤖 ${b.provider ?? "agent"}: ${truncate(b.text, 300)}`;
    }
    if (b.kind === "agentApproval") return `🛡 waiting for approval: ${b.toolName}: ${truncate(b.toolInput, 160)}`;
    return "";
  });
  return recent.join("\n");
}

/** The agent's last written reply in a project — its own report of what it just
 *  did (PR URLs, commit hashes, "done" claims) — plus WHEN it was produced. The
 *  timestamp lets the caller tell a fresh result from one left over from a
 *  PREVIOUS task (the report is "the last assistant message", which stays the old
 *  one until a freshly-dispatched turn writes its own). */
function lastAgentReport(blocks: Block[], max = 1500): { id: string; text: string; at: number } | null {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i];
    if (b.kind === "agentText" && b.role === "assistant") return { id: b.id, text: truncate(b.text, max), at: b.startedAt };
  }
  return null;
}

/** When the agent was last handed a prompt (user/orchestrator dispatch). If this
 *  is newer than {@link lastAgentReport}, the report predates the in-flight task
 *  and must NOT be read as that task's result. */
function lastDispatchAt(blocks: Block[]): number {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i];
    if (b.kind === "agentText" && b.role === "user") return b.startedAt;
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

/** What the agent list says when the picked filter has nobody in it. */
const EMPTY_FILTER: Record<AgentStatus | "all", string> = {
  all: "No agents yet.",
  active: "No agents working.",
  quiet: "No agents working.",
  stuck: "No agents working.",
  waiting: "No agents waiting on you.",
  blocked: "No agents waiting on you.",
  error: "No agents with an error.",
  done: "No finished agents.",
  idle: "No idle agents.",
};
export function AiSidebar({ tabs, activeId, onSelect, onCreateWorktree, onCloseProject, onOpenStrategy, width, fold }: Props) {
  // The status colours are drawn through inline styles, so they are adapted
  // here rather than by the light-mode rules in styles.css.
  const adapt = useAdapt();
  const snaps = useAllSnapshots(tabs);
  const reviews = useAllReviews(tabs);
  // Chat sessions: the active session's content IS the live messages/actionState,
  // so "New chat" clears the view without losing history.
  const [sessions, setSessions] = useState<ChatSession[]>(loadSessions);
  // Chats are stored in SQLite (see loadChatsDb). Until that read comes back we
  // show whatever localStorage still has, and we do NOT write: an empty first
  // render must never overwrite a richer stored chat.
  const hydrated = useRef(false);
  const [chatId, setChatId] = useState<string>(() => sessions[0].id);
  const [sessionMenu, setSessionMenu] = useState(false);
  const [chatSearch, setChatSearch] = useState("");
  /** The chat whose Delete was clicked once; a second click deletes it. */
  const [armedDelete, setArmedDelete] = useState<string | null>(null);
  // A chat saved mid-turn can hold "queued" marks no turn will clear: drop them on load.
  const [messages, setMessages] = useState<ChatMessage[]>(() => unqueued(sessions[0].messages));
  const [input, setInput] = useState("");
  const [thinking, setThinking] = useState(false);
  // Messages that missed the turn they were typed into, asked once it's over
  // (see sendDuringTurn). Stop empties it.
  const [nextTurn, setNextTurn] = useState<string[]>([]);
  // A turn stopped by a usage limit or a lost login, waiting to go out again
  // (see ask's catch). `profileId` is the orchestrator account it failed on.
  const [parked, setParked] = useState<{
    text: string;
    kind: "limit" | "login";
    until: number | null;
    profileId: string | null;
    reason: string;
  } | null>(null);
  const parkedRef = useRef(parked);
  parkedRef.current = parked;
  // When the in-flight orchestrator turn started (vitals clock). The CLI answers
  // in one piece, so "last output" is the start until the reply lands.
  const [thinkingSince, setThinkingSince] = useState<number | null>(null);
  // Files dropped onto the composer. Every orchestrator transport is text-only
  // (the claude/gemini CLIs and the ACP one-shot all take a single prompt
  // string), so an attachment rides along as its scratch-file PATH — which those
  // CLIs can actually open — rather than as inline image data.
  const [drops, setDrops] = useState<string[]>([]);
  const history = usePromptHistory("octoshell.history.orchestrator");
  const [dropping, setDropping] = useState(false);
  const [dropErr, setDropErr] = useState<string | null>(null);
  const onDropFiles = async (e: React.DragEvent) => {
    if (!dragHasFiles(e.dataTransfer)) return;
    e.preventDefault();
    setDropping(false);
    await attachFiles(filesFromDrop(e.dataTransfer));
  };
  // A pasted screenshot attaches the same way; a text paste is left alone.
  const onPasteFiles = (e: React.ClipboardEvent) => {
    const files = filesFromPaste(e);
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
  // Autonomy (persisted). `confirm`: every proposed action waits for a click.
  // `auto`: proposed actions run on their own, and the orchestrator decides
  // for itself when to start, stop or re-dispatch agents instead of asking.
  // `liveWatch`: after a dispatch, keep driving the plan — each time a watched
  // agent finishes a turn, the assistant is auto-pinged to take the next step.
  const flags0 = loadJSON<{ autoRun?: boolean; autonomy?: string; liveWatch?: boolean }>(KEY.orchestrator, {});
  const [autonomy, setAutonomy] = useState<Autonomy>(
    // `autoRun` is the old boolean; "autonomous" was a short-lived third state
    // that is now what Auto means.
    flags0.autonomy === "confirm" || (!flags0.autonomy && !flags0.autoRun) ? "confirm" : "auto",
  );
  const autoRun = autonomy !== "confirm";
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
  const [pane, setPane] = useState<"agents" | "system" | "usage">("agents");
  // Status filter for the Agents panel ("all" = no filter).
  const [agentFilter, setAgentFilter] = useState<AgentStatus | "all">("all");
  useEffect(() => { saveJSON(KEY.agentsPanelH, agentsPanelH); }, [agentsPanelH]);
  // The orchestrator's account (CLAUDE_CONFIG_DIR) for the claude transport — its
  // provider/model/profile are configured in Settings, not from a header picker.
  const activeProfile = profiles.find((p) => p.id === profileId) ?? null;

  const logRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  // Project ids the orchestrator dispatched to and is now watching.
  const watchedRef = useRef<Set<string>>(new Set());
  // Last-seen agentBusy per project, to detect a busy→idle (turn finished) edge.
  const prevBusyRef = useRef<Map<string, boolean>>(new Map());
  // The report text each watched agent's last live-watch ping delivered, so the
  // same report never pings twice.
  const pingedReportRef = useRef<Map<string, string>>(new Map());
  // Action keys already auto-run, so the auto-run effect fires each once.
  const autoRanRef = useRef<Set<string>>(new Set());
  // Action keys currently executing. This ref, not the `running` state, is the
  // real double-fire guard: setState only lands on the next render, so two clicks
  // inside one tick (a double-click, or "Run all" pressed twice) both read the
  // stale map and both pass. A ref is written and read synchronously, so the
  // second caller sees the first immediately.
  const inFlightRef = useRef<Set<string>>(new Set());
  // Briefs already sent, by target + text: when, and to which tab.
  const sentBriefsRef = useRef<Map<string, { at: number; tabId: string }>>(new Map());
  // Auto-continuation steps since the last manual message — a runaway backstop.
  const autoStepsRef = useRef(0);
  // True between firing a watch continuation and consuming its reply (so a reply
  // with no actions can end the watch — "plan complete").
  const consumedContinuationRef = useRef(false);
  // Latest liveWatch, read inside the stable runAction callback.
  const liveWatchRef = useRef(liveWatch);
  liveWatchRef.current = liveWatch;
  // Guards the one-shot reconcile so it runs once per mount, after tabs exist.
  const reconciledRef = useRef(false);
  // The in-flight orchestrator turn's id (so Stop can cancel it), and the set of
  // ids the user cancelled (so their late-arriving result/error is discarded).
  const currentReqRef = useRef<string | null>(null);
  /** The chat the turn in flight belongs to: its mid-turn events go nowhere
   *  once another chat is on screen. */
  const reqChatRef = useRef<string | null>(null);
  /** Replies that landed mid-turn above a queued message, for auto-run: it
   *  otherwise only looks at the last message. */
  const freshRepliesRef = useRef(new Set<string>());
  const cancelledReqRef = useRef<Set<string>>(new Set());
  // Whether the in-flight turn can take a message typed meanwhile (the claude
  // CLI can; the API and the other transports can't). Null until known.
  const liveRef = useRef<{ reqId: string; live: boolean } | null>(null);
  // Counts Stop presses, so a send still in flight when Stop was pressed knows
  // not to queue anything afterwards.
  const stopsRef = useRef(0);
  // Latest "over the spend limit" flag, read inside the stable runAction to block
  // new dispatches once the brake has tripped.
  const overSpendRef = useRef(false);
  // One-shot guard so the spend brake fires stopAll once (re-arms when back under).
  const spendTrippedRef = useRef(false);

  // Persist the live-watch set + step counter so a dev-server reload or crash
  // doesn't silently drop the agents we're following (the refs themselves are
  // ephemeral). Call after every mutation of watchedRef/autoStepsRef.
  const saveWatch = useCallback(() => {
    saveJSON(KEY.watch, { ids: [...watchedRef.current], steps: autoStepsRef.current });
  }, []);

  useEffect(() => {
    saveJSON(KEY.orchestrator, { autonomy, liveWatch });
    if (!liveWatch) {
      watchedRef.current.clear();
      prevBusyRef.current.clear();
      autoStepsRef.current = 0;
    } else {
      // Turning watch on mid-flight: adopt any agent that's already running, so a
      // task dispatched before flipping the toggle still gets followed.
      for (const p of tabs) {
        if (inFlight(p.controller.getSnapshot())) {
          watchedRef.current.add(p.id);
          prevBusyRef.current.set(p.id, true);
        }
      }
    }
    saveWatch();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autonomy, liveWatch]);

  // Reconcile after a reload/crash: the busy→idle edge the watcher relies on can
  // be lost if the component remounts while a watched agent runs (or finishes
  // while we're gone). Restore the persisted watch set, re-seed prevBusy from the
  // agents' REAL current state, and if a watched agent already went idle while we
  // were away, resume the plan now instead of stalling silently.
  useEffect(() => {
    if (reconciledRef.current || !tabs.length) return;
    reconciledRef.current = true;
    if (!liveWatch) return;
    const saved = loadJSON<{ ids: string[]; steps: number }>(KEY.watch, { ids: [], steps: 0 });
    if (!saved.ids.length) return;
    autoStepsRef.current = saved.steps;
    let finished: ProjectRef | undefined;
    for (const p of tabs) {
      if (!saved.ids.includes(p.id)) continue;
      const busy = inFlight(p.controller.getSnapshot());
      watchedRef.current.add(p.id);
      prevBusyRef.current.set(p.id, busy);
      // Idle + still in the watch set = its completion was never consumed.
      if (!busy && !finished) finished = p;
    }
    saveWatch();
    if (finished && !thinking) continueAfterAgent(finished.name);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabs, liveWatch]);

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
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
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
        const empty = merged.filter((s) => !s.messages.length);
        const kept = merged.length > empty.length ? merged.filter((s) => s.messages.length) : merged;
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
        const active = kept.find((s) => s.id === chatIdRef.current) ?? kept[0];
        if (active) {
          setChatId(active.id);
          // Only adopt the stored messages when this chat is still untouched, so a
          // message typed during the read is never thrown away.
          if (messagesRef.current.length < active.messages.length) {
            setMessages(unqueued(active.messages));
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
    const settled = Object.fromEntries(Object.entries(actionState).filter(([, v]) => v !== "running"));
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

  /** Record which CLI conversation a chat continues and what it was last told,
   *  so the next turn can resume it with only the changes. */
  const rememberCliSession = useCallback(
    (id: string, state: CliState) => {
      setSessions((prev) => {
        const next = prev.map((s) => (s.id === id ? { ...s, ...state } : s));
        saveJSON(KEY.assistantSessions, next);
        return next;
      });
    },
    [],
  );

  /** Start a fresh conversation (the current one stays saved in the list). */
  const newChat = useCallback(() => {
    const s: ChatSession = { id: crypto.randomUUID(), title: "New chat", updatedAt: Date.now(), messages: [], actionState: {} };
    void saveChatDb(s);
    setSessions((prev) => [s, ...prev]);
    setChatId(s.id);
    setMessages([]);
    setActionState({});
    setSessionMenu(false);
    // Reset orchestration runtime state so the fresh chat starts clean.
    autoStepsRef.current = 0;
    watchedRef.current.clear();
    prevBusyRef.current.clear();
    consumedContinuationRef.current = false;
    saveWatch();
  }, [saveWatch]);

  /** Switch to an existing session (the current one is already synced to storage). */
  const switchChat = useCallback(
    (id: string) => {
      setSessionMenu(false);
      if (id === chatId) return;
      const target = sessions.find((s) => s.id === id);
      if (!target) return;
      setChatId(id);
      setMessages(unqueued(target.messages));
      setActionState(target.actionState);
    },
    [chatId, sessions],
  );

  /** Delete a session; if it was active, fall back to the newest remaining one. */
  const deleteChat = useCallback(
    (id: string) => {
      void deleteChatDb(id);
      setSessions((prev) => {
        let next = prev.filter((s) => s.id !== id);
        if (next.length === 0) {
          next = [{ id: crypto.randomUUID(), title: "New chat", updatedAt: Date.now(), messages: [], actionState: {} }];
          void saveChatDb(next[0]);
        }
        if (id === chatId) {
          const f = next[0];
          setChatId(f.id);
          setMessages(unqueued(f.messages));
          setActionState(f.actionState);
        }
        return next;
      });
      setSessionMenu(false);
    },
    [chatId],
  );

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

  /** One live digest per project worth the bytes: the ones the user actually
   *  touched this session (ran a command/agent in) plus the active tab. This
   *  began as a fix for Windows' ~32 KB argv limit (since removed — the context
   *  goes over stdin now), but it stands on its own merit: digesting all 15 open
   *  projects is mostly noise, and noise costs attention as well as tokens. */
  const projectDigests = useCallback((): { name: string; text: string }[] => {
    const relevant = tabs.filter((p) => {
      const snap = snaps.get(p.id);
      return p.id === activeId || !!snap?.touched;
    });
    // One section per FOLDER. Several tabs on one worktree each got their own
    // section, so the epic's 23 agents on 3 worktrees read as 22 projects. Now
    // the folder appears once, and the duplicate tabs are named as a problem.
    const byCwd = new Map<string, ProjectRef[]>();
    for (const p of relevant) {
      const k = (snaps.get(p.id)?.cwd || `(home:${p.id})`).toLowerCase();
      byCwd.set(k, [...(byCwd.get(k) ?? []), p]);
    }
    return [...byCwd.values()].map((group) => {
        // The tab that matters: a running one, else the active one, else the first.
        const p =
          group.find((t) => snaps.get(t.id)?.agentBusy) ?? group.find((t) => t.id === activeId) ?? group[0];
        const snap = snaps.get(p.id);
        const halt = snap?.agentHalt;
        const agentState = snap?.agentBusy
          ? "running"
          : halt?.kind === "limit"
            ? `PAUSED on a usage limit${halt.until ? `, OctoShell resumes it at ${fmtResume(halt.until)}` : ", resumes on an account switch"}; do not re-dispatch`
            : halt?.kind === "login"
              ? "PAUSED, its account is not logged in; tell the user, do not re-dispatch"
              : "idle";
        const status = `agent: ${agentState}, shell: ${snap?.busy ? "busy" : "idle"}`;
        const activeMark = group.some((t) => t.id === activeId) ? " (active)" : "";
        const dupes =
          group.length > 1
            ? `\n⚠️ ${group.length} tabs are open on this one folder (${group.map((t) => t.name).join(", ")}); only one agent should work here.`
            : "";
        // The agent's last written report in full — the authoritative outcome the
        // orchestrator must trust (PR URLs, hashes, done-claims) — but ONLY if it's
        // actually from the latest turn. Stamp it with its age and flag it when a
        // newer task was dispatched after it (then the report is from the PREVIOUS
        // task, not the running one) so the orchestrator never reads a stale report
        // as the current result and re-dispatches or "completes" wrongly.
        const report = snap?.blocks.length ? lastAgentReport(snap.blocks, REPORT_CAP) : null;
        const body = snap && snap.blocks.length ? summarizeBlocks(snap.blocks, 5, report?.id) : "(no activity yet)";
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
          reportLine = `\n📋 agent's last report (${fmtAge(report.at)})${flag}: ${report.text}`;
        }
        // The independent review agent's verdict — so the orchestrator TRUSTS it
        // instead of re-inspecting the diff itself (its report doesn't otherwise
        // reach here). PASS/BLOCKED gates whether QA should be offered.
        let reviewLine = "";
        const rev = p.controller.review.getSnapshot();
        if (rev.active) {
          const state = rev.busy
            ? "running…"
            : rev.verdict
              ? rev.verdict.blocking
                ? "❌ BLOCKED"
                : "✅ PASS"
              : "pending";
          reviewLine = `\n🔎 review agent: ${state}${rev.verdict?.summary ? ` — ${rev.verdict.summary}` : ""}`;
        }
        // The Done gate (Settings, Review): a done counts only once it passed.
        const gate = snap?.agentDoneGate;
        const gateLine = !gate
          ? ""
          : gate.state === "running"
            ? `\n🚦 Done gate: running ${gate.command || "the Tests command"}; the done doesn't count yet, wait for it.`
            : gate.state === "failed"
              ? `\n🚦 Done gate: ❌ FAILED (${gate.command}); the task is NOT done, its last report says why.`
              : `\n🚦 Done gate: ✅ passed (${gate.command}).`;
        const digest = `## ${p.name} — ${snap?.cwd || "(home)"} [${status}]${activeMark}${dupes}\n${body}${reportLine}${gateLine}${reviewLine}`;
        // Cap each project's digest so one chatty project can't dominate the budget.
        return { name: p.name, text: truncate(digest, PROJECT_DIGEST_CAP) };
    });
  }, [tabs, snaps, activeId]);

  /** Everything whose change means the FULL instructions must be re-sent to a
   *  resumed conversation: the modes, each of which has its own rule text. The
   *  project list is not in here: a new worktree goes out as a one-line delta. */
  const modesFingerprint = useCallback((): string => {
    return [
      `auto=${autonomy}`,
      `watch=${liveWatch}`,
      `readonly=${settings.orchestratorReadonly}`,
      `worktrees=${settings.workspace.orchestratorWorktrees}`,
      `review=${settings.reviewAgent.enabled}`,
      `tiers=${settings.dispatchTiers.enabled}`,
      // A new guide or preference is new rule text: re-send it.
      `pref=${settings.dispatchTiers.preference}`,
      `guide=${guideDate(guideText(settings))?.toISOString() ?? ""}:${guideText(settings).length}`,
    ].join(";");
  }, [autonomy, liveWatch, settings]);

  /** The context for a RESUMED turn: only the project digests that changed since
   *  the conversation last saw them (plus this turn's recalled memory). Unchanged
   *  projects are named so the model knows they were not forgotten. */
  const buildUpdate = useCallback(
    (recalled: Recalled[], sent: Record<string, string>, sentProjects: string[] | undefined): string => {
      const now = projectDigests();
      const changed = now.filter((d) => sent[d.name] !== d.text);
      const same = now.filter((d) => sent[d.name] === d.text).map((d) => d.name);
      const names = tabs.map((p) => p.name);
      const added = sentProjects ? names.filter((n) => !sentProjects.includes(n)) : [];
      const removed = sentProjects ? sentProjects.filter((n) => !names.includes(n)) : [];
      const projectsLine =
        added.length || removed.length
          ? `## Projects changed\n${added.length ? `Opened: ${added.join(", ")}. ` : ""}${removed.length ? `Closed: ${removed.join(", ")}. ` : ""}Available projects now: ${names.join(", ") || "(none)"}.`
          : "";
      const parts = [
        "# Workspace update (what changed since your previous turn — your earlier instructions and context still apply)",
        ...(projectsLine ? [projectsLine] : []),
        ...(recalled.length ? [memorySection(recalled)] : []),
        ...(settings.dispatchTiers.enabled ? [`## Accounts now (for new agents)\n${accountsForPrompt(settings)}`] : []),
        changed.length
          ? `## Changed projects\n${changed.map((d) => d.text).join("\n\n")}`
          : "## Changed projects\n(none — every digested project is exactly as you last saw it)",
        ...(same.length ? [`Unchanged since last time: ${same.join(", ")}`] : []),
      ];
      const text = parts.join("\n\n");
      return text.length > DELTA_CHAR_CAP
        ? text.slice(0, DELTA_CHAR_CAP) + "\n\n…(update truncated to fit limit)…"
        : text;
    },
    [tabs, projectDigests, memorySection, settings],
  );

  const buildSystem = useCallback((recalled: Recalled[] = []): string => {
    const sections = projectDigests()
      .map((d) => d.text)
      .join("\n\n");
    // Names list still covers EVERY open project so the orchestrator can dispatch to
    // any of them by exact name, even ones we didn't digest.
    const names = tabs.map((p) => p.name).join(", ") || "(none)";
    const system = [
      `You are OctoShell's workspace assistant for a ${osName()} ${shellLabel()} dev environment.`,
      "You can see every open project and what its terminal and its coding agent are doing.",
      `Help the user understand, compare and coordinate work across all projects. When suggesting shell commands, target ${shellLabel()}.`,
      // --- Orchestration protocol ---
      [
        "# Orchestration",
        // What happens to a proposed action depends on the autonomy pill, so say
        // it here rather than contradicting it three rules later: the epic ran
        // with this paragraph promising a confirmation card while a later line
        // said actions run themselves, and the model believed the paragraph.
        autonomy === "confirm"
          ? "You can act as an orchestrator: propose tasks for the projects' coding agents to carry out, or cancel a running agent. You DO NOT run anything yourself — every action you propose is shown to the user as a confirmation card and only runs if they click it. So always also explain in prose what you're proposing and why."
          : "You can act as an orchestrator: propose tasks for the projects' coding agents to carry out, or cancel a running agent. Every action you propose RUNS BY ITSELF the moment you emit it — there is no confirmation card to wait for. So propose only what you actually mean to happen, and explain in prose what you are doing and why.",
        "When (and only when) the user wants you to make an agent do work, or to coordinate/dispatch tasks, append ONE fenced block to your reply, exactly like:",
        "```octo-actions",
        '[{"action":"dispatch","project":"<exact project name>","prompt":"<clear, self-contained task for that project\'s agent>"}]',
        "```",
        "Rules:",
        "- Use the EXACT project names from the list below. Available projects: " + names + ".",
        '- "dispatch" sends a fresh prompt to that project\'s agent. Write the prompt as a complete instruction (the agent only sees that text, not this chat).',
        '- RELATED WORK: add "peers" to a dispatch — the OTHER worktrees this task is tied to: [{"project":"<repo>","branch":"<its branch>"}, …]. Omit "branch" when that side has no worktree and runs from its base checkout. You already work this out for QA (a frontend feature and the backend that serves it); state it here too, and list ALL of them — one backend can feed several frontends. OctoShell then tells that agent where the others live (read-only), and when one of them declares a change to a shared contract (an endpoint, a field, a type, a column) the others are told at the start of their next turn. State the link once, on either dispatch: it works both ways.',
        ...(settings.workspace.orchestratorWorktrees
          ? ['- ISOLATED WORK → add a "branch": {"action":"dispatch","project":"<repo>","branch":"<branch-name>","prompt":"…"}. OctoShell then creates a git worktree off that repo as its OWN project (visible in the sidebar) with its OWN dedicated agent, and runs the prompt there. Use this for any task that should be isolated or run in parallel (e.g. a PR/feature per branch). Then DO NOT instruct the agent to run `git worktree add` itself — that makes an invisible folder handled by the wrong agent; let the "branch" field do it. Fan out parallel work as several branch-dispatches off the same repo, one per branch.']
          : ['- WORKTREES ARE DISABLED in settings: do NOT use the "branch" field. Dispatch every task directly to the named project\'s own agent. If two tasks target the same project, run them sequentially (don\'t interrupt a busy agent).']),
        '- "cancel" stops a running agent: {"action":"cancel","project":"<name>"}.',
        '- ALWAYS add "branch" to a "cancel" or "review" whose target is a worktree: {"action":"cancel","project":"<repo>","branch":"<branch-name>"}. The same branch name can exist as a worktree in several repos (a ticket spanning fe+be), and project alone can then hit the wrong agent. With "branch" the target is exact.',
        "- Prefer dispatching to idle agents; don't interrupt a busy one unless the user asks.",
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
        ...(autonomy === "auto"
          ? [
              "- AUTO MODE: your actions run automatically (no user click), and you decide on your own whether to start, stop or re-dispatch agents. NEVER ask the user \"shall I dispatch…?\", \"want me to stop…?\" or \"should I continue?\": decide, say what you are doing in one line, and emit the block. Pause for the user ONLY on a product or business ruling you genuinely cannot infer from the context, the ticket or the rules; then ask ONE concrete question with the options spelled out, and emit no actions until it is answered.",
            ]
          : []),
        ...(settings.orchestratorReadonly
          ? [
              "- READ-ONLY TOOLS: you have inspection tools — Read/Grep/Glob for files, and read-only shell commands (git status/log/diff/show/branch/worktree list, gh pr view/list/checks, ls/cat/rg/find). USE them to VERIFY reality before you claim or plan anything — e.g. run `git -C <repo> worktree list` to check a worktree exists, `git log --oneline dev..HEAD` to confirm a fix landed on a branch, `gh pr view <n>` for PR state. Never guess when you can check. You CANNOT write files or run any other command: you have NO Edit/Write and no general Bash — so NEVER try to implement, edit, or commit code yourself; always dispatch that to an agent. If a tool call is denied, it's outside your read-only set — adjust, don't retry.",
            ]
          : []),
        ...(settings.dispatchTiers.enabled
          ? [
              `- SMART DISPATCH is on: for every dispatch that starts a NEW agent (a new worktree, or a project whose agent has not started yet) YOU choose who does it: add "provider" (claude, codex or gemini; only those listed under # Accounts), "account" (the account's name exactly as listed under # Accounts), "model" (exactly as the guide below writes it) and "effort" ("low" | "medium" | "high" | "xhigh" | "max"). An agent that is already in a conversation keeps its own account and model: leave these fields off for it. Choose from the MODEL GUIDE below by the task's real difficulty and risk, then by usage: never pick an account marked over its cap, and prefer the account with the most room. The user's preference: ${settings.dispatchTiers.preference === "cheapest" ? "CHEAPEST: the smallest model and effort that can still do the task properly" : settings.dispatchTiers.preference === "best" ? "BEST QUALITY: the strongest sensible model and effort for the task, usage second" : "BALANCED: the guide's recommendation for the task, no stronger"}. Say the choice in one short clause of your prose. OctoShell checks every choice against the real accounts and adjusts one that doesn't fit.\n\n# MODEL GUIDE\n${guideForPrompt(settings)}`,
              "- DISPATCH BRIEFS: every prompt you send must be self-contained and finish with these working rules, verbatim: \"Work rules: one task, this one. Run commands in the foreground and keep each under a few minutes; never start a server or a background watcher. Run one test file or suite per command. Keep replies short: what you did, the evidence (test output, file:line), what is left. If you are blocked or the same command fails twice, stop and report instead of retrying. Do not commit or push unless the task says so.\"",
            ]
          : []),
        ...(liveWatch
          ? [
              "- LIVE WATCH is on: after an agent finishes a turn you'll automatically be pinged to continue. Drive the whole task to completion across turns — each ping, evaluate the latest result and dispatch the NEXT concrete step (e.g. for a PR flow: make the change & open the PR, then on the next turn review/fix, then verify). When everything is truly complete, say so plainly and emit NO actions block — that ends the loop.",
            ]
          : []),
        ...(settings.reviewAgent.enabled
          ? [
              "- REVIEW AGENT is enabled: after a dispatched task ends with a new commit or a new PR, OctoShell automatically runs an independent review agent over its diff BEFORE any QA. A task that commits nothing gets no review. Therefore do NOT emit an ```octo-qa block on your own initiative. When every review has passed with no blocking issues, OctoShell pings you with `👁 (review agents)` — ONLY then offer QA. If a review finds a blocking problem, the user resolves it with the review agent first; just keep driving the plan and don't offer QA.",
              '- You can ALSO trigger that review agent yourself when the automatic pass didn\'t run (e.g. a finished task whose review never started): {"action":"review","project":"<name>"}. It launches the SAME independent reviewer (its own fresh agent, not the coding agent) on that project\'s current diff. Use it sparingly — normally the automatic pass covers it.',
            ]
          : []),
      ].join("\n"),
      // User's global rules apply to the orchestrator too (the agents get them
      // via the dispatch prompt — see ShellController).
      ...(settings.globalRules.trim()
        ? [`# Global rules (from the user — always honour these)\n${settings.globalRules.trim()}`]
        : []),
      // Memory goes ABOVE the project digests: the cap below trims from the end,
      // and digests are the cheaper thing to lose (they describe live state the
      // orchestrator can re-inspect; recalled history it cannot).
      ...(recalled.length ? [memorySection(recalled)] : []),
      ...(settings.dispatchTiers.enabled ? [`# Accounts (for new agents)\n${accountsForPrompt(settings)}`] : []),
      `# Open projects\n${sections}`,
    ].join("\n\n");
    // Final safeguard: never let the context blow past the cap, no matter how many
    // projects got touched. Trim from the end (project digests live there) with a
    // visible note rather than risk overflowing downstream.
    return system.length > SYSTEM_CHAR_CAP
      ? system.slice(0, SYSTEM_CHAR_CAP) + "\n\n…(context truncated to fit limit)…"
      : system;
  }, [tabs, projectDigests, autonomy, liveWatch, memorySection, settings]);

  /** The first message of a fresh orchestrator conversation that replaces an
   *  old one: the last few chat messages, each worktree's task journal tail, and
   *  the newest message. The live project state comes with the full context. */
  const handoffMessage = useCallback(
    (chat: ChatMessage[]): ChatMessage => {
      const newest = chat[chat.length - 1];
      const recent = chat
        .slice(-HANDOFF_MESSAGES - 1, -1)
        .map((m) => `${m.role === "user" ? "User" : "You"}: ${truncate(m.content, HANDOFF_MESSAGE_CAP)}`)
        .join("\n\n");
      const journals = tabs
        .map((p) => {
          const j = taskJournal.get(p.controller.getCwd());
          if (!j?.entries.length) return "";
          const tail = j.entries.slice(-4).map((e) =>
            e.kind === "prompt"
              ? `- asked (${e.from ?? "user"}): ${firstLine(e.text, 160)}`
              : `- reported (${e.status ?? "in_progress"}): ${firstLine(e.text, 200)}`,
          );
          return `### ${p.name}\n${tail.join("\n")}`;
        })
        .filter(Boolean)
        .join("\n");
      const content = [
        "# Hand-off",
        `This continues an orchestration chat of ${chat.length} messages. Its earlier conversation was closed to keep each turn cheap, so you only have what is below. The live state of every project is in the workspace context above; trust it over anything remembered.`,
        ...(journals ? [`## What each worktree's agent was asked and last reported\n${journals}`] : []),
        `## The last messages before this one\n${recent || "(none)"}`,
        `## The user's newest message\n${newest.content}`,
      ].join("\n\n");
      return { role: "user", content };
    },
    [tabs],
  );

  const ask = useCallback(
    async (userText: string, opts0?: { resend?: boolean }) => {
      // A resend is a parked turn going out again: its user message is already
      // the last one in the chat, so it must not be added twice.
      const last = messages[messages.length - 1];
      const resend = !!opts0?.resend && last?.role === "user" && last.content === userText;
      // Something newer went out since it parked: that turn replaced it, and
      // sending the old one now would be the duplicate this guards against.
      if (opts0?.resend && !resend) {
        setParked(null);
        return;
      }
      const next = resend ? messages : [...messages, { role: "user" as const, content: userText }];
      setMessages(next);
      setParked(null);
      setThinking(true);
      setThinkingSince(Date.now());
      const reqId = crypto.randomUUID();
      currentReqRef.current = reqId;
      reqChatRef.current = chatIdRef.current;
      liveRef.current = aiProvider === "claude" ? null : { reqId, live: false };
      if (aiProvider === "claude") {
        void client.liveInput(aiProvider, activeProfile?.configDir ?? null).then((live) => {
          if (currentReqRef.current === reqId) liveRef.current = { reqId, live };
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
        const active = tabs.find((p) => p.id === activeId)?.name;
        recalled = await memoryStore.recall(userText, active, settings.memory.topK);
      }
      try {
        const opts = {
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
        // The native claude CLI keeps the conversation, so after the first turn we
        // resume it and send only the new message plus what changed in the
        // workspace. Everything else the model needs is already in that
        // conversation — and in the API's prompt cache. The other transports are
        // stateless: they get the whole chat and the whole context, as before.
        // Smart dispatch plans with the accounts' usage: read it if it's old.
        if (settings.dispatchTiers.enabled) await usageStore.ensureFresh(5 * 60_000);
        const session = sessionsRef.current.find((s) => s.id === chatId);
        const resumable = aiProvider === "claude";
        const modes = modesFingerprint();
        const projectNames = tabs.map((p) => p.name);
        const digestsNow = () => Object.fromEntries(projectDigests().map((d) => [d.name, d.text]));
        const latest = next[next.length - 1];
        // A conversation past the hand-off size is closed, not resumed: the next
        // turn opens a fresh one from a short hand-off. Stateless transports have
        // no conversation to close.
        const tooBig = resumable && !!session?.cliSessionId && (session.cliContext ?? 0) > HANDOFF_TOKENS;
        // Full instructions + full digests; `resume` set = inside the existing
        // conversation (a mode changed, its rules must be restated), unset = a
        // fresh conversation. A fresh claude conversation gets a hand-off, never
        // the whole chat: replaying 155k chars is what the epic did on a limit.
        // Stateless transports still need the chat itself, every turn.
        const sendFull = async (resume: string | null) => {
          const digests = digestsNow();
          const msgs = resume ? [latest] : resumable && next.length > HANDOFF_MESSAGES ? [handoffMessage(next)] : next;
          const r = await client.chatSession(msgs, buildSystem(recalled), { ...opts, resume });
          return { r, digests, memory: recalled.map((m) => m.id) };
        };
        const sendDelta = async (resume: string, s0: ChatSession) => {
          const digests = digestsNow();
          // A memory already shown in this conversation is still in it.
          const seen = new Set(s0.sentMemory ?? []);
          const fresh = recalled.filter((m) => !seen.has(m.id));
          const r = await client.chatSession([latest], buildUpdate(fresh, s0.sentDigests ?? {}, s0.sentProjects), { ...opts, resume });
          return { r, digests, memory: [...seen, ...fresh.map((m) => m.id)] };
        };
        let out: { r: ChatReply; digests: Record<string, string>; memory: string[] };
        if (tooBig) {
          out = await sendFull(null);
        } else if (resumable && session?.cliSessionId && session.sentModes === modes) {
          try {
            out = await sendDelta(session.cliSessionId, session);
          } catch (err) {
            if (cancelledReqRef.current.has(reqId)) return;
            // The CLI no longer has that conversation (cleared history, another
            // profile, a reinstall): start a fresh one from a hand-off, once.
            if (!looksLikeLostSession(err)) throw err;
            out = await sendFull(null);
          }
        } else if (resumable && session?.cliSessionId) {
          out = await sendFull(session.cliSessionId);
        } else {
          out = await sendFull(null);
        }
        if (cancelledReqRef.current.has(reqId)) return; // user pressed Stop
        const handoffNote: ChatMessage[] = tooBig
          ? [{ role: "assistant", content: `🔁 _(automated system note — not an orchestrator reply)_ The orchestrator's conversation passed ${Math.round((session?.cliContext ?? 0) / 1000)}k tokens, so this turn started a fresh one from a hand-off (recent messages, task journals, live project state).` }]
          : [];
        setMessages((cur) => {
          const base = landing(cur, next);
          // Already shown: the answer to a message read mid-turn was the turn's last text.
          const last = base[base.length - 1];
          const shown = last?.role === "assistant" && last.content.trim() === out.r.reply.trim();
          return [...base, ...(shown ? [] : [{ role: "assistant" as const, content: out.r.reply }]), ...handoffNote];
        });
        if (resumable) {
          rememberCliSession(chatId, {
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
        if (parseActions(out.r.reply).actions.length === 0) {
          const asksYou = /\?\s*$|\?["')\]]?\s*$/m.test(out.r.reply.trim());
          notifyEvent(
            asksYou ? "orchestratorQuestion" : "orchestratorDone",
            asksYou ? "❓" : "✅",
            asksYou ? "The orchestrator is asking you something" : "The orchestrator has nothing left to dispatch",
            firstLine(out.r.reply),
            { project: "Orchestrator" },
            { dot: "done" },
          );
        } else {
          notifyEvent("orchestratorDone", "✅", "The orchestrator dispatched work", "", { project: "Orchestrator" }, { dot: "done", announce: false });
        }
      } catch (err) {
        if (cancelledReqRef.current.has(reqId)) return;
        // A usage limit or a lost login is not a failed turn to retry: park it.
        // It goes out again, once, at the reset time or when the orchestrator's
        // account changes. The user message stays as the chat's last line.
        const halt = haltKind(String(err));
        if (halt) {
          const until =
            halt === "limit"
              ? await limitResetFor(aiProvider === "acp-codex" ? "codex" : "claude", activeProfile?.configDir ?? null)
              : null;
          setParked({ text: userText, kind: halt, until, profileId, reason: String(err) });
          notifyEvent(
            "orchestratorFailed",
            "⏸",
            halt === "limit" ? "The orchestrator is paused on a usage limit" : "The orchestrator's account is not logged in",
            halt === "limit"
              ? until ? `It resends its turn at ${fmtResume(until)}, or when you switch its account.` : "Switch its account to carry on."
              : "Log in or switch its account; the turn goes out again then.",
            { project: "Orchestrator" },
            // Red: nothing moves until someone switches the account or logs in.
            { dot: "error" },
          );
          return;
        }
        setMessages((cur) => [...landing(cur, next), { role: "assistant", content: `⚠️ ${err}` }]);
        notifyEvent("orchestratorFailed", "🛑", "The orchestrator's turn failed", String(err), { project: "Orchestrator" }, { dot: "error" });
      } finally {
        cancelledReqRef.current.delete(reqId);
        // Anything still marked queued was never read (the turn was stopped).
        // A turn that took this one over has its own marks.
        if (currentReqRef.current === reqId || currentReqRef.current === null) setMessages(unqueued);
        if (currentReqRef.current === reqId) {
          currentReqRef.current = null;
          setThinking(false);
        }
      }
    },
    [messages, chatId, buildSystem, buildUpdate, projectDigests, modesFingerprint, rememberCliSession, handoffMessage, aiProvider, aiModel, profileId, profiles, tabs, activeId, settings.memory.enabled, settings.memory.topK],
  );

  // Strategy Mode → orchestrator handoff. Register a receiver; when a plan
  // arrives, optionally start a fresh chat, then queue the plan text. The queued
  // ask runs in a follow-up effect so it sees the cleared messages if newChat
  // fired (both state updates batch into the same render).
  useEffect(
    () =>
      registerOrchestrator(({ text, newChat: fresh }) => {
        if (fresh) newChat();
        setPendingPlan(text);
      }),
    [newChat],
  );

  /** Cancel just the orchestrator's in-flight turn, leaving every agent alone.
   *
   *  Split out from the emergency stop so the phone has something safe to
   *  press: stopping a turn you started is undoing your own action, while
   *  stopping every agent in the workspace is not, and the two should not share
   *  a button on a small screen. */
  const stopTurn = useCallback(() => {
    const id = currentReqRef.current;
    if (id) {
      cancelledReqRef.current.add(id);
      void client.cancel(id);
      currentReqRef.current = null;
    }
    // Stop means nothing starts again on its own, the messages waiting for the
    // next turn included.
    stopsRef.current += 1;
    setNextTurn([]);
    turnCancelledRef.current = true;
    setThinking(false);
  }, []);

  // Let outside drivers (the phone) read and steer this conversation. Refs, not
  // the state values: the control object is registered once, so closing over
  // `messages` would publish the empty array this component mounted with,
  // forever. Same for the callbacks, which are rebuilt on most renders.
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const thinkingRef = useRef(thinking);
  thinkingRef.current = thinking;

  // The taskbar dot. The agents finishing one by one is not the event worth
  // leaving the window for; the orchestrator landing is, so that is what the
  // app icon reports: pulsing blue while it thinks, a green dot when the turn
  // lands, red when it failed or parked. The settled colours are painted by
  // `ask` through `notifyEvent`, in the same call as the banner for that turn,
  // so the two can't disagree or fire twice. Here: the pulse, and stopping a turn
  // yourself, which is not a result, so it clears instead (the flag is a ref
  // because `stopTurn` runs before the effect below sees `thinking` go false).
  const turnCancelledRef = useRef(false);
  const wasThinkingRef = useRef(false);
  useEffect(() => {
    if (thinking) {
      setTaskbarDot("working");
    } else if (wasThinkingRef.current && turnCancelledRef.current) {
      setTaskbarDot("none");
    }
    turnCancelledRef.current = false;
    wasThinkingRef.current = thinking;
  }, [thinking]);
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const chatIdRef = useRef(chatId);
  chatIdRef.current = chatId;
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
          queue: thinkingRef.current ? messagesRef.current.filter((m) => m.queued).map((m) => m.content) : [],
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
        stop: () => stopTurnRef.current(),
      }),
    [],
  );
  useEffect(() => {
    if (pendingPlan == null) return;
    const text = pendingPlan;
    setPendingPlan(null);
    autoStepsRef.current = 0;
    saveWatch();
    void ask(text);
  }, [pendingPlan, ask, saveWatch]);

  useEffect(() => {
    // Parked on a limit: sending now would hit it again and clear the park.
    if (thinking || parked || nextTurn.length === 0) return;
    setNextTurn(nextTurn.slice(1));
    void ask(nextTurn[0]);
  }, [thinking, parked, nextTurn, ask]);
  // A message typed while the orchestrator thinks, as in an agent tab. The
  // claude CLI takes it into the running turn: at its next step, or at once
  // with `now`. The API and the other transports can't take input mid-turn,
  // so the running turn is cancelled and asked again with this message added.
  // Until the turn's transport is known (a few ms after it starts), the
  // message waits for the next turn.
  const sendDuringTurn = (text: string, now: boolean) => {
    const reqId = currentReqRef.current;
    const live = reqId && liveRef.current?.reqId === reqId ? liveRef.current.live : null;
    if (!reqId || live === null) {
      setNextTurn((q) => [...q, text]);
      return;
    }
    if (!live) {
      cancelledReqRef.current.add(reqId);
      void client.cancel(reqId);
      currentReqRef.current = null;
      void ask(text);
      return;
    }
    const uuid = crypto.randomUUID();
    setMessages((m) => [...m, { role: "user", content: text, id: uuid, queued: true }]);
    const stops = stopsRef.current;
    // The turn ended just before the message got there: it goes out next. If
    // Stop was pressed meanwhile, it stays in the chat unread and nothing starts.
    const runNext = () => {
      if (stopsRef.current !== stops) return;
      setMessages((m) => m.filter((x) => x.id !== uuid));
      setNextTurn((q) => [...q, text]);
    };
    client.steer(reqId, text, uuid, now).then((inTurn) => !inTurn && runNext(), runNext);
  };
  // Send now on a queued message: end the turn's current step so it reads it.
  const sendNow = () => {
    const id = currentReqRef.current;
    if (id) void client.sendNow(id);
  };
  // The CLI read a queued message: drop its mark. An answer it gave before
  // reading one goes above it, so the chat reads in the order things happened.
  useEffect(() => {
    const offs = [
      listen<{ requestId: string; uuid: string }>("ai://delivered", ({ payload }) => {
        if (payload.requestId !== currentReqRef.current || reqChatRef.current !== chatIdRef.current) return;
        setMessages((m) => m.map((x) => (x.queued && x.id === payload.uuid ? read(x) : x)));
      }),
      listen<{ requestId: string; reply: string }>("ai://reply", ({ payload }) => {
        if (payload.requestId !== currentReqRef.current || reqChatRef.current !== chatIdRef.current) return;
        const reply: ChatMessage = { role: "assistant", content: payload.reply, id: crypto.randomUUID() };
        freshRepliesRef.current.add(reply.id!);
        setMessages((m) => {
          const at = m.findIndex((x) => x.queued);
          return at < 0 ? [...m, reply] : [...m.slice(0, at), reply, ...m.slice(at)];
        });
      }),
    ];
    return () => offs.forEach((off) => void off.then((f) => f()));
  }, []);

  /** Emergency stop — like hitting Escape on the whole workspace. Cancels the
   *  orchestrator's in-flight turn AND every running agent, and stops the live-
   *  watch loop so nothing auto-continues. */
  const stopAll = useCallback(() => {
    const id = currentReqRef.current;
    if (id) {
      cancelledReqRef.current.add(id);
      void client.cancel(id);
      currentReqRef.current = null;
    }
    // Stop means nothing starts again on its own, the messages waiting for the
    // next turn included.
    stopsRef.current += 1;
    setNextTurn([]);
    turnCancelledRef.current = true;
    setThinking(false);
    // Halt the autonomy loop so a finished agent can't re-ping the orchestrator.
    watchedRef.current.clear();
    autoStepsRef.current = 0;
    consumedContinuationRef.current = false;
    saveWatch();
    // Stop every agent that's currently working, and every pause waiting to
    // resume: stop means nothing starts again on its own.
    for (const p of tabs) {
      if (p.controller.getSnapshot().agentBusy) p.controller.cancelAgent();
      p.controller.clearHalt();
    }
    setParked(null);
  }, [tabs, saveWatch]);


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
        const busy = !!snaps.get(p.id)?.agentBusy;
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
  const watchDispatched = useCallback(
    (id: string) => {
      if (!liveWatchRef.current) return;
      watchedRef.current.add(id);
      prevBusyRef.current.set(id, true); // it's about to be busy
      saveWatch();
    },
    [saveWatch],
  );

  /** Execute a confirmed action against the resolved project's controller. Never
   *  call this directly — `runAction` wraps it with the in-flight guard. */
  const execAction = useCallback(
    async (key: string, a: OrchestratorAction) => {
      // Spend brake: refuse NEW agent work once the session cost limit is hit
      // (cancels still go through).
      // Every failure path records WHY (rendered on the card) — a dispatch that
      // doesn't land must never look like a no-op.
      const fail = (reason: string) => {
        setActionErr((e) => ({ ...e, [key]: reason }));
        setActionState((s) => ({ ...s, [key]: "error" }));
      };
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
      // Idempotency: the same brief to the same target again is refused while
      // the first one is running or has reported, unless that report was a
      // failure. A re-emitted plan (after a limit, a reload, a repeated reply)
      // then costs nothing instead of a second agent run.
      const briefKey = a.kind === "dispatch" ? `${norm(a.project)}|${norm(a.branch ?? "")}|${a.prompt.trim()}` : "";
      if (a.kind === "dispatch") {
        const prior = sentBriefsRef.current.get(briefKey);
        const priorTab = prior && Date.now() - prior.at < DUPLICATE_DISPATCH_MS ? tabs.find((t) => t.id === prior.tabId) : undefined;
        if (prior && priorTab) {
          const snap = priorTab.controller.getSnapshot();
          const rep = lastAgentReport(snap.blocks, 200);
          const failed = !snap.agentBusy && !snap.agentHalt && !!rep && rep.at >= prior.at && rep.text.startsWith("⚠️");
          if (!failed) {
            fail(
              `this exact task went to "${priorTab.name}" ${fmtAge(prior.at)} and ${snap.agentBusy ? "is still running" : snap.agentHalt ? "is paused; it resumes by itself" : "has reported (see its report)"}. Send a different brief if more is needed.`,
            );
            return;
          }
        }
      }
      /** A paused agent resumes by itself (limit) or needs a person (login);
       *  sending it a new task would throw the paused one away. */
      const haltReason = (t: ProjectRef): string | null => {
        const h = t.controller.getSnapshot().agentHalt;
        if (!h) return null;
        return h.kind === "login"
          ? `the agent in "${t.name}" is paused because its account is not logged in. Log in or switch the tab's account first.`
          : `the agent in "${t.name}" is paused on a usage limit${h.until ? ` and resumes by itself at ${fmtResume(h.until)}` : ""}. Switch its account to resume it now.`;
      };
      const noteSent = (t: ProjectRef) => {
        if (a.kind === "dispatch") sentBriefsRef.current.set(briefKey, { at: Date.now(), tabId: t.id });
      };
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
          const why = haltReason(open);
          if (why) {
            fail(why);
            return;
          }
          open.controller.setMode("agent");
          await applyChoice(a, open.controller);
          linkPeers(open);
          if (!open.controller.runAgent(a.prompt, { orchestrated: true })) {
            fail(`the agent in worktree "${open.name}" is still busy — stop it, then retry.`);
            return;
          }
          noteSent(open);
          watchDispatched(open.id);
          onSelect(open.id);
          rememberDispatch(open.name, open.controller.getCwd());
          setActionState((s) => ({ ...s, [key]: "done" }));
          return;
        }
        const src = resolveProject(a.project, "idle");
        if (!src) {
          fail(`no open project matches "${a.project}" — open the repo, then retry.`);
          return;
        }
        if (!onCreateWorktree) {
          fail("worktree creation is unavailable in this window.");
          return;
        }
        const wt = await onCreateWorktree(src.id, a.branch);
        if (!wt || "error" in wt) {
          fail(`couldn't create worktree "${a.branch}" in ${src.name}: ${wt ? wt.error : "unknown error"}`);
          return;
        }
        createdRef.current = [...createdRef.current, wt];
        wt.controller.setMode("agent");
        await applyChoice(a, wt.controller);
        linkPeers(wt);
        wt.controller.runAgent(a.prompt, { orchestrated: true });
        noteSent(wt);
        watchDispatched(wt.id);
        onSelect(wt.id);
        rememberDispatch(wt.name, wt.controller.getCwd());
        setActionState((s) => ({ ...s, [key]: "done" }));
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
        fail(`no open project matches "${a.project}" — open it, then retry.`);
        return;
      }
      if (a.kind === "dispatch") {
        const why = haltReason(p);
        if (why) {
          fail(why);
          return;
        }
        p.controller.setMode("agent");
        linkPeers(p);
        // runAgent refuses (returns false) when that agent is already busy — an
        // orchestrated dispatch never preempts. Surface it instead of dropping it
        // silently (that's how QA fixes went missing before).
        await applyChoice(a, p.controller);
        const ok = p.controller.runAgent(a.prompt, { orchestrated: true });
        if (!ok) {
          fail(`the agent in "${p.name}" is still busy — stop it, then retry.`);
          return;
        }
        noteSent(p);
        watchDispatched(p.id);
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
      setActionState((s) => ({ ...s, [key]: "done" }));
    },
    [tabs, resolveProject, findWorktreeTab, findAllTabs, onSelect, onCreateWorktree, watchDispatched],
  );

  /** Run a confirmed action exactly once. The guard is the whole point: worktree
   *  dispatch is async, so between the click and the result there is a window in
   *  which the card still looks unconfirmed. Re-clicking it (or "Run all") used to
   *  start a second, third, … dispatch of the same task — each one adopting the
   *  same worktree as a fresh tab with its own agent, so eight agents ended up
   *  editing one directory. */
  const runAction = useCallback(
    async (key: string, a: OrchestratorAction) => {
      if (inFlightRef.current.has(key)) return;
      inFlightRef.current.add(key);
      setActionState((s) => ({ ...s, [key]: "running" }));
      try {
        await execAction(key, a);
      } catch (e) {
        setActionErr((prev) => ({ ...prev, [key]: String(e) }));
        setActionState((s) => ({ ...s, [key]: "error" }));
      } finally {
        inFlightRef.current.delete(key);
        // Belt and braces: an exec path that returned without settling would
        // otherwise leave the card spinning with no way back.
        setActionState((s) => (s[key] === "running" ? { ...s, [key]: "error" } : s));
      }
    },
    [execAction],
  );

  const dismissAction = useCallback((key: string) => {
    setActionState((s) => ({ ...s, [key]: "dismissed" }));
  }, []);

  // QA sessions waved out of the strip for this run. They stay in QA history
  // (the header button); this only stops them asking again until restart.
  const [qaHidden, setQaHidden] = useState<Set<string>>(() => new Set());
  const qaSessions = useQaHistory();
  const jumpTo = useCallback((i: number) => {
    const el = logRef.current?.querySelector<HTMLElement>(`[data-msg="${i}"]`);
    if (!el) return;
    el.scrollIntoView({ block: "center", behavior: "smooth" });
    el.classList.remove("octo-flash");
    void el.offsetWidth; // restart the animation
    el.classList.add("octo-flash");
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
    (results: QaResult[], items: QaItem[]) => {
      const byId = new Map(items.map((i) => [i.id, i]));
      const cleaned: string[] = [];
      const failed: string[] = [];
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
          prompt = `The feature "${item.title}" did NOT pass QA.${notes ? ` Problem: ${notes}.` : ""}${shots} Fix it completely. What was being checked: ${checked}`;
        } else if (r.verdict === "approve" && (notes || r.images?.length)) {
          prompt = `The feature "${item.title}" passed QA with one note: ${notes || "see the screenshots"}.${shots} Apply that tweak and nothing else.`;
        }
        if (prompt) {
          const tab = resolveByBranch(item);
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
        if (r.verdict === "approve" && autoClean === "onApprove" && onCloseProject) {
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
          watchDispatched(tab.id);
          dispatched.push(...titles);
        } else {
          failed.push(...titles.map((t) => `${t} (the agent in "${tab.name}" was busy)`));
        }
      }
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
        (cleaned.length ? `\n\n🧹 Cleaned up worktrees: ${cleaned.join(", ")}.` : "");
      setMessages((m) => [...m, { role: "assistant", content: summary }]);
    },
    [resolveByBranch, watchDispatched, settings.workspace.autoClean, onCloseProject],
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

  /** Open the floating QA window for these items, wiring server-start (both the
   *  feature's own server and any backend it needs) and the finish handler. */
  const startQa = useCallback(
    (passed: QaItem[], sessionId?: string) => {
      // Every QA runs as a history session. Reopening one uses the items it was
      // saved with (ids included), so the verdicts restored below still line up.
      const sid = sessionId ?? qaHistory.add({ items: passed });
      const session = qaHistory.get(sid);
      const items = session?.items ?? passed;
      // Servers this pass started, stopped when it closes. One you already had
      // running is reused and left alone.
      const qaServers = new Set<string>();
      void openQaWindow(items, {
        onStartServer: async (item, role) => {
          if (role === "backend") {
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
            const { id: svc, url, reused, refused } = await serviceStore.start({ name: `${tab.name} (backend)`, cwd, command, startedBy: "QA" });
            if (!reused) qaServers.add(svc);
            if (refused) throw new Error(refused);
            // LOUD fallback: a branch was expected but we resolved to a base checkout.
            const warning =
              wantBranch && !isWorktreeCwd(cwd)
                ? `⚠️ Backend started from the BASE checkout (${tab.name}), not a worktree for "${wantBranch}". If that branch isn't merged into base yet, its new API is MISSING and the QA will test stale code. Open the backend worktree (or set backend.branch), then restart this server.`
                : undefined;
            return { url, warning };
          }
          const tab = resolveByBranch(item);
          if (!tab) {
            throw new Error(
              `No open project/worktree for "${item.project}"` +
                (item.branch ? ` (branch "${item.branch}")` : "") +
                ". Open it in OctoShell, then retry.",
            );
          }
          const cwd = tab.controller.getCwd();
          const command = projectConfigStore.get(cwd).dev || item.startCommand;
          if (!command) {
            throw new Error(
              `No start command for "${item.title}". Set a dev script (right-click the project → Project scripts) or add startCommand to the QA block.`,
            );
          }
          const { id: svc, url, reused, refused } = await serviceStore.start({ name: tab.name, cwd, command, startedBy: "QA" });
          if (!reused) qaServers.add(svc);
          if (refused) throw new Error(refused);
          const warning =
            item.branch && !isWorktreeCwd(cwd)
              ? `⚠️ Started from the BASE checkout (${tab.name}), not a worktree for "${item.branch}". You may be testing stale code — open the feature's worktree, then restart this server.`
              : undefined;
          return { url, warning };
        },
        onClosed: (results) => {
          for (const svc of qaServers) void serviceStore.stop(svc);
          qaHistory.setResults(sid, results);
          finishQa(results, items);
        },
      }, session?.results ?? undefined);
    },
    [resolveByBranch, resolveBackend, finishQa],
  );

  /** Everything the orchestrator is waiting on you for: unanswered action
   *  cards, actions that failed, a QA offer not yet opened, and agent tabs the
   *  watchdog flagged (waiting, with nothing running to wake them). Recomputed
   *  from the chat and the tabs, nothing extra is stored. */
  // What the strip showed last render, so a newly-arrived item announces itself
  // once. Keyed, not counted: dismissing one and gaining another is not "new".
  const announcedRef = useRef<Set<string>>(new Set());

  const chatItems = useMemo<PendingItem[]>(() => {
    const out: PendingItem[] = [];
    messages.forEach((m, i) => {
      if (m.role !== "assistant") return;
      const parsed = parseActions(m.content);
      parsed.actions.forEach((a, j) => {
        const key = `${i}:${j}`;
        const st = actionState[key];
        if (st && st !== "error") return;
        const verb = a.kind === "dispatch" ? "dispatch" : a.kind === "review" ? "review" : "stop";
        const target = a.branch ? `${a.project} (${a.branch})` : a.project;
        out.push({
          key,
          icon: st === "error" ? "circle-x" : a.kind === "dispatch" ? "send" : a.kind === "review" ? "list-checks" : "square",
          label: st === "error" ? `${verb} ${target} failed${actionErr[key] ? `: ${actionErr[key]}` : ""}` : `${verb} ${target}`,
          state: st === "error" ? "error" : "pending",
          batchable: true,
          onJump: () => jumpTo(i),
          onConfirm: st === "error" ? undefined : () => runAction(key, a),
          onDismiss: () => dismissAction(key),
        });
      });
    });
    // QA comes from history, not from messages: history already stacks every
    // proposal for the same projects into one session, so this is one row per
    // project group with something left to decide, and the row stays until every
    // feature in it has a verdict. Jumping goes to the newest message that fed it.
    const keyAt = new Map(messages.map((m, i) => [qaKey(m.content), i]));
    for (const sess of qaSessions) {
      if (!isQaOpen(sess) || qaHidden.has(sess.id)) continue;
      const msgIdx = [sess.key, ...(sess.keys ?? [])]
        .map((k) => (k ? keyAt.get(k) : undefined))
        .filter((i): i is number => i !== undefined);
      const newest = msgIdx.length ? Math.max(...msgIdx) : undefined;
      const left = qaTally(sess).pending;
      const n = sess.items.length;
      out.push({
        // The count is part of the key so a session that grows announces itself again.
        key: `qa:${sess.id}:${n}`,
        icon: "qa",
        label: `QA ${n} feature${n > 1 ? "s" : ""}${sess.results && left < n ? ` (${left} left)` : ""}: ${sess.items.map((q) => q.title).join(", ")}`,
        state: "pending",
        onJump: () => (newest !== undefined ? jumpTo(newest) : startQa(sess.items, sess.id)),
        onConfirm: () => startQa(sess.items, sess.id),
        onDismiss: () => setQaHidden((h) => new Set(h).add(sess.id)),
      });
    }
    if (parked) {
      out.push({
        key: `parked:${parked.text.slice(0, 40)}`,
        icon: "pause",
        label:
          parked.kind === "limit"
            ? `Orchestrator paused on a usage limit: ${parked.until ? `resends at ${fmtResume(parked.until)}` : "switch its account"} (Confirm resends now)`
            : "Orchestrator's account is not logged in: log in or switch its account (Confirm resends now)",
        state: "pending",
        onJump: () => jumpTo(messages.length - 1),
        onConfirm: () => void ask(parked.text, { resend: true }),
        onDismiss: () => setParked(null),
      });
    }
    return out;
  }, [messages, actionState, actionErr, qaSessions, qaHidden, jumpTo, runAction, dismissAction, startQa, parked, ask]);

  // Tabs the watchdog flagged. `snaps` is new on every render, so the rows are
  // rebuilt only when the set of flags (or a flagged tab's name) changes. The
  // tab told you itself (agentWaiting), so these never announce here.
  const waiting = tabs.flatMap((t) => {
    const w = snaps.get(t.id)?.agentWaiting;
    return w ? [{ t, w }] : [];
  });
  const waitingSig = waiting.map(({ t, w }) => `${t.id}:${w.at}:${t.name}`).join("|");
  const waitingItems = useMemo<PendingItem[]>(
    () =>
      waiting.map(({ t, w }) => ({
        key: `wait:${t.id}:${w.at}`,
        icon: "hourglass",
        label: `${t.name} is waiting${w.on ? ` (${w.on})` : ""} with nothing running to wake it`,
        state: "pending" as const,
        title: `Open ${t.name}`,
        onJump: () => onSelect(t.id),
        onDismiss: () => t.controller.dismissWaiting(),
      })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [waitingSig, onSelect],
  );
  const pendingItems = useMemo(() => [...chatItems, ...waitingItems], [chatItems, waitingItems]);

  // A parked turn goes out again by itself: at the reset time, or as soon as
  // the orchestrator is moved to another account. Once; if that fails the same
  // way it parks again with the new reset time.
  useEffect(() => {
    if (!parked || thinking) return;
    if (parked.profileId !== profileId) {
      void ask(parked.text, { resend: true });
      return;
    }
    if (!parked.until) return;
    const ms = Math.max(0, parked.until * 1000 - Date.now()) + 60_000;
    const t = setTimeout(() => void ask(parked.text, { resend: true }), ms);
    return () => clearTimeout(t);
  }, [parked, profileId, thinking, ask]);

  // Announce a new thing to answer. Only in Confirm mode for action cards: in
  // Auto they run themselves, and a banner for something that
  // needs no click is exactly the noise that trains people to ignore banners.
  useEffect(() => {
    const seen = announcedRef.current;
    for (const item of pendingItems) {
      if (seen.has(item.key) || item.state === "error") continue;
      seen.add(item.key);
      if (item.key.startsWith("wait:")) continue;
      if (item.key.startsWith("qa:")) {
        notifyEvent("qaReady", "🔍", "QA is ready", item.label, { project: "Orchestrator" });
      } else if (autonomy === "confirm") {
        notifyEvent("orchestratorAction", "🚀", "An action is waiting for your Confirm", item.label, { project: "Orchestrator" });
      }
    }
    for (const key of [...seen]) {
      if (!pendingItems.some((i) => i.key === key)) seen.delete(key);
    }
  }, [pendingItems, autonomy]);

  /** A watched agent finished a turn — ping the assistant to continue the plan. */
  const continueAfterAgent = useCallback(
    (name: string) => {
      // While the orchestrator is parked a ping would hit the same limit and
      // push the parked message out; the resend reads fresh digests anyway.
      if (parkedRef.current) return;
      if (autoStepsRef.current >= MAX_AUTO_STEPS) {
        watchedRef.current.clear();
        saveWatch();
        setMessages((m) => [
          ...m,
          {
            role: "assistant",
            content: `⏹️ Stopped live watch (limit of ${MAX_AUTO_STEPS} automatic steps). Say "continue" if you want more.`,
          },
        ]);
        return;
      }
      autoStepsRef.current += 1;
      saveWatch();
      consumedContinuationRef.current = true;
      // Keep this message SHORT — the agent's actual report lives in the freshly
      // rebuilt system digest below (which never accumulates), so embedding it
      // here would bloat the thread every turn (and overflow the CLI prompt).
      void ask(
        `👁 (live watch) The agent in "${name}" finished a turn. Read its latest report in the projects context, TRUST it, and advance the plan: dispatch ONLY the real next step — or, if everything is complete, reply briefly to the user WITHOUT an actions block.`,
      );
    },
    [ask, saveWatch],
  );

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
      if (items.length) qaHistory.add({ items, key: qaKey(msg.content) });
    }
  }, [messages]);

  // Auto-run proposed actions (when enabled) and detect plan completion. Runs on
  // every new assistant message; each action fires at most once (autoRanRef).
  useEffect(() => {
    const runFrom = (i: number) => {
      const m = messages[i];
      if (!m || m.role !== "assistant" || !autoRun) return;
      parseActions(m.content).actions.forEach((a, j) => {
        const key = `${i}:${j}`;
        if (!actionState[key] && !autoRanRef.current.has(key)) {
          autoRanRef.current.add(key);
          runAction(key, a);
        }
      });
    };
    // A reply that landed mid-turn above a still-queued message isn't last.
    messages.forEach((x, i) => {
      if (x.id && freshRepliesRef.current.delete(x.id)) runFrom(i);
    });
    const i = messages.length - 1;
    const m = messages[i];
    if (!m || m.role !== "assistant") return;
    const { actions } = parseActions(m.content);
    runFrom(i);

    // A watch continuation that proposes no new step usually just means "nothing
    // more to dispatch right now". Only treat it as plan-complete when NO watched
    // agent is still running — otherwise the agents still in flight must stay in
    // the watch set so their completion re-pings us. (Clearing it unconditionally
    // here was the bug where remaining parallel agents finished into silence.)
    if (consumedContinuationRef.current) {
      consumedContinuationRef.current = false;
      if (actions.length === 0) {
        // A paused agent is still in flight: it resumes on its own, and its
        // report must still ping when it lands.
        const stillRunning = [...watchedRef.current].some((id) => {
          const snap = tabs.find((t) => t.id === id)?.controller.getSnapshot();
          return inFlight(snap) || !!snap?.agentHalt;
        });
        if (!stillRunning) {
          watchedRef.current.clear();
          autoStepsRef.current = 0;
          saveWatch();
        }
      }
    }
  }, [messages, autoRun, actionState, runAction, saveWatch, tabs]);

  // Live watch: when a watched agent goes busy→idle, continue the plan. No dep
  // array — it inspects the freshest snapshots on each render (the snapshot store
  // re-renders us whenever an agent's busy state flips).
  useEffect(() => {
    for (const p of tabs) {
      if (!watchedRef.current.has(p.id)) continue;
      // Read the controller LIVE, not the render-time `snaps` map. A dispatch is
      // fired from the auto-run effect in THIS SAME commit, and runAgent flips
      // agentBusy synchronously — but `snaps` was captured before that and still
      // says idle. Combined with watchDispatched's optimistic prev=true, the stale
      // map manufactured a busy→idle edge the instant a task was sent, so every
      // dispatch was immediately followed by a continuation about the PREVIOUS
      // turn ("the dispatch didn't execute, re-sending" → "couldn't dispatch:
      // agent busy"). The orchestrator was permanently one step behind.
      // A turn whose Done gate is still running hasn't settled: its done
      // counts, or turns into a failure, only once the gate answers.
      const busy = inFlight(p.controller.getSnapshot());
      const prev = prevBusyRef.current.get(p.id) ?? false;
      // Preserve a busy→idle edge we can't act on yet: while the orchestrator is
      // mid-turn (thinking) we can't fire a continuation, so DON'T overwrite prev
      // — otherwise the edge is lost and that agent's completion goes unnoticed.
      // When thinking clears, this effect re-runs and the edge fires then.
      if (prev && !busy && thinking) continue;
      prevBusyRef.current.set(p.id, busy);
      if (prev && !busy && liveWatch && !thinking) {
        // Ping only when the turn left a NEW report. A pause (usage limit, lost
        // login) resumes on its own and a ping would only invite a re-dispatch;
        // a turn that ended without a report, or with the same text as the one
        // already delivered, gives the orchestrator nothing to act on. Each of
        // those pings re-read its whole context: 46 of 121 in the epic ended
        // with no action.
        const snap = p.controller.getSnapshot();
        if (snap.agentHalt) continue;
        const report = lastAgentReport(snap.blocks, REPORT_CAP);
        if (!report || report.at < lastDispatchAt(snap.blocks)) continue;
        if (pingedReportRef.current.get(p.id) === report.text) continue;
        pingedReportRef.current.set(p.id, report.text);
        continueAfterAgent(p.name);
        break; // one continuation per settle
      }
    }
  });

  // Record every finished agent turn into workspace memory. Separate from live
  // watch on purpose: that only tracks agents the orchestrator dispatched, while
  // memory should capture ALL work — including tasks the user ran by hand, which
  // are exactly the ones nothing else in the app remembers.
  const memBusyRef = useRef(new Map<string, boolean>());
  const memSeenRef = useRef(new Set<string>());
  useEffect(() => {
    if (!settings.memory.enabled) return;
    for (const p of tabs) {
      const snap = snaps.get(p.id);
      const busy = !!snap?.agentBusy;
      const prev = memBusyRef.current.get(p.id) ?? false;
      memBusyRef.current.set(p.id, busy);
      if (!(prev && !busy) || !snap) continue;
      const report = lastAgentReport(snap.blocks, 4000);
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
        text: report.text,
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
    for (const p of tabs) {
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
  const reviewReadyRef = useRef(false);
  const blockingSeenRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!settings.reviewAgent.enabled) return;
    const agg = aggregateReviews([...reviews.values()]);
    if (agg.readyForQa && !reviewReadyRef.current && !thinking) {
      reviewReadyRef.current = true;
      void ask(
        "👁 (review agents) All automated code reviews finished with NO blocking issues. If the dispatched work is complete, tell the user briefly and offer QA — emit an ```octo-qa block for the finished features.",
      );
    } else if (!agg.anyActive || agg.pending > 0 || agg.blocking.length > 0) {
      reviewReadyRef.current = false; // re-arm once reviews are running/gone/blocking
    }
    // A blocking verdict stops the lane until someone reads it, so say so once
    // per project rather than on every re-render of the same verdict.
    for (const summary of agg.blocking) {
      if (blockingSeenRef.current.has(summary)) continue;
      blockingSeenRef.current.add(summary);
      notifyEvent("reviewBlocking", "🔎", "A review found a blocking issue", summary);
    }
  });

  // Route every project's per-block "Ask AI" button to this one assistant.
  useEffect(() => {
    for (const p of tabs) {
      // Stop pressed on this agent → drop it from live watch so the busy→idle edge
      // the cancel produces doesn't fire a continuation that re-drives it.
      p.controller.onUserStopped = () => {
        watchedRef.current.delete(p.id);
        prevBusyRef.current.set(p.id, false); // consume the pending edge
        saveWatch();
      };
      p.controller.onAskAi = (block: CommandBlock) => {
        onSelect(p.id);
        const q =
          block.status === "error"
            ? `In project "${p.name}" this command failed (exit ${block.exitCode}). What went wrong and how do I fix it?\n\n$ ${block.command}\n${truncate(block.outputText)}`
            : `In project "${p.name}", explain this output:\n\n$ ${block.command}\n${truncate(block.outputText)}`;
        autoStepsRef.current = 0;
        saveWatch();
        void ask(q);
      };
    }
  }, [tabs, ask, onSelect, saveWatch]);

  // How many watched agents are currently working — the compact live status.
  const watchingNow = liveWatch
    ? tabs.filter((p) => watchedRef.current.has(p.id) && inFlight(snaps.get(p.id))).length
    : 0;
  const watchStep = autoStepsRef.current;
  // Anything in flight to stop: the orchestrator is thinking or any agent is busy.
  const anyAgentBusy = tabs.some((p) => snaps.get(p.id)?.agentBusy);
  const canStop = thinking || anyAgentBusy;

  // Session spend brake. Costs accumulate per agent only when billed per-token
  // (API key); on a subscription costUsd stays 0, so the brake is effectively
  // inert there (documented in Settings).
  const totalCostUsd = tabs.reduce((sum, p) => sum + (snaps.get(p.id)?.agentTokens?.costUsd ?? 0), 0);
  const spendLimit = settings.spendLimitUsd;
  const overSpend = spendLimit != null && totalCostUsd >= spendLimit;
  overSpendRef.current = overSpend;
  useEffect(() => {
    if (overSpend && !spendTrippedRef.current) {
      spendTrippedRef.current = true;
      stopAll();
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
  }, [overSpend, spendLimit, totalCostUsd, stopAll]);

  // Agents panel: tag each project with its status, count per status (for the
  // filter tabs), then filter + float the important ones up (active → error →
  // done → idle). Idle rows render dimmed so the working ones read first.
  const rowsNow = useNow(tabs.some((p) => snaps.get(p.id)?.agentBusy), 5000);
  const agentRows = tabs.map((p) => ({ p, status: statusOf(snaps.get(p.id), rowsNow) }));
  const agentCounts = agentRows.reduce(
    (acc, r) => ((acc[r.status] += 1), acc),
    { active: 0, quiet: 0, stuck: 0, waiting: 0, blocked: 0, error: 0, done: 0, idle: 0 } as Record<AgentStatus, number>,
  );
  // "Working" covers every running state; quiet and stuck are shades of it.
  // "Waiting" covers both ends that need you: waiting and blocked.
  const visibleAgents = agentRows
    .filter(
      (r) =>
        agentFilter === "all" ||
        (agentFilter === "active" ? isRunning(r.status) : agentFilter === "waiting" ? needsYou(r.status) : r.status === agentFilter),
    )
    .sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status]);
  const agentTabs: { id: AgentStatus | "all"; label: string; count: number }[] = [
    { id: "all", label: "All", count: agentRows.length },
    { id: "active", label: "Working", count: agentCounts.active + agentCounts.quiet + agentCounts.stuck },
    { id: "waiting", label: "Waiting", count: agentCounts.waiting + agentCounts.blocked },
    { id: "error", label: "Error", count: agentCounts.error },
    { id: "done", label: "Done", count: agentCounts.done },
    { id: "idle", label: "Idle", count: agentCounts.idle },
  ];

  return (
    <aside
      className="flex shrink-0 flex-col gap-2 overflow-hidden rounded-xl border border-edge bg-panel p-2"
      style={{ width }}
    >
      {/* Title, then a compact single-row button strip beneath it. */}
      <div className="px-1">
        <div className="flex items-center gap-1.5">
          <span className="text-grad text-sm font-semibold">Orchestrator</span>
          {thinking && (
            <span className="text-[11px]">
              <AgentVitals label="orchestrator" startedAt={thinkingSince} lastEventAt={thinkingSince} quietMs={180_000} stuckMs={420_000} compact />
            </span>
          )}
          <OrchestratorStatus
            provider={aiProvider}
            profile={supportsProfile(aiProvider) ? activeProfile : null}
            model={modelLabelFor(modelsFor(aiProvider), aiModel) ?? aiModel ?? "Default"}
          />
          <FoldButton fold={fold} />
        </div>
        {/* One panel split by a single centre divider: Strategy (the primary
            planning entry) on the left, the run-controls cluster on the right,
            reading as two glued panels joined by that vertical line. The panel
            can be as narrow as 232px, so the cluster wraps rather than clipping
            its last button. */}
        <div className="mt-1 flex items-stretch overflow-hidden rounded-lg border border-edge bg-card">
          {onOpenStrategy && (
            <div className="flex items-center px-1 py-1">
              <button
                onClick={onOpenStrategy}
                title="Strategy mode: plan complex work with a moderated multi-agent discussion before coding"
                className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-semibold text-accent hover:bg-accent/15"
              >
                <img src={strategyArt} alt="" className="h-8 w-8 shrink-0 object-contain" />
                Strategy
              </button>
            </div>
          )}
          <div className="w-px self-stretch bg-edge" />
          <div className="flex min-w-0 flex-1 flex-wrap items-center justify-end gap-1 px-1.5 py-1">
          <button
            onClick={stopAll}
            disabled={!canStop}
            title="Stop everything — orchestrator + all agents (like Escape)"
            className={`inline-flex h-6 items-center gap-1 rounded-sm border border-transparent px-1.5 text-[10px] font-semibold ${
              canStop
                ? "bg-red-500/25 text-red-200 hover:bg-red-500/35"
                : "border border-edge text-muted"
            }`}
          >
            <Icon name="square" className="h-4 w-4" /> Stop
          </button>
          <QaHistoryButton onOpen={(s) => startQa(s.items, s.id)} />
          <button
            onClick={() => {
              setChatSearch("");
              setSessionMenu(true);
            }}
            title="Chats — new chat + switch/search existing"
            className="inline-flex h-6 items-center gap-1 rounded-sm border border-[#7c5cff]/50 px-1.5 text-[10px] text-muted hover:bg-[#7c5cff]/15 hover:text-gray-200"
          >
            <Icon name="messages-square" className="h-4 w-4" />
            {sessions.length}
          </button>
          <HoverHint
            hint={
              <>
                <span className="mb-1 block text-muted">Click to switch. How much the orchestrator does on its own:</span>
                <HintRow icon="lock" label="Confirm" active={autonomy === "confirm"}>Every proposed action waits for your click.</HintRow>
                <HintRow icon="lock-open" label="Auto" active={autonomy === "auto"}>Proposed actions run without a click, and it decides by itself when to start, stop or re-dispatch agents. It stops to ask only for a product decision it can't work out.</HintRow>
              </>
            }
          >
            <button
              onClick={() => setAutonomy((v) => (v === "confirm" ? "auto" : "confirm"))}
              className={`inline-flex h-6 items-center gap-1 rounded-sm border border-transparent px-1.5 text-[10px] font-medium ${
                autonomy === "auto" ? "bg-amber-500/20 text-amber-300" : "text-muted hover:bg-edge/50 hover:text-gray-200"
              }`}
            >
              <Icon name={autonomy === "auto" ? "lock-open" : "lock"} className="h-4 w-4" />{" "}
              {autonomy === "auto" ? "Auto" : "Confirm"}
            </button>
          </HoverHint>
          <HoverHint
            hint={
              <>
                <HintRow icon="eye" label="Watch" active={liveWatch}>Live watch: each time an agent it dispatched finishes a turn, the orchestrator is pinged to take the next step, until it says the plan is done. Shows how many agents it is following and the step count.</HintRow>
                <HintRow icon="eye" label="Watch off" active={!liveWatch}>Agents finish into silence; you bring the results back yourself.</HintRow>
              </>
            }
          >
            <button
              onClick={() => setLiveWatch((v) => !v)}
              className={`inline-flex h-6 items-center gap-1 rounded-sm border border-transparent px-1.5 text-[10px] font-medium ${
                liveWatch ? "bg-emerald-500/20 text-emerald-300" : "text-muted hover:bg-edge/50 hover:text-gray-200"
              }`}
            >
              {liveWatch && watchingNow > 0 && <WorkingNode />}
              <Icon name="eye" className="h-4 w-4" />{" "}
              <span className="truncate">
                {liveWatch
                  ? watchingNow > 0
                    ? `${watchingNow} working${watchStep > 0 ? ` · #${watchStep}` : ""}`
                    : "Watch"
                  : "Watch"}
              </span>
            </button>
          </HoverHint>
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
                className="ml-auto rounded-sm px-2 py-0.5 text-sm text-muted hover:bg-edge hover:text-gray-200"
              >
                <Icon name="x" className="h-4 w-4" />
              </button>
            </div>
            <button
              onClick={newChat}
              className="flex items-center gap-2 border-b border-edge px-3 py-2.5 text-left text-sm font-medium text-accent hover:bg-edge/50"
            >
              <Icon name="plus" className="h-4 w-4" /> New chat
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
                  // Two clicks to delete: a stray click on a row's edge used to
                  // drop the whole chat, and its ✕ matched the popover's close.
                  const armed = armedDelete === s.id;
                  return (
                    <li key={s.id} className="group flex items-center hover:bg-edge/50" onMouseLeave={() => setArmedDelete(null)}>
                      <button
                        onClick={() => switchChat(s.id)}
                        className={`flex-1 truncate px-3 py-2 text-left text-sm ${s.id === chatId ? "text-accent" : "text-gray-200"}`}
                      >
                        {s.id === chatId && "● "}
                        {s.title || "New chat"}
                      </button>
                      <button
                        onClick={() => (armed ? deleteChat(s.id) : setArmedDelete(s.id))}
                        onBlur={() => setArmedDelete(null)}
                        onKeyDown={(e) => e.key === "Escape" && setArmedDelete(null)}
                        aria-label={armed ? `Click again to delete "${s.title || "New chat"}"` : `Delete "${s.title || "New chat"}"`}
                        className={`mx-2 shrink-0 rounded-sm px-1.5 py-0.5 text-[10px] font-medium ${
                          armed
                            ? "border border-red-400/40 bg-red-500/10 text-red-300 hover:bg-red-500/20"
                            : "border border-transparent text-muted opacity-0 transition-opacity hover:text-red-300 focus:opacity-100 group-hover:opacity-100"
                        }`}
                      >
                        {armed ? "Delete?" : "Delete"}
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

      {/* Agents pane: the view switch on top, then, in Agents only, the status
          filters (live counts) and the list. */}
      <div className="shrink-0 overflow-hidden rounded-lg border border-edge bg-card px-2 pt-2">
        <div role="tablist" aria-label="Orchestrator pane" className="mb-1.5 flex gap-0.5 rounded-md border border-edge p-0.5">
          {([
            ["agents", "Agents", "The agent list"],
            ["usage", "Usage", "Session and weekly usage for every account"],
            ["system", "System", "This machine's CPU, memory and disk"],
          ] as const).map(([id, label, title]) => (
            <button
              key={id}
              role="tab"
              aria-selected={pane === id}
              onClick={() => setPane(id)}
              title={title}
              className={`flex-1 rounded-sm py-0.5 text-[11px] font-semibold transition-colors focus-visible:-outline-offset-2 ${
                pane === id ? "bg-edge text-gray-100" : "text-muted hover:text-gray-200"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
        {pane === "system" ? (
          <SystemPane height={agentsPanelH} />
        ) : pane === "usage" ? (
          <UsagePane height={agentsPanelH} />
        ) : (
        <div className="flex flex-col" style={{ height: agentsPanelH }}>
        {/* Filters. A chip with nothing in it stays readable and clickable: the
            list then says there's nothing there, rather than the chip going
            dead and pale. */}
        <div className="mb-1 flex shrink-0 flex-wrap items-center gap-x-1 gap-y-0.5">
          {agentTabs.map((t) => {
            const active = agentFilter === t.id;
            return (
              <button
                key={t.id}
                onClick={() => setAgentFilter(t.id)}
                aria-pressed={active}
                className={`flex items-center gap-1 rounded-sm px-1.5 py-0.5 text-[11px] font-medium transition-colors ${
                  active ? "bg-edge text-gray-100" : "text-muted hover:bg-edge/50 hover:text-gray-200"
                }`}
              >
                {t.id !== "all" && (
                  <span className="h-1.5 w-1.5 rounded-full" style={{ background: adapt(STATUS_COLOR[t.id], MARK_CONTRAST) }} />
                )}
                {t.label}
                <span className={`tabular-nums ${active ? "text-accent" : ""}`}>{t.count}</span>
              </button>
            );
          })}
        </div>
        <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto pr-0.5">
          {visibleAgents.length === 0 && (
            <div className="px-1.5 py-2 text-[11px] text-muted">{EMPTY_FILTER[agentFilter]}</div>
          )}
          {visibleAgents.map(({ p, status }) => {
            const running = isRunning(status);
            return (
              <div
                key={p.id}
                className="flex items-center gap-2 rounded-sm px-1.5 py-1 text-xs hover:bg-edge/50"
              >
                <span
                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${running ? "animate-pulse" : ""}`}
                  style={{ background: adapt(STATUS_COLOR[status], MARK_CONTRAST) }}
                />
                {/* An idle row is quieter by its name's colour, not by fading the whole
                    row, which took its status word below 4.5:1. */}
                <button onClick={() => onSelect(p.id)} className={`flex-1 truncate text-left ${status === "idle" ? "text-muted" : "text-gray-200"}`}>
                  {p.name}
                </button>
                {watchedRef.current.has(p.id) && (
                  <span title="Being watched (live watch)" className="text-[10px] text-emerald-300/80">
                    <Icon name="eye" className="h-3 w-3" />
                  </span>
                )}
                {/* 10px text, so it asks for the ratio text needs rather than
                    the lower one that suits the dot above. */}
                <span className="text-[10px]" style={{ color: adapt(STATUS_COLOR[status], TEXT_CONTRAST) }}>
                  {status === "waiting" ? STATUS_LABEL.waiting : STATUS_SHORT[status]}
                </span>
                {running && (
                  <button
                    onClick={() => p.controller.cancelAgent()}
                    title="Cancel agent"
                    className="rounded-sm px-1 text-red-300 hover:bg-red-500/20"
                  >
                    <Icon name="square" className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            );
          })}
        </div>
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

      {/* Chat pane — log (scrolls), what's waiting on you pinned under it, then
          the prompt as its footer. */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-edge bg-card">
      <div ref={logRef} data-feed="orchestrator" className="flex-1 space-y-3 overflow-y-auto px-2.5 py-2.5 text-sm">
        {messages.length === 0 && (
          <div className="text-muted">
            Ask me about any project — I can see what's running in every terminal and agent.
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
                {m.queued && thinking && (
                  <div className="mt-1.5 flex items-center gap-1.5">
                    <span className="rounded-sm border border-edge px-1 text-[10px] text-muted" title="The orchestrator reads this at its next step">
                      queued
                    </span>
                    <button
                      onClick={sendNow}
                      className="rounded-sm bg-edge/80 px-1.5 text-[10px] text-gray-300 hover:bg-accent/40"
                      title="End the orchestrator's current step so it reads this now"
                    >
                      Send now
                    </button>
                  </div>
                )}
              </div>
            );
          }
          const parsed = parseActions(m.content);
          const qa = parseQa(parsed.clean);
          const clean = qa.clean;
          const actions = parsed.actions;
          const pending = actions.filter((_, j) => !actionState[`${i}:${j}`]);
          return (
            <div key={i} data-msg={i} className="rounded-sm px-0.5 leading-relaxed">
              {/* The context-reset note keeps its 🔁 in the stored text; it is drawn as an icon. */}
              {clean && clean.startsWith("🔁 ") ? (
                <div className="flex items-start gap-1.5">
                  <Icon name="rotate-cw" className="mt-1 h-4 w-4" />
                  <Markdown text={clean.slice("🔁 ".length)} className="min-w-0 flex-1 text-sm text-gray-100" />
                </div>
              ) : (
                clean && <Markdown text={clean} />
              )}
              {qa.items.length > 0 && (
                <button
                  onClick={() => startQa(qa.items, qaHistory.add({ items: qa.items, key: qaKey(m.content) }))}
                  className="mt-2 flex w-full items-center justify-center gap-1.5 rounded-sm bg-emerald-500/20 px-2 py-1.5 text-xs font-medium text-emerald-200 hover:bg-emerald-500/30"
                >
                  <Icon name="qa" brand className="h-3.5 w-3.5" /> Open QA Mode ({qa.items.length} feature{qa.items.length > 1 ? "s" : ""})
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
                        onConfirm={() => runAction(key, a)}
                        onDismiss={() => dismissAction(key)}
                      />
                    );
                  })}
                  {pending.length > 1 && (
                    <button
                      onClick={() =>
                        actions.forEach((a, j) => {
                          const key = `${i}:${j}`;
                          if (!actionState[key]) runAction(key, a);
                        })
                      }
                      className="flex w-full items-center justify-center gap-1.5 rounded-sm bg-accent/20 px-2 py-1 text-xs font-medium text-accent hover:bg-accent/30"
                    >
                      <Icon name="play" className="h-3.5 w-3.5" /> Run all ({pending.length})
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })}
        {thinking && (
          <div className="px-0.5 text-xs">
            {/* The orchestrator turn is one blocking CLI call, so there is no
                heartbeat: quiet and stuck are wall-clock only, with longer
                thresholds than an agent (it reads the whole workspace first). */}
            <AgentVitals label="orchestrator" startedAt={thinkingSince} lastEventAt={thinkingSince} quietMs={180_000} stuckMs={420_000} onStop={stopAll} />
          </div>
        )}
      </div>

      <PendingStrip items={pendingItems} onRunAll={(rows) => rows.forEach((it) => it.onConfirm?.())} />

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
        {dropErr && (
          <div className="mb-1.5 flex items-center gap-2 rounded-sm border border-red-500/40 bg-red-500/10 px-2 py-1 text-[11px] text-red-300">
            <span className="flex-1">{dropErr}</span>
            <button onClick={() => setDropErr(null)} title="Dismiss" className="text-red-300/70 hover:text-red-200">
              <Icon name="x" className="h-3 w-3" />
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
                <Icon name="paperclip" className="h-3 w-3" />
                <span className="max-w-[160px] truncate" title={p}>{p.split(/[\\/]/).pop() || p}</span>
                <button
                  onClick={() => setDrops((d) => d.filter((_, j) => j !== i))}
                  title="Remove"
                  className="text-muted hover:text-red-300"
                >
                  <Icon name="x" className="h-3 w-3" />
                </button>
              </span>
            ))}
          </div>
        )}
        <div
          className={`flex items-start gap-2 rounded-lg border bg-panel px-3 py-2.5 focus-within:border-accent ${
            dropping ? "border-accent bg-accent/5" : "border-accent/90"
          }`}
        >
          {/* Same font-size + line-height as the textarea: the icon's line box
              equals the text's first line, so they align by construction
              instead of by a hand-tuned offset (which drifted between WebView2
              and WebKit). */}
          <span className="flex h-[1lh] shrink-0 select-none items-center text-sm leading-relaxed"><Icon name="orchestrator" brand className="h-4 w-4" /></span>
          <textarea
            ref={inputRef}
            rows={1}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                const v = withDrops(input.trim());
                // While a turn runs, Enter queues the message for its next step
                // and Ctrl+Enter (or Cmd+Enter) has it read now. On an empty
                // input, Ctrl+Enter sends the queue. Shift+Enter is a new line.
                const now = e.metaKey || e.ctrlKey;
                if (!v) {
                  if (thinking && now && messages.some((m) => m.queued)) sendNow();
                  return;
                }
                history.push(input);
                autoStepsRef.current = 0;
                saveWatch();
                if (thinking) sendDuringTurn(v, now);
                else void ask(v);
                setInput("");
                setDrops([]);
              } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
                history.onArrow(e, input, setInput);
              }
            }}
            aria-label="Message the orchestrator"
            placeholder={
              !thinking
                ? "Ask about all your projects…"
                : aiProvider === "claude"
                  ? `Enter = the orchestrator reads it at its next step · ${keyText(SEND_NOW_KEYS, platform().os === "macos" ? "mac" : "other")} = read it now`
                  : "Enter = stop this turn and ask again with this added"
            }
            className="max-h-[220px] flex-1 resize-none overflow-y-auto bg-transparent text-sm leading-relaxed text-gray-100 caret-accent outline-hidden placeholder:text-muted"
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
        className="inline-flex items-center gap-1.5 text-[10px] text-muted hover:text-muted"
        title="Internal live-watch step — click for details"
      >
        <Icon name="eye" className="h-3 w-3" /> live watch · continuation <Icon name="chevron-right" className={`h-3 w-3 ${open ? "rotate-90" : ""}`} />
      </button>
      {open && (
        <div className="mt-1 whitespace-pre-wrap break-words rounded-sm bg-well/40 px-2 py-1 text-[10px] text-muted">
          {content}
        </div>
      )}
    </div>
  );
}

/** A single proposed orchestration action — a confirm/dismiss card, or its
 *  resolved outcome. Nothing runs until the user clicks Confirm. */
function ActionCard({
  action,
  state,
  reason,
  onConfirm,
  onDismiss,
}: {
  action: OrchestratorAction;
  state?: ActionState;
  /** Why it failed, when known — shown verbatim so a dead dispatch is diagnosable. */
  reason?: string;
  onConfirm: () => void;
  onDismiss: () => void;
}) {
  const isDispatch = action.kind === "dispatch";
  const isReview = action.kind === "review";
  // Show the branch alongside the project so the user can see exactly which
  // worktree an action targets before confirming it — and, with Smart dispatch,
  // the model/effort the orchestrator chose, so a wrong tier is caught here.
  const choice = turnLabel(action);
  const target = `${action.branch ? `${action.project} (${action.branch})` : action.project}${choice ? ` · ${choice}` : ""}`;
  const doneLabel = isDispatch ? "Sent a task to" : isReview ? "Started review on" : "Stopped the agent in";
  const dismissLabel = isDispatch ? (
    <>
      Dispatch <Icon name="send" className="inline-block h-3.5 w-3.5 align-[-0.15em]" />
    </>
  ) : isReview ? "Review" : "Cancel";
  const verbLabel = isDispatch ? "Send task to" : isReview ? "Start review on" : "Stop the agent in";
  const verbIcon: IconName = isDispatch ? "send" : isReview ? "list-checks" : "square";

  // In flight. Worktree dispatch can sit here for seconds (git + dependency copy),
  // and silence is what made people click Confirm again, so say so plainly.
  if (state === "running") {
    return (
      <div className="flex items-center gap-1.5 rounded-sm border border-accent/30 bg-accent/10 px-2 py-1.5 text-xs text-accent">
        <span className="animate-pulse">●</span>
        <span>
          {isDispatch ? "Dispatching to" : isReview ? "Starting review on" : "Stopping"} <b>{target}</b>…
        </span>
      </div>
    );
  }
  if (state === "done") {
    return (
      <div className="rounded-sm border border-emerald-500/30 bg-emerald-500/10 px-2 py-1.5 text-xs text-emerald-300">
        <Icon name="circle-check" className="inline-block h-3.5 w-3.5 align-[-0.15em]" /> {doneLabel} <b>{target}</b>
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
          <Icon name="triangle-alert" className="inline-block h-3.5 w-3.5 align-[-0.15em]" /> Couldn't {isDispatch ? "dispatch to" : isReview ? "review" : "cancel"} "{target}".
        </div>
        {reason && <div className="mt-0.5 break-words text-[11px] text-red-300/80">{reason}</div>}
      </div>
    );
  }
  return (
    <div className="rounded-lg border border-accent/40 bg-card px-2.5 py-2">
      <div className="flex items-center gap-1.5 text-xs font-semibold">
        <Icon name={verbIcon} className="h-3.5 w-3.5" />
        <span className="text-grad">
          {verbLabel} {target}
        </span>
      </div>
      {isDispatch && (
        <div className="mt-1 max-h-40 overflow-y-auto whitespace-pre-wrap break-words rounded-sm bg-well/60 px-2 py-1 text-xs text-gray-300">
          {action.prompt}
        </div>
      )}
      <div className="mt-2 flex gap-2">
        <button
          onClick={onConfirm}
          className="inline-flex items-center gap-1.5 rounded-sm bg-accentfill px-2.5 py-1 text-xs font-medium text-onaccent hover:bg-accent/80"
        >
          <Icon name="check" className="h-3.5 w-3.5" /> Confirm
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
