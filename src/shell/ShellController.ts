import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { SerializeAddon } from "@xterm/addon-serialize";
import { Channel, invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { ansiToHtml, stripAnsi } from "../util/ansi";
import { KEY, loadJSON, loadMode, removeKey, saveJSON, SEND_NOW_USES, sessionKeys } from "../util/persist";
import { chainWrite } from "../util/writeChain";
import { DRAFT, dropDraft, keepDraft, onBeforeFlush, readDraft, sentFromBox, tabDraftKeys } from "../util/drafts";
import { deleteBlocksDb, loadBlocksDb, saveBlocksDb } from "../util/db";
import { createHistoryGuard } from "../util/historyGuard";
import { notifyEvent, type NotifyContext, type NotifyOptions } from "../notifications/notify";
import type { NotifyEventId } from "../notifications/events";
import { acpCommandFor, acpSandboxCommandFor, acpSessionConfigFor, configDirEnvFor, isAcp, normalizeProvider, parseAgentLine, prepareOpencodeConfig, supportsEffort, type AgentProvider, type AgentStep, type ContextUsage } from "../agents/providers";
import { describeToolActivity } from "./agentStatus";
import { droppedImages, ownedImagePaths, type ToolImage } from "../agents/toolImages";
import { SteerChain } from "./steerChain";
import { accountKindFor, profilesFor, settingsStore, type AccountKind, type Profile, type ProgressSteps } from "../settings/settingsStore";
import { currentPalette, onPalette, xtermTheme } from "../util/theme";
import { nextRoomAt, rankAccounts } from "../ai/dispatchChoice";
import { limitEvidence } from "../ai/accountRank";
import { usageStore, type Usage } from "../ai/usageStore";
import { serviceStore, type ServiceEntry } from "../services/serviceStore";
import { taskJournal } from "../tasks/taskJournal";
import { fmtResume, haltKind, limitResetFor, resetFromText, type HaltKind } from "../ai/limits";
import { contractStore, formatChanges, normCwd } from "../agents/contracts";
import { addDirsFor, projectConfigStore, testCommandFor } from "../projects/projectConfig";
import { cancelCapture, capture } from "../util/capture";
import {
  ReviewAgentController,
  buildReviewPrompt,
  fetchReviewDiff,
  fetchReviewOverview,
  openedPr,
  seedReviewBase,
  withReviewClaim,
} from "../review/ReviewAgentController";
import { idleCompactAt, idleCompactRefusal, type CompactSettings } from "./idleCompact";
import { terminalResumeScript } from "../platform/shellScripts";
import { agentQueue } from "../agents/agentQueue";
import { readMcpPolicy, runs, tabServers, toggled } from "../agents/mcpPick";
import { blockedBy, firstSentence, recapTurnMs, statusLine, waitingOn, type TurnRecord } from "../recaps/recaps";
import {
  claudeCli,
  claudeContextSettings,
  codexContextConfig,
  contextKey,
  readCliContext,
  resolveContext,
  type CliContext,
  type EffectiveContext,
  windowFor,
} from "../agents/contextStrategy";

/** What a CLI was started with from Settings → Context strategy: Claude's
 *  `--settings` keys or Codex's `CODEX_CONFIG`, null when nothing was passed. */
interface ContextFlags {
  claude?: Record<string, unknown> | null;
  codex?: Record<string, unknown> | null;
}

/** What a native send went out with, so a recap can go out on exactly the same. */
interface SentWith {
  model: string | null;
  effort: string | null;
  /** The Context strategy keys in `--settings`, null when none. */
  contextSettings: Record<string, unknown> | null;
}

/** `terminalBlockId` while "Open in terminal" waits for the stream process to
 *  close: the session is taken, but no command block runs yet. */
const TERMINAL_PENDING = "pending";

/** Keep at most this many historical blocks per session in storage. */
const MAX_PERSISTED_BLOCKS = 80;

/** The newest blocks write per session id still in flight. Writes to one id are
 *  chained so forgetSession can run its delete after them, never before. */
const blockWrites = new Map<string, Promise<unknown>>();

/** Forget a session by id: its stored history and every key it keeps. Call it
 *  after dispose(), which stops the tab from writing them back. */
export function forgetSession(id: string): void {
  // The delete waits for a block write already issued (say, from a Close's
  // save), so a late upsert cannot bring the row back.
  // The delete joins the same chain, so a later write for a reused id lands after it.
  void chainWrite(blockWrites, id, () => deleteBlocksDb(id));
  for (const key of sessionKeys(id)) removeKey(key);
  // The images its tool results kept (its review's too) go with the history.
  void invoke<number>("delete_tab_images", { tabId: id }).catch((e) => console.warn("delete_tab_images failed", e));
  // Its drafts (agent box, review reply, sidebar task) go with it.
  tabDraftKeys(id).forEach(dropDraft);
}
/** A tab's agent provider and account as `init` reads them, for a tab whose
 *  controller isn't built yet (Task 4.3b). */
export function storedAgent(id: string): { provider: AgentProvider; configDir: string | null } {
  const d = settingsStore.getSnapshot().agent;
  return {
    provider: normalizeProvider(loadJSON(KEY.provider(id), d.provider)),
    configDir: loadJSON<string | null>(KEY.agentCfgDir(id), settingsStore.configDirFor(d.profileId)),
  };
}

/** What `setAgentConfigDir` stores, for a tab whose controller isn't built
 *  yet: the new account, and a fresh agent session on its next turn. */
export function storeAgentConfigDir(id: string, configDir: string | null): void {
  if (storedAgent(id).configDir === configDir) return;
  saveJSON(KEY.agentCfgDir(id), configDir);
  saveJSON(KEY.agent(id), null);
  saveJSON(KEY.rulesOwed(id), false);
}

/** How many files the agent-edits record keeps (the newest ones). */
const MAX_EDITS = 500;

/** The CLI's native task-tracker tools (this build's replacement for TodoWrite).
 *  Their calls drive the trace progress bar and are hidden from the feed. */
const TASK_TOOLS = new Set(["TaskCreate", "TaskUpdate", "TaskList", "TaskGet"]);

/** How long a task Smart dispatch keeps going waits before trying again when
 *  every account is full and none says when it resets. */
const RETRY_UNKNOWN_RESET_S = 30 * 60;

/** How far back `currentActivity` looks for the running tool block. */
const ACTIVITY_SCAN = 40;

/** The status row asks a tab's session for the plan limits at most this often. */
const LIMITS_MIN_GAP_MS = 60_000;

/** Our own progress tool (octo_services). The call itself is noise in the feed --
 *  the trace bar above it IS the result -- so it is consumed and not rendered. */
const PROGRESS_TOOL = "mcp__octo_services__set_task_steps";

/** The lines of the step protocol that change with Settings, Agents, "Progress
 *  steps" ("off" sends no protocol at all). "always" is the protocol as it
 *  always was. "bigger" exempts an errand of 1 to 3 obvious actions, so a
 *  one-line ask doesn't open with a plan. */
const STEP_MODE = {
  always: {
    title: "<<OCTOSHELL TASK STEPS — MANDATORY>>",
    scope: "This applies to EVERY task you are given (typed directly or dispatched by the orchestrator), including ones already phrased as \"do these steps\".",
    simple: "Do this even if the task looks simple or sequential — do NOT just describe the steps in prose.",
    why: "This is the ONLY thing that drives the user's live progress bar, so it must exist and stay accurate from the first action to the last.",
    acpWhy: "This plan is the ONLY thing that drives the user's live progress bar, so it must exist and stay accurate from the first action to the last.",
  },
  bigger: {
    title: "<<OCTOSHELL TASK STEPS>>",
    scope: "This applies to a task (typed directly or dispatched by the orchestrator) that asks for more than 3 things or whose steps aren't obvious. Count what the task asks for, not the commands you will run: four files to edit are four things, even if one command could do them all. An errand of 1 to 3 obvious actions, such as answering a question, running one command or a one-line edit, gets no steps at all: skip everything below and just do it.",
    simple: "Do NOT just describe the steps in prose.",
    why: "When a task gets steps, they are the ONLY thing that drives the user's live progress bar, so keep them accurate from the first action to the last.",
    acpWhy: "When a task gets a plan, it is the ONLY thing that drives the user's live progress bar, so keep it accurate from the first action to the last.",
  },
} as const;

/** Injected on every Claude turn so the app gets a reliable task-step signal.
 *
 *  This used to ask for the CLI's own task list (TaskCreate/TaskUpdate). Those
 *  tools turned out not to be offered in the sessions we launch -- across the
 *  whole stored history not one call to them exists -- so the trace bar simply
 *  never filled. It now asks for OUR tool, which comes from the MCP server we
 *  attach ourselves and is therefore always there. */
function stepProtocol(mode: keyof typeof STEP_MODE): string {
  const m = STEP_MODE[mode];
  return [
    m.title,
    m.scope,
    `1. Before doing anything else, call the set_task_steps tool (from the octo_services MCP server) with an ordered list of 3–7 concrete, user-meaningful steps, and current = 1. ${m.simple}`,
    "2. Each time you finish a step, call set_task_steps again with the SAME steps array and current set to the step you have just moved on to.",
    "3. When everything is done, call it once more with current set to steps.length + 1.",
    "4. Phrase each step as a short outcome (e.g. \"Create todo.txt\", \"Write the tests\"), not internal chatter.",
    m.why,
    "If set_task_steps is genuinely not available to you, fall back to the CLI's own task list (TaskCreate/TaskUpdate) if you have it.",
    "<</OCTOSHELL TASK STEPS>>",
  ].join("\n");
}

// The ACP equivalent: ACP agents don't have OctoShell's TaskCreate/TaskUpdate
// tools — they expose their OWN planning/todo tool, which the adapter forwards to
// us as ACP `plan` session updates (parseAcp → e.steps → the trace bar). So we ask
// for a plan in tool-agnostic terms; the agent's native plan tool then lights the
// same trace bar / nodes / percentage the native path drives.
/** One worktree this session's work is tied to. Resolved when the orchestrator
 *  dispatches, so the agent gets a real path rather than a name to guess at. */
export interface PeerLink {
  /** Label shown to the agent (the worktree/project name). */
  name: string;
  /** Its working directory, when that worktree is open in OctoShell. */
  cwd?: string;
  branch?: string;
  /** The repo the orchestrator named, kept so a link to a worktree that did not
   *  exist yet at dispatch time can be filled in once it does. */
  project?: string;
}

/** Dev servers go through OctoShell, never a background shell job: a server an
 *  agent starts in Bash is invisible, unstoppable from the UI, and its port a
 *  guess for everyone else. The octo_services tool descriptions carry the details. */
const DEV_SERVER_RULE = [
  "<<DEV SERVERS>>",
  "If you need a dev server, use the octo_services MCP tools: call list_dev_servers first (it may already be running),",
  "then start_dev_server. Never start a long-running dev server yourself in Bash (no `npm run dev &`, no nohup, no start /b):",
  "OctoShell manages ports and shows the user every server it runs. Use dev_server_logs to see its output.",
  "Keep this project's task journal current with update_task_progress (same tools): after each meaningful step, when you are blocked,",
  "and once at the end with what changed and concrete steps to verify it. The user's QA for this work is built from that journal.",
  "<</DEV SERVERS>>",
].join("\n");

/** How an agent keeps its own context small, sent once per session. From the
 *  a large epic: the largest single tool results were whole-file reads
 *  (50-67k chars), full test-suite logs and Slack dumps, and every one of them is
 *  re-read on every later request until the session compacts. Agents also burned
 *  hours in sleep/poll loops waiting on reviews and CI. */
const WORK_RULES = [
  "<<WORK RULES>>",
  "Keep tool output small; everything you read stays in your context for the rest of the session.",
  "- Test, build and lint output: pipe through `tail -n 60` (or grep the failures). Run the one test file or suite the change touches, not the whole project, unless asked.",
  "- Files over ~300 lines: read the part you need (offset/limit, or grep for it first). Don't re-read a file you already have unless it changed.",
  "- Logs and lists: cap them (`git log -n 20`, `head`, a `limit` on API/MCP calls).",
  "- Don't wait in a loop. No sleep/poll loops and no re-armed monitors for reviews, CI or other people. If you are waiting on something outside your control, end the turn and say what you are waiting for.",
  "- End every turn with one status line: `STATUS: DONE`, `STATUS: BLOCKED (why)` or `STATUS: WAITING (on what)`.",
  "- The feed draws ```mermaid fences as diagrams and shows images linked in markdown (`![alt](/path/to/file.png)`).",
  "- The user can render a ```html fence as a page: static HTML and CSS only, no scripts, images as data: URLs.",
  "<</WORK RULES>>",
].join("\n");

function acpStepProtocol(mode: keyof typeof STEP_MODE): string {
  const m = STEP_MODE[mode];
  return [
    m.title,
    m.scope,
    `1. Before doing anything else, use your planning / todo tool to lay out the task as a short ordered list of concrete, user-meaningful steps (aim for 3–7). ${m.simple}`,
    "2. Keep that plan updated as you work: exactly ONE step in-progress at a time, and mark each step completed the moment it's done, before starting the next.",
    "3. Phrase each step's subject as a short outcome (e.g. \"Create todo.txt\", \"Write the tests\"), not internal chatter.",
    m.acpWhy,
    "<</OCTOSHELL TASK STEPS>>",
  ].join("\n");
}

export type BlockStatus = "running" | "success" | "error";

/** Input routing: a typed line either runs in the shell or is sent to the agent. */
export type Mode = "shell" | "agent";

/** A control marker sent (as JSON) over the PTY stream channel, interleaved in
 *  order with the raw output bytes. */
type PtyControl =
  | { t: "end"; code: number }
  | { t: "cwd"; cwd: string }
  | { t: "ready" };

interface BaseBlock {
  id: string;
  startedAt: number;
}

/** The Done gate of a turn that ended on `STATUS: DONE` (Settings, Review):
 *  the project's Tests command, run in the tab's folder. */
export interface DoneGate {
  state: "running" | "passed" | "failed";
  command: string;
  /** Exit code; null while running, or when it was stopped at the time limit. */
  code: number | null;
  /** The end of what it printed, stdout then stderr. */
  output: string;
  /** When the turn ended. */
  at: number;
}

/** Why an agent is paused. `until` is epoch seconds, null when unknown. */
export interface AgentHalt {
  kind: HaltKind;
  until: number | null;
  since: number;
}

/** What a limit-paused agent is told when its turn resumes in the same session. */
/** The brief for an agent that takes over a task in a new session. The last
 *  part of the journal says what was asked and reported; the folder says what
 *  was actually done. */
function handoffBrief(task: string, journal: string): string {
  const tail = journal.length > 3000 ? `…${journal.slice(-3000)}` : journal;
  return [
    task,
    "Context: another agent started this task in this folder and stopped on a usage limit. " +
      "Check `git status`, `git diff` and the recent commits to see what it already did, then carry on from there. Don't redo finished steps.",
    ...(tail ? [`Its task journal (oldest first):\n${tail}`] : []),
  ].join("\n\n");
}

const RESUME_AFTER_LIMIT =
  "Your previous turn was cut off by a usage limit, which has now reset. Continue the same task from where you stopped. " +
  "Don't redo steps that already finished; check the state (git status, the last command's result) if unsure.";

/** A shell command and its output, delimited by OSC 133 markers. */
export interface CommandBlock extends BaseBlock {
  kind: "command";
  command: string;
  status: BlockStatus;
  exitCode?: number;
  cwd: string;
  /** Set once the command finishes: colored, selectable HTML of the output. */
  frozenHtml?: string;
  /** Plain-text output, for "Copy Output" and AI context. */
  outputText: string;
}

/** One message in an agent turn — the user's prompt or an assistant reply. */
export interface AgentTextBlock extends BaseBlock {
  kind: "agentText";
  role: "user" | "assistant";
  text: string;
  /** Which agent produced this (assistant messages) — for the block header. */
  provider?: AgentProvider;
  /** Where a user message came from, when it wasn't typed here. Recorded so a
   *  task that arrived over the network is never indistinguishable from one the
   *  person at the keyboard typed. */
  via?: "phone";
  /** A message typed while the agent was working, not yet read by it. Its id is
   *  the uuid the CLI echoes back when it picks the message up. */
  queued?: string;
  /** On the last reply of a turn: how long the turn ran, and when it ended. */
  turnMs?: number;
  finishedAt?: number;
  /** Background tasks (shells, subagents) still running when the turn ended. */
  backgroundLeft?: number;
}

/** One tool the agent invoked (e.g. a Bash command) and its result. */
export interface AgentToolBlock extends BaseBlock {
  kind: "agentTool";
  toolName: string;
  /** Human-readable input: the command for Bash, else pretty-printed JSON. */
  toolInput: string;
  status: BlockStatus; // running until the tool_result arrives
  result?: string;
  isError?: boolean;
  /** The files this call writes, as the agent named them (absolute, or relative
   *  to the tab's folder). Only edit tools have it. */
  files?: string[];
  /** Images on the result, as Rust left them in place of base64. */
  images?: ToolImage[];
}

/** One question the agent put to the user (Claude's AskUserQuestion shape). */
export interface AgentQuestion {
  question: string;
  /** Short chip label, e.g. "Auth method". */
  header: string;
  options: { label: string; description: string }[];
  multiSelect: boolean;
}

/** A pending (or resolved) per-tool approval the agent is waiting on — or, when
 *  `questions` is set, a question the agent asked and is blocked on. */
export interface AgentApprovalBlock extends BaseBlock {
  kind: "agentApproval";
  requestId: string;
  toolName: string;
  /** Human-readable: the command for Bash, else pretty JSON. */
  toolInput: string;
  /** The tool's original input, echoed back (with answers) on approval. */
  rawInput: unknown;
  /** Set for AskUserQuestion: what to render instead of the raw JSON. */
  questions?: AgentQuestion[];
  /** The user's answers, keyed by question text, once given. */
  answers?: Record<string, string>;
  status: "pending" | "approved" | "denied";
}

/** A slash command the CLI ran itself (/context, /usage, /model, /recap): its
 *  printed output, which never went through the model. */
export interface AgentCommandBlock extends BaseBlock {
  kind: "agentCommand";
  /** Without the slash, e.g. "context". */
  command: string;
  args: string;
  text: string;
  /** The CLI's message uuid. After a compaction it replays the messages it
   *  kept, and this is how the copy is told apart from a new run. */
  uuid?: string;
  /** /context's own breakdown, when the CLI sent one. */
  context?: ContextUsage;
  /** A /recap OctoShell asked for itself: on coming back after being away, or
   *  under a long turn. Shown as one line, not a card. */
  recap?: "away" | "turn";
}

/** The CLI compacted the conversation, on /compact or by itself when full. */
export interface AgentCompactBlock extends BaseBlock {
  kind: "agentCompact";
  /** "manual" for /compact, "auto" when the CLI did it on its own, "idle" for
   *  OctoShell's own /compact before an idle tab's cache expired. */
  trigger: string;
  before: number;
  after: number;
  durationMs?: number;
}

export type Block = CommandBlock | AgentTextBlock | AgentToolBlock | AgentApprovalBlock | AgentCommandBlock | AgentCompactBlock;

/** A Claude slash command (`/context`, `/compact`, a skill like `/review`, or an
 *  unknown `/foo`): it must reach the CLI exactly as typed, since anything in
 *  front of it turns it into plain text. `/Users/x` style paths don't match. */
const SLASH_COMMAND = /^\/[A-Za-z][\w:.-]*(?:\s|$)/;

/** Finished turns kept per tab for the away card. */
const TURN_LOG_CAP = 100;
/** How long the Done gate's Tests command may run before it's stopped. */
const DONE_GATE_MS = 10 * 60_000;
/** Lines of the gate's output kept for the feed and the test bridge. */
const GATE_OUTPUT_LINES = 40;
/** A /recap answers in about 1.5 s. One that takes this long is stuck. */
const RECAP_TIMEOUT_MS = 60_000;

/** The AskUserQuestion input, validated just enough to render. Anything
 *  malformed falls back to the generic approval card (raw JSON + ✓/✕). */
function parseQuestions(input: unknown): AgentQuestion[] | undefined {
  const qs = (input as { questions?: unknown } | undefined)?.questions;
  if (!Array.isArray(qs) || qs.length === 0) return undefined;
  const out: AgentQuestion[] = [];
  for (const q of qs) {
    const r = q as Partial<AgentQuestion> | undefined;
    if (!r || typeof r.question !== "string") return undefined;
    const options = Array.isArray(r.options)
      ? r.options
          .filter((o): o is { label: string; description: string } => !!o && typeof o.label === "string")
          .map((o) => ({ label: o.label, description: typeof o.description === "string" ? o.description : "" }))
      : [];
    out.push({
      question: r.question,
      header: typeof r.header === "string" ? r.header : "",
      options,
      multiSelect: r.multiSelect === true,
    });
  }
  return out;
}

export function isCommandBlock(b: Block): b is CommandBlock {
  return b.kind === "command";
}

/** One MCP server of a tab's live Claude session, as `agent_mcp_status` reports
 *  it: the backend drops the config and redacts the error. */
export interface McpServerState {
  name: string;
  status: string;
  error: string | null;
}

/** A server the MCP chip shows: one that failed to start, or needs a login. */
export interface McpProblem {
  name: string;
  status: "failed" | "needs-auth";
  error: string | null;
}

/** One more use of Send now (Ctrl+Enter or the bubble's button), for the tip. */
function countSendNow(): void {
  saveJSON(SEND_NOW_USES, loadJSON<number>(SEND_NOW_USES, 0) + 1);
}

export interface ShellSnapshot {
  blocks: Block[];
  cwd: string;
  busy: boolean;
  input: string;
  /** Current input routing. */
  mode: Mode;
  /** An agent turn is in flight. */
  agentBusy: boolean;
  /** That turn is waiting for room (Settings → System, Agents and machine load). */
  agentQueued: boolean;
  /** Whether the last agent turn that ended in this session failed (a non-zero
   *  exit, a pause on a limit or login), or null before any ended. A tool call
   *  that failed inside a turn the agent finished doesn't count. */
  agentLastTurnFailed: boolean | null;
  /** The in-flight agent turn was dispatched by the orchestrator (not the user),
   *  so the board lights up the whole tentacle route to this agent. */
  agentOrchestrated: boolean;
  /** Selected agent model (null = CLI default), applied from the next turn. */
  agentModel: string | null;
  /** How hard the agent is asked to think. null = leave the CLI's own default
   *  alone rather than pinning it. */
  agentEffort: string | null;
  /** The agent's reasoning for the CURRENT turn, when the provider streams it.
   *  Cleared at the start of every turn: it is working-out for the task in
   *  hand, and keeping the last turn's reasoning on screen next to a new one
   *  would be worse than showing none. */
  agentThought: string;
  /** When the in-flight agent turn started; null when idle. Drives the vitals
   *  clock and, with `agentLastEventAt`, the quiet / stuck states. */
  agentStartedAt: number | null;
  /** When the last stream event of the in-flight turn arrived (any event: text,
   *  thought, tool call, result). A turn whose last event is far behind `now` is
   *  quiet, then stuck — the only signal we have that a hung agent is hung. */
  agentLastEventAt: number | null;
  /** What the agent is doing right now — the running tool and its argument
   *  ("Bash: npm test", "Read src/blocks/InputBar.tsx"). Null while it is
   *  thinking or writing with no tool open. */
  agentActivity: string | null;
  /** Which agent CLI drives this project. */
  agentProvider: AgentProvider;
  /** Selected Claude Code profile dir for this agent (null = home default). */
  agentConfigDir: string | null;
  /** Per-tool approval mode (Claude only): the agent asks before sensitive tools. */
  agentApproval: boolean;
  /** The MCP servers this tab runs; null is every configured one. */
  agentMcpServers: string[] | null;
  /** True while ≥1 approval request is pending the user's decision. */
  agentNeedsInput: boolean;
  /** Cumulative token usage for this session's agent (null until first turn ends
   *  or if the provider doesn't report it). */
  agentTokens: { input: number; output: number; costUsd: number } | null;
  /** Latest context-window occupancy (used / window), for the usage meter. */
  agentContext: { used: number; window: number } | null;
  /** The CLI conversation the next turn would resume into — null means the next
   *  prompt starts a fresh context window. Exposed so the UI can offer (and only
   *  offer) a reset when there is actually something to reset. */
  agentSessionId: string | null;
  /** True while that conversation runs as `claude --resume` in this tab's
   *  terminal ("Open in terminal"). No stream process runs meanwhile. */
  agentInTerminal: boolean;
  /** Task progress from the agent's todo list (TodoWrite): the ordered planned
   *  steps with status. Null until the agent writes a plan, and after the turn
   *  ends unless every step is done. Drives the trace bar. */
  agentProgress: AgentStep[] | null;
  /** True when the agent bills per-token (API key) → cost is shown. On a
   *  subscription it's false and cost is hidden. */
  agentApiKey: boolean;
  /** Epoch seconds when the subscription's current rate-limit window resets, or null. */
  agentRateReset: number | null;
  /** Which window that is ("five_hour", "seven_day"…), or null when the CLI didn't say. */
  agentRateWindow: string | null;
  /** MCP servers of the live Claude session that failed or need a login. Empty
   *  when all is well or the tab has no live session. */
  agentMcp: McpProblem[];
  /** The plan's 5-hour and weekly windows as the live Claude session reported
   *  them after its last turn (`get_usage`). Null until then, or off-Claude. */
  agentLimits: Usage | null;
  /** The model the live Claude session runs on (`claude-opus-5-5`), from
   *  `get_context_usage`: what "Default" in the picker turned out to be. */
  agentLiveModel: string | null;
  /** The tab's git branch, from the host's poll. Empty outside a repo. */
  branch: string;
  /** The last turn stopped on a usage limit or a lost login, not on a real
   *  failure. Null otherwise. While set, the orchestrator must not re-dispatch
   *  here: a limit pause resumes itself (`until`, or an account switch), a login
   *  one waits for someone to log in. */
  agentHalt: AgentHalt | null;
  /** The turn ended oddly and OctoShell is reading the account's usage to see
   *  whether it was a limit. Counts as still in flight for the orchestrator. */
  agentLimitCheck: boolean;
  /** The last turn ended on `STATUS: WAITING` with no background task left
   *  running, so nothing will start the next turn but you. `on` is what it
   *  waits on ("on the deploy", or ""), `at` when the turn ended. Cleared by
   *  the next turn or a dismiss. */
  agentWaiting: { on: string; at: number } | null;
  /** The last turn ended on `STATUS: BLOCKED`. `why` is its reason ("" for a
   *  bare `BLOCKED`), `at` when the turn ended. Cleared by the next turn. */
  agentBlocked: { why: string; at: number } | null;
  /** The Done gate of the last turn that ended on `STATUS: DONE`. While it
   *  runs or after it failed, that done doesn't count. Null when the gate is
   *  off, the project has no Tests command, or the next turn started. */
  agentDoneGate: DoneGate | null;
  /** True while the running command is in the terminal's alternate screen
   *  buffer (vim, htop, less, a REPL, `git rebase -i`…). The running block then
   *  becomes a full interactive terminal. */
  altScreen: boolean;
  /** True when the live terminal holds keyboard focus — i.e. the user is typing
   *  directly into the running command (claude, a prompt, a REPL). */
  interacting: boolean;
  /** True once the user has actually worked in this project THIS session (ran a
   *  command or an agent). Restored history does NOT set it — a project you
   *  haven't touched since opening the app stays "untouched", so background work
   *  (git polling, PR checks) can skip the projects you're not using. */
  touched: boolean;
}

const MAX_ROWS = 24;

/** True once the window is going away (quit, reload, an update installing).
 *  The backend dies with it, so every open shell reports an exit at the same
 *  moment. Those exits are the app closing, not a shell that cannot run, and
 *  respawning into a backend that is already gone only produces more of them. */
let unloading = false;
if (typeof window !== "undefined") {
  const stop = () => {
    unloading = true;
  };
  window.addEventListener("beforeunload", stop);
  window.addEventListener("pagehide", stop);
}

/**
 * Owns one PTY session and renders the "feed" of semantic blocks.
 *
 * Rendering strategy: a SINGLE shared WebGL xterm renders whichever command is
 * currently running. When the command finishes we serialize the buffer to
 * selectable HTML (via {@link ansiToHtml}) and hand the live terminal back to a
 * hidden host for reuse. This keeps exactly one WebGL context alive regardless
 * of how many blocks the feed contains, and makes finished output selectable
 * like a text editor.
 *
 * It is framework-agnostic: it exposes a `subscribe`/`getSnapshot` store that
 * React consumes via `useSyncExternalStore`.
 */
/** Tabs whose blocks save is still waiting on the 400 ms debounce. Quit, window
 *  close and blur write them now and wait (quit.rs holds the exit for the flush),
 *  so a reply that lands just before Quit isn't lost. Nothing runs at idle. */
const pendingSaves = new Set<ShellController>();
onBeforeFlush(() => Promise.all([...pendingSaves].map((c) => c.flushSave())));

export class ShellController {
  /** Set by the host to route "Ask AI about this" clicks. */
  onAskAi: (block: CommandBlock) => void = () => {};

  /** Set by the host (AiSidebar): the user pressed Stop on this agent, so it must
   *  be dropped from the orchestrator's live-watch set — otherwise the busy→idle
   *  edge from the cancel would re-trigger a continuation and re-drive it. */
  onUserStopped: () => void = () => {};

  /** Human-readable project name, set by the host (used in notifications). */
  displayName = "";

  /** Worktree branch, set by the host from its git poll. Notifications name it,
   *  because "an agent has a question" is useless when six are running. */
  branchName = "";

  setBranch(name: string): void {
    if (name === this.branchName) return;
    this.branchName = name;
    this.emit();
  }

  /** What a notification should say this agent is working on: the first line of
   *  its current task, short enough for a banner body. */
  private taskLine(): string {
    const first = (this.lastAgentPrompt ?? "").split("\n").map((l) => l.trim()).find((l) => l !== "");
    return first ?? "";
  }

  /** Project / branch / task for a notification raised by this session, and
   *  the tab a click on its banner opens. */
  private notifyContext(): NotifyContext {
    return {
      project: this.displayName || undefined,
      branch: this.branchName || undefined,
      task: this.taskLine() || undefined,
      tab: this.sessionId,
    };
  }

  /** Events already announced in the current turn. Cleared when a turn starts. */
  private notifiedThisTurn = new Set<NotifyEventId>();

  /** Announce an event for this tab at most once per turn: three approvals in
   *  one turn are one banner, and a failure is told once however many paths
   *  see it. */
  private notify(id: NotifyEventId, icon: string, what: string, detail: string, opts?: NotifyOptions): void {
    if (this.notifiedThisTurn.has(id)) return;
    this.notifiedThisTurn.add(id);
    notifyEvent(id, icon, what, detail, this.notifyContext(), opts);
  }

  private liveTerm: Terminal;
  private fit: FitAddon;
  private serializer: SerializeAddon;
  private liveHost: HTMLDivElement;
  /** Unsubscribe from palette changes, called on dispose. */
  private offPalette: () => void;

  private blocks: Block[] = [];
  private current: CommandBlock | null = null;
  private cwd = "";
  private busy = false;
  private inputValue = "";
  private altScreen = false;
  private interacting = false;
  /** Set once the user runs a command/agent here this session (see snapshot). */
  private touched = false;

  // ---- agent state ----
  private mode: Mode = "shell";
  private agentBusy = false;
  private agentQueued = false;
  /** The MCP servers this tab picked, or null for the Settings default. */
  private mcpPicked: string[] | null = null;
  /** Agent requests for a server waiting on the user's answer, by request id. */
  private mcpAsks = new Map<string, (allow: boolean) => void>();
  /** Set when the current turn was started by the orchestrator. */
  private agentOrchestrated = false;
  /** A user prompt typed while a turn was in flight: we cancel the running turn
   *  and run this one once it ends (so the user can always take over the agent,
   *  without two concurrent turns racing the backend). */
  private pendingUserPrompt: string | null = null;
  /** The /recap OctoShell is fetching between turns, if any. */
  private recapRun: {
    kind: "away" | "turn";
    promise: Promise<string | null>;
    resolve: (text: string | null) => void;
    text: string | null;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  /** Prompts that arrived while that recap ran. They start once it ends. */
  private afterRecap: { prompt: string; opts?: Parameters<ShellController["runAgent"]>[1] }[] = [];
  /** The command block running `claude --resume` for "Open in terminal",
   *  `TERMINAL_PENDING` while the stream process closes, or null. While it's
   *  set the terminal owns the session. */
  private terminalBlockId: string | null = null;
  /** Prompts that arrived while the terminal held the session. They start
   *  once it closes. */
  private afterTerminal: { prompt: string; opts?: Parameters<ShellController["runAgent"]>[1] }[] = [];
  /** This session's finished turns, newest last, for the away card. */
  private turnLog: TurnRecord[] = [];
  /** The model, effort and Context strategy keys the last native send went
   *  out with, as passed to the CLI (null = its default). Null until the first send. */
  private sentWith: SentWith | null = null;
  /** Tool calls in the turn in flight, leaving out step tracking. */
  private turnTools = 0;
  /** Counts Stops and the tab closing. A mid-turn message whose answer comes
   *  back after one of them is dropped instead of starting a turn. */
  private stops = 0;
  /** ACP steers, sent in the order they were typed (see `SteerChain`). */
  private steerChain = new SteerChain();
  /** Background tasks the agent left running when its last turn ended. */
  private backgroundAtEnd = 0;
  /** See `ShellSnapshot.agentWaiting`. */
  private waiting: { on: string; at: number } | null = null;
  /** See `ShellSnapshot.agentBlocked`. */
  private blocked: { why: string; at: number } | null = null;
  /** See `ShellSnapshot.agentDoneGate`. */
  private doneGate: DoneGate | null = null;
  /** The turn whose Done gate hasn't answered yet. It joins `turnLog` once the
   *  gate does, as a failure if the gate failed, so the away card never shows
   *  a done that didn't count. */
  private gatedTurn: TurnRecord | null = null;
  /** The capture id of the Done gate's running Tests command, to stop it. */
  private gateCapture: string | null = null;
  /** Worktrees this task is tied to (from the orchestrator's dispatch). */
  private peers: PeerLink[] = [];
  /** The newest contract change already shown to this session. */
  private declSeen = 0;
  /** claude session id, for `--resume` across turns. */
  private agentSessionId: string | null = null;
  /** The last prompt sent to the agent — replayed if a `--resume` turns out stale. */
  private lastAgentPrompt: string | null = null;
  /** Guards the one-shot fresh-session retry so a real failure can't loop. */
  private resumeRetried = false;
  /** A session that started on a slash command went out without its once-per-
   *  session rules; the next plain prompt carries them instead. Saved with the
   *  session id, so a restart in between doesn't lose them. */
  private sessionRulesOwed = false;
  /** Selected model for this project's agent (null = CLI default). Applies from
   *  the NEXT turn — `claude --model` can't change a turn already in flight. */
  private agentModel: string | null = null;
  private agentEffort: string | null = null;
  private agentThought = "";
  private agentStartedAt: number | null = null;
  private agentLastEventAt: number | null = null;
  /** Per-turn overrides from an orchestrator tier; null = the tab's own pills.
   *  Cleared when the turn ends, so a nudge or the next prompt uses the pills. */
  private turnModel: string | null = null;
  private turnEffort: string | null = null;
  /** Which agent CLI drives this project (claude / gemini). */
  private agentProvider: AgentProvider = "claude";
  /** Claude Code profile (CLAUDE_CONFIG_DIR) for this project's agent; null = home. */
  private agentConfigDir: string | null = null;
  /** Every file the agent wrote through an edit tool call that succeeded, as it
   *  named the file, with the time of its latest such write (epoch ms). Kept
   *  apart from the feed, which a clear empties and a restart cuts to the last
   *  blocks, so Smart Commit still knows the agent's files. */
  private agentEdits: Record<string, number> = {};
  /** Per-tool approval mode (Claude only). */
  private agentApproval = false;
  /** Whether the stored session state has been read back yet. Until it has,
   *  saving would persist this object's field defaults over it (see `persist`). */
  private hydrated = false;
  /** Blocks upserts go through it: a failed history read blocks them. */
  private history = createHistoryGuard({ load: loadBlocksDb, save: saveBlocksDb });
  /** Settles once the stored history is in `blocks` (see `historyLoaded`). */
  private blocksLoaded: Promise<void> = Promise.resolve();
  /** Running token total for this session's agent (null = none reported yet). */
  private agentTokens: { input: number; output: number; costUsd: number } | null = null;
  /** Latest context-window occupancy reported by the agent. */
  private agentContext: { used: number; window: number } | null = null;
  /** Latest task progress from the agent's todo list (null until it plans). */
  private agentProgress: AgentStep[] | null = null;
  // Task progress, accumulated from the CLI's TaskCreate/TaskUpdate tool calls
  // (kept across turns — the task list is per-session). We deliberately DON'T map a
  // TaskUpdate's `taskId` back to a specific created task: the CLI's ids aren't
  // guaranteed to start at 1 (a resumed session continues an earlier counter), so
  // any id→index guess breaks. Instead we count: N created = N steps, and the
  // number of distinct ids marked `completed` = how many are done. Accurate for the
  // common in-order case, and robust to whatever ids the CLI hands out.
  /** Step subjects in creation order (one per TaskCreate). */
  private agentTaskTexts: string[] = [];
  /** Latest status seen per TaskUpdate id — deduped, so counts don't double up. */
  private agentTaskStatus = new Map<string, AgentStep["status"]>();
  /** Whether the agent bills per-token (API key) vs. a subscription. */
  private agentApiKey = false;
  /** Epoch seconds of the next subscription rate-limit reset (account-wide). */
  private agentRateReset: number | null = null;
  private agentRateWindow: string | null = null;
  /** When the window that REJECTED this turn resets (a rejected rate_limit_event). */
  private rateRejectedReset: number | null = null;
  /** See {@link ShellSnapshot.agentMcp}. */
  private agentMcp: McpProblem[] = [];
  /** See {@link ShellSnapshot.agentLimits}. */
  private agentLimits: Usage | null = null;
  /** See {@link ShellSnapshot.agentLiveModel}. */
  private agentLiveModel: string | null = null;
  /** When `get_usage` was last asked, so a burst of short turns asks once. */
  private limitsAskedAt = 0;
  /** Bumped when the session, account or provider changes, so a status reading
   *  that lands afterwards is dropped instead of showing the old one's numbers. */
  private statusGen = 0;
  /** Re-asks `mcp_status` while a server is still starting. */
  private mcpTimer: ReturnType<typeof setTimeout> | null = null;
  // Idle compaction (see idleCompact.ts): one check per idle stretch, armed
  // when a turn ends and dropped when anything else happens first.
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  /** When the armed check is due. */
  private idleFireAt: number | null = null;
  /** Bumped whenever the check is dropped, so one already reading the
   *  settings when a turn starts gives up instead of compacting after it. */
  private idleGen = 0;
  /** When the session's last API request started (its message_start). */
  private lastRequestAt: number | null = null;
  /** Which prompt cache the session writes to. Only the 1 h one is compacted. */
  private agentCacheTtl: "1h" | "5m" | null = null;
  /** The last rate_limit_event's status. */
  private agentRateStatus: string | null = null;
  /** The model the last turn ran on. */
  private idleModel: string | null = null;
  /** When the prompt box last changed. */
  private lastInputAt = 0;
  /** The running turn is the idle `/compact`. */
  private idleCompacting = false;
  /** What the account's CLI settings said last time they were read, for
   *  Settings → Context strategy. */
  private contextCli: CliContext | null = null;
  /** The compaction settings the CLI was last started with (Claude's
   *  `--settings` keys, Codex's `CODEX_CONFIG`), for the test bridge. */
  private contextFlags: ContextFlags | null = null;
  /** Bumped by Stop, closing the tab and an account, CLI or session change, so
   *  a send still waiting on a settings read drops instead of starting a CLI. */
  private sendGen = 0;
  /** See {@link ShellSnapshot.agentHalt}. */
  private agentHalt: AgentHalt | null = null;
  private limitCheck = false;
  /** Which limit check is current: a new turn, Stop or an account switch ends it. */
  private limitCheckId = 0;
  /** Accounts this task has already run out on since its last good turn, so
   *  moving on a limit can't go round in a circle on stale or failed readings. */
  private limitTried = new Set<string | null>();
  /** The turn a queued message followed was orchestrated: the task is still the
   *  orchestrator's if that message then hits a limit. */
  private orchestratedBeforeQueue = false;
  /** Set when a limit moved the task to another account: the next resume sends
   *  a hand-off brief instead of the bare task. */
  private movedAccount = false;
  /** The auto-resume for a limit pause. Not persisted: after a restart the
   *  pause shows in the feed and the next prompt carries on. */
  private haltTimer: ReturnType<typeof setTimeout> | null = null;
  /** See {@link ShellSnapshot.agentLastTurnFailed}. Kept across restarts. */
  private lastTurnFailed: boolean | null = null;
  /** Set by the input box just before it sends; read once by the feed. */
  private revealNext = false;
  /** Stop was pressed on the turn in flight: its interrupted end isn't a failure. */
  private userStopped = false;
  /** Anyone ended this turn on purpose (Stop, Ctrl+C, Stop everything, the
   *  orchestrator's cancel): how it ended says nothing about the account. */
  private turnCancelled = false;
  /** An ACP session was cancelled while idle and the next one isn't launched yet. */
  private acpSessionLeaving = false;
  /** The per-turn model/effort of the turn that just ended (a pause re-uses them). */
  private lastTurnModel: string | null = null;
  private lastTurnEffort: string | null = null;
  /** How the paused turn was run, so its resume runs the same way. */
  private haltTurn: { orchestrated: boolean; model: string | null; effort: string | null } | null = null;
  /** Maps a tool_use id to the AgentToolBlock id, so its result can update it. */
  private agentTools = new Map<string, string>();
  /** The currently-open assistant text block id, so streaming deltas (gemini)
   *  append to it instead of creating a block per chunk. */
  private streamingTextId: string | null = null;

  private rowHeightPx = 17;
  private resizeQueued = false;
  private unlisteners: UnlistenFn[] = [];
  /** Set by dispose(): a `pty://exit` that follows our own close_tab must not
   *  restart the shell. */
  private disposed = false;
  /** Timestamps of recent automatic shell restarts, to stop a shell that dies
   *  on startup (a broken rc file, say) from being respawned forever. */
  private respawns: number[] = [];
  private saveTimer: ReturnType<typeof setTimeout> | null = null;

  // Height is monotonic within a command (high-water mark) so an interactive TUI
  // that moves the cursor up to redraw (claude, npm prompts, spinners) doesn't
  // make the block oscillate/flicker. Reset on each new command.
  private hwmRows = 1;
  // Width (cols) is PINNED for a command's whole lifetime. Changing cols while a
  // command streams makes xterm/ConPTY reflow already-printed lines — which
  // garbles tabular output (e.g. `ls`/Get-ChildItem): columns merge, rows
  // duplicate/reorder. We measure once at first output and hold it until the
  // command finishes. 0 = not yet pinned.
  private lockedCols = 0;
  // Last size reported to the PTY — avoids redundant resizes (each one makes the
  // child app redraw, which itself causes flicker).
  private lastRows = 0;
  private lastCols = 0;

  // ---- external store ----
  private listeners = new Set<() => void>();
  private snapshot: ShellSnapshot = {
    blocks: [],
    cwd: "",
    busy: false,
    input: "",
    altScreen: false,
    interacting: false,
    touched: false,
    mode: "shell",
    agentBusy: false,
    agentQueued: false,
    agentMcpServers: null,
    agentLastTurnFailed: null,
    agentOrchestrated: false,
    agentModel: null,
    agentEffort: null,
    agentThought: "",
    agentStartedAt: null,
    agentLastEventAt: null,
    agentActivity: null,
    agentProvider: "claude",
    agentConfigDir: null,
    agentApproval: false,
    agentNeedsInput: false,
    agentTokens: null,
    agentContext: null,
    agentSessionId: null,
    agentInTerminal: false,
    agentProgress: null,
    agentApiKey: false,
    agentRateReset: null,
    agentRateWindow: null,
    agentMcp: [],
    agentLimits: null,
    agentLiveModel: null,
    branch: "",
    agentHalt: null,
    agentLimitCheck: false,
    agentWaiting: null,
    agentBlocked: null,
    agentDoneGate: null,
  };

  /** This session's automated review agent (own conversation; see option β). Idle
   *  until a coding turn dispatched by the orchestrator completes with the review
   *  agent enabled in Settings. */
  readonly review: ReviewAgentController;

  constructor(public readonly sessionId: string) {
    this.review = new ReviewAgentController(sessionId);
    // A hidden, off-screen home for the live terminal between commands.
    this.liveHost = document.createElement("div");
    this.liveHost.style.cssText = "position:absolute;left:-99999px;top:0;width:900px;height:400px;";
    document.body.appendChild(this.liveHost);

    const fontStack = (family: string) =>
      family
        ? `${JSON.stringify(family)}, JetBrains Mono, Cascadia Code, Consolas, monospace`
        : "JetBrains Mono, Cascadia Code, Consolas, monospace";
    const font = fontStack(settingsStore.getSnapshot().appearance.fontFamily);
    // Live-apply font changes from Settings to this (long-lived) terminal too —
    // otherwise the picker only visibly affects frozen blocks until a new
    // terminal is opened, which reads as "the setting does nothing".
    settingsStore.subscribe(() => {
      const next = fontStack(settingsStore.getSnapshot().appearance.fontFamily);
      if (this.liveTerm && this.liveTerm.options.fontFamily !== next) {
        this.liveTerm.options.fontFamily = next;
      }
    });
    // Same for the colours. xterm takes them as values rather than through CSS,
    // and this terminal outlives any number of theme changes, so it is told
    // about each one instead of being rebuilt.
    this.offPalette = onPalette((p) => {
      if (this.liveTerm) this.liveTerm.options.theme = xtermTheme(p);
    });
    this.liveTerm = new Terminal({
      fontFamily: font,
      fontSize: 15,
      scrollback: settingsStore.getSnapshot().system.scrollback,
      cursorBlink: false, // enabled only while focused/alt-screen (saves idle repaints)
      allowProposedApi: true,
      // The colours of whatever theme is in force, ANSI set included.
      theme: xtermTheme(currentPalette()),
    });
    this.fit = new FitAddon();
    this.serializer = new SerializeAddon();
    this.liveTerm.loadAddon(this.fit);
    this.liveTerm.loadAddon(this.serializer);
    this.liveTerm.open(this.liveHost);
    try {
      const webgl = new WebglAddon();
      webgl.onContextLoss(() => webgl.dispose());
      this.liveTerm.loadAddon(webgl);
    } catch (e) {
      console.warn("WebGL unavailable, falling back to canvas:", e);
    }

    // Route everything xterm produces (interactive keystrokes when focused, plus
    // automatic device-status replies) straight to the running command's stdin.
    // In normal block mode xterm is never focused, so this only carries the
    // occasional terminal query reply; in alt-screen mode it carries the user's
    // full-screen-app keyboard input.
    this.liveTerm.onData((d) => this.sendRaw(d));

    // Copy-on-select for the live terminal: in the running command's terminal
    // Ctrl+C interrupts (it can't also mean "copy"), so there's otherwise no way
    // to copy output — e.g. an auth URL a CLI prints during an interactive login.
    // Whenever there's a non-empty selection, mirror it to the clipboard. (Paste
    // works already: Ctrl+V fires a browser paste that xterm forwards to stdin.)
    this.liveTerm.onSelectionChange(() => {
      const sel = this.liveTerm.getSelection();
      if (sel) navigator.clipboard.writeText(sel).catch(() => {});
    });

    // Detect entry/exit of the alternate screen buffer (vim/htop/less/REPLs).
    this.liveTerm.buffer.onBufferChange(() => this.onBufferChange());

    // Track keyboard focus on the live terminal so the UI can show where typing
    // goes (the running command vs. the new-command input).
    const ta = this.liveTerm.textarea;
    if (ta) {
      ta.addEventListener("focus", () => this.setInteracting(true));
      ta.addEventListener("blur", () => this.setInteracting(false));
    }

    this.measureRowHeight();
  }

  private setInteracting(v: boolean): void {
    if (v === this.interacting) return;
    this.interacting = v;
    this.liveTerm.options.cursorBlink = v || this.altScreen; // blink only when in use
    this.emit();
  }

  /** Give keyboard focus to the running command's terminal (click-to-type). */
  focusLive(): void {
    if (this.current) this.liveTerm.focus();
  }

  private onBufferChange(): void {
    const alt = this.liveTerm.buffer.active.type === "alternate";
    if (alt === this.altScreen) return;
    this.altScreen = alt;
    this.liveTerm.options.cursorBlink = alt || this.interacting;
    if (alt) this.liveTerm.focus(); // hand the keyboard to the full-screen app
    this.scheduleResize();
    this.emit();
  }

  /** What the agent is doing right now, for the vitals strip: the tool block
   *  that is still running. Scans back over the tail only — the running tool is
   *  always near the end, and walking a long transcript on every emit would cost
   *  more than the line is worth. */
  private currentActivity(): string | null {
    if (!this.agentBusy) return null;
    const from = Math.max(0, this.blocks.length - ACTIVITY_SCAN);
    for (let i = this.blocks.length - 1; i >= from; i--) {
      const b = this.blocks[i];
      if (b.kind !== "agentTool") continue;
      return b.status === "running" ? describeToolActivity(b.toolName, b.toolInput) : null;
    }
    return null;
  }

  // ---- store API (for useSyncExternalStore) ----
  subscribe = (cb: () => void): (() => void) => {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  };
  getSnapshot = (): ShellSnapshot => this.snapshot;

  private emit(): void {
    this.snapshot = {
      blocks: [...this.blocks],
      cwd: this.cwd,
      busy: this.busy,
      input: this.inputValue,
      altScreen: this.altScreen,
      interacting: this.interacting,
      touched: this.touched,
      mode: this.mode,
      agentBusy: this.agentBusy,
      agentQueued: this.agentQueued,
      agentLastTurnFailed: this.lastTurnFailed,
      agentOrchestrated: this.agentOrchestrated,
      agentModel: this.agentModel,
      agentEffort: this.agentEffort,
      agentThought: this.agentThought,
      agentStartedAt: this.agentStartedAt,
      agentLastEventAt: this.agentLastEventAt,
      agentActivity: this.currentActivity(),
      agentProvider: this.agentProvider,
      agentConfigDir: this.agentConfigDir,
      agentApproval: this.agentApproval,
      agentMcpServers: this.mcpServers(),
      agentNeedsInput: this.blocks.some((b) => b.kind === "agentApproval" && b.status === "pending"),
      agentTokens: this.agentTokens,
      agentContext: this.agentContext,
      agentSessionId: this.agentSessionId,
      agentInTerminal: this.terminalBlockId !== null,
      // "Off" shows no bar, whatever the agent sends.
      agentProgress: this.shownProgress(),
      agentApiKey: this.agentApiKey,
      agentRateReset: this.agentRateReset,
      agentRateWindow: this.agentRateWindow,
      agentMcp: this.agentMcp,
      agentLimits: this.agentLimits,
      agentLiveModel: this.agentLiveModel,
      branch: this.branchName,
      agentHalt: this.agentHalt,
      agentLimitCheck: this.limitCheck,
      agentWaiting: this.waiting,
      agentBlocked: this.blocked,
      agentDoneGate: this.doneGate,
    };
    this.listeners.forEach((l) => l());
    this.scheduleSave();
  }

  /** Wire PTY events and spawn the shell. Call once before first render. */
  async init(cwd = ""): Promise<void> {
    // Seed the cwd from the caller instead of waiting for the shell's first OSC 7
    // report: a freshly created worktree can be dispatched to before the prompt
    // renders, and an empty cwd reaches the ACP adapter as "." — which claude/codex
    // reject ("cwd must be an absolute path"), killing the turn before it starts.
    if (cwd) this.cwd = cwd;

    this.unlisteners.push(
      await listen<{ id: string; data: string }>("agent://event", (e) => {
        if (e.payload.id === this.sessionId) this.onAgentEvent(e.payload.data);
      }),
      await listen<{ id: string; code: number; error?: string; background?: number }>("agent://done", (e) => {
        if (e.payload.id !== this.sessionId) return;
        // The session cancelled while idle reports its own end, with nothing to
        // say whose it is. This turn hasn't launched anything that could end yet.
        if (this.acpSessionLeaving && this.agentBusy && isAcp(this.agentProvider)) return;
        this.backgroundAtEnd = e.payload.background ?? 0;
        this.onAgentDone(e.payload.error, e.payload.code);
      }),
      await listen<{ id: string; uuid: string }>("agent://delivered", (e) => {
        if (e.payload.id === this.sessionId) this.onDelivered(e.payload.uuid);
      }),
      await listen<{ id: string }>("agent://turn", (e) => {
        if (e.payload.id === this.sessionId) this.onAgentTurnStarted();
      }),
      await listen<{ id: string; requestId: string; toolName: string; input: unknown; toolUseId: string }>(
        "approval://request",
        (e) => {
          if (e.payload.id === this.sessionId) this.onApprovalRequest(e.payload);
        },
      ),
      await listen<{ id: string }>("pty://exit", (e) => {
        if (e.payload.id === this.sessionId) void this.onShellExit();
      }),
      await listen<{ id: string; requestId: string; op: string; args: Record<string, unknown> }>(
        "services://request",
        (e) => {
          if (e.payload.id !== this.sessionId) return;
          const { requestId, op, args } = e.payload;
          void this.answerServices(op, args ?? {}).then((result) =>
            invoke("services_respond", { requestId, result }).catch(() => {}),
          );
        },
      ),
    );
    await this.spawnShell(cwd);
    this.hydrate();
  }

  /** Open this session's PTY and wire its event stream. Called once from
   *  `init`, and again by `onShellExit` when the shell ends. */
  private async spawnShell(cwd: string): Promise<void> {
    // One channel carries everything for this session, IN ORDER: raw output
    // bytes (ArrayBuffer) on the hot path — no base64 — and the control markers
    // (JSON objects) that delimit commands. Routing them together means a
    // command-end can never overtake the output bytes it follows.
    const stream = new Channel<ArrayBuffer | PtyControl>();
    stream.onmessage = (msg) => {
      if (msg instanceof ArrayBuffer) {
        this.onOutput(new Uint8Array(msg));
        return;
      }
      switch (msg.t) {
        case "end":
          this.finishCurrent(msg.code ?? 0);
          break;
        case "cwd":
          this.cwd = msg.cwd ?? this.cwd;
          this.emit();
          break;
        case "ready":
          // The shell is idle — but if the previous block is still being frozen
          // (see finishCurrent), hold `busy` until that lands, so the next
          // command can't start on top of an unfrozen block.
          if (this.freezing) {
            this.readyPending = true;
          } else {
            this.busy = false;
            this.emit();
          }
          break;
      }
    };

    await invoke("open_new_tab", {
      id: this.sessionId,
      cwd,
      shell: settingsStore.getSnapshot().workspace.defaultShell,
      onOutput: stream,
    });
  }

  /** The shell process ended (`exit`, a crash, `kill`). Before this, the tab
   *  just sat "running" forever with a dead PTY behind it. Now: settle whatever
   *  block was running, then start a fresh shell in the same directory — the
   *  way a terminal app reopens its prompt — unless the shell keeps dying on
   *  startup, in which case stop and say so instead of looping. */
  private async onShellExit(): Promise<void> {
    if (this.disposed || unloading) return;
    if (this.current) {
      const block = this.current;
      // The shell died before sending the end marker, so there is no exit code.
      this.finishCurrent(0);
      // The freeze is queued behind xterm's write queue; queue the note after it
      // (xterm runs write callbacks in order) so the freeze doesn't overwrite it.
      this.liveTerm.write("", () => {
        block.outputText = `${block.outputText}\n[shell exited]`.trim();
        this.emit();
      });
    }
    this.freezing = false;
    this.readyPending = false;
    this.busy = true; // until the new shell's first prompt reports `ready`

    const now = Date.now();
    this.respawns = this.respawns.filter((t) => now - t < 10_000);
    this.respawns.push(now);
    if (this.respawns.length > 3) {
      this.busy = false;
      // One note is the whole message; a loop that writes it four times a
      // second fills the feed and the stored history with the same sentence.
      const last = this.blocks[this.blocks.length - 1];
      if (last?.kind === "command" && last.command === "shell" && last.status === "error") {
        this.emit();
        return;
      }
      this.blocks.push({
        id: crypto.randomUUID(),
        kind: "command",
        command: "shell",
        status: "error",
        cwd: this.cwd,
        outputText: "The shell keeps exiting right after it starts. Check its startup files, then close and reopen this project.",
        startedAt: now,
      });
      this.emit();
      return;
    }
    this.emit();
    try {
      await this.spawnShell(this.cwd);
    } catch (e) {
      this.busy = false;
      this.blocks.push({
        id: crypto.randomUUID(),
        kind: "command",
        command: "shell",
        status: "error",
        cwd: this.cwd,
        outputText: `Could not restart the shell: ${e}`,
        startedAt: Date.now(),
      });
      this.emit();
    }
  }

  /** Restore persisted agent prefs (sync, small) + history (async, from SQLite).
   *  Anything this session never explicitly set falls back to the workspace
   *  agent defaults (Settings), so new agents start on the configured account. */
  private hydrate(): void {
    const d = settingsStore.getSnapshot().agent;
    this.peers = loadJSON<PeerLink[]>(KEY.peers(this.sessionId), []);
    this.declSeen = loadJSON<number>(KEY.declSeen(this.sessionId), 0);
    this.agentSessionId = loadJSON<string | null>(KEY.agent(this.sessionId), null);
    // Come back in the mode the tab was left in. Only ever up to agent: a caller
    // that switched the tab while its shell was starting keeps its choice.
    if (this.mode === "shell") this.mode = loadMode(this.sessionId);
    this.lastTurnFailed = loadJSON<boolean | null>(KEY.turnFailed(this.sessionId), null);
    this.sessionRulesOwed = this.agentSessionId !== null && loadJSON<boolean>(KEY.rulesOwed(this.sessionId), false);
    this.agentModel = loadJSON<string | null>(KEY.model(this.sessionId), d.model);
    this.agentEffort = loadJSON<string | null>(KEY.effort(this.sessionId), null);
    // normalizeProvider migrates the legacy "acp" id and guards against any
    // stale/unknown persisted value (which would otherwise crash the picker).
    this.agentProvider = normalizeProvider(loadJSON(KEY.provider(this.sessionId), d.provider));
    this.agentConfigDir = loadJSON<string | null>(KEY.agentCfgDir(this.sessionId), settingsStore.configDirFor(d.profileId));
    // No stored choice means this project has never been toggled, so it takes
    // the workspace default, which asks. Turning approvals off is deliberate.
    this.agentApproval = loadJSON<boolean>(KEY.approval(this.sessionId), d.approval);
    this.agentEdits = loadJSON<Record<string, number>>(KEY.edits(this.sessionId), {});
    this.mcpPicked = loadJSON<string[] | null>(KEY.mcp(this.sessionId), null);
    // What was typed and not sent, unless something was typed since launch.
    const draft = this.inputValue ? "" : readDraft(DRAFT.agent(this.sessionId));
    if (draft) this.inputValue = draft;
    if (draft || this.agentSessionId || this.agentModel || this.agentConfigDir || this.mode === "agent") this.emit();
    void this.refreshContextCli();
    this.blocksLoaded = this.hydrateBlocks();
  }

  /** Settles once `init` has read the stored history back. A reopened tab
   *  waits for it, so it comes back with its feed already there. */
  historyLoaded(): Promise<void> {
    return this.blocksLoaded;
  }

  /** Load settled history from SQLite, migrating any old localStorage history. */
  private async hydrateBlocks(): Promise<void> {
    try {
      await this.loadBlocks();
    } finally {
      // Only now is it safe to write: see `persist`.
      this.hydrated = true;
    }
  }

  private async loadBlocks(): Promise<void> {
    let saved: Block[] | null = null;
    // Behind this id's pending writes: a tab reopened right after Close must
    // read the save its Close just issued, not the row before it.
    const id = this.sessionId;
    const data = (await chainWrite(blockWrites, id, () => this.history.load(id))) as string | null;
    if (data) {
      try { saved = JSON.parse(data) as Block[]; } catch { saved = null; }
      // Its images are ours even if the row isn't applied below: the next save
      // then drops them, so nothing is left without a block pointing at it.
      if (saved) for (const p of ownedImagePaths(saved)) this.ownedImages.add(p);
    } else {
      // One-time migration: copy the old localStorage history into SQLite, and
      // only drop the localStorage copy once SQLite confirms the write — so a
      // broken SQLite can never lose existing history.
      const legacy = loadJSON<Block[]>(KEY.blocks(this.sessionId), []);
      if (legacy.length) {
        saved = legacy;
        // A failed read says nothing about the row, so no copy then. The copy
        // goes through the write chain so a Remove's delete can't land first.
        if (!this.history.readFailed) {
          const json = JSON.stringify(legacy);
          const at = Date.now();
          void chainWrite(blockWrites, id, () => saveBlocksDb(id, json, at)).then((ok) => {
            if (ok) removeKey(KEY.blocks(id));
          });
        }
      }
    }
    // Apply only if nothing has happened yet, so we never clobber a live block
    // the user started during the brief async load.
    if (saved && saved.length && this.blocks.length === 0) {
      this.blocks = saved;
      this.emit();
    }
  }

  private scheduleSave(): void {
    if (this.disposed) return;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    pendingSaves.add(this);
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      pendingSaves.delete(this);
      this.persist();
    }, 400);
  }

  /** Write a save still waiting on the debounce now; resolves once its blocks
   *  write has landed (or at once when nothing is pending). */
  flushSave(): Promise<unknown> {
    // Before hydration persist() writes nothing, so the timer stays to save
    // once the stored values are back.
    if (!this.hydrated) return Promise.resolve();
    pendingSaves.delete(this);
    if (!this.saveTimer) return Promise.resolve();
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    return this.persist() ?? Promise.resolve();
  }

  /** Image files this tab's tool results stored that aren't deleted yet. */
  private ownedImages = new Set<string>();

  /** Delete stored images no block points at any more. */
  private dropImages(paths: string[]): Promise<unknown> | undefined {
    if (!paths.length) return undefined;
    for (const p of paths) this.ownedImages.delete(p);
    return invoke<number>("delete_tab_images", { tabId: this.sessionId, paths }).catch((e) =>
      console.warn("delete_tab_images failed", e),
    );
  }

  /** History safe to store: nothing still in flight, capped to the newest N. */
  private settledBlocks(): Block[] {
    return this.blocks
      .filter(
        (b) =>
          !((b.kind === "command" || b.kind === "agentTool") && b.status === "running") &&
          !(b.kind === "agentApproval" && b.status === "pending"),
      )
      .slice(-MAX_PERSISTED_BLOCKS);
  }

  private persist(): Promise<unknown> | undefined {
    // Never write before the stored values have been read back. A save is on a
    // 400ms debounce and the first shell output can trigger one while `init` is
    // still awaiting the PTY, i.e. before `hydrate` runs — which wrote this
    // session's untouched field defaults over its saved prefs. `agentConfigDir`
    // is the one that hurt: its default is null, null is also the legitimate
    // value for "Default (home)", so hydrate then read it back as a deliberate
    // choice and pinned the tab to an account that was never logged in. Every
    // turn in that tab answered "Not logged in · Please run /login".
    if (!this.hydrated) return undefined;
    // A closed tab writes nothing: cancelAgent's emit during dispose() would
    // otherwise write rows and keys back after a Remove (H12).
    if (this.disposed) return undefined;
    // Blocks → SQLite (async, off the UI thread). Prefs → localStorage.
    // Queued behind this id's earlier writes so forgetSession can wait for them.
    const id = this.sessionId;
    const settled = this.settledBlocks();
    const data = JSON.stringify(settled);
    const kept = ownedImagePaths(settled);
    const at = Date.now();
    const written = chainWrite(blockWrites, id, () => this.history.save(id, data, at)).then((ok) => {
      // Images go only once the row that no longer points at them is stored;
      // after a failed save (or one skipped after a failed read) the old row
      // still does. A block that arrived during the save may point at the same
      // file (same hash), so it keeps it.
      if (ok !== true) return;
      const now = ownedImagePaths(this.settledBlocks());
      // Returned, so a flush at quit also waits for the files to go: quit.rs
      // exits right after, and nothing sweeps them later.
      return this.dropImages(droppedImages(this.ownedImages, kept).filter((p) => !now.has(p)));
    });
    saveJSON(KEY.agent(this.sessionId), this.agentSessionId);
    // "Open in terminal" runs the agent's session in the shell; that terminal is
    // gone after a restart, so the tab comes back as the agent.
    saveJSON(KEY.mode(this.sessionId), this.terminalBlockId ? "agent" : this.mode);
    saveJSON(KEY.turnFailed(this.sessionId), this.lastTurnFailed);
    saveJSON(KEY.rulesOwed(this.sessionId), this.sessionRulesOwed);
    saveJSON(KEY.model(this.sessionId), this.agentModel);
    saveJSON(KEY.effort(this.sessionId), this.agentEffort);
    saveJSON(KEY.provider(this.sessionId), this.agentProvider);
    saveJSON(KEY.agentCfgDir(this.sessionId), this.agentConfigDir);
    saveJSON(KEY.approval(this.sessionId), this.agentApproval);
    return written;
  }

  /** Toggle per-tool approval (Claude only): asks before sensitive tools. */
  setAgentApproval(on: boolean): void {
    this.agentApproval = on;
    saveJSON(KEY.approval(this.sessionId), on);
    this.emit();
  }

  /** A pending tool-approval arrived from the agent — show it for a decision. */
  /** The related worktrees, with real paths so the agent can check an assumption
   *  by reading the other side's file instead of guessing what it does. */
  private peerRoster(): string {
    const lines = this.peers.map((p) => {
      const where = p.cwd ?? "(not open in OctoShell — ask the orchestrator if you need it)";
      return `- ${p.name}${p.branch ? ` (branch ${p.branch})` : ""}: ${where}`;
    });
    return [
      "<<RELATED WORK>>",
      "You are not working alone. These worktrees are part of the same effort:",
      ...lines,
      "You may READ their files to check an assumption (an API route, a field name, a shared type) instead of guessing.",
      "NEVER edit, commit or run commands inside another worktree — its own agent owns it. Adapt your own side instead.",
      "If YOU change anything they could depend on (an endpoint, a GraphQL field, a shared type, a DB column, a config key),",
      "call declare_contract_change immediately, so their next turn is told before they build on the old shape.",
      "list_related_work shows what they have been doing.",
      "<</RELATED WORK>>",
    ].join("\n");
  }

  /** Contract changes from related worktrees that this session hasn't been told
   *  about yet. Marked as seen once handed over, so they are never repeated. */
  private contractNews(): string {
    const peerCwds = this.peers.map((p) => p.cwd ?? "").filter(Boolean);
    const list = contractStore.since(this.cwd, this.declSeen, peerCwds);
    if (!list.length) return "";
    this.declSeen = Math.max(...list.map((c) => c.at));
    saveJSON(KEY.declSeen(this.sessionId), this.declSeen);
    return [
      "<<CHANGES FROM RELATED WORK — READ BEFORE CONTINUING>>",
      "Another agent changed something your side may depend on:",
      formatChanges(list),
      "Check your code against these before writing anything that uses them. If one breaks work you have already done, fix that first.",
      "<</CHANGES FROM RELATED WORK>>",
    ].join("\n");
  }

  /** This project's label for services it starts: the folder name, which for a
   *  worktree is its branch -- the same thing you see in the sidebar. */
  private serviceLabel(): string {
    const parts = this.cwd.split(/[\\/]/).filter(Boolean);
    return parts[parts.length - 1] ?? "service";
  }

  /** What an agent is told about one managed server. `mine` lets it tell its own
   *  servers apart from the ones other projects (or you) are running. */
  private describeService(e: ServiceEntry) {
    const same = (a: string, b: string) => a.replace(/\\/g, "/").toLowerCase() === b.replace(/\\/g, "/").toLowerCase();
    return {
      id: e.id,
      project: e.name,
      cwd: e.cwd,
      command: e.command,
      status: e.status,
      url: e.url ?? null,
      port: e.port ?? null,
      pid: e.pid ?? null,
      exitCode: e.exitCode ?? null,
      startedBy: e.startedBy ?? "user",
      mine: same(e.cwd, this.cwd),
    };
  }

  /** Carry out one dev-server request from this project's agent.
   *
   *  Everything goes through serviceStore -- the same path as "Open dev server" in
   *  the sidebar -- so a server an agent starts is a row in the Services panel,
   *  not a process only the agent knows about. */
  /** The MCP servers this tab runs: its own pick, else the Settings start. */
  mcpServers(): string[] | null {
    return tabServers(readMcpPolicy(settingsStore.getSnapshot().system.agentMcp, false), this.mcpPicked);
  }

  /** The servers this tab could run, as configured for its folder and account. */
  mcpCatalog(): Promise<{ name: string; kind: string }[]> {
    return invoke<{ name: string; kind: string }[]>("agent_mcp_catalog", {
      cwd: this.cwd,
      configDir: this.agentConfigDir,
      // The same rule the session loads by: a project set to load only its own
      // servers offers only those.
      strictProject: !!projectConfigStore.get(this.cwd).strictMcp,
    }).catch(() => []);
  }

  /** Switch one server on or off for this tab. A live session changes at once,
   *  without a restart; otherwise the next turn starts with the new set. */
  async setMcpServer(name: string, on: boolean): Promise<{ ok: boolean; error?: string }> {
    const catalog = (await this.mcpCatalog()).map((c) => c.name);
    const next = toggled(this.mcpServers(), catalog, name, on);
    this.mcpPicked = next;
    saveJSON(KEY.mcp(this.sessionId), next);
    this.emit();
    try {
      const r = await invoke<{ errors?: Record<string, string> } | null>("agent_mcp_set", { id: this.sessionId, names: next });
      const err = r?.errors?.[name];
      return err ? { ok: false, error: err } : { ok: true };
    } catch (e) {
      return { ok: false, error: String(e) };
    }
  }

  /** Back to the Settings default for this tab, from its next session. */
  resetMcp(): void {
    this.mcpPicked = null;
    saveJSON(KEY.mcp(this.sessionId), null);
    this.emit();
  }

  /** An agent asked for a server (Settings decides: ask, or load it). */
  private async loadMcpForAgent(name: string, reason: string): Promise<Record<string, unknown>> {
    const catalog = await this.mcpCatalog();
    if (!catalog.some((c) => c.name === name)) {
      return { ok: false, error: `No MCP server named "${name}" is configured here. Call list_mcp_servers for the names.` };
    }
    if (runs(this.mcpServers(), name)) return { ok: true, message: `${name} is already running in this session.` };
    if (readMcpPolicy(settingsStore.getSnapshot().system.agentMcp, false).onRequest === "ask") {
      const allowed = await this.askMcp(name, reason);
      if (!allowed) return { ok: false, error: `The user declined to load ${name}. Carry on without it, or say why it's needed.` };
    }
    const r = await this.setMcpServer(name, true);
    return r.ok
      ? { ok: true, message: `${name} is running now. Its tools are available from your next step.` }
      : { ok: false, error: `${name} didn't start: ${r.error ?? "unknown error"}` };
  }

  /** Put the request in front of the user as an approval card in this tab. */
  private askMcp(name: string, reason: string): Promise<boolean> {
    const requestId = `local:mcp:${crypto.randomUUID()}`;
    this.blocks.push({
      id: crypto.randomUUID(),
      kind: "agentApproval",
      requestId,
      toolName: `Load the ${name} MCP server`,
      toolInput: reason.trim() || "(no reason given)",
      rawInput: { name, reason },
      status: "pending",
      startedAt: Date.now(),
    });
    this.emit();
    this.notify("agentApproval", "🛡", "The agent wants an MCP server", `${name}: ${reason}`);
    return new Promise((resolve) => this.mcpAsks.set(requestId, resolve));
  }

  private async answerServices(op: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const all = () => serviceStore.getSnapshot();
    const same = (a: string, b: string) => a.replace(/\\/g, "/").toLowerCase() === b.replace(/\\/g, "/").toLowerCase();
    const find = (id: unknown) => all().find((e) => e.id === id);

    try {
      if (op === "list") {
        return { ok: true, servers: all().map((e) => this.describeService(e)) };
      }

      if (op === "mcp_list") {
        const running = this.mcpServers();
        const catalog = await this.mcpCatalog();
        return {
          ok: true,
          running: running ?? catalog.map((c) => c.name),
          available: catalog.filter((c) => !runs(running, c.name)).map((c) => c.name),
        };
      }

      if (op === "mcp_load") {
        return await this.loadMcpForAgent(String(args.name ?? ""), String(args.reason ?? ""));
      }

      if (op === "start") {
        const live = all().find((e) => same(e.cwd, this.cwd) && e.status !== "exited");
        if (live && !args.restart) {
          // The whole point of asking OctoShell: no second copy fighting for the port.
          return { ok: true, reused: true, server: this.describeService(live) };
        }
        // Another folder's server holding the port: say so, never "check the logs".
        const failure = (e: ServiceEntry) => {
          if (!e.blockedMessage) return "the server exited while starting -- see logs";
          const holder = e.blockedBy ? find(e.blockedBy) : undefined;
          const whose = holder ? ` It belongs to ${holder.name}, another folder's work.` : "";
          return `${e.blockedMessage}${whose} Don't stop it: ask the user, or work without a server of your own`;
        };
        if (live && args.restart) {
          const { refused } = await serviceStore.restart(live.id);
          if (refused) {
            // Refused before anything stopped: the old server still runs.
            return { ok: false, restarted: false, server: this.describeService(live), error: failure({ ...live, blockedMessage: refused }) };
          }
          const settled = await this.settle(live.id);
          return {
            ok: settled.status !== "exited",
            restarted: settled.status !== "exited",
            server: this.describeService(settled),
            ...(settled.status === "exited" ? { error: failure(settled), logs: settled.logs.slice(-20) } : {}),
          };
        }
        const command =
          (typeof args.command === "string" && args.command.trim()) ||
          projectConfigStore.get(this.cwd).dev ||
          "npm run dev";
        const portHint = typeof args.port === "number" && args.port > 0 ? args.port : undefined;
        const { id } = await serviceStore.start({
          name: this.serviceLabel(),
          cwd: this.cwd,
          command,
          portHint,
          startedBy: this.serviceLabel(),
        });
        const settled = await this.settle(id);
        return {
          ok: settled.status !== "exited",
          server: this.describeService(settled),
          logs: settled.logs.slice(-20),
          ...(settled.status === "exited" ? { error: failure(settled) } : {}),
        };
      }

      if (op === "stop") {
        const e = find(args.id);
        if (!e) return { ok: false, error: "no managed server with that id -- call list_dev_servers" };
        if (!same(e.cwd, this.cwd)) {
          // Another project's server, or yours: an agent does not get to kill it.
          return { ok: false, error: `that server belongs to ${e.name}, not this project; ask the user to stop it` };
        }
        await serviceStore.stop(e.id);
        return { ok: true, stopped: e.id };
      }

      if (op === "logs") {
        const e = find(args.id);
        if (!e) return { ok: false, error: "no managed server with that id -- call list_dev_servers" };
        const n = Math.min(300, Math.max(1, typeof args.lines === "number" ? Math.floor(args.lines) : 60));
        return { ok: true, id: e.id, status: e.status, lines: e.logs.slice(-n) };
      }

      if (op === "declare") {
        const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
        const summary = str(args.summary);
        if (!summary) return { ok: false, error: "summary is required" };
        const entry = contractStore.add({
          project: this.serviceLabel(),
          cwd: this.cwd,
          peers: this.peers.map((p) => p.cwd ?? "").filter(Boolean),
          summary,
          surface: str(args.surface),
          breaking: args.breaking === true,
          migration: str(args.migration),
        });
        if (!entry) return { ok: false, error: "nothing to record" };
        // A declaration with no links reaches nobody. Say so, rather than letting
        // the agent believe it has warned someone.
        const told = this.peers.filter((p) => p.cwd).length;
        return {
          ok: true,
          declared: entry.id,
          delivering_to: told,
          ...(told === 0
            ? { note: "No related worktrees are linked to this one, so nobody will be told. Put it in your final report instead." }
            : {}),
        };
      }

      if (op === "related") {
        const peers = this.peers.map((p) => ({
          project: p.name,
          branch: p.branch ?? null,
          cwd: p.cwd ?? null,
          journal: p.cwd ? taskJournal.textFor(p.cwd).slice(-1500) : "",
          declared: p.cwd ? contractStore.byCwd(p.cwd).map((c) => c.summary) : [],
        }));
        return { ok: true, peers, ...(peers.length ? {} : { note: "Nothing is linked to this worktree." }) };
      }

      if (op === "steps") {
        const steps = (Array.isArray(args.steps) ? args.steps : [])
          .filter((s): s is string => typeof s === "string" && !!s.trim())
          .map((s) => s.trim());
        if (!steps.length) return { ok: false, error: "steps must be a non-empty array of strings" };
        // `current` is 1-based and may point past the end, which means "all done".
        const raw = typeof args.current === "number" ? Math.floor(args.current) : 1;
        const current = Math.min(Math.max(raw, 1), steps.length + 1);
        this.agentProgress = steps.map((text, i) => ({
          text,
          status: i < current - 1 ? "completed" : i === current - 1 ? "in_progress" : "pending",
        }));
        this.emit();
        return { ok: true, showing: steps.length, current };
      }

      if (op === "task") {
        const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
        const summary = str(args.summary);
        if (!summary) return { ok: false, error: "summary is required" };
        const status = args.status === "blocked" || args.status === "done" ? args.status : "in_progress";
        taskJournal.addProgress(this.cwd, {
          summary,
          status,
          changed: str(args.changed),
          howToVerify: str(args.how_to_verify),
        });
        return { ok: true, recorded: true };
      }

      return { ok: false, error: `unknown operation ${op}` };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  }

  /** Give a just-started server up to ~20s to either come up or fall over, so the
   *  agent gets a URL or a reason in one call instead of polling. */
  private async settle(id: string): Promise<ServiceEntry> {
    const deadline = Date.now() + 20_000;
    for (;;) {
      const e = serviceStore.getSnapshot().find((x) => x.id === id);
      if (!e) throw new Error("the server disappeared from OctoShell's list");
      if (e.status !== "starting" || Date.now() > deadline) return e;
      await new Promise((r) => setTimeout(r, 400));
    }
  }

  /** A pending tool-approval (or a question) arrived from the agent — show it. */
  private onApprovalRequest(p: { requestId: string; toolName: string; input: unknown }): void {
    const inp = p.input as { command?: string } | undefined;
    const toolInput =
      p.toolName === "Bash" && typeof inp?.command === "string"
        ? inp.command
        : JSON.stringify(p.input ?? {}, null, 2);
    const questions = p.toolName === "AskUserQuestion" ? parseQuestions(p.input) : undefined;
    this.blocks.push({
      id: crypto.randomUUID(),
      kind: "agentApproval",
      requestId: p.requestId,
      toolName: p.toolName,
      toolInput,
      rawInput: p.input,
      questions,
      status: "pending",
      startedAt: Date.now(),
    });
    this.emit();
    if (questions) {
      // Only when you opted in: by default a question waits for you, however long.
      const mins = settingsStore.getSnapshot().questionTimeoutMin;
      if (mins != null) {
        setTimeout(() => {
          const b = this.blocks.find((x) => x.kind === "agentApproval" && x.requestId === p.requestId);
          if (b?.kind === "agentApproval" && b.status === "pending") {
            this.respondApproval(p.requestId, false, undefined, `No answer within ${mins} min. `);
          }
        }, mins * 60_000);
      }
      const first = questions[0]?.question ?? "";
      this.notify("agentQuestion", "❓", "The agent has a question", first);
    } else {
      this.notify("agentApproval", "🛡", "The agent needs approval", `${p.toolName} is waiting for your ✓`);
    }
  }

  /** Send the user's decision back to the waiting agent. For a question block,
   *  `answers` (question text → answer) rides back inside the tool input, which
   *  is how the CLI delivers them to the model; an "allow" without answers can
   *  only come from a surface that can't render the questions (the phone), so
   *  it becomes a decline rather than an empty answer the agent would misread. */
  respondApproval(requestId: string, allow: boolean, answers?: Record<string, string>, why?: string): void {
    const local = this.mcpAsks.get(requestId);
    if (requestId.startsWith("local:") && !local) return; // already settled
    if (local) {
      this.mcpAsks.delete(requestId);
      const b = this.blocks.find((x) => x.kind === "agentApproval" && x.requestId === requestId);
      if (b && b.kind === "agentApproval") b.status = allow ? "approved" : "denied";
      this.emit();
      local(allow);
      return;
    }
    const block = this.blocks.find(
      (b) => b.kind === "agentApproval" && b.requestId === requestId,
    );
    const isQuestion = block?.kind === "agentApproval" && !!block.questions;
    if (isQuestion && allow && !answers) {
      allow = false;
    }
    if (block && block.kind === "agentApproval") {
      block.status = allow ? "approved" : "denied";
      if (allow && answers) block.answers = answers;
    }
    const payload: { requestId: string; allow: boolean; message?: string; updatedInput?: unknown } = {
      requestId,
      allow,
    };
    if (isQuestion && allow && answers && block?.kind === "agentApproval") {
      const base = (block.rawInput && typeof block.rawInput === "object" ? block.rawInput : {}) as Record<string, unknown>;
      payload.updatedInput = { ...base, answers };
    } else if (isQuestion && !allow) {
      payload.message = `${why ?? "The user declined to answer. "}Decide with what you already know, and say which assumption you made.`;
    }
    invoke("approval_respond", payload).catch(console.error);
    this.emit();
  }

  /** How hard this project's agent should think (null = don't pass one).
   *  Native claude takes it per turn; an ACP adapter (Codex) takes it when its
   *  session starts, so a running one is torn down like on a model change. */
  setAgentEffort(effort: string | null): void {
    this.agentEffort = effort;
    saveJSON(KEY.effort(this.sessionId), effort);
    // An ACP adapter (Codex) takes its effort when the session starts, like its
    // model, so a running one is torn down.
    if (isAcp(this.agentProvider)) this.resetAcpSession();
    this.emit();
  }

  /** Choose the model for this project's agent (null = CLI default). */
  setAgentModel(model: string | null): void {
    this.agentModel = model;
    saveJSON(KEY.model(this.sessionId), model);
    // ACP bakes the model into the adapter at spawn and reuses the session across
    // prompts, so a running adapter must be torn down for the new model to apply.
    if (isAcp(this.agentProvider)) this.resetAcpSession();
    this.emit();
  }

  /** End any running ACP adapter for this session so the next prompt respawns
   *  with the current provider/model. No-op if none is running. */
  private resetAcpSession(): void {
    if (!this.agentBusy) this.acpSessionLeaving = true;
    invoke("acp_cancel", { id: this.sessionId }).catch(() => {});
  }

  /** The session changed, so nothing is owed to it any more. */
  private dropRulesOwed(): void {
    this.sessionRulesOwed = false;
    saveJSON(KEY.rulesOwed(this.sessionId), false);
  }

  /** Choose the Claude Code profile (account config dir) for this project's agent.
   *  Applies from the NEXT turn; null = home default. A stale resume under the new
   *  account is recovered automatically (see onAgentDone). */
  setAgentConfigDir(configDir: string | null): void {
    if (configDir === this.agentConfigDir) return;
    this.agentConfigDir = configDir;
    this.limitCheckId++;
    this.limitCheck = false;
    // A running ACP adapter keeps the account it started with, so it has to go.
    if (isAcp(this.agentProvider)) this.resetAcpSession();
    // Switching accounts invalidates the old session — start fresh next turn.
    this.agentSessionId = null;
    this.agentLimits = null;
    this.limitsAskedAt = 0;
    this.statusGen++;
    this.sendGen++;
    this.clearIdleCompact();
    this.contextCli = null;
    void this.refreshContextCli();
    saveJSON(KEY.agentCfgDir(this.sessionId), configDir);
    saveJSON(KEY.agent(this.sessionId), null);
    this.dropRulesOwed();
    this.emit();
    // Paused on the old account's limit or login: the new account is the fix,
    // so go now instead of waiting for the old one's reset.
    if (this.agentHalt) this.resumeHalted();
  }

  /** Switch the agent CLI (claude ↔ gemini). Resets the session id since a
   *  session can't carry across providers; the next turn starts fresh. */
  setAgentProvider(provider: AgentProvider): void {
    if (provider === this.agentProvider) return;
    // Tear down a running ACP adapter before switching, or the next prompt would
    // hit the OLD agent (backend keys sessions by id, not provider).
    if (isAcp(this.agentProvider)) this.resetAcpSession();
    // A profile is a folder handed to the CLI through ITS env var, so a Claude
    // profile (CLAUDE_CONFIG_DIR) means nothing to Codex (CODEX_HOME): carried
    // over, Codex looked for its login inside the Claude folder and failed with
    // "Authentication required". Keep it only when the variable is the same.
    if (configDirEnvFor(provider) !== configDirEnvFor(this.agentProvider) && this.agentConfigDir) {
      this.agentConfigDir = null;
      saveJSON(KEY.agentCfgDir(this.sessionId), null);
    }
    this.agentProvider = provider;
    this.agentSessionId = null;
    this.agentModel = null; // model names are provider-specific
    this.agentTokens = null; // usage resets with the session
    this.agentContext = null;
    this.agentMcp = [];
    this.agentLimits = null;
    this.agentLiveModel = null;
    this.limitsAskedAt = 0;
    this.statusGen++;
    this.sendGen++;
    this.clearIdleCompact();
    this.contextCli = null;
    void this.refreshContextCli();
    // An account belongs to one CLI: a Claude profile handed to Codex would be
    // CODEX_HOME=~/.claude-a, a folder Codex has no login in. Fall back to the
    // provider's default account instead.
    if (this.agentConfigDir) {
      const usable = profilesFor(settingsStore.getSnapshot().profiles, provider);
      if (!usable.some((p) => p.configDir === this.agentConfigDir)) this.setAgentConfigDir(null);
    }
    saveJSON(KEY.provider(this.sessionId), provider);
    saveJSON(KEY.agent(this.sessionId), null);
    this.dropRulesOwed();
    saveJSON(KEY.model(this.sessionId), null);
    this.emit();
  }

  /** Start the agent's next turn from an EMPTY context window.
   *
   *  The CLI keeps one long conversation per session and we resume into it, so an
   *  agent on a base branch can carry knowledge from days ago — after which the
   *  branch has moved on and half of what it "knows" is quietly wrong. Dropping
   *  the session id makes the next prompt a fresh conversation that re-reads the
   *  repo instead of trusting its memory of it.
   *
   *  The visible feed and the SQLite history are deliberately untouched: what the
   *  USER can scroll back to is a separate thing from what the MODEL carries. */
  newAgentSession(): void {
    if (this.agentBusy) return; // never cut a running turn's session out from under it
    // An ACP adapter holds the conversation in its own process, so the id alone
    // isn't the session — the adapter has to go too, or the next prompt lands in
    // the old context regardless.
    if (isAcp(this.agentProvider)) this.resetAcpSession();
    this.agentSessionId = null;
    this.agentTokens = null;
    this.agentContext = null;
    this.statusGen++;
    this.sendGen++;
    this.clearIdleCompact();
    this.resumeRetried = false;
    saveJSON(KEY.agent(this.sessionId), null);
    this.dropRulesOwed();
    this.blocks.push({
      id: crypto.randomUUID(),
      kind: "agentText",
      role: "assistant",
      text: "🧠 New agent session — the next task starts with an empty context window.",
      startedAt: Date.now(),
    });
    this.emit();
  }

  /** "Open in terminal": hand this Claude session to the tab's own terminal,
   *  for what the stream can't do (an `/mcp` login, a picker). The stream
   *  process is closed first, so only one process holds the conversation; the
   *  tab switches to its shell and runs `claude --resume <id>` with the tab's
   *  profile. When that command ends the tab is an agent again and the next
   *  prompt resumes the same session. False when there's nothing to hand over
   *  or the stream process couldn't be closed. */
  async openInTerminal(): Promise<boolean> {
    const id = this.agentSessionId;
    if (!id || !this.canOpenInTerminal()) return false;
    // Reserve the session before the await: from here prompts are held and
    // recaps refused, so nothing restarts the stream while it closes.
    this.terminalBlockId = TERMINAL_PENDING;
    this.clearIdleCompact();
    this.emit();
    try {
      await invoke("agent_close", { id: this.sessionId });
    } catch (e) {
      this.releaseTerminal(`⚠️ Couldn't close the agent's process, so the session stays here: ${e}`);
      return false;
    }
    // The tab may have moved on while the close ran.
    if (this.disposed) return false;
    if (this.agentSessionId !== id || this.busy) {
      this.releaseTerminal(this.busy ? "The terminal is busy with another command, so the session stays here." : null);
      return false;
    }
    this.mode = "shell";
    this.submit(terminalResumeScript(id, this.agentConfigDir));
    this.terminalBlockId = this.current?.id ?? null;
    this.emit();
    return true;
  }

  /** Give the session back without opening the terminal, with a note when
   *  there's something to say, and run whatever was held meanwhile. */
  private releaseTerminal(note: string | null): void {
    this.terminalBlockId = null;
    if (note) {
      this.blocks.push({ id: crypto.randomUUID(), kind: "agentText", role: "assistant", text: note, startedAt: Date.now() });
    }
    this.emit();
    const waiting = this.afterTerminal;
    this.afterTerminal = [];
    for (const w of waiting) this.runAgent(w.prompt, w.opts);
  }

  /** Whether "Open in terminal" applies now: a Claude session on the host,
   *  between turns, with the terminal free. */
  canOpenInTerminal(): boolean {
    if (!this.agentSessionId || this.agentProvider !== "claude") return false;
    if (this.agentBusy || this.busy || this.terminalBlockId) return false;
    // A sandboxed run keeps its session inside the container.
    return !settingsStore.getSnapshot().system.sandboxAgentCommands;
  }

  /** The terminal's `claude --resume` ended: back to the agent, and run
   *  whatever arrived meanwhile. */
  private backFromTerminal(): void {
    this.mode = "agent";
    this.releaseTerminal("Back from the terminal. The next prompt continues the same session.");
  }

  /** Clear the visible feed (keeps the agent conversation thread alive). */
  clear(): void {
    if (this.busy || this.agentBusy) return; // don't drop a running block
    this.blocks = [];
    this.current = null;
    this.emit();
  }

  // ---- command lifecycle ----

  submit(command: string): void {
    const cmd = command.trimEnd();
    if (!cmd) return;
    this.touched = true;

    const block: CommandBlock = {
      id: crypto.randomUUID(),
      kind: "command",
      command: cmd,
      startedAt: Date.now(),
      status: "running",
      cwd: this.cwd,
      outputText: "",
    };
    this.blocks.push(block);
    this.current = block;
    this.busy = true;
    this.clearIfSent(cmd);
    this.hwmRows = 1; // fresh high-water mark for this command
    this.lockedCols = 0; // re-measure width once for this command, then hold it
    this.liveTerm.clear();
    this.emit();

    invoke("write_to_terminal", { id: this.sessionId, input: cmd + "\r" }).catch(console.error);
  }

  /** React attaches the running block's content host here (callback ref). */
  attachLiveHost(blockId: string, el: HTMLElement | null): void {
    if (!el) {
      // Block unmounted (e.g. tab switch): park the live term off-screen so it
      // keeps rendering. It re-attaches when the block remounts.
      if (this.liveTerm.element) this.liveHost.appendChild(this.liveTerm.element);
      return;
    }
    if (!this.current || this.current.id !== blockId) return;
    el.appendChild(this.liveTerm.element!);
    this.scheduleResize();
    // NOTE: do NOT focus the xterm — typing happens in the InputBar, so focus
    // must stay there.
  }

  /** Send raw bytes to the running command's stdin (e.g. answering a prompt). */
  sendRaw(data: string): void {
    invoke("write_to_terminal", { id: this.sessionId, input: data }).catch(console.error);
  }

  private onOutput(bytes: Uint8Array): void {
    // Feed the emulator even between commands. xterm is what ANSWERS terminal
    // queries, and ConPTY asks for the cursor position the moment the shell
    // starts — before any command exists. Dropping that byte range left the
    // shell waiting for a reply that never came, so it never printed its first
    // prompt and the tab looked dead. `clear()` at the start of each command
    // keeps anything that arrives between commands out of the block.
    this.liveTerm.write(bytes);
    if (!this.current) return; // stray output between commands
    this.scheduleResize();
  }

  /** True between a command's end marker and the moment its output is frozen
   *  into the block (an async hop through xterm's write queue). */
  private freezing = false;
  /** A `ready` that arrived mid-freeze; applied once the freeze lands. */
  private readyPending = false;

  private finishCurrent(code: number): void {
    const block = this.current;
    if (!block) return;
    this.freezing = true;
    if (block.id === this.terminalBlockId) this.backFromTerminal();

    // xterm parses `write()` data asynchronously, so the bytes of a command that
    // finished a moment ago may not be in the buffer yet — and a fast command
    // (`ls` on macOS) delivers its output and its end marker in the SAME frame.
    // Serializing here, synchronously, froze an empty block. An empty write with
    // a callback is xterm's "everything before this has been processed" hook, so
    // the freeze waits for exactly that and nothing more. PowerShell's prompt
    // latency hid this race on Windows; it was there all along.
    this.liveTerm.write("", () => {
      this.freezing = false;
      const releaseReady = () => {
        if (this.readyPending) {
          this.readyPending = false;
          this.busy = false;
        }
      };
      // `ready` is held back while freezing, so this can't be another block —
      // but never freeze the wrong one regardless.
      if (this.current !== block) {
        releaseReady();
        this.emit();
        return;
      }

      const ansi = this.serializer.serialize({ scrollback: MAX_ROWS * 50 });
      block.frozenHtml = ansiToHtml(ansi);
      block.outputText = stripAnsi(ansi).replace(/\s+$/, "");
      block.status = code === 0 ? "success" : "error";
      block.exitCode = code;

      // Reclaim the live terminal for the next command.
      this.liveHost.appendChild(this.liveTerm.element!);
      this.liveTerm.clear();
      this.liveTerm.blur(); // let the InputBar take focus back
      this.current = null;
      this.altScreen = false;
      this.lockedCols = 0; // free the width again until the next command starts
      releaseReady();
      this.emit();
    });
  }

  // ---- auto-height (grow the live term to its content, capped) ----

  private measureRowHeight(): void {
    const row = this.liveTerm.element?.querySelector(".xterm-rows")?.firstElementChild as HTMLElement | undefined;
    const h = row?.getBoundingClientRect().height;
    if (h && h > 4) this.rowHeightPx = h;
  }

  private scheduleResize(): void {
    if (this.resizeQueued) return;
    this.resizeQueued = true;
    requestAnimationFrame(() => {
      this.resizeQueued = false;
      this.applyResize();
    });
  }

  private applyResize(): void {
    const host = this.liveTerm.element?.parentElement;
    if (!host || host === this.liveHost || host.clientWidth === 0) return;

    this.measureRowHeight();

    if (this.altScreen) {
      // Full-screen app: fill the feed so vim/htop get the whole viewport, and
      // let xterm own its inner scroll. Fit rows/cols to that height.
      const feed = host.closest(".octo-feed") as HTMLElement | null;
      const avail = feed ? feed.clientHeight - 24 : Math.round(window.innerHeight * 0.6);
      host.style.height = `${Math.max(120, avail)}px`;
      try {
        this.fit.fit();
      } catch {
        /* not laid out yet */
      }
      this.reportSize();
      return;
    }

    // Size the terminal grid EXACTLY ONCE per command: fixed cols × MAX_ROWS.
    // Resizing the grid mid-stream makes ConPTY repaint and reflow lines that
    // were already printed, which garbles tabular output (`ls`, Get-ChildItem)
    // — and differently each run, because it races the output. So we measure the
    // width once (proposeDimensions reads, never reflows like fit()), resize one
    // time, and from then on only grow the VISIBLE height via CSS.
    if (this.lockedCols === 0) {
      const dims = this.fit.proposeDimensions();
      const cols = dims?.cols && dims.cols > 0 ? dims.cols : this.liveTerm.cols;
      this.lockedCols = cols;
      if (cols !== this.liveTerm.cols || this.liveTerm.rows !== MAX_ROWS) {
        this.liveTerm.resize(cols, MAX_ROWS);
      }
      this.reportSize();
    }

    // Grow only the visible block height (monotonic high-water mark), capped at
    // MAX_ROWS. The fixed grid's empty trailing rows are simply clipped, and a
    // cursor-up redraw can't shrink the block (no flicker). NO terminal resize.
    const buf = this.liveTerm.buffer.active;
    const used = buf.baseY + buf.cursorY + 1;
    const rows = Math.min(MAX_ROWS, Math.max(this.hwmRows, used, 1));
    this.hwmRows = rows;
    host.style.height = `${rows * this.rowHeightPx}px`;
  }

  /** Tell the PTY the current size — but only when it actually changed, so the
   *  child app isn't told to redraw on every frame. */
  private reportSize(): void {
    const rows = this.liveTerm.rows;
    const cols = this.liveTerm.cols;
    if (rows === this.lastRows && cols === this.lastCols) return;
    this.lastRows = rows;
    this.lastCols = cols;
    invoke("resize_terminal", { id: this.sessionId, rows, cols }).catch(() => {});
  }

  // ---- input + interaction ----

  setInput(value: string): void {
    this.inputValue = value;
    // A draft in memory only; it's written when the tab is left, on blur or on quit.
    keepDraft(DRAFT.agent(this.sessionId), value);
    this.lastInputAt = Date.now();
    this.emit();
  }

  /** The command running in this tab's shell, if one is. */
  runningCommand(): string | null {
    return this.busy && this.current ? this.current.command : null;
  }

  /** Empty the box and forget its draft (after a send from the box). */
  clearInput(): void {
    this.inputValue = "";
    dropDraft(DRAFT.agent(this.sessionId));
    this.emit();
  }

  /** After a send, empty the box only if it held what was sent. A dispatch, a
   *  phone message or the status row's /compact leave your typing alone. */
  private clearIfSent(sent: string): void {
    if (!sentFromBox(this.inputValue, sent)) return;
    this.inputValue = "";
    dropDraft(DRAFT.agent(this.sessionId));
  }

  setMode(mode: Mode): void {
    if (mode === this.mode) return;
    this.mode = mode;
    this.emit();
  }

  /** Force-kill the command running in this shell (the Kill button).
   *
   *  Ctrl+C only reaches the foreground process, and npm/cmd shims swallow it —
   *  an unmanaged dev server started from the prompt therefore can't be stopped
   *  from the terminal at all. This kills the shell's child process tree instead,
   *  keeping the tab itself alive. Failures surface in the terminal rather than
   *  the console, so a Kill that does nothing says why. */
  async killCommand(): Promise<void> {
    if (!this.busy) return;
    try {
      await invoke("kill_foreground", { id: this.sessionId });
    } catch (e) {
      this.blocks.push({
        id: crypto.randomUUID(),
        kind: "agentText",
        role: "assistant",
        text: `⚠️ Couldn't kill the running command: ${e}`,
        startedAt: Date.now(),
      });
      this.emit();
    }
  }

  /** Ctrl+C: interrupt the running command, or cancel the agent turn. */
  interrupt(): void {
    if (this.mode === "agent") {
      if (this.agentBusy) this.cancelAgent();
      return;
    }
    if (this.busy) invoke("write_to_terminal", { id: this.sessionId, input: "\x03" }).catch(console.error);
  }

  // ---- agent lifecycle ----

  /** Send a prompt to the local `claude` agent; render its stream as blocks.
   *  `orchestrated` marks turns the assistant dispatched (vs. the user typing),
   *  so the board can light the whole tentacle route to this agent. */
  /** Tell this session which worktrees its work is tied to. Replaces any previous
   *  set: the newest dispatch describes the current task, not the last one. */
  setPeers(peers: PeerLink[]): void {
    this.peers = peers.filter((p) => p.name);
    saveJSON(KEY.peers(this.sessionId), this.peers);
    this.emit();
  }

  getPeers(): PeerLink[] {
    return this.peers;
  }

  /** Link one more worktree without dropping the rest. `pending` picks out a link
   *  that was named before its worktree existed (so it has no path yet): that one
   *  is filled in rather than listed twice. */
  addPeer(link: PeerLink, pending?: (p: PeerLink) => boolean): void {
    if (!link.cwd) return;
    const key = normCwd(link.cwd);
    if (this.peers.some((p) => p.cwd && normCwd(p.cwd) === key)) return;
    const i = pending ? this.peers.findIndex((p) => !p.cwd && pending(p)) : -1;
    this.peers = i >= 0 ? this.peers.map((p, j) => (j === i ? { ...p, ...link } : p)) : [...this.peers, link];
    saveJSON(KEY.peers(this.sessionId), this.peers);
    this.emit();
  }

  runAgent(
    prompt: string,
    opts?: {
      orchestrated?: boolean;
      via?: "phone";
      /** For THIS turn only (an orchestrator tier): null/undefined = the tab's own. */
      model?: string | null;
      effort?: string | null;
      /** Typed while the agent works: have it read this at once, not at its
       *  next step. */
      now?: boolean;
    },
  ): boolean {
    const text = prompt.trim();
    if (!text) return false;
    // The terminal has the session: a second process on it would fork the
    // conversation. A dispatch is refused like one to a busy agent; anything
    // else runs once the terminal closes.
    if (this.terminalBlockId) {
      if (opts?.orchestrated) return false;
      if (!this.afterTerminal.length) {
        this.blocks.push({
          id: crypto.randomUUID(),
          kind: "agentText",
          role: "assistant",
          text: "The session is open in the terminal. This message is sent when you quit it there.",
          startedAt: Date.now(),
        });
      }
      this.afterTerminal.push({ prompt: text, opts });
      this.clearIfSent(text);
      this.emit();
      return true;
    }
    // A recap takes a second or two and is nobody's turn: whatever arrives
    // meanwhile runs right after it. A dispatch only as the first in line,
    // since the ones behind it join that turn and a dispatch can't.
    if (this.recapRun) {
      if (opts?.orchestrated && this.afterRecap.length) return false;
      this.afterRecap.push({ prompt: text, opts });
      this.clearIfSent(text);
      this.emit();
      return true;
    }
    if (this.agentBusy) {
      // A turn is in flight. The orchestrator never preempts (it dispatches to
      // idle agents) — refused, and the CALLER must handle the false (silently
      // dropping a dispatch here is how QA fixes went missing). A USER
      // message goes into the running turn, like the terminal's queue.
      if (opts?.orchestrated) return false;
      this.steer(text, !!opts?.now, opts?.via);
      return true;
    }
    this.touched = true;
    // Any new turn ends a pause: it is either the resume itself or someone
    // deciding what happens next.
    this.clearHalt();
    this.clearIdleCompact();
    this.rateRejectedReset = null;
    this.turnCancelled = false;
    this.notifiedThisTurn.clear();
    this.waiting = null;
    this.blocked = null;
    this.supersedeGate();

    this.blocks.push({
      id: crypto.randomUUID(),
      kind: "agentText",
      role: "user",
      text,
      startedAt: Date.now(),
      via: opts?.via,
    });
    // Every prompt this agent runs goes in the project's task journal: it is what
    // "QA this worktree" hands the orchestrator as "what was this work".
    taskJournal.addPrompt(this.cwd, text, opts?.orchestrated ? "orchestrator" : opts?.via ?? "user");
    this.agentBusy = true;
    // A new turn starts with no reasoning of its own.
    this.agentThought = "";
    this.agentStartedAt = Date.now();
    this.agentLastEventAt = null;
    this.turnTools = 0;
    this.agentOrchestrated = !!opts?.orchestrated;
    // A review reads the commits since the last one; the first dispatched turn
    // in a folder records the HEAD that starts from.
    if (this.agentOrchestrated && this.cwd && settingsStore.getSnapshot().reviewAgent.enabled) void seedReviewBase(this.cwd);
    this.turnModel = opts?.model ?? null;
    this.turnEffort = opts?.effort ?? null;
    this.clearIfSent(text);
    this.lastAgentPrompt = text;
    this.resumeRetried = false;
    // Each turn is a fresh task: clear the step counters so the trace bar tracks
    // THIS prompt's plan (the agent re-plans per dispatch), not stale ones.
    this.agentTaskTexts = [];
    this.agentTaskStatus.clear();
    this.agentProgress = null;
    this.emit();

    this.sendToAgent(text, this.agentSessionId);
    return true;
  }

  /** Settings, Agents, "Progress steps", unless this project has its own. */
  private progressSteps(): ProgressSteps {
    return projectConfigStore.get(this.cwd).progressSteps ?? settingsStore.getSnapshot().progressSteps;
  }

  /** Spawn one agent turn. Split out so a failed `--resume` can be retried as a
   *  fresh session without re-pushing the user's message. */
  private sendToAgent(prompt: string, resume: string | null, live?: SentWith): void {
    if (this.disposed) return;
    // It starts when there's room: the parallel cap, the start burst and the
    // machine's load allow it (agentQueue). Its clock starts then too.
    this.agentQueued = true;
    agentQueue.request(this.sessionId, () => {
      this.agentQueued = false;
      if (this.disposed) {
        agentQueue.finished(this.sessionId);
        return;
      }
      this.agentStartedAt = Date.now();
      this.emit();
      this.launchAgent(prompt, resume, live);
    });
  }

  /** Waiting for room: start this tab's turn now anyway. */
  startNow(): void {
    agentQueue.startNow(this.sessionId);
  }

  private launchAgent(prompt: string, resume: string | null, live?: SentWith): void {
    this.streamingTextId = null;
    // A slash command goes to the CLI as typed, with nothing in front of it, as
    // in the terminal. Rules owed from the session's start wait for the next
    // plain prompt, and contract news stays unread until then too.
    const slash = this.agentProvider === "claude" && SLASH_COMMAND.test(prompt);
    const fresh = !slash && (resume === null || this.sessionRulesOwed);
    if (!slash) this.sessionRulesOwed = false;
    else if (resume === null) this.sessionRulesOwed = true;
    saveJSON(KEY.rulesOwed(this.sessionId), this.sessionRulesOwed);
    const rules = settingsStore.getSnapshot().globalRules.trim();
    // Global rules are injected once, at the START of a session (resume === null):
    // on continuation turns they're already in the agent's context.
    const rulesBlock = fresh && rules ? `<<GLOBAL RULES (always follow these)>>\n${rules}\n<</GLOBAL RULES>>` : "";
    // The step protocol drives the trace progress bar, so reliability matters more
    // than token thrift: re-inject it on EVERY turn that can drive it. The native
    // claude path uses TaskCreate/TaskUpdate; ACP agents use their own plan/todo
    // tool (forwarded as ACP `plan` updates). Gemini's native CLI has neither, so
    // it gets nothing. Otherwise a continuation/orchestrated turn would skip it and
    // the agent falls back to ad-hoc "STEP 1… STEP 2…" prose we can't parse.
    // Settings (or this project's own setting) can turn it off.
    const steps = this.progressSteps();
    const stepRule =
      slash || steps === "off"
        ? ""
        : this.agentProvider === "claude"
          ? stepProtocol(steps)
          : isAcp(this.agentProvider)
            ? acpStepProtocol(steps)
            : "";
    // The dev-server rule only reaches agents that actually get the tools (native
    // claude and ACP), and only once per session like the global rules.
    const devRule = fresh && (this.agentProvider === "claude" || isAcp(this.agentProvider)) ? DEV_SERVER_RULE : "";
    // Once per session, like the global rules, for every agent that runs tools.
    const workRules = fresh && this.agentProvider !== "gemini" ? WORK_RULES : "";
    // Who else is working on this, and what they changed since our last turn. The
    // roster goes in once per session; the changes go in on EVERY turn, because a
    // change that lands mid-task is exactly the one that breaks an assumption.
    const peerBlock = fresh && this.peers.length ? this.peerRoster() : "";
    const newsBlock = slash ? "" : this.contractNews();
    const preamble = [rulesBlock, stepRule, devRule, workRules, peerBlock, newsBlock].filter(Boolean).join("\n\n");
    const full = preamble ? `${preamble}\n\n${prompt}` : prompt;

    // ACP path: one long-lived session drives the chosen ACP agent over the
    // protocol. The selected model is baked into the launch command (env prefix
    // for Claude, `-m` for Gemini). Approval & terminal wiring land in acp.rs
    // iteration 2; resume is implicit (the session stays alive across prompts).
    if (isAcp(this.agentProvider)) {
      // When the global sandbox setting is on, the backend runs the whole adapter
      // inside Docker using these params (image + Linux command); otherwise it
      // ignores them and launches `command` on the host.
      const sandbox = acpSandboxCommandFor(this.agentProvider, this.agentModel);
      // For local (acp-ollama) runs, generate the OpenCode config (base URL +
      // temperature + context window) first and inject it via OPENCODE_CONFIG.
      // The Docker launch line has no room for CODEX_CONFIG: a sandboxed Codex
      // keeps its own limit.
      const sandboxed = sandbox !== null && settingsStore.getSnapshot().system.sandboxAgentCommands;
      const codex = this.agentProvider === "acp-codex" && !sandboxed ? this.codexContext() : Promise.resolve(null);
      const gen = this.sendGen;
      void Promise.all([prepareOpencodeConfig(this.agentProvider, settingsStore.getSnapshot().ollama), codex]).then(([cfg, codexConfig]) => {
        if (!this.sendStillWanted(gen)) return;
        this.acpSessionLeaving = false;
        invoke<boolean>("acp_send", {
          id: this.sessionId,
          prompt: full,
          cwd: this.cwd,
          command: acpCommandFor(this.agentProvider, this.agentModel, {
            opencodeConfig: cfg,
            configDir: this.agentConfigDir,
          }),
          sessionConfig: acpSessionConfigFor(this.agentProvider, this.agentModel, this.agentEffort),
          sandboxImage: sandbox?.image ?? null,
          sandboxCommand: sandbox?.command ?? null,
          // 🛡 Approve = prompt per tool; ⚡ Auto = approve without prompting.
          autoApprove: !this.agentApproval,
          codexConfig: codexConfig ? JSON.stringify(codexConfig) : null,
        })
          .then((started) => {
            // A running session keeps the config it started with.
            if (started) this.contextFlags = { codex: codexConfig };
          })
          .catch((err) => {
            this.onAgentDone(String(err), 1);
          });
      });
      return;
    }

    // Claude: re-read the account's CLI settings first. The Default model's
    // window comes from them, and an earlier read may not have landed yet.
    // The project's extra folders are looked up alongside (a worktree finds its
    // repo's main checkout once).
    const claude = this.agentProvider === "claude";
    const contextRead = claude ? this.refreshContextCli() : Promise.resolve();
    const addDirs = claude ? addDirsFor(this.cwd).catch((): string[] => []) : Promise.resolve([]);
    const gen = this.sendGen;
    void Promise.all([contextRead, addDirs]).then(([, dirs]) => {
      if (this.sendStillWanted(gen)) this.sendNative(full, resume, live, dirs);
    });
  }

  /** Whether a send that waited on a read should still go. When Stop or a
   *  change came in meanwhile no CLI ever started, so nothing will report the
   *  turn's end: end it here, as a stopped turn would. A closed tab just drops it. */
  private sendStillWanted(gen: number): boolean {
    if (this.disposed) return false;
    if (gen === this.sendGen) return true;
    this.onAgentDone();
    return false;
  }

  /** The native (claude, gemini) half of {@link sendToAgent}. */
  private sendNative(full: string, resume: string | null, live?: SentWith, addDirs: string[] = []): void {
    // `live` pins the model and effort the session last ran on (a recap);
    // otherwise this turn's tier, else the tab's own picker.
    const model = live ? live.model : this.turnModel ?? this.agentModel;
    const effort = supportsEffort(this.agentProvider) ? (live ? live.effort : this.turnEffort ?? this.agentEffort) : null;
    // A recap reuses the Context strategy keys too: worked out again from the
    // current settings, a preset changed meanwhile would restart the CLI.
    const context = live ? null : this.contextEffective(this.contextCli, model);
    const contextSettings = live ? live.contextSettings : context && claudeContextSettings(context);
    if (this.agentProvider === "claude") this.contextFlags = { claude: contextSettings };
    this.sentWith = { model, effort, contextSettings };
    invoke("agent_send", {
      id: this.sessionId,
      prompt: full,
      cwd: this.cwd,
      resume,
      model,
      provider: this.agentProvider,
      approval: this.agentApproval,
      configDir: this.agentConfigDir,
      effort,
      // Read at dispatch time, not cached: toggling a skill in Settings should
      // apply to the next turn without restarting anything.
      skillsOff: settingsStore.getSnapshot().skillsOff,
      guardProtectedFolders: settingsStore.getSnapshot().workspace.guardProtectedFolders,
      contextSettings: contextSettings ? JSON.stringify(contextSettings) : null,
      // Changing it restarts the live session on the next turn: it's part of
      // the CLI's arguments.
      strictMcp: !!projectConfigStore.get(this.cwd).strictMcp,
      // Same: a change to the list restarts the session on the next turn.
      addDirs,
      uuid: crypto.randomUUID(),
      // The tab's own MCP servers, changed live without a restart; null loads
      // the whole config, as before.
      mcpOnly: this.agentProvider === "claude" ? this.mcpServers() : null,
    }).catch((err) => {
      // A spawn failure (CLI not on PATH, bad cwd) is a failed turn: report it
      // with a non-zero code so the error block actually renders.
      this.onAgentDone(String(err), 1);
    });
  }

  /** End the running turn. Codex ends only the turn (`session/cancel`) and keeps
   *  its conversation for the next message; other ACP agents end the session. */
  cancelAgent(): void {
    this.turnCancelled = true;
    this.sendGen++;
    // Still waiting for room: no process to stop, the turn just ends.
    if (agentQueue.isQueued(this.sessionId)) {
      agentQueue.cancel(this.sessionId);
      this.agentQueued = false;
      if (!this.disposed) this.onAgentDone();
      return;
    }
    const cmd =
      this.agentProvider === "acp-codex" ? "acp_interrupt" : isAcp(this.agentProvider) ? "acp_cancel" : "agent_cancel";
    invoke(cmd, { id: this.sessionId }).catch(() => {});
  }

  /** A message typed while the agent works. Native claude keeps one session
   *  open, so the message goes straight in and the agent reads it at its next
   *  step (or at once with `now`), as in the terminal. An ACP agent that can
   *  steer (Codex, `_session/steering`) takes it into the running turn at its
   *  next step, with or without `now`. Other agents can't take input mid-turn:
   *  the running turn is cancelled and this one runs after it. */
  private steer(text: string, now: boolean, via?: "phone"): void {
    if (now) countSendNow();
    const uuid = crypto.randomUUID();
    const block: AgentTextBlock = { id: crypto.randomUUID(), kind: "agentText", role: "user", text, startedAt: Date.now(), via, queued: uuid };
    this.blocks.push(block);
    this.clearIfSent(text);
    this.emit();
    const news = SLASH_COMMAND.test(text) ? "" : this.contractNews();
    const prompt = news ? `${news}\n\n${text}` : text;
    const takeOver = () => {
      this.blocks = this.blocks.filter((b) => b !== block);
      this.pendingUserPrompt = text;
      this.emit();
    };
    const stops = this.stops;
    const runNext = () => {
      // Stop (or closing the tab) came first: the message goes with the turn.
      if (stops !== this.stops) {
        this.blocks = this.blocks.filter((b) => b !== block);
        this.emit();
        return;
      }
      // A recap that started meanwhile queues it through runAgent.
      if (this.agentBusy && !this.recapRun) return takeOver();
      this.blocks = this.blocks.filter((b) => b !== block);
      this.runAgent(text, { via });
    };
    // Rust refuses it for an ACP agent that can't steer, and that one gets the take-over.
    const send =
      this.agentProvider === "claude"
        ? invoke<boolean>("agent_steer", { id: this.sessionId, prompt, uuid, now })
        : isAcp(this.agentProvider)
          ? this.steerChain.enqueue(
              () => stops === this.stops,
              () => invoke<boolean>("acp_steer", { id: this.sessionId, prompt }),
            )
          : null;
    if (!send) {
      takeOver();
      this.cancelAgent();
      return;
    }
    send.then(
      (inTurn) => {
        // Stopped while it waited behind an earlier steer: never sent.
        if (inTurn === null) return runNext();
        taskJournal.addPrompt(this.cwd, text, via ?? "user");
        // The CLI reports delivery later; the ACP adapter only answers once
        // the turn has the message.
        if (inTurn) {
          if (isAcp(this.agentProvider)) this.onDelivered(uuid);
          return;
        }
        // The turn ended just before the message got there: run it next.
        runNext();
      },
      () => {
        // The adapter can answer after the turn has ended, and then there is
        // nothing left to cancel.
        const busy = this.agentBusy && stops === this.stops;
        runNext();
        if (busy) this.cancelAgent();
      },
    );
  }

  /** The input box is about to send something: the feed scrolls down to it
   *  when its block lands, even if you had scrolled up (see Feed). */
  markReveal(): void {
    this.revealNext = true;
  }

  /** Whether the block that just landed was sent from the input box. */
  takeReveal(): boolean {
    const r = this.revealNext;
    this.revealNext = false;
    return r;
  }

  /** A message typed mid-turn is waiting for the agent's next step. */
  hasQueued(): boolean {
    return this.blocks.some((b) => b.kind === "agentText" && !!b.queued);
  }

  /** Send now on a queued message: end the agent's current step so it reads the
   *  queue at once. */
  sendNow(): void {
    countSendNow();
    invoke("agent_send_now", { id: this.sessionId }).catch(() => {});
  }

  /** The agent picked up a queued message. */
  private onDelivered(uuid: string): void {
    const b = this.blocks.find((x) => x.kind === "agentText" && x.queued === uuid);
    if (b && b.kind === "agentText") {
      b.queued = undefined;
      this.emit();
    }
  }

  /** The CLI began a turn by itself (a background task it started finished and
   *  it is reporting on it): show the agent as working again. */
  private onAgentTurnStarted(): void {
    if (this.agentBusy) return;
    this.clearIdleCompact();
    this.agentBusy = true;
    this.notifiedThisTurn.clear();
    this.waiting = null;
    this.blocked = null;
    this.supersedeGate();
    this.agentStartedAt = Date.now();
    this.agentLastEventAt = null;
    this.agentThought = "";
    this.turnTools = 0;
    this.emit();
  }

  /** User pressed Stop in the agent bar: abort the in-flight turn AND unlock the
   *  orchestrator's live-watch hold on this agent, so stopping means stopped — no
   *  auto-continuation kicks it off again. Also drops any queued take-over prompt. */
  stop(): void {
    if (!this.agentBusy) return;
    this.pendingUserPrompt = null;
    this.afterRecap = [];
    this.stops++;
    this.userStopped = true;
    this.onUserStopped();
    this.cancelAgent();
  }

  /** The agent has produced nothing for a long time. A print-mode turn cannot be
   *  spoken to while it runs, so: end it, and the moment it is gone send a
   *  status request into the SAME conversation (resume), so the agent reports
   *  where it got to and carries on. The orchestrator's live-watch hold stays,
   *  unlike `stop`. */
  nudge(): void {
    if (!this.agentBusy) return;
    this.pendingUserPrompt =
      "Your previous turn was interrupted because no output arrived for a long time. " +
      "In two lines, say exactly where you got to and what you were waiting on. " +
      "Then continue the same work from there. Keep replies short and prefer commands that return quickly.";
    this.cancelAgent();
  }

  /** Parse one stream-json line (provider-specific) into normalized events and
   *  append/update blocks. Streaming text deltas (gemini) accumulate into one
   *  assistant block; complete messages (claude) each get their own. */
  private onAgentEvent(data: string): void {
    agentQueue.started(this.sessionId);
    // Any line at all is a heartbeat, even one we don't render: the agent is
    // alive. Recorded before parsing so a quiet-but-streaming turn never reads
    // as stuck.
    this.agentLastEventAt = Date.now();
    const events = parseAgentLine(this.agentProvider, data);
    if (!events.length) return;
    const now = Date.now();

    for (const e of events) {
      if (e.session) {
        this.agentSessionId = e.session;
      } else if (e.thought !== undefined) {
        // Reasoning never becomes a feed block: it is not something the agent
        // said, and a wrong turn in its working-out should not sit in the
        // transcript looking like a claim. It accumulates for the live view and
        // dies with the turn.
        this.agentThought += e.thought;
      } else if (e.messageStart) {
        // Text streamed after this is a new message: after a step cut short
        // (Ctrl+Enter), it would otherwise run on from the interrupted one.
        this.streamingTextId = null;
      } else if (e.text !== undefined) {
        const open = this.blocks.find((b) => b.id === this.streamingTextId);
        if (e.delta && open && open.kind === "agentText") {
          open.text += e.text;
        } else {
          const id = crypto.randomUUID();
          this.streamingTextId = e.delta ? id : null;
          this.blocks.push({ id, kind: "agentText", role: "assistant", text: e.text, startedAt: now, provider: this.agentProvider });
        }
      } else if (e.tool) {
        this.streamingTextId = null;
        // The CLI's native task-tracker tools (this build's replacement for
        // TodoWrite) drive the trace progress bar. We consume them for progress
        // and DON'T render them as feed blocks — the trace represents them.
        if (TASK_TOOLS.has(e.tool.name)) {
          this.applyTaskOp(e.tool.name, e.tool.input);
        } else if (e.tool.name === PROGRESS_TOOL) {
          // Handled over the services bridge (answerServices), which has the
          // parsed arguments; nothing to render here.
        } else {
          const id = crypto.randomUUID();
          // Looking up a deferred tool is not work done.
          if (e.tool.name !== "ToolSearch") this.turnTools++;
          this.agentTools.set(e.tool.id, id);
          this.blocks.push({
            id, kind: "agentTool", toolName: e.tool.name, toolInput: e.tool.input, status: "running", startedAt: now,
            ...(e.tool.files ? { files: e.tool.files } : {}),
          });
        }
      } else if (e.result) {
        const block = this.blocks.find((b) => b.id === this.agentTools.get(e.result!.id));
        if (block && block.kind === "agentTool") {
          block.result = e.result.content;
          block.isError = e.result.isError;
          if (e.result.images) {
            block.images = e.result.images;
            for (const p of ownedImagePaths([block])) this.ownedImages.add(p);
          }
          block.status = e.result.isError ? "error" : "success";
          if (e.result.files) block.files = [...new Set([...(block.files ?? []), ...e.result.files])];
          if (block.files && !e.result.isError) this.recordEdits(block.files, now);
        } else if (e.result.images) {
          // No block shows it (a task-tracker tool, a block already gone).
          void this.dropImages([...ownedImagePaths([{ kind: "agentTool", images: e.result.images }])]);
        }
      } else if (e.steps) {
        // ACP plan update: the agent re-sends its whole plan, so replace the
        // trace-bar progress wholesale (the native path's count-based machinery
        // doesn't apply — ACP gives explicit per-step status).
        this.agentProgress = e.steps.length ? e.steps : null;
      } else if (e.local) {
        // A compaction replays the messages it kept: skip the copy.
        const uuid = e.local.uuid;
        if (uuid && this.blocks.some((b) => b.kind === "agentCommand" && b.uuid === uuid)) continue;
        this.streamingTextId = null;
        const { command, args, text, context } = e.local;
        const recap = command === "recap" && this.recapRun ? this.recapRun.kind : undefined;
        if (recap && this.recapRun) this.recapRun.text = text;
        this.blocks.push({ id: crypto.randomUUID(), kind: "agentCommand", command, args, text, uuid, context, recap, startedAt: now });
        // /context counts exactly what the gauge estimates.
        if (context) this.agentContext = { used: context.used, window: context.window };
      } else if (e.compact) {
        this.streamingTextId = null;
        const trigger = this.idleCompacting ? "idle" : e.compact.trigger;
        this.blocks.push({ id: crypto.randomUUID(), kind: "agentCompact", ...e.compact, trigger, startedAt: now });
        // The window now holds only the summary, until the next request reports.
        const prev = this.agentContext;
        this.agentContext = { used: e.compact.after, window: prev?.window ?? 0 };
      } else if (e.usage) {
        // Accumulate the turn's usage into the session running total.
        const t = this.agentTokens ?? { input: 0, output: 0, costUsd: 0 };
        this.agentTokens = {
          input: t.input + e.usage.input,
          output: t.output + e.usage.output,
          costUsd: t.costUsd + (e.usage.costUsd ?? 0),
        };
      } else if (e.context) {
        if (e.context.used !== undefined) this.lastRequestAt = now;
        if (e.cacheTtl) this.agentCacheTtl = e.cacheTtl;
        // Merge, don't replace: occupancy arrives on every message_start and the
        // window size only on the final result, so each event carries one half.
        // Replacing wholesale would blank the other half every time.
        const prev = this.agentContext;
        this.agentContext = {
          used: e.context.used ?? prev?.used ?? 0,
          window: e.context.window ?? prev?.window ?? 0,
        };
      } else if (e.apiKey !== undefined) {
        this.agentApiKey = e.apiKey;
      } else if (e.rateReset !== undefined) {
        this.agentRateReset = e.rateReset;
        this.agentRateWindow = e.rateWindow ?? null;
        if (e.rateRejected) this.rateRejectedReset = e.rateReset;
      } else if (e.rateStatus !== undefined) {
        this.agentRateStatus = e.rateStatus;
      } else if (e.mcp) {
        // All connected: nothing to show, and no need to ask for details.
        if (e.mcp.every((s) => s.status === "connected" || s.status === "disabled")) {
          this.setMcp([]);
        } else {
          void this.refreshMcp();
        }
      }
    }
    this.emit();
  }

  private setMcp(problems: McpProblem[]): void {
    if (this.mcpTimer) clearTimeout(this.mcpTimer);
    this.mcpTimer = null;
    this.agentMcp = problems;
    this.emit();
  }

  /** After a Claude turn, read the status row's numbers from the live session:
   *  the context as `/context` counts it, and the plan limits as `/usage` shows
   *  them. A failure (no live session, an API-key login) keeps the last reading. */
  private async refreshStatusRow(): Promise<void> {
    if (this.agentProvider !== "claude" || !settingsStore.getSnapshot().appearance.statusRow) return;
    const gen = this.statusGen;
    const stale = () => this.disposed || gen !== this.statusGen;
    try {
      const c = await invoke<{ used: number; window: number; model: string | null }>("agent_context_usage", { id: this.sessionId });
      if (stale()) return;
      this.agentContext = { used: c.used, window: c.window };
      if (c.model) this.agentLiveModel = c.model;
      this.emit();
    } catch {
      /* no live session: the stream's own reading stands */
    }
    // The limits are the account's, and a busy tab ends a turn every few
    // seconds; the usage endpoint answers 429 when asked that often.
    if (stale() || Date.now() - this.limitsAskedAt < LIMITS_MIN_GAP_MS) return;
    this.limitsAskedAt = Date.now();
    try {
      const u = await invoke<Usage>("agent_plan_usage", { id: this.sessionId });
      if (stale()) return;
      this.agentLimits = u;
      this.emit();
    } catch {
      /* no live session, or no plan limits on this login */
    }
  }

  /** Ask the live session which MCP servers failed or need a login. A server
   *  still starting is asked about again a few times, so a failure that lands
   *  after the turn began still shows. */
  async refreshMcp(tries = 10): Promise<void> {
    let servers: McpServerState[];
    try {
      servers = await invoke<McpServerState[]>("agent_mcp_status", { id: this.sessionId });
    } catch {
      // No live session (closed, or reaped while idle): its servers are gone too.
      if (!this.disposed) this.setMcp([]);
      return;
    }
    if (this.disposed) return;
    this.setMcp(
      servers.flatMap((s): McpProblem[] =>
        s.status === "failed" || s.status === "needs-auth" ? [{ name: s.name, status: s.status, error: s.error }] : [],
      ),
    );
    if (tries > 1 && servers.some((s) => s.status === "pending")) {
      this.mcpTimer = setTimeout(() => void this.refreshMcp(tries - 1), 3000);
    }
  }

  /** Restart one MCP server (Retry, or Reconnect after a login). Resolves to the
   *  error to show, or null when it worked. */
  async reconnectMcp(name: string): Promise<string | null> {
    let error: string | null = null;
    try {
      await invoke("agent_mcp_reconnect", { id: this.sessionId, server: name });
    } catch (e) {
      error = String(e);
    }
    await this.refreshMcp();
    return error;
  }

  /** Start an MCP server's login: the backend opens its page in the browser.
   *  Resolves to true when the user has a page to log in on, false when no
   *  login was needed (then it reconnects straight away). */
  async loginMcp(name: string): Promise<boolean> {
    const url = await invoke<string | null>("agent_mcp_authenticate", { id: this.sessionId, server: name });
    if (url) return true;
    const error = await this.reconnectMcp(name);
    if (error) throw new Error(error);
    return false;
  }

  /** Fold a TaskCreate/TaskUpdate call into the session task counters and re-derive
   *  the progress steps (see the field comments for why this is count-based). */
  private applyTaskOp(name: string, inputJson: string): void {
    let input: { subject?: string; description?: string; taskId?: string; status?: string };
    try {
      input = JSON.parse(inputJson);
    } catch {
      return;
    }
    if (name === "TaskCreate") {
      const text = (input.subject || input.description || "").trim();
      if (!text) return;
      this.agentTaskTexts.push(text);
    } else if (name === "TaskUpdate") {
      const id = String(input.taskId ?? "");
      if (!id) return;
      if (input.status === "deleted") {
        this.agentTaskStatus.delete(id);
      } else if (input.status === "pending" || input.status === "in_progress" || input.status === "completed") {
        this.agentTaskStatus.set(id, input.status);
      }
    } else {
      return; // TaskList / TaskGet are reads — no state change
    }
    this.rederiveProgress();
  }

  /** The progress bar's steps. It's a live bar: once the turn has ended, steps
   *  the agent left unfinished would read as work still going, so the bar only
   *  stays when every step is done. */
  private shownProgress(): AgentStep[] | null {
    if (this.progressSteps() === "off" || !this.agentProgress) return null;
    // A recap or an idle /compact runs after the turn: the turn is still over.
    const over = !this.agentBusy || !!this.recapRun || this.idleCompacting;
    if (over && this.agentProgress.some((s) => s.status !== "completed")) return null;
    return this.agentProgress;
  }

  /** Build the ordered `agentProgress` steps from the task counters: the first
   *  `completed` nodes are done, the next is in-progress (if any task is active),
   *  the rest pending. Texts come from creation order. */
  private rederiveProgress(): void {
    const total = this.agentTaskTexts.length;
    if (!total) {
      this.agentProgress = null;
      return;
    }
    const statuses = [...this.agentTaskStatus.values()];
    const completed = Math.min(statuses.filter((s) => s === "completed").length, total);
    const hasActive = statuses.some((s) => s === "in_progress");
    this.agentProgress = this.agentTaskTexts.map((text, i) => ({
      text,
      status: i < completed ? "completed" : i === completed && hasActive ? "in_progress" : "pending",
    }));
  }

  private onAgentDone(error?: string, code = 0): void {
    // Its slot goes to the next turn waiting, however this one ended.
    agentQueue.finished(this.sessionId);
    // Read once, first: a recap and the resume retry return early, and a Stop
    // pressed on them must not carry into a later turn.
    const stopped = this.userStopped;
    this.userStopped = false;
    const cancelled = this.turnCancelled;
    this.turnCancelled = false;
    if (this.recapRun) {
      this.endRecap(code === 0 ? this.recapRun.text : null);
      return;
    }
    // A stale `--resume` (the stored session vanished — e.g. the profile/account
    // was switched, or tokens ran out under the old account) fails with "No
    // conversation found". Recover transparently: drop the dead session id and
    // replay the same prompt as a FRESH session, once.
    if (
      code !== 0 &&
      error &&
      /no conversation found/i.test(error) &&
      this.agentSessionId &&
      this.lastAgentPrompt &&
      !this.resumeRetried
    ) {
      this.resumeRetried = true;
      this.agentSessionId = null;
      saveJSON(KEY.agent(this.sessionId), null);
      this.dropRulesOwed();
      this.agentTools.clear();
      this.streamingTextId = null;
      this.sendToAgent(this.lastAgentPrompt, null);
      return;
    }

    // Capture before the reset below: was the turn we just finished an orchestrated
    // dispatch? (Only those get an automated review pass.)
    const wasOrchestrated = this.agentOrchestrated;
    const turnStart = this.agentStartedAt;
    // The idle /compact is OctoShell's, not a task: no footer, no ping, and no
    // second try (one attempt per idle stretch).
    const idle = this.idleCompacting;
    this.idleCompacting = false;
    if (!idle) this.idleModel = this.turnModel ?? this.agentModel;
    // "Worked 4m 12s, finished 14:32" under the turn's last reply.
    if (this.agentStartedAt && !idle) {
      const last = [...this.blocks].reverse().find((b) => b.kind === "agentText");
      if (last && last.kind === "agentText" && last.role === "assistant") {
        last.finishedAt = Date.now();
        last.turnMs = last.finishedAt - this.agentStartedAt;
        last.backgroundLeft = this.backgroundAtEnd || undefined;
      }
    }
    // Anything still marked queued was never read (the turn was stopped).
    for (const b of this.blocks) if (b.kind === "agentText" && b.queued) b.queued = undefined;
    this.lastTurnModel = this.turnModel;
    this.lastTurnEffort = this.turnEffort;
    this.agentBusy = false;
    this.agentStartedAt = null;
    this.agentOrchestrated = false;
    this.turnModel = null;
    this.turnEffort = null;
    this.streamingTextId = null;
    // Any tool still "running" — or approval still pending — means the turn ended
    // (or was cancelled) before resolving; settle them so the UI isn't stuck.
    for (const b of this.blocks) {
      if (b.kind === "agentTool" && b.status === "running") b.status = "error";
      if (b.kind === "agentApproval" && b.status === "pending") b.status = "denied";
    }
    // An MCP server request the turn ended on is answered no, so the agent's
    // call (and the bridge thread behind it) doesn't wait forever.
    this.mcpAsks.forEach((answer) => answer(false));
    this.mcpAsks.clear();
    this.agentTools.clear();
    void this.refreshStatusRow();
    if (!idle) this.armIdleCompact();
    // Only surface stderr as an error block on a real failure — many CLIs (e.g.
    // gemini) print harmless warnings to stderr while exiting 0.
    const failed = code !== 0;
    // A turn you stopped isn't a failed one, though the CLI ends it as an error.
    if (!idle) this.lastTurnFailed = failed && !stopped;
    let record: TurnRecord | undefined;
    // The Done gate (Settings, Review): a turn that says it's done counts once
    // the project's Tests command passes. A queued message starts the next turn
    // at once, before a gate could run, so that done is logged as unverified.
    let gated = false;
    // The idle /compact isn't a turn of anyone's: it stays out of the away card.
    if (turnStart && !idle) {
      const final = this.lastAssistantText() ?? "";
      record = {
        startedAt: turnStart,
        finishedAt: Date.now(),
        failed,
        error: failed ? error?.trim().split("\n")[0] || undefined : undefined,
        status: statusLine(final),
        sentence: firstSentence(final),
        tools: this.turnTools,
      };
      const wantsGate =
        !failed && /^DONE\b/i.test(record.status ?? "") && !!this.cwd && settingsStore.getSnapshot().reviewAgent.doneGate;
      gated = wantsGate && !this.pendingUserPrompt;
      if (gated) this.gatedTurn = record;
      else {
        this.logTurn(record);
        if (wantsGate) void this.markUngated(record, this.cwd);
      }
    }
    if (failed && error) {
      this.blocks.push({
        id: crypto.randomUUID(),
        kind: "agentText",
        role: "assistant",
        text: `⚠️ ${error}`,
        startedAt: Date.now(),
        provider: this.agentProvider,
      });
    }
    this.emit();
    // The turn's last reply is written now, not 400 ms later: Dock Quit, logout
    // and AppleScript's quit end the app through terminate:, which never asks the
    // window to flush. One write per turn.
    void this.flushSave();

    // A user message typed during the turn we just ended — run it now (the agent
    // is idle, so this starts cleanly with no concurrent turn).
    if (this.pendingUserPrompt) {
      const p = this.pendingUserPrompt;
      this.pendingUserPrompt = null;
      const d = settingsStore.getSnapshot().dispatchTiers;
      this.orchestratedBeforeQueue ||= wasOrchestrated && d.enabled && d.moveOnLimit;
      this.runAgent(p);
      return;
    }
    if (idle) return;
    const task = wasOrchestrated || this.orchestratedBeforeQueue;
    this.orchestratedBeforeQueue = false;

    // A usage limit or a lost login: pause, never fail into a retry. The CLI
    // reports both as a synthetic "⚠️ …" message, sometimes with exit 0.
    // Only when the turn actually ended on it: an agent's own report can mention
    // a rate limit it found in the code.
    const warnings = this.turnWarnings();
    const endedOnWarning = warnings.length > 0 && this.lastAssistantText()?.startsWith("⚠️");
    const haltText = [error ?? "", ...warnings].join("\n");
    const halt = !cancelled && (failed || endedOnWarning) ? haltKind(haltText) : null;
    if (halt) {
      this.lastTurnFailed = true;
      if (record) {
        record.failed = true;
        record.error ??= haltText.trim().split("\n")[0] || undefined;
      }
      this.settleGatedTurn(record);
      this.startHalt(halt, haltText, task);
      return;
    }

    // Smart dispatch keeps an orchestrated task moving, and not every limit says
    // so in words we know. A stop that could be one is checked against the
    // account's own reading, once per such turn. No gated turn gets here: those
    // said DONE and didn't fail.
    const account = accountKindFor(this.agentProvider);
    const moving = settingsStore.getSnapshot().dispatchTiers;
    if (task && !cancelled && !gated && account && moving.enabled && moving.moveOnLimit) {
      const text = this.turnText();
      const evidence = limitEvidence({ failed, rejected: this.rateRejectedReset !== null, text, limitWords: haltKind(text) === "limit" });
      if (evidence === "certain") {
        this.markLimitStop(record, text || "The usage limit was reached.");
        this.startHalt("limit", text, true);
        return;
      }
      if (evidence === "check") {
        void this.checkForLimit(account, record, failed, error, wasOrchestrated, turnStart);
        return;
      }
    }
    this.limitTried.clear();

    // Until the gate answers there's no review pass and no banner.
    if (gated && record) {
      void this.runDoneGate(record, wasOrchestrated, turnStart);
      return;
    }
    this.afterTurn(failed, error, record, wasOrchestrated, turnStart);
  }

  /** Read the account's usage for a turn that may have stopped on a limit with
   *  no message saying so: paused if a window is full, otherwise an ordinary end
   *  of turn. A new turn started meanwhile has the tab, and this one is over. */
  private async checkForLimit(
    account: "claude" | "codex",
    record: TurnRecord | undefined,
    failed: boolean,
    error: string | undefined,
    wasOrchestrated: boolean,
    turnStart: number | null,
  ): Promise<void> {
    const id = ++this.limitCheckId;
    this.limitCheck = true;
    this.emit();
    const until = await limitResetFor(account, this.agentConfigDir);
    if (this.disposed || id !== this.limitCheckId) return;
    this.limitCheck = false;
    if (until && until * 1000 > Date.now()) {
      this.markLimitStop(record, "This account's usage limit is used up.");
      this.startHalt("limit", `limit|${until}`, true);
      return;
    }
    this.limitTried.clear();
    this.emit();
    this.afterTurn(failed, error, record, wasOrchestrated, turnStart);
  }

  private markLimitStop(record: TurnRecord | undefined, why: string): void {
    this.lastTurnFailed = true;
    if (!record) return;
    record.failed = true;
    record.error ??= why.trim().split("\n")[0] || undefined;
  }

  private logTurn(record: TurnRecord): void {
    this.turnLog.push(record);
    if (this.turnLog.length > TURN_LOG_CAP) this.turnLog.shift();
  }

  /** Log the turn held back for its Done gate, as a failure when `failure`
   *  says why. Only that turn: a later one has its own record. */
  private settleGatedTurn(record: TurnRecord | null | undefined, failure?: string): void {
    if (!record || this.gatedTurn !== record) return;
    this.gatedTurn = null;
    if (failure) {
      record.failed = true;
      record.error = failure;
    }
    this.logTurn(record);
  }

  /** The next turn started: the Done gate of the last one no longer counts.
   *  Its Tests command is stopped, so it doesn't run on next to the new turn. */
  private supersedeGate(): void {
    this.doneGate = null;
    if (this.gateCapture) cancelCapture(this.gateCapture);
    this.gateCapture = null;
    this.settleGatedTurn(this.gatedTurn, "The next turn started before the Done gate finished.");
  }

  /** A `STATUS: DONE` the gate never ran on, since a queued message started
   *  the next turn first. With a Tests command to run, it isn't a success. */
  private async markUngated(record: TurnRecord, cwd: string): Promise<void> {
    if (!(await testCommandFor(cwd))) return;
    record.failed = true;
    record.error = "Unverified: the next turn started before the Done gate could run.";
    this.emit();
  }

  /** What a finished turn sets off: the review pass, the banner, the recap. */
  private afterTurn(
    failed: boolean,
    error: string | undefined,
    record: TurnRecord | undefined,
    wasOrchestrated: boolean,
    turnStart: number | null,
  ): void {
    // A dispatched task just finished cleanly: review it (when enabled) if it
    // made a new commit or opened a PR. A turn that only answered, or ran an
    // errand, has nothing to review. The review agent vets the diff before QA.
    if (!failed && wasOrchestrated && this.cwd && settingsStore.getSnapshot().reviewAgent.enabled) {
      void this.startReviewPass(true, turnStart ? openedPr(this.blocks, turnStart) : null);
    }

    // Ping the user if they've tabbed away — "fan out & walk away".
    // ...and their phone, if one is subscribed. The desktop notification only
    // reaches someone at the desk, which is the one place this event is already
    // visible. Says WHAT happened and WHERE, never the report: the payload is
    // encrypted, but it still lands on a lock screen, and the detail is one tap
    // away in the app.
    // The scope setting and the mute are about being interrupted, and a phone
    // is the most interrupting of the two, so `notifyEvent` holds it to both.
    const where = this.displayName || "OctoShell";
    const title = failed ? `🐙 ${where}: the agent stopped` : `🐙 ${where}: the agent finished`;
    if (failed) {
      this.notify("agentFailed", "🛑", "The agent stopped early", error ?? "", {
        push: { title, body: "It stopped early. Open OctoShell to see why." },
      });
    } else {
      // The watchdog: a turn that says it is waiting, with nothing left
      // running that would start the next one, sits idle until someone looks.
      // It goes in the orchestrator's "Waiting on you" strip and is told once,
      // in place of the finished banner.
      const on = record && this.backgroundAtEnd === 0 ? waitingOn(record.status) : undefined;
      // A blocked turn isn't done either, and the agent list says so.
      const why = record ? blockedBy(record.status) : undefined;
      this.blocked = record && why !== undefined ? { why, at: record.finishedAt } : null;
      if (this.blocked) this.emit();
      if (record && on !== undefined) {
        this.waiting = { on, at: record.finishedAt };
        this.emit();
        this.notify("agentWaiting", "⏳", "The agent is waiting and nothing is running to wake it", on, {
          push: { title: `🐙 ${where}: the agent is waiting`, body: "Nothing is running to wake it. Open OctoShell to see what it needs." },
        });
      } else {
        this.notify("agentDone", "🐙", "The agent finished its turn", "", {
          push: { title, body: "Open OctoShell to read the report." },
        });
      }
      // A long turn gets the CLI's recap under its footer, as in the terminal.
      if (record && record.finishedAt - record.startedAt >= recapTurnMs() && settingsStore.getSnapshot().notifications.recaps) {
        void this.recap("turn");
      }
    }
  }

  /** Run the project's Tests command for a turn that ended on `STATUS: DONE`.
   *  A pass lets the turn finish as usual. A failure goes in the feed as the
   *  tab's latest report, so the orchestrator reads it instead of the done, and
   *  is told like a failed turn. A project with no Tests command has no gate. */
  private async runDoneGate(record: TurnRecord, wasOrchestrated: boolean, turnStart: number | null): Promise<void> {
    const cwd = this.cwd;
    const at = record.finishedAt;
    // Set before anything is awaited, so the orchestrator's live watch never
    // sees this turn as settled while the gate is still to run.
    this.doneGate = { state: "running", command: "", code: null, output: "", at };
    this.emit();
    // A new turn or closing the tab clears it.
    const current = () => !this.disposed && this.doneGate?.at === at;
    const command = await testCommandFor(cwd);
    if (!current()) return;
    if (!command) {
      this.doneGate = null;
      this.settleGatedTurn(record);
      this.emit();
      this.afterTurn(false, undefined, record, wasOrchestrated, turnStart);
      return;
    }
    this.doneGate = { ...this.doneGate!, command };
    this.emit();
    const id = crypto.randomUUID();
    this.gateCapture = id;
    const r = await capture(cwd, command, DONE_GATE_MS, id).catch((e) => ({ stdout: "", stderr: String(e), code: null }));
    if (this.gateCapture === id) this.gateCapture = null;
    if (!current()) return;
    const output = `${r.stdout}${r.stderr}`.trim().split(/\r?\n/).slice(-GATE_OUTPUT_LINES).join("\n");
    if (r.code === 0) {
      this.doneGate = { state: "passed", command, code: 0, output, at };
      this.settleGatedTurn(record);
      this.emit();
      this.afterTurn(false, undefined, record, wasOrchestrated, turnStart);
      return;
    }
    this.doneGate = { state: "failed", command, code: r.code, output, at };
    const how = r.code === null ? `was stopped after ${DONE_GATE_MS / 60_000} minutes` : `exited ${r.code}`;
    this.settleGatedTurn(record, `Done gate failed: ${command} ${how}`);
    const fence = "`".repeat(Math.max(3, ...[...output.matchAll(/`+/g)].map((m) => m[0].length + 1)));
    this.blocks.push({
      id: crypto.randomUUID(),
      kind: "agentText",
      role: "assistant",
      text: `⛔ Done gate failed, so this STATUS: DONE doesn't count. \`${command}\` ${how}.${output ? `\n\n${fence}\n${output}\n${fence}` : ""}`,
      startedAt: Date.now(),
      provider: this.agentProvider,
    });
    this.emit();
    const where = this.displayName || "OctoShell";
    this.notify("agentFailed", "⛔", "The Done gate failed", `${command} ${how}`, {
      push: { title: `🐙 ${where}: the Done gate failed`, body: "The agent said it was done, but the tests didn't pass." },
    });
  }

  /** Ask the CLI for its one line `/recap` of this conversation, outside any
   *  turn of the user's: no "/recap" message in the feed, no footer and no
   *  notification. Claude only, between turns of a session that exists. A
   *  second call while one runs gets the same answer. Null when there is none. */
  recap(kind: "away" | "turn"): Promise<string | null> {
    if (this.recapRun) return this.recapRun.promise;
    if (this.disposed || this.agentBusy || this.agentProvider !== "claude" || !this.agentSessionId || this.agentHalt || this.terminalBlockId) {
      return Promise.resolve(null);
    }
    let resolve: (text: string | null) => void = () => {};
    const promise = new Promise<string | null>((r) => (resolve = r));
    // A CLI that never answers must not hold the tab: end the run, which
    // reports back through onAgentDone like any stopped turn.
    const timer = setTimeout(() => this.cancelAgent(), RECAP_TIMEOUT_MS);
    this.recapRun = { kind, promise, resolve, text: null, timer };
    this.agentBusy = true;
    this.agentStartedAt = Date.now();
    this.agentLastEventAt = null;
    this.emit();
    // On exactly what the last send ran on, nulls included: anything else
    // restarts the CLI, and with it any background task the agent left
    // running. A picker change made since then waits for the next real turn.
    this.sendToAgent("/recap", this.agentSessionId, this.sentWith ?? undefined);
    return promise;
  }

  /** A recap is fetching, which shows the tab busy without it working. */
  recapping(): boolean {
    return this.recapRun !== null;
  }

  /** Drop the watchdog's flag from the strip without starting a turn. */
  dismissWaiting(): void {
    if (!this.waiting) return;
    this.waiting = null;
    this.emit();
  }

  getTurnLog(): readonly TurnRecord[] {
    return this.turnLog;
  }

  private endRecap(text: string | null): void {
    const run = this.recapRun;
    if (!run) return;
    clearTimeout(run.timer);
    this.recapRun = null;
    this.agentBusy = false;
    this.agentStartedAt = null;
    this.streamingTextId = null;
    if (run.kind === "turn" && text) {
      const last = this.turnLog[this.turnLog.length - 1];
      if (last) last.recap = text;
    }
    this.emit();
    run.resolve(text);
    // A take-over set while it ran (a nudge) goes first: it was there before.
    const waiting = this.pendingUserPrompt ? [{ prompt: this.pendingUserPrompt }, ...this.afterRecap] : this.afterRecap;
    this.pendingUserPrompt = null;
    this.afterRecap = [];
    for (const w of waiting) this.runAgent(w.prompt, w.opts);
  }

  /** After a Claude turn, schedule the idle check for just before the session's
   *  1 h prompt cache expires. A 5 min cache isn't worth compacting for. */
  private armIdleCompact(): void {
    this.clearIdleCompact();
    if (this.agentProvider !== "claude" || !this.agentSessionId) return;
    if (this.agentCacheTtl !== "1h" || this.lastRequestAt === null) return;
    const fireAt = idleCompactAt(this.lastRequestAt, this.contextEffective()?.idleTimerMin?.value);
    this.idleFireAt = fireAt;
    this.idleTimer = setTimeout(() => void this.checkIdleCompact(fireAt), Math.max(0, fireAt - Date.now()));
  }

  /** Settings → Context strategy for this tab's account and model. Null for
   *  agents it doesn't reach: it applies to native Claude and Codex only. */
  private contextEffective(
    cli: CliContext | null = this.contextCli,
    model: string | null = this.contextKind() === "claude" ? (this.turnModel ?? this.agentModel) : this.agentModel,
  ): EffectiveContext | null {
    const kind = this.contextKind();
    if (!kind) return null;
    const window = windowFor(kind, model, cli?.model, kind === "claude" ? this.agentLiveModel : null);
    const s = settingsStore.getSnapshot();
    return resolveContext({
      kind,
      strategy: s.contextStrategy,
      override: s.contextOverrides[contextKey(kind, this.agentConfigDir, model)],
      cli,
      window,
    });
  }

  private contextKind(): AccountKind | null {
    return this.agentProvider === "claude" ? "claude" : this.agentProvider === "acp-codex" ? "codex" : null;
  }

  /** Re-read the account's CLI settings for the next turn's values. A read
   *  that finishes after the tab moved to another CLI or account is dropped. */
  private async refreshContextCli(): Promise<void> {
    const kind = this.contextKind();
    const dir = this.agentConfigDir;
    if (!kind) return;
    const cli = await readCliContext(kind, dir, this.cwd);
    if (kind === this.contextKind() && dir === this.agentConfigDir) this.contextCli = cli;
  }

  /** The `CODEX_CONFIG` keys a new Codex session starts with. */
  private async codexContext(): Promise<Record<string, unknown> | null> {
    await this.refreshContextCli();
    const e = this.contextEffective();
    return e && codexContextConfig(e);
  }

  /** The tab's Context strategy values and what the CLI was started with, for the test bridge. */
  contextInfo(): { effective: EffectiveContext | null; flags: ContextFlags | null } {
    return { effective: this.contextEffective(), flags: this.contextFlags };
  }

  /** The idle check's state, for the test bridge. */
  idleCompactInfo(): { fireAt: number | null; lastRequestAt: number | null; cacheTtl: string | null; rateStatus: string | null; lastModel: string | null } {
    return { fireAt: this.idleFireAt, lastRequestAt: this.lastRequestAt, cacheTtl: this.agentCacheTtl, rateStatus: this.agentRateStatus, lastModel: this.idleModel };
  }

  private clearIdleCompact(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    this.idleFireAt = null;
    this.idleGen++;
  }

  /** The timer fired: compact now if every rule allows it, else let it go.
   *  Either way it doesn't come back until the next turn ends. */
  private async checkIdleCompact(fireAt: number): Promise<void> {
    this.idleTimer = null;
    this.idleFireAt = null;
    const gen = this.idleGen;
    let settings: CompactSettings | null = null;
    try {
      settings = await invoke<CompactSettings>("claude_compact_settings", { configDir: this.agentConfigDir, cwd: this.cwd });
    } catch {
      // Unreadable settings could be the ones that switch this off.
    }
    if (this.disposed || gen !== this.idleGen) return;
    // Settings → Context strategy can override the CLI's own idle settings.
    if (settings) {
      this.contextCli = claudeCli(settings);
      const e = this.contextEffective();
      settings = {
        ...settings,
        idleCompaction: e?.idleCompaction?.value ?? settings.idleCompaction,
        minTokens: e?.idleMinTokens?.value ?? settings.minTokens,
      };
    }
    // Measured after the settings read, which can take a while itself.
    const now = Date.now();
    const lateMs = Math.max(0, now - fireAt);
    const contextTokens = this.agentContext?.used ?? 0;
    const outcome = settings
      ? (idleCompactRefusal({
          settings,
          lateMs,
          contextTokens,
          model: this.agentModel,
          lastModel: this.idleModel,
          rateStatus: this.agentRateStatus,
          busy: this.agentBusy || this.pendingUserPrompt !== null || this.agentHalt !== null,
          lastInputAt: this.lastInputAt,
          now,
        }) ?? "started")
      : "settings_unreadable";
    invoke("idle_compact_note", { id: this.sessionId, note: { outcome, contextTokens, lateMs, minTokens: settings?.minTokens ?? null } }).catch(() => {});
    if (outcome === "started") this.startIdleCompact();
  }

  /** Send a bare `/compact`: the same compaction Claude Code runs when idle.
   *  It shows as a working turn, so a message typed meanwhile queues. */
  private startIdleCompact(): void {
    this.idleCompacting = true;
    this.agentBusy = true;
    this.notifiedThisTurn.clear();
    this.agentThought = "";
    this.agentStartedAt = Date.now();
    this.agentLastEventAt = null;
    // A stale session isn't worth a fresh one: this is the only attempt.
    this.resumeRetried = true;
    this.emit();
    this.sendToAgent("/compact", this.agentSessionId);
  }

  /** The newest assistant text in the feed. */
  private lastAssistantText(): string | undefined {
    for (let i = this.blocks.length - 1; i >= 0; i--) {
      const b = this.blocks[i];
      if (b.kind === "agentText") return b.role === "assistant" ? b.text : undefined;
    }
    return undefined;
  }

  /** What the agent said in the turn that just ended, last message first. */
  private turnText(): string {
    const out: string[] = [];
    for (let i = this.blocks.length - 1; i >= 0; i--) {
      const b = this.blocks[i];
      if (b.kind !== "agentText") continue;
      if (b.role === "user") break;
      out.push(b.text);
    }
    return out.join("\n").trim();
  }

  /** The CLI's own "⚠️ …" messages from the turn that just ended. */
  private turnWarnings(): string[] {
    const out: string[] = [];
    for (let i = this.blocks.length - 1; i >= 0; i--) {
      const b = this.blocks[i];
      if (b.kind !== "agentText") continue;
      if (b.role === "user") break;
      if (b.text.startsWith("⚠️")) out.push(b.text);
    }
    return out;
  }

  /** Pause after a limit or login stop, say so in the feed, and for a limit
   *  schedule the resume at the reset time when one can be found. */
  private startHalt(kind: HaltKind, text: string, orchestrated: boolean): void {
    this.haltTurn = { orchestrated, model: this.lastTurnModel, effort: this.lastTurnEffort };
    const halt = { kind, until: null, since: Date.now() };
    this.agentHalt = halt;
    const where = this.displayName || "OctoShell";
    if (kind === "login") {
      this.pushNote("⏸ Paused: this agent's account is not logged in. Log in (run `/login` in a terminal with this profile) or switch the tab to another account; switching resumes the task.");
      this.notify("agentFailed", "🔑", `${where}: the agent needs a login`, "Switch the account or log in, then it carries on.");
      this.emit();
      return;
    }
    const kindOf = this.agentProvider === "acp-codex" ? "codex" : "claude";
    // Smart dispatch with "move on limit": an orchestrated task carries on in a
    // fresh session on another allowed account with room, instead of waiting.
    const dispatch = settingsStore.getSnapshot().dispatchTiers;
    if (orchestrated && dispatch.enabled && dispatch.moveOnLimit && accountKindFor(this.agentProvider)) {
      void this.moveOnLimit(halt, kindOf, text);
      this.emit();
      return;
    }
    this.scheduleLimitResume(halt, kindOf, text);
    this.emit();
  }

  /** Try another account; if none has room, wait for the first one that will. */
  private async moveOnLimit(halt: AgentHalt, kind: "claude" | "codex", text: string): Promise<void> {
    this.limitTried.add(this.agentConfigDir);
    await usageStore.ensureFresh(60_000);
    if (this.agentHalt !== halt) return; // resumed or replaced meanwhile
    const s = settingsStore.getSnapshot();
    const next = rankAccounts(s, kind, [...this.limitTried])[0];
    if (!next) {
      this.scheduleLimitResume(halt, kind, text, { roomAt: nextRoomAt(s, kind) });
      return;
    }
    this.moveTo(next);
  }

  private moveTo(next: Profile): void {
    this.pushNote(`⏸ Usage limit on this account. Moving the task to "${next.name}", in a fresh session with a hand-off.`);
    this.movedAccount = true;
    // Switching the account resumes a paused turn (see setAgentConfigDir).
    this.setAgentConfigDir(next.configDir);
  }

  /** A task that waited because every account was full: the wait is over, so
   *  take the best account now, which may be this one again. */
  private async wakeOrchestratedTask(kind: "claude" | "codex"): Promise<void> {
    const halt = this.agentHalt;
    this.limitTried.clear();
    await usageStore.ensureFresh(60_000);
    if (!halt || this.agentHalt !== halt) return;
    const best = rankAccounts(settingsStore.getSnapshot(), kind)[0];
    if (best && best.configDir !== this.agentConfigDir) this.moveTo(best);
    else this.resumeHalted();
  }

  /** Wait out a limit: resume at the reset time when one can be found. `moving`
   *  is a task Smart dispatch keeps going: it wakes at the first reset on any
   *  account, and with no reset time known it tries again after a while, as one
   *  timer per pause, so it never waits on someone noticing. */
  private scheduleLimitResume(halt: AgentHalt, kindOf: "claude" | "codex", text: string, moving?: { roomAt: number | null }): void {
    const where = this.displayName || "OctoShell";
    const now = Date.now() / 1000;
    const known = [resetFromText(text), this.rateRejectedReset].find((t): t is number => !!t && t > now) ?? null;
    void (known !== null ? Promise.resolve(known) : limitResetFor(kindOf, this.agentConfigDir)).then((own) => {
      // Resumed, cleared, or replaced by a newer pause while the lookup ran (it
      // can take seconds); only the pause that asked may schedule the resume.
      if (this.agentHalt !== halt) return;
      const known = [own, moving?.roomAt].filter((t): t is number => !!t && t * 1000 > Date.now());
      const guessed = moving && !known.length;
      const until = known.length ? Math.min(...known) : guessed ? Date.now() / 1000 + RETRY_UNKNOWN_RESET_S : null;
      this.agentHalt = { ...halt, until };
      if (until) {
        if (this.haltTimer) clearTimeout(this.haltTimer);
        // A minute past the reset, so the first request isn't the one that
        // races the window rolling over.
        const ms = Math.max(0, until * 1000 - Date.now()) + 60_000;
        this.haltTimer = setTimeout(() => (moving ? void this.wakeOrchestratedTask(kindOf) : this.resumeHalted()), ms);
        this.pushNote(
          guessed
            ? `⏸ Paused on a usage limit, with no reset time to go on and no other account with room. OctoShell tries again at ${fmtResume(until)}, or as soon as you switch this tab to another account.`
            : `⏸ Paused on a usage limit. OctoShell resumes this task at ${fmtResume(until)}, or as soon as you switch this tab to another account.`,
        );
      } else {
        this.pushNote("⏸ Paused on a usage limit (reset time unknown). Switch this tab to another account to resume now, or send any message once the limit resets.");
      }
      this.notify("agentFailed", "⏸", `${where}: paused on a usage limit`, until ? `Resumes at ${fmtResume(until)}.` : "Switch the account to resume.");
      this.emit();
    });
    this.emit();
  }

  /** A system line in the agent feed (not something the agent said). */
  private pushNote(text: string): void {
    this.blocks.push({ id: crypto.randomUUID(), kind: "agentText", role: "assistant", text, startedAt: Date.now(), provider: this.agentProvider });
  }

  /** End a pause without resuming (a new turn, or the emergency stop). */
  clearHalt(): void {
    this.limitCheckId++;
    this.limitCheck = false;
    if (this.haltTimer) clearTimeout(this.haltTimer);
    this.haltTimer = null;
    if (!this.agentHalt) return;
    this.agentHalt = null;
    this.haltTurn = null;
    this.emit();
  }

  /** Carry the paused task on: into the same conversation when it still exists,
   *  otherwise (an account switch starts a new one) by re-sending the task. An ACP
   *  agent has no session id to resume, and the error that stopped it ended its
   *  session, so after a limit it gets the hand-off too. */
  resumeHalted(): void {
    if (!this.agentHalt || this.agentBusy) return;
    const turn = this.haltTurn;
    const task = this.lastAgentPrompt;
    const handOff = this.movedAccount || (this.agentHalt.kind === "limit" && isAcp(this.agentProvider));
    const prompt = this.agentSessionId
      ? RESUME_AFTER_LIMIT
      : handOff && task
        ? handoffBrief(task, taskJournal.textFor(this.cwd))
        : task;
    this.movedAccount = false;
    this.clearHalt();
    if (!prompt) return;
    this.runAgent(prompt, { orchestrated: turn?.orchestrated, model: turn?.model, effort: turn?.effort });
    // Keep the TASK as the turn's prompt: a stale-resume retry re-sends it into
    // a fresh session (where "continue" would mean nothing), and the review pass
    // reads it as what the work was.
    if (task) this.lastAgentPrompt = task;
  }

  /** Assemble and launch a review pass for the work just completed: the
   *  orchestrator's task prompt as context, the branch and the claimed revision,
   *  and the diff since the last review up to that revision. `onlyIfNew` is the
   *  automatic pass, which runs only when HEAD moved or the turn opened `pr`. The
   *  folder's queue holds until the launch is known, and a failed launch leaves
   *  those commits due. Best-effort otherwise: a failed git call still starts the
   *  review (the agent can read the commit itself). */
  private async startReviewPass(onlyIfNew: boolean, pr: string | null = null): Promise<void> {
    const cwd = this.cwd;
    await withReviewClaim(cwd, pr, onlyIfNew, async (claim) => {
      const context = this.lastAgentPrompt ?? "";
      const [overview, diff] = await Promise.all([
        fetchReviewOverview(cwd, claim.head),
        fetchReviewDiff(cwd, { base: claim.base, head: claim.head, moved: claim.moved, pr }),
      ]);
      const prompt = buildReviewPrompt(context, overview, diff);
      return this.review.start({ contextPrompt: context, prompt, cwd });
    });
  }

  /** Manually (re)start the independent review agent on this session's diff — used
   *  by the orchestrator's `review` action and any "review this now" affordance.
   *  Same pass as the automatic one, minus the new-commit rule; no-op without a
   *  cwd (nothing to inspect). */
  async requestReview(): Promise<void> {
    if (!this.cwd) return;
    await this.startReviewPass(false);
  }

  getBlocks(): Block[] {
    return this.blocks;
  }
  /** Every file this tab's agent wrote through an edit tool call that succeeded,
   *  as the agent named it, with when it last did (epoch ms). Files it changed
   *  through a shell command aren't here. */
  agentEditedFiles(): { file: string; at: number }[] {
    return Object.entries(this.agentEdits).map(([file, at]) => ({ file, at }));
  }

  /** Note the files a successful edit call wrote. Only the newest MAX_EDITS
   *  files are kept, so the record can't grow without end over months of work. */
  private recordEdits(files: string[], at: number): void {
    for (const f of files) {
      delete this.agentEdits[f]; // re-insert, so the newest come last
      this.agentEdits[f] = at;
    }
    const all = Object.keys(this.agentEdits);
    for (const f of all.slice(0, Math.max(0, all.length - MAX_EDITS))) delete this.agentEdits[f];
    saveJSON(KEY.edits(this.sessionId), this.agentEdits);
  }
  /** Most recent shell command block (for macros / "Ask AI"). */
  getLastCommandBlock(): CommandBlock | undefined {
    for (let i = this.blocks.length - 1; i >= 0; i--) {
      const b = this.blocks[i];
      if (b.kind === "command") return b;
    }
    return undefined;
  }
  getCwd(): string {
    return this.cwd;
  }

  /** Tear the tab down. By default a save still waiting on the debounce is
   *  written first, so Close keeps the newest blocks (H11). `save: false` drops
   *  it, for Remove, which forgets the tab right after. A Close before
   *  hydration finishes writes nothing, so the stored row stays intact.
   *  `saveTimer` is set only while a save is pending. */
  dispose(opts: { save?: boolean } = {}): void {
    if (opts.save !== false && this.saveTimer && this.hydrated) this.persist();
    pendingSaves.delete(this);
    // Set first: nothing below may schedule or write a save (H12).
    this.disposed = true;
    // A pause's resume timer must not fire into a closed tab.
    this.clearHalt();
    this.clearIdleCompact();
    this.stops++;
    // A Done gate still running answers to no one now: stop its Tests command.
    if (this.gateCapture) cancelCapture(this.gateCapture);
    this.gateCapture = null;
    this.doneGate = null;
    this.gatedTurn = null;
    // A recap in flight hears nothing once the listeners go: answer it now,
    // and start nothing it was holding.
    this.afterRecap = [];
    this.afterTerminal = [];
    const run = this.recapRun;
    if (run) {
      clearTimeout(run.timer);
      this.recapRun = null;
      run.resolve(null);
    }
    if (this.mcpTimer) clearTimeout(this.mcpTimer);
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    this.unlisteners.forEach((u) => u());
    invoke("close_tab", { id: this.sessionId }).catch(() => {});
    // Closing ends the whole session, where Stop keeps a Codex one.
    if (isAcp(this.agentProvider)) this.resetAcpSession();
    else this.cancelAgent();
    invoke("agent_close", { id: this.sessionId }).catch(() => {});
    agentQueue.finished(this.sessionId);
    // A server request still waiting on the user is answered no.
    this.mcpAsks.forEach((answer) => answer(false));
    this.mcpAsks.clear();
    this.review.dispose();
    this.offPalette();
    this.liveTerm.dispose();
    this.liveHost.remove();
  }
}
