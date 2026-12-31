import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { SerializeAddon } from "@xterm/addon-serialize";
import { Channel, invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { ansiToHtml, stripAnsi } from "../util/ansi";
import { KEY, loadJSON, removeKey, saveJSON } from "../util/persist";
import { keepable, REST_MS } from "../util/unsent";
import { deleteBlocksDb, loadBlocksDb, saveBlocksDb } from "../util/db";
import { keepPictures } from "../util/pictures";
import { notify, notifyAllowed } from "../util/notify";
import { playSfx } from "../util/sfx";
import { CODEX_MODELS, EFFORT_LEVELS, acpCommandFor, acpSandboxCommandFor, acpSessionConfigFor, configDirEnvFor, isAcp, normalizeProvider, parseAgentLine, PROVIDER_DEFS, prepareOpencodeConfig, sandboxLoginCommandFor, steers, supportsEffort, type AgentProvider, type AgentStep } from "../agents/providers";
import { enqueue, hold, promote, takeNext, type QueuedPrompt } from "../agents/promptQueue";
import { stepRules } from "../agents/taskSteps";
import { agentFolders } from "../projects/projectConfig";
import { mcpOff, noteMcp, setMcpOff } from "../projects/projectMcp";
import { browserStore } from "../browser/browserStore";
import { recordingStore } from "../recording/recordingStore";
import { isCommand, isCompact, isReport, isUpkeep, codexLoginCommand, loginCommand, mcpLoginCommand, pickModel, resumeCommand, type ContextUsage, type McpServer } from "../agents/slash";
import { accountKey, current as currentLimits, limitsOf, noteLimits, type PlanLimits } from "../agents/planLimits";
import { COMPACT_AFTER, COMPACT_FROM, worthCompacting } from "../agents/idleCompact";
import { CODEX, forCodex, fullUntil, pickAccount, usable, type Account, type TaskChoice } from "../agents/taskChoice";
import { effectiveShell, isWindows } from "../platform/platform";
import { profilesFor, settingsStore } from "../settings/settingsStore";
import { currentPalette, onPalette, xtermTheme } from "../util/theme";
import { serviceStore, type ServiceEntry } from "../services/serviceStore";
import { taskJournal } from "../tasks/taskJournal";
import { contractStore, formatChanges, normCwd } from "../agents/contracts";
import { projectConfigStore } from "../projects/projectConfig";
import { markWork, runTests, startOfWork, stopTests, takeNewCommits, testsOf, whyFailed, type NewCommits } from "../review/afterTask";
import { changed, type TaskCheck, type WorkMark } from "../review/newWork";
import { ReviewAgentController, buildReviewPrompt, fetchReviewOverview } from "../review/ReviewAgentController";

/** How long Codex waits for a follow-up, in a project it did a task for. */
const CODEX_STAYS = 30 * 60_000;

/** The CLIs that say what is used of their plan. */
const hasLimits = (provider: AgentProvider) => provider === "claude" || provider === "acp-codex";

/** Keep at most this many historical blocks per session in storage. */
const MAX_PERSISTED_BLOCKS = 80;

/** The CLI's native task-tracker tools (this build's replacement for TodoWrite).
 *  Their calls drive the trace progress bar and are hidden from the feed. */
const TASK_TOOLS = new Set(["TaskCreate", "TaskUpdate", "TaskList", "TaskGet"]);

/** Our own progress tool (octo_services). The call itself is noise in the feed --
 *  the trace bar above it IS the result -- so it is consumed and not rendered. */
const PROGRESS_TOOL = "mcp__octo_services__set_task_steps";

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

/** What a project's own agent has, kept while Codex does a task for it. */
type OwnAgent = Pick<ShellSnapshot, "agentProvider" | "agentModel" | "agentEffort" | "agentConfigDir" | "agentSessionId" | "agentTokens" | "agentContext" | "agentMcp"> & { turnModel: string | null; rulesOwed: boolean };

export type BlockStatus = "running" | "success" | "error";

/** Input routing: a typed line either runs in the shell or is sent to the agent. */
export type Mode = "shell" | "agent";

/** A control marker sent (as JSON) over the PTY stream channel, interleaved in
 *  order with the raw output bytes. */
type PtyControl =
  | { t: "end"; code: number }
  | { t: "cwd"; cwd: string }
  | { t: "ready" };

/** How an agent's turn ended. */
export interface TurnEnd {
  how: "finished" | "stopped" | "failed";
  at: number;
  /** From the prompt to the end, waits for your approval included. */
  ms: number;
  tools: number;
}

interface BaseBlock {
  id: string;
  startedAt: number;
  /** Set on the last block of an agent's turn. */
  turn?: TurnEnd;
}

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
  /** What a task from the orchestrator ran with, when that was chosen for it. */
  choice?: string;
  /** The CLI answered this itself, to a slash command: not a reply of the agent. */
  command?: { name: string; context?: ContextUsage };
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
  /** Files of the pictures it returned. They are deleted after two weeks. */
  pictures?: string[];
}

/** A pending (or resolved) per-tool approval the agent is waiting on. */
export interface AgentApprovalBlock extends BaseBlock {
  kind: "agentApproval";
  requestId: string;
  toolName: string;
  /** Human-readable: the command for Bash, else pretty JSON. */
  toolInput: string;
  /** A question of OctoShell itself, in plain words. */
  ours?: "site" | "signIn";
  status: "pending" | "approved" | "denied";
}

export type Block = CommandBlock | AgentTextBlock | AgentToolBlock | AgentApprovalBlock;

/** Under the CLI's advice to run its login, which may reach another account. */
const SIGN_IN = "\n\nSend `/login` here to log in to the account this agent uses. A login in the terminal can go to a different one.";

export function isCommandBlock(b: Block): b is CommandBlock {
  return b.kind === "command";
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
  /** The in-flight agent turn was dispatched by the orchestrator (not the user),
   *  so the board lights up the whole tentacle route to this agent. */
  agentOrchestrated: boolean;
  /** Messages waiting for the turn in flight, in the order they will run. */
  agentQueue: readonly QueuedPrompt[];
  /** The task that just ended is being checked, with this command once it is known. */
  agentChecking: { command: string } | null;
  /** How that went. Null once the next turn starts. */
  agentChecked: TaskCheck | null;
  /** How many turns have ended here since the app started. A queued message
   *  starts the moment a turn ends, so `agentBusy` alone can hide the end. */
  agentTurns: number;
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
  /** Which agent CLI drives this project. */
  agentProvider: AgentProvider;
  /** Codex does one task for the project, whose own agent is another. */
  agentLent: boolean;
  /** Selected Claude Code profile dir for this agent (null = home default). */
  agentConfigDir: string | null;
  /** Per-tool approval mode (Claude only): the agent asks before sensitive tools. */
  agentApproval: boolean;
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
  /** Task progress from the agent's todo list (TodoWrite): the ordered planned
   *  steps with status. Null until the agent writes a plan. Drives the trace bar. */
  agentProgress: AgentStep[] | null;
  /** True when the agent bills per-token (API key) → cost is shown. On a
   *  subscription it's false and cost is hidden. */
  agentApiKey: boolean;
  /** The MCP servers the last turn went on without. */
  agentMcp: McpServer[];
  /** The terminal has the conversation, so messages for the agent wait. */
  agentInTerminal: boolean;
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
/** Drop everything stored for a session, whether its project is open or not. */
export function forgetSession(id: string): void {
  void deleteBlocksDb(id);
  const keys = [KEY.blocks, KEY.agent, KEY.agentCommands, KEY.rulesOwed, KEY.model, KEY.effort, KEY.provider, KEY.agentCfgDir, KEY.codexNote, KEY.approval, KEY.left, KEY.peers, KEY.declSeen, KEY.pr];
  for (const key of keys) removeKey(key(id));
  removeKey(KEY.history(id, "shell"));
  removeKey(KEY.history(id, "agent"));
}

export class ShellController {
  /** Set by the host to route "Ask AI about this" clicks. */
  onAskAi: (block: CommandBlock) => void = () => {};

  /** Set by the host (AiSidebar): the user pressed Stop on this agent, so it must
   *  be dropped from the orchestrator's live-watch set — otherwise the busy→idle
   *  edge from the cancel would re-trigger a continuation and re-drive it. */
  onUserStopped: () => void = () => {};

  /** Human-readable project name, set by the host (used in notifications). */
  displayName = "";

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
  /** Set when the current turn was started by the orchestrator. */
  private agentOrchestrated = false;
  /** Messages sent while a turn was in flight. They run one at a time as turns
   *  end, so two turns never race the backend. */
  private agentQueue: QueuedPrompt[] = [];
  private agentTurns = 0;
  /** The turn in flight was told to end early. */
  private turnCancelled = false;
  /** ...and it was a queued message that asked for it, so the queue goes on. */
  private takeOver = false;
  /** The dispatched task whose review is still owed. Messages queued behind it
   *  run first and join it: the reviewer reads the work as they left it. */
  private reviewTask: string | null = null;
  /** The state of the folder when that task began. */
  private workStart: Promise<WorkMark | null> | null = null;
  private checking: { id: string; task: string; command: string } | null = null;
  private checked: TaskCheck | null = null;
  /** The last tests failed or never ended, so they run again whatever changed. */
  private testsOwed = false;
  /** Worktrees this task is tied to (from the orchestrator's dispatch). */
  private peers: PeerLink[] = [];
  /** The newest contract change already shown to this session. */
  private declSeen = 0;
  /** claude session id, for `--resume` across turns. */
  private agentSessionId: string | null = null;
  /** The last prompt sent to the agent — replayed if a `--resume` turns out stale. */
  private lastAgentPrompt: string | null = null;
  /** The turn in flight is upkeep (/compact, /context), not work with a report. */
  private upkeepTurn = false;
  /** ...and OctoShell started it by itself, so it interrupts nobody. */
  private quietTurn = false;
  /** When the agent last read its conversation, and whether that lasts an hour. */
  private lastRequestAt = 0;
  private keptHour = false;
  private typedAt = 0;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  /** The slash commands the CLI offered on the last turn. Read as you type one,
   *  so it is not part of the snapshot. */
  agentCommands: string[] = [];
  /** A terminal command run for the agent, which gets the input back when it ends. */
  private errand: {
    block: CommandBlock;
    /** It has the agent's conversation: a turn meanwhile would split it in two. */
    holdsSession?: boolean;
    /** What its success means. */
    done?: () => void;
  } | null = null;
  /** The shell this tab was opened with. */
  private shell = "";
  private turnStartedAt = 0;
  /** The account that turn runs on, which the tab may have left since. */
  private turnAccount = "";
  /** Guards the one-shot fresh-session retry so a real failure can't loop. */
  private resumeRetried = false;
  /** Selected model for this project's agent (null = CLI default). Applies from
   *  the NEXT turn — `claude --model` can't change a turn already in flight. */
  private agentModel: string | null = null;
  private agentEffort: string | null = null;
  /** What the orchestrator chose for the turn that runs. The project keeps its own. */
  private turnChoice: TaskChoice | null = null;
  /** The model of the last turn: another one has to read the conversation again. */
  private turnModel: string | null = null;
  /** What to tell an agent that takes over from another account, once. */
  private takingOver = "";
  /** The project's own agent, while Codex does a task for it. */
  private lent: OwnAgent | null = null;
  /** The account of those tasks. It stays on the one it moved to. */
  private codexDir: string | null = null;
  /** The adapter of those tasks is still there, with what it knows of them. */
  private codexOpen = false;
  private codexTimer: ReturnType<typeof setTimeout> | undefined;
  /** The model the last turn had, when Codex ran it. */
  private codexModel: string | null = null;
  /** The account of the last turn over ACP, whose reading can come after it. */
  private acpAccount = "";
  /** What each has to hear of the other's work with its next task. */
  private tellOwn = "";
  private tellCodex = "";
  private agentThought = "";
  /** Which agent CLI drives this project (claude / gemini). */
  private agentProvider: AgentProvider = "claude";
  /** Claude Code profile (CLAUDE_CONFIG_DIR) for this project's agent; null = home. */
  private agentConfigDir: string | null = null;
  /** Per-tool approval mode (Claude only). */
  private agentApproval = false;
  /** Whether the stored session state has been read back yet. Until it has,
   *  saving would persist this object's field defaults over it (see `persist`). */
  private hydrated = false;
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
  private agentMcp: McpServer[] = [];
  /** This session is missing the rules a first turn gives, because it began with
   *  a slash command or was summarized: the next plain message brings them. */
  private rulesOwed = false;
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
  private leftTimer: ReturnType<typeof setTimeout> | undefined;
  /** The input, mode and queue as last seen by `noteLeft`. */
  private left: { input: string; mode: Mode; queue: QueuedPrompt[] } = { input: "", mode: "shell", queue: [] };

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
    agentChecking: null,
    agentChecked: null,
    agentOrchestrated: false,
    agentQueue: [],
    agentTurns: 0,
    agentModel: null,
    agentEffort: null,
    agentThought: "",
    agentProvider: "claude",
    agentLent: false,
    agentConfigDir: null,
    agentApproval: false,
    agentNeedsInput: false,
    agentTokens: null,
    agentContext: null,
    agentSessionId: null,
    agentProgress: null,
    agentApiKey: false,
    agentMcp: [],
    agentInTerminal: false,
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
      agentChecking: this.checking && { command: this.checking.command },
      agentChecked: this.checked,
      agentOrchestrated: this.agentOrchestrated,
      agentQueue: this.agentQueue,
      agentTurns: this.agentTurns,
      agentModel: this.agentModel,
      agentEffort: this.agentEffort,
      agentThought: this.agentThought,
      agentProvider: this.agentProvider,
      agentLent: !!this.lent,
      agentConfigDir: this.agentConfigDir,
      agentApproval: this.agentApproval,
      agentNeedsInput: this.blocks.some((b) => b.kind === "agentApproval" && b.status === "pending"),
      agentTokens: this.agentTokens,
      agentContext: this.agentContext,
      agentSessionId: this.agentSessionId,
      agentProgress: this.agentProgress,
      agentApiKey: this.agentApiKey,
      agentMcp: this.agentMcp,
      agentInTerminal: !!this.errand?.holdsSession,
    };
    this.listeners.forEach((l) => l());
    this.scheduleSave();
    this.noteLeft();
  }

  /** After every change, so it only compares; the write waits for a pause. */
  private noteLeft(): void {
    const { input, mode, queue } = this.left;
    if (input === this.inputValue && mode === this.mode && queue === this.agentQueue) return;
    if (input !== this.inputValue) this.typedAt = Date.now();
    this.left = { input: this.inputValue, mode: this.mode, queue: this.agentQueue };
    clearTimeout(this.leftTimer);
    // At once when the input empties: what was sent must not come back.
    if (this.inputValue || !input) this.leftTimer = setTimeout(() => this.saveLeft(), REST_MS);
    else this.saveLeft();
  }

  private saveLeft(): void {
    if (this.disposed) return;
    // Typed to a running command, it may be a password.
    const input = this.mode === "shell" && this.busy ? "" : keepable(this.inputValue);
    const queue = this.agentQueue.filter((q) => keepable(q.text));
    if (input || queue.length || this.mode !== "shell") saveJSON(KEY.left(this.sessionId), { input, mode: this.mode, queue });
    else removeKey(KEY.left(this.sessionId));
  }

  /** As it was before the restart. What waited in the queue waits for you now. */
  private restoreLeft(): void {
    const { input = "", mode = "shell", queue = [] } = loadJSON<Partial<ShellController["left"]>>(KEY.left(this.sessionId), {});
    this.inputValue = input;
    this.mode = mode;
    this.agentQueue = hold(queue);
    this.left = { input, mode, queue: this.agentQueue };
  }

  /** Wire the events and bring back what is stored. Call once before first render.
   *  The terminal starts with `openShell`. */
  async init(cwd = ""): Promise<void> {
    // Seed the cwd from the caller instead of waiting for the shell's first OSC 7
    // report: a freshly created worktree can be dispatched to before the prompt
    // renders, and an empty cwd reaches the ACP adapter as "." — which claude/codex
    // reject ("cwd must be an absolute path"), killing the turn before it starts.
    if (cwd) this.cwd = cwd;
    this.restoreLeft();

    this.unlisteners.push(...await Promise.all([
      listen<{ id: string; data: string }>("agent://event", (e) => {
        if (e.payload.id === this.sessionId) this.onAgentEvent(e.payload.data);
      }),
      listen<{ id: string; code: number; error?: string }>("agent://done", (e) => {
        if (e.payload.id === this.sessionId) this.onAgentDone(e.payload.error, e.payload.code);
      }),
      listen<{ id: string; requestId: string; toolName: string; input: unknown; toolUseId: string }>(
        "approval://request",
        (e) => {
          if (e.payload.id === this.sessionId) this.onApprovalRequest(e.payload);
        },
      ),
      listen<{ id: string }>("pty://exit", (e) => {
        if (e.payload.id === this.sessionId) void this.onShellExit();
      }),
      listen<{ id: string; requestId: string; op: string; args: Record<string, unknown> }>(
        "services://request",
        (e) => {
          if (e.payload.id !== this.sessionId) return;
          const { requestId, op, args } = e.payload;
          void this.answerServices(op, args ?? {}).then((result) =>
            invoke("services_respond", { requestId, result }).catch(() => {}),
          );
        },
      ),
    ]));
    this.hydrate();
  }

  /** Which of the terminals opened under this id is ours. */
  private shellSpawn: number | null = null;
  private endShell(): void {
    if (this.shellSpawn !== null) invoke("close_tab", { id: this.sessionId, generation: this.shellSpawn }).catch(() => {});
  }

  private opening: Promise<void> | null = null;
  /** Start the terminal, once, the first time something needs it. Answers when it
   *  can be written to. Never rejects: a shell that can't start says so in the feed. */
  openShell(): Promise<void> {
    this.opening ??= this.startShell(this.cwd);
    return this.opening;
  }

  private atPrompt = () => {};
  /** The first prompt, or a few seconds for a shell that does not report one. */
  private readonly prompted = new Promise<void>((done) => (this.atPrompt = done));
  async shellReady(): Promise<void> {
    await this.openShell();
    if (!this.disposed) await Promise.race([this.prompted, new Promise((r) => setTimeout(r, 4000))]);
  }

  private async startShell(cwd: string): Promise<void> {
    if (this.disposed) return;
    try {
      await this.spawnShell(cwd);
    } catch (e) {
      if (!this.disposed) this.shellFailed(`Could not start the shell: ${e}`);
    }
  }

  private shellFailed(why: string): void {
    this.atPrompt();
    this.busy = false;
    if (this.current) this.current.status = "error";
    this.current = null;
    this.blocks.push({ id: crypto.randomUUID(), kind: "command", command: "shell", status: "error", cwd: this.cwd, outputText: why, startedAt: Date.now() });
    this.emit();
  }

  /** Open this session's PTY and wire its event stream. Called once from
   *  `openShell`, and again by `onShellExit` when the shell ends. */
  private async spawnShell(cwd: string): Promise<void> {
    this.shell = settingsStore.getSnapshot().workspace.defaultShell;
    // One channel carries everything for this session, IN ORDER: raw output
    // bytes (ArrayBuffer) on the hot path — no base64 — and the control markers
    // (JSON objects) that delimit commands. Routing them together means a
    // command-end can never overtake the output bytes it follows.
    const stream = new Channel<ArrayBuffer | PtyControl>();
    let started = false;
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
          } else if (!started && this.current) {
            // The shell's very first prompt, and a command typed while it was
            // still loading is about to run: the terminal is not free.
          } else {
            this.busy = false;
            this.emit();
          }
          started = true;
          this.atPrompt();
          break;
      }
    };

    this.shellSpawn = await invoke<number>("open_new_tab", {
      id: this.sessionId,
      cwd,
      shell: this.shell,
      onOutput: stream,
    });
    // Closed meanwhile, when there was no terminal to end yet.
    if (this.disposed) this.endShell();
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
      this.shellFailed(`Could not restart the shell: ${e}`);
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
    this.agentCommands = loadJSON<string[]>(KEY.agentCommands(this.sessionId), []);
    this.rulesOwed = loadJSON<boolean>(KEY.rulesOwed(this.sessionId), false);
    this.agentModel = loadJSON<string | null>(KEY.model(this.sessionId), d.model);
    this.agentEffort = loadJSON<string | null>(KEY.effort(this.sessionId), null);
    // normalizeProvider migrates the legacy "acp" id and guards against any
    // stale/unknown persisted value (which would otherwise crash the picker).
    this.agentProvider = normalizeProvider(loadJSON(KEY.provider(this.sessionId), d.provider));
    this.agentConfigDir = loadJSON<string | null>(KEY.agentCfgDir(this.sessionId), settingsStore.configDirFor(d.profileId, this.agentProvider));
    this.tellOwn = loadJSON<string>(KEY.codexNote(this.sessionId), "");
    // No stored choice means this project has never been toggled, so it takes
    // the workspace default, which asks. Turning approvals off is deliberate.
    this.agentApproval = loadJSON<boolean>(KEY.approval(this.sessionId), d.approval);
    if (this.agentSessionId || this.agentModel || this.agentConfigDir) this.emit();
    void this.hydrateBlocks();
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
    const data = await loadBlocksDb(this.sessionId);
    if (data) {
      try { saved = JSON.parse(data) as Block[]; } catch { saved = null; }
    } else {
      // One-time migration: copy the old localStorage history into SQLite, and
      // only drop the localStorage copy once SQLite confirms the write — so a
      // broken SQLite can never lose existing history.
      const legacy = loadJSON<Block[]>(KEY.blocks(this.sessionId), []);
      if (legacy.length) {
        saved = legacy;
        void saveBlocksDb(this.sessionId, JSON.stringify(legacy), Date.now()).then((ok) => {
          if (ok) removeKey(KEY.blocks(this.sessionId));
        });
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
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.persist(), 400);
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

  private persist(): Promise<unknown> {
    // Closed: another controller may have this session by now, or nobody should.
    if (this.disposed) return Promise.resolve();
    // Never write before the stored values have been read back. A save is on a
    // 400ms debounce and the first shell output can trigger one while `init` is
    // still awaiting the PTY, i.e. before `hydrate` runs — which wrote this
    // session's untouched field defaults over its saved prefs. `agentConfigDir`
    // is the one that hurt: its default is null, null is also the legitimate
    // value for "Default (home)", so hydrate then read it back as a deliberate
    // choice and pinned the tab to an account that was never logged in. Every
    // turn in that tab answered "Not logged in · Please run /login".
    if (!this.hydrated) return Promise.resolve();
    // Blocks → SQLite (async, off the UI thread). Prefs → localStorage.
    const saved = saveBlocksDb(this.sessionId, JSON.stringify(this.settledBlocks()), Date.now());
    // Codex has the project for one task only.
    const own = this.own();
    saveJSON(KEY.agent(this.sessionId), own.agentSessionId);
    saveJSON(KEY.model(this.sessionId), own.agentModel);
    saveJSON(KEY.effort(this.sessionId), own.agentEffort);
    saveJSON(KEY.provider(this.sessionId), own.agentProvider);
    saveJSON(KEY.agentCfgDir(this.sessionId), own.agentConfigDir);
    saveJSON(KEY.approval(this.sessionId), this.agentApproval);
    return saved;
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

  /** What an agent is told when something else has the port. Only you can stop it. */
  private portTaken(e: ServiceEntry) {
    const { port, by, guessed } = e.busy!;
    return {
      ok: false,
      server: this.describeService(e),
      error:
        `port ${port} is in use by ${by}. OctoShell left it running, and only the user can stop it, from the Services panel. ` +
        "Do not stop it yourself and do not start a copy on another port: tell the user." +
        (guessed ? ` The project names no port, so ${port} is a guess: if its server uses another one, call start_dev_server again with that port.` : ""),
    };
  }

  /** Carry out one dev-server request from this project's agent.
   *
   *  Everything goes through serviceStore -- the same path as "Open dev server" in
   *  the sidebar -- so a server an agent starts is a row in the Services panel,
   *  not a process only the agent knows about. */
  private async answerServices(op: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const all = () => serviceStore.getSnapshot();
    const same = (a: string, b: string) => a.replace(/\\/g, "/").toLowerCase() === b.replace(/\\/g, "/").toLowerCase();
    const find = (id: unknown) => all().find((e) => e.id === id);

    if (op.startsWith("rec_")) {
      const name = { claude: "Claude", gemini: "Gemini", "acp-codex": "Codex" }[this.agentProvider as string] ?? "An agent";
      const owner = { id: this.sessionId, name, project: this.serviceLabel() };
      if (op !== "rec_start" || args.browser !== true) return recordingStore.answer(op, args, owner);
      return browserStore.named(this.tester(), (title, promo) => recordingStore.answer(op, { title: args.title, fps: args.fps, waits: args.waits }, owner, title, promo), args.promo === true)
        .catch((e) => ({ ok: false, error: e instanceof Error ? e.message : String(e) }));
    }
    if (op.startsWith("br_")) return browserStore.answer(op, args, this.tester());

    try {
      if (op === "list") {
        return { ok: true, servers: all().map((e) => this.describeService(e)) };
      }

      if (op === "start") {
        const live = all().find((e) => same(e.cwd, this.cwd) && e.status !== "exited");
        if (live && !args.restart) {
          // The whole point of asking OctoShell: no second copy fighting for the port.
          return { ok: true, reused: true, server: this.describeService(live) };
        }
        if (live && args.restart) {
          await serviceStore.restart(live.id);
          const again = await this.settle(live.id);
          if (again.busy) return this.portTaken(again);
          return { ok: true, restarted: true, server: this.describeService(again) };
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
        if (settled.busy) return this.portTaken(settled);
        return {
          ok: settled.status !== "exited",
          server: this.describeService(settled),
          logs: settled.logs.slice(-20),
          ...(settled.status === "exited" ? { error: "the server exited while starting -- see logs" } : {}),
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

  private onApprovalRequest(p: { requestId: string; toolName: string; input: unknown; ours?: AgentApprovalBlock["ours"] }): void {
    const inp = p.input as { command?: string } | undefined;
    const toolInput =
      p.toolName === "Bash" && typeof inp?.command === "string"
        ? inp.command
        : typeof p.input === "string" ? p.input : JSON.stringify(p.input ?? {}, null, 2);
    this.blocks.push({
      id: crypto.randomUUID(),
      kind: "agentApproval",
      requestId: p.requestId,
      toolName: p.toolName,
      toolInput,
      ...(p.ours ? { ours: p.ours } : {}),
      status: "pending",
      startedAt: Date.now(),
    });
    this.emit();
    const where = this.displayName || "OctoShell";
    if (p.ours === "signIn") return void notify(`${where}: sign in for the agent`, "Do it in the agent's browser, then press Continue");
    notify(`🛡 ${where}: the agent needs approval`, `${p.toolName} — waiting for your ✓`);
  }

  private tester() {
    return { id: this.sessionId, cwd: this.cwd, ask: (host: string, kept: boolean) => this.askSite(host, kept), askSignIn: (where: string, why: string) => this.askSignIn(where, why) };
  }

  /** Questions of our own, not of the agent's CLI. */
  private asked = new Map<string, (yes: boolean) => void>();

  /** Whether the agent may open a site that is not of this computer. */
  private askSite(host: string, kept: boolean): Promise<boolean> {
    return this.askUser("site", `Open ${host}`, `${host} in the agent's browser. If you approve, it may go there ${kept ? "with this sign-in from now on" : "until OctoShell closes"}.`).answer;
  }

  private askSignIn(where: string, why: string) {
    return this.askUser("signIn", `Sign in: ${where}`, `Sign in in the agent's browser window, then press Continue. The agent waits and does not see what you type, and nothing is recorded meanwhile.${why ? `\n\nThe agent says: ${why}` : ""}`);
  }

  private askUser(ours: "site" | "signIn", toolName: string, input: string) {
    const requestId = `${ours}-${crypto.randomUUID()}`;
    const answer = new Promise<boolean>((ok) => {
      this.asked.set(requestId, ok);
      this.onApprovalRequest({ requestId, toolName, input, ours });
    });
    return { answer, settle: (yes: boolean) => { if (this.asked.has(requestId)) this.respondApproval(requestId, yes); } };
  }

  /** Send the user's approve/deny decision back to the waiting agent. */
  respondApproval(requestId: string, allow: boolean): void {
    const ours = this.asked.get(requestId);
    const block = this.blocks.find(
      (b) => b.kind === "agentApproval" && b.requestId === requestId,
    );
    if (block && block.kind === "agentApproval") {
      block.status = allow ? "approved" : "denied";
    }
    if (ours) {
      this.asked.delete(requestId);
      ours(allow);
    } else invoke("approval_respond", { requestId, allow }).catch(console.error);
    this.emit();
  }

  /** How hard this project's agent should think (null = don't pass one).
   *  Native claude takes it per turn; an ACP adapter (Codex) takes it when its
   *  session starts, so a running one is torn down like on a model change. */
  setAgentEffort(effort: string | null): void {
    if (this.lent) return;
    this.agentEffort = effort;
    saveJSON(KEY.effort(this.sessionId), effort);
    // An ACP adapter (Codex) takes its effort when the session starts, like its
    // model, so a running one is torn down.
    if (isAcp(this.agentProvider)) this.resetAcpSession();
    this.emit();
  }

  /** Choose the model for this project's agent (null = CLI default). */
  setAgentModel(model: string | null): void {
    if (this.lent) return;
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
    clearTimeout(this.codexTimer);
    this.codexOpen = false;
    invoke("acp_cancel", { id: this.sessionId }).catch(() => {});
  }

  /** Choose the account (config dir) for this project's agent.
   *  Applies from the NEXT turn; null = home default. A stale resume under the new
   *  account is recovered automatically (see onAgentDone). */
  setAgentConfigDir(configDir: string | null): void {
    if (!this.lent) this.useAccount(configDir);
  }
  private useAccount(configDir: string | null): void {
    if (configDir === this.agentConfigDir) return;
    this.agentConfigDir = configDir;
    // An adapter keeps the account it was started with.
    if (isAcp(this.agentProvider)) this.resetAcpSession();
    // Switching accounts invalidates the old session — start fresh next turn.
    this.agentSessionId = null;
    this.agentTokens = null;
    this.agentContext = null;
    this.agentMcp = [];
    if (!this.lent) {
      saveJSON(KEY.agentCfgDir(this.sessionId), configDir);
      saveJSON(KEY.agent(this.sessionId), null);
    }
    this.emit();
  }

  /** Switch the agent CLI (claude ↔ gemini). Resets the session id since a
   *  session can't carry across providers; the next turn starts fresh. */
  setAgentProvider(provider: AgentProvider): void {
    if (provider === this.agentProvider || this.lent) return;
    // Tear down a running ACP adapter before switching, or the next prompt would
    // hit the OLD agent (backend keys sessions by id, not provider).
    if (isAcp(this.agentProvider) || this.codexOpen) this.resetAcpSession();
    this.codexModel = null;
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
    saveJSON(KEY.provider(this.sessionId), provider);
    saveJSON(KEY.agent(this.sessionId), null);
    saveJSON(KEY.model(this.sessionId), null);
    this.emit();
  }

  /** Forget what is stored for this session: its project is being removed. */
  forget(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    forgetSession(this.sessionId);
  }

  /** Write down what the timers still hold, before the project closes. */
  keep(): Promise<unknown> {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveLeft();
    // A terminal still starting ends before the project may open again.
    return Promise.all([this.persist(), this.opening]);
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
    if (isAcp(this.agentProvider) || this.codexOpen) this.resetAcpSession();
    this.codexModel = null;
    this.agentSessionId = null;
    this.agentTokens = null;
    this.agentContext = null;
    this.resumeRetried = false;
    this.rulesOwed = false;
    saveJSON(KEY.agent(this.sessionId), null);
    this.blocks.push({
      id: crypto.randomUUID(),
      kind: "agentText",
      role: "assistant",
      text: "🧠 New agent session — the next task starts with an empty context window.",
      startedAt: Date.now(),
    });
    this.emit();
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
    this.inputValue = "";
    this.hwmRows = 1; // fresh high-water mark for this command
    this.lockedCols = 0; // re-measure width once for this command, then hold it
    this.liveTerm.clear();
    // `clear` keeps the cursor's line and column. The shell starts from the corner
    // too (see shells.rs), so rows mean the same on both sides.
    this.liveTerm.write("\x1b[H\x1b[2J");
    this.emit();

    this.sendRaw(cmd + "\r");
  }

  /** React attaches the running block's content host here (callback ref). Always
   *  the same function: a new one each render would move the terminal out and back
   *  in every time, and a terminal that moves loses the keyboard. */
  attachLiveHost = (blockId: string, el: HTMLElement | null): void => {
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
    // must stay there. The CLI's own screen is the exception: it is all keys.
    // Later, because the InputBar takes the focus back in this same render.
    if (this.errand?.holdsSession && this.mode === "shell") setTimeout(() => this.focusLive());
  };

  /** Send raw bytes to the running command's stdin (e.g. answering a prompt). */
  sendRaw(data: string): void {
    void this.openShell().then(() => invoke("write_to_terminal", { id: this.sessionId, input: data })).catch(console.error);
  }

  private onOutput(bytes: Uint8Array): void {
    // Feed the emulator even between commands. xterm is what ANSWERS terminal
    // queries, and ConPTY asks for the cursor position the moment the shell
    // starts — before any command exists. Dropping that byte range left the
    // shell waiting for a reply that never came, so it never printed its first
    // prompt and the tab looked dead. `clear()` at the start of each command
    // keeps anything that arrives between commands out of the block.
    // Measured once xterm has read the bytes, or the last ones never count.
    this.liveTerm.write(bytes, () => {
      if (this.current) this.scheduleResize(); // else stray output between commands
    });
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
      const errand = this.errand?.block === block ? this.errand : null;
      this.errand = null;
      if (errand) {
        this.mode = "agent"; // back to where it was asked for
        if (code === 0) errand.done?.();
      }
      this.altScreen = false;
      this.lockedCols = 0; // free the width again until the next command starts
      releaseReady();
      this.emit();
      if (errand?.holdsSession) this.runNextQueued();
    });
  }

  // ---- auto-height (grow the live term to its content, capped) ----

  private measureRowHeight(): void {
    // The whole screen, since the WebGL renderer has no element for a row.
    const h = (this.liveTerm.element?.querySelector(".xterm-screen")?.getBoundingClientRect().height ?? 0) / this.liveTerm.rows;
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
    // A menu leaves the cursor on the chosen line, with more lines below it.
    let used = buf.baseY + this.liveTerm.rows;
    while (used > buf.baseY + buf.cursorY + 1 && !buf.getLine(used - 1)?.translateToString(true)) used--;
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
    void this.openShell().then(() => invoke("resize_terminal", { id: this.sessionId, rows, cols })).catch(() => {});
  }

  // ---- input + interaction ----

  setInput(value: string): void {
    this.inputValue = value;
    this.emit();
  }

  /** Set by the input bar: put the keyboard in it. */
  focusInput: (() => void) | null = null;
  /** Put a command in the input, ready for Enter. */
  propose(command: string): void {
    this.setMode("shell");
    this.setInput(command);
    // Once the menu it was chosen from is gone.
    setTimeout(() => this.focusInput?.());
  }

  /** The same with a message for the agent. */
  proposeTask(text: string): void {
    this.setMode("agent");
    this.setInput(text);
    setTimeout(() => this.focusInput?.());
  }

  /** Which shell the terminal runs: powershell, cmd, wsl, zsh, bash… */
  shellId(): string {
    return effectiveShell(this.shell).id;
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

  runAgent(prompt: string, opts?: { orchestrated?: boolean; via?: "phone"; now?: boolean; choice?: TaskChoice }): boolean {
    const text = prompt.trim();
    if (!text) return false;
    if (opts?.now && this.canSteer(text)) {
      void this.steer({ id: crypto.randomUUID(), text, via: opts.via });
      return true;
    }
    if (this.agentBusy || this.errand?.holdsSession) {
      // A turn is in flight, or the terminal has the conversation. The orchestrator never preempts (it dispatches to
      // idle agents) — refused, and the CALLER must handle the false (silently
      // dropping a dispatch here is how QA fixes went missing). Anything else
      // waits in the queue and fires from onAgentDone; `now` also ends the
      // running turn. Never two turns at once.
      if (opts?.orchestrated) return false;
      this.agentQueue = enqueue(this.agentQueue, { id: crypto.randomUUID(), text, via: opts?.via, now: opts?.now });
      if (opts?.now && this.agentBusy) this.endTurnForQueue();
      this.emit();
      return true;
    }
    if (this.answerHere(text, opts?.via)) return true;
    // A check cut short by more work is owed for all of it.
    const owed = isUpkeep(text) ? null : this.dropCheck();
    const more = opts?.orchestrated ? "Then:" : "Then the user added:";
    this.reviewTask = owed ? `${owed}\n\n${more}\n${text}` : opts?.orchestrated ? text : null;
    if (opts?.orchestrated && !owed) this.workStart = this.checksOn() ? startOfWork(this.cwd) : null;
    if (opts?.orchestrated) {
      if (this.lends(opts.choice)) this.lend();
      const next = this.roomOn(this.agentProvider, this.agentConfigDir);
      if ("account" in next) this.moveTo(next.account);
    }
    this.startTurn(text, opts);
    return true;
  }

  /** The project's own CLI, also while Codex does a task for it. */
  ownProvider(): AgentProvider {
    return this.own().agentProvider;
  }
  private own(): OwnAgent {
    if (this.lent) return this.lent;
    const { agentProvider, agentModel, agentEffort, agentConfigDir, agentSessionId, agentTokens, agentContext, agentMcp, turnModel, rulesOwed } = this;
    return { agentProvider, agentModel, agentEffort, agentConfigDir, agentSessionId, agentTokens, agentContext, agentMcp, turnModel, rulesOwed };
  }

  /** Whether a task goes to Codex, in a project of Claude. */
  private lends(choice: TaskChoice | undefined): boolean {
    const { enabled, codex } = settingsStore.getSnapshot().taskChoice;
    return enabled && codex && this.ownProvider() === "claude" && forCodex(choice, CODEX_MODELS.map((m) => m.value));
  }

  /** Give the project to Codex for one task. Its own conversation waits. */
  private lend(): void {
    clearTimeout(this.codexTimer);
    this.lent = this.own();
    Object.assign(this, { agentProvider: "acp-codex", agentModel: null, agentEffort: null, agentConfigDir: this.codexDir, agentSessionId: null, agentTokens: null, agentContext: null, agentMcp: [] });
  }

  private giveBack(): void {
    if (!this.lent) return;
    this.codexDir = this.agentConfigDir;
    Object.assign(this, this.lent);
    this.lent = null;
    saveJSON(KEY.rulesOwed(this.sessionId), this.rulesOwed);
    this.tellOwn = `Codex, another agent, has worked in this folder since your last turn. Its latest task began: "${(this.lastAgentPrompt ?? "").replace(/\s+/g, " ").slice(0, 300)}". Look at \`git status\`, \`git diff\` and \`git log\` before you build on it.`;
    saveJSON(KEY.codexNote(this.sessionId), this.tellOwn);
    // A follow-up finds its conversation there, for a while.
    clearTimeout(this.codexTimer);
    this.codexTimer = setTimeout(() => this.resetAcpSession(), CODEX_STAYS);
  }

  private accounts(provider: AgentProvider, dir: string | null): { own: Account; others: Account[] } {
    const { profiles, taskChoice, system } = settingsStore.getSnapshot();
    const as = (at: string | null, name: string): Account => ({ dir: at, name, limits: limitsOf(accountKey(at, system.sandboxAgentCommands, provider)) });
    const mine = profilesFor(profiles, provider);
    const all = [as(null, "the default login"), ...mine.map((p) => as(p.configDir, p.name))];
    const allowed = [provider === "acp-codex" ? "codex" : "", ...mine.map((p) => p.id)].map((id) => taskChoice.accounts.includes(id));
    return {
      own: all.find((a) => a.dir === dir) ?? as(dir, "its own account"),
      // The sandbox has one login of its own.
      others: system.sandboxAgentCommands ? [] : all.filter((_, i) => allowed[i]),
    };
  }

  private choosing(): boolean {
    return settingsStore.getSnapshot().taskChoice.enabled && hasLimits(this.agentProvider);
  }

  private roomOn(provider: AgentProvider, dir: string | null): { account: Account } | { until: number } {
    const { own, others } = this.accounts(provider, dir);
    return settingsStore.getSnapshot().taskChoice.enabled && hasLimits(provider) ? pickAccount(own, others, Date.now() / 1000) : { account: own };
  }

  /** The account a task from the orchestrator would run on, or when one has room. */
  accountForTask(choice?: TaskChoice): { account: Account } | { until: number } {
    const own = this.own();
    return this.lends(choice) ? this.roomOn("acp-codex", this.codexDir) : this.roomOn(own.agentProvider, own.agentConfigDir);
  }

  /** What is used of the plan of Codex, on the account its next task would run on. */
  codexLimits(): PlanLimits | null {
    const next = this.roomOn("acp-codex", this.codexDir);
    return "account" in next ? next.account.limits : { session: null, week: null, refusedUntil: next.until };
  }

  /** Go on with another account. The conversation stays with the one that had it. */
  private moveTo(to: Account, cutOff = false): void {
    if (to.dir === this.agentConfigDir) return;
    const { own } = this.accounts(this.agentProvider, this.agentConfigDir);
    // An adapter has no session id: it has a conversation once it had a turn.
    const talked = isAcp(this.agentProvider) ? (this.lent ? this.codexOpen : this.agentTurns > 0) : !!this.agentSessionId;
    if (cutOff || talked) this.takingOver = "You take over from an agent on another account and do not have its conversation. Its work is in this folder: look at `git status`, `git diff` and `git log` before you start, and do not do again what is done.";
    this.useAccount(to.dir);
    this.blocks.push({
      id: crypto.randomUUID(), kind: "agentText", role: "assistant", startedAt: Date.now(), provider: this.agentProvider,
      text: `The plan of **${own.name}** has too little left. ${this.lent ? "Codex" : "This project"} goes on with **${to.name}**, in a new conversation.`,
    });
  }

  /** The task that runs was cut off by its account's limit: finish it on another one. */
  private goOnElsewhere(): boolean {
    if (!this.agentOrchestrated || this.turnCancelled || !this.lastAgentPrompt || !this.choosing()) return false;
    const now = Date.now() / 1000;
    if (fullUntil(limitsOf(this.turnAccount), now) === null) return false;
    const next = this.roomOn(this.agentProvider, this.agentConfigDir);
    if (!("account" in next) || next.account.dir === this.agentConfigDir) return false;
    this.settleOpenBlocks();
    this.moveTo(next.account, true);
    this.resumeRetried = false;
    this.emit();
    this.sendToAgent(this.lastAgentPrompt, null);
    return true;
  }

  /** Commands that are OctoShell's to answer: the CLI's process ends with the
   *  turn, so it has no model to switch and no conversation of its own to clear. */
  private answerHere(text: string, via?: "phone"): boolean {
    if (this.agentProvider !== "claude" && !(this.agentProvider === "acp-codex" && text === "/login")) return false;
    const picked = pickModel(text, PROVIDER_DEFS.claude.models);
    const clear = text === "/clear";
    const login = text === "/login";
    const nothing = isCompact(text) && !this.agentSessionId;
    if (!picked && !clear && !login && !nothing) return false;
    const say = (role: "user" | "assistant", said: string) =>
      this.blocks.push({ id: crypto.randomUUID(), kind: "agentText", role, text: said, startedAt: Date.now(), ...(role === "user" && { via }) });
    say("user", text);
    if (picked) say("assistant", picked.said);
    if (picked && "model" in picked) this.setAgentModel(picked.model);
    if (nothing) say("assistant", "Nothing to compact yet: this agent has no conversation.");
    if (clear) this.newAgentSession();
    if (login && this.busy) say("assistant", "The terminal of this project is running a command. Send /login again when it ends.");
    else if (login) this.login();
    this.emit();
    return true;
  }

  /** Sign in to the orchestrator's account, in this terminal. False while it is busy. */
  signInTo(configDir: string | null): boolean {
    if (this.busy) return false;
    this.runErrand(loginCommand(this.shellId(), isWindows(), configDir));
    return true;
  }

  signInToCodex(configDir: string | null): boolean {
    if (this.busy) return false;
    this.runErrand(codexLoginCommand(this.shellId(), isWindows(), configDir));
    return true;
  }

  private login(): void {
    const { system } = settingsStore.getSnapshot();
    const codex = this.agentProvider === "acp-codex";
    const cmd =
      (system.sandboxAgentCommands && sandboxLoginCommandFor(codex ? "acp-codex" : "acp-claude")) ||
      (codex ? codexLoginCommand : loginCommand)(this.shellId(), isWindows(), this.agentConfigDir);
    this.runErrand(cmd);
  }

  /** Whether `signInMcp` can sign in to this server. */
  canSignInMcp(name: string): boolean {
    return !settingsStore.getSnapshot().system.sandboxAgentCommands && this.mcpLogin(name) !== null;
  }
  signInMcp(name: string): void {
    const cmd = this.mcpLogin(name);
    if (!cmd || this.busy) return;
    this.runErrand(cmd, {
      done: () => {
        this.agentMcp = this.agentMcp.filter((s) => s.name !== name);
      },
    });
  }
  /** Leave a server out of this project's agents from the next message on. */
  async dropMcp(name: string): Promise<void> {
    await setMcpOff(this.cwd, name, true);
    this.agentMcp = this.agentMcp.filter((s) => s.name !== name);
    this.emit();
  }
  private mcpLogin(name: string): string | null {
    return mcpLoginCommand(name, this.shellId(), isWindows(), this.agentConfigDir);
  }

  /** Whether `openInTerminal` applies. A sandboxed agent keeps its conversation
   *  inside its container, where this terminal can't reach it. */
  canOpenInTerminal(): boolean {
    return this.agentProvider === "claude" && !!this.agentSessionId && !settingsStore.getSnapshot().system.sandboxAgentCommands;
  }
  /** Carry on this conversation in the CLI's own screen, in this tab's terminal.
   *  Messages for the agent wait until it is quit there. */
  openInTerminal(): void {
    if (this.busy || this.agentBusy || !this.canOpenInTerminal()) return;
    const cmd = resumeCommand(this.agentSessionId!, this.shellId(), isWindows(), this.agentConfigDir);
    if (cmd) this.runErrand(cmd, { holdsSession: true });
  }

  /** Run a command in this tab's terminal, which has the keyboard until it ends. */
  private runErrand(cmd: string, opts?: { holdsSession?: boolean; done?: () => void }): void {
    this.setMode("shell");
    this.submit(cmd);
    this.errand = { block: this.current!, ...opts };
    this.emit();
  }

  /** Whether `text` can go into the turn in flight. A command would be read as words. */
  private canSteer(text: string): boolean {
    return this.agentBusy && !this.turnCancelled && !this.errand?.holdsSession && steers(this.agentProvider) && !text.startsWith("/");
  }

  /** Give the agent a message without stopping it: it reads it at its next step. */
  private async steer(p: QueuedPrompt): Promise<void> {
    const turn = this.agentTurns;
    // Shown at once: what the agent writes about it can be here before the answer.
    this.streamingTextId = null;
    this.blocks.push({ id: p.id, kind: "agentText", role: "user", text: p.text, startedAt: Date.now(), via: p.via });
    this.emit();
    const read = await invoke<boolean>("acp_steer", { id: this.sessionId, prompt: p.text }).catch((e) => {
      console.warn("the running turn did not take the message", e);
      return null;
    });
    if (this.disposed) return;
    if (read) {
      taskJournal.addPrompt(this.cwd, p.text, p.via ?? "user");
      if (this.reviewTask) this.reviewTask += `\n\nThen the user added:\n${p.text}`;
      return;
    }
    this.blocks = this.blocks.filter((b) => b.id !== p.id);
    // It goes as the next prompt, unless you stopped the turn meanwhile.
    const stopped = this.turnCancelled && !this.takeOver;
    this.agentQueue = enqueue(this.agentQueue, { ...p, now: !stopped, held: stopped });
    if (!this.agentBusy) this.runNextQueued();
    else if (read === null && turn === this.agentTurns && !stopped) this.endTurnForQueue();
    this.emit();
  }

  /** Run a waiting message now: at once when the agent is idle, else in the turn in
   *  flight, or by ending it when the agent can't read one there. */
  sendQueued(id: string): void {
    const p = this.agentQueue.find((x) => x.id === id);
    if (p && this.canSteer(p.text)) {
      this.agentQueue = this.agentQueue.filter((x) => x !== p);
      void this.steer(p);
      this.emit();
      return;
    }
    this.agentQueue = promote(this.agentQueue, id);
    if (this.agentBusy) this.endTurnForQueue();
    else this.runNextQueued();
    this.emit();
  }

  /** Take a waiting message out, to edit or drop it. Null when it already ran. */
  unqueue(id: string): string | null {
    const p = this.agentQueue.find((x) => x.id === id);
    if (!p) return null;
    this.agentQueue = this.agentQueue.filter((x) => x !== p);
    this.emit();
    return p.text;
  }

  private endTurnForQueue(): void {
    this.cancelAgent();
    this.takeOver = true;
  }

  private runNextQueued(): boolean {
    if (this.errand?.holdsSession) return false;
    const { next, rest } = takeNext(this.agentQueue);
    if (!next) return false;
    this.agentQueue = rest;
    if (this.answerHere(next.text, next.via)) return this.runNextQueued();
    if (this.reviewTask && !isUpkeep(next.text)) this.reviewTask += `\n\nThen the user added:\n${next.text}`;
    this.startTurn(next.text, { via: next.via });
    return true;
  }

  private startTurn(text: string, opts?: { orchestrated?: boolean; via?: "phone"; choice?: TaskChoice; quiet?: boolean }): void {
    this.quietTurn = !!opts?.quiet;
    this.turnChoice = opts?.choice && settingsStore.getSnapshot().taskChoice.enabled && (hasLimits(this.agentProvider) || !isAcp(this.agentProvider))
      ? usable(opts.choice, [...PROVIDER_DEFS[this.agentProvider].models.map((m) => m.value), ...(this.agentProvider === "acp-codex" ? [CODEX] : [])], supportsEffort(this.agentProvider) ? EFFORT_LEVELS.map((e) => e.value) : [], this.agentContext?.used ?? 0)
      : null;
    this.touched = true;
    this.turnCancelled = false;
    this.takeOver = false;
    this.turnStartedAt = Date.now();

    if (!opts?.quiet) this.blocks.push({
      id: crypto.randomUUID(),
      kind: "agentText",
      role: "user",
      text,
      startedAt: Date.now(),
      via: opts?.via,
      ...(this.turnChoice && { choice: this.choiceLabel(this.turnChoice) }),
    });
    // Every prompt this agent runs goes in the project's task journal: it is what
    // "QA this worktree" hands the orchestrator as "what was this work".
    this.upkeepTurn = this.agentProvider === "claude" && isUpkeep(text);
    if (!this.upkeepTurn) taskJournal.addPrompt(this.cwd, text, opts?.orchestrated ? "orchestrator" : opts?.via ?? "user");
    this.agentBusy = true;
    // A new turn starts with no reasoning of its own.
    this.agentThought = "";
    this.agentOrchestrated = !!opts?.orchestrated;
    if (!this.upkeepTurn) {
      this.lastAgentPrompt = text;
      this.checked = null;
    }
    this.resumeRetried = false;
    // Each turn is a fresh task: clear the step counters so the trace bar tracks
    // THIS prompt's plan (the agent re-plans per dispatch), not stale ones.
    if (!this.upkeepTurn) {
      this.agentTaskTexts = [];
      this.agentTaskStatus.clear();
      this.agentProgress = null;
    }
    this.emit();

    this.sendToAgent(text, this.agentSessionId);
  }

  private choiceLabel(c: TaskChoice): string {
    const model = PROVIDER_DEFS[this.agentProvider].models.find((m) => m.value === c.model && c.model)?.label;
    const effort = EFFORT_LEVELS.find((e) => e.value === c.effort && c.effort)?.label.toLowerCase();
    return [this.lent && "Codex", model, effort && `${effort} effort`, c.why].filter(Boolean).join(" · ");
  }

  /** The model its conversation is used to: the last turn's, else the project's. */
  modelInUse(): string | null {
    if (this.codexModel) return this.codexModel;
    if (this.agentProvider === "acp-codex") return this.agentModel ?? CODEX;
    return (this.agentSessionId && this.turnModel) || this.agentModel;
  }

  /** Spawn one agent turn. Split out so a failed `--resume` can be retried as a
   *  fresh session without re-pushing the user's message. */
  private sendToAgent(prompt: string, resume: string | null): void {
    this.streamingTextId = null;
    this.turnAccount = accountKey(this.agentConfigDir, settingsStore.getSnapshot().system.sandboxAgentCommands, this.agentProvider);
    const rules = settingsStore.getSnapshot().globalRules.trim();
    // The CLI only takes a command that starts the prompt: behind our preamble the
    // agent just reads the word and answers that it can't run it.
    const bare = this.agentProvider === "claude" && isCommand(prompt);
    // Global rules are injected once, at the START of a session: on continuation
    // turns they're already in the agent's context, unless they are owed.
    const opening = resume === null || this.rulesOwed;
    this.rulesOwed = bare && opening;
    saveJSON(KEY.rulesOwed(this.sessionId), this.rulesOwed);
    const rulesBlock = opening && rules ? `<<GLOBAL RULES (always follow these)>>\n${rules}\n<</GLOBAL RULES>>` : "";
    const stepRule = stepRules(
      settingsStore.getSnapshot().workspace.taskSteps,
      this.agentProvider === "claude" ? "claude" : isAcp(this.agentProvider) ? "acp" : "other",
    );
    // The dev-server rule only reaches agents that actually get the tools (native
    // claude and ACP), and only once per session like the global rules.
    const devRule = opening && (this.agentProvider === "claude" || isAcp(this.agentProvider)) ? DEV_SERVER_RULE : "";
    // Who else is working on this, and what they changed since our last turn. The
    // roster goes in once per session; the changes go in on EVERY turn, because a
    // change that lands mid-task is exactly the one that breaks an assumption.
    const peerBlock = opening && this.peers.length ? this.peerRoster() : "";
    const newsBlock = bare ? "" : this.contractNews(); // reading it marks it as told
    const codex = this.agentProvider === "acp-codex";
    const picked = this.turnChoice?.model;
    const model = picked && picked !== CODEX ? picked : this.agentModel;
    if (!bare) this.turnModel = model;
    if (!bare) this.codexModel = codex ? model ?? CODEX : null;
    const told = bare ? "" : this.lent ? this.tellCodex : this.tellOwn;
    if (told && this.lent) this.tellCodex = "";
    else if (told) {
      this.tellOwn = "";
      saveJSON(KEY.codexNote(this.sessionId), "");
    }
    if (this.lent) this.codexOpen = true;
    else if (!bare && this.codexOpen) this.tellCodex = "The project's own agent has worked in this folder since your last task. Look at `git status`, `git diff` and `git log` before you build on what you know.";
    const preamble = [this.takingOver || told, rulesBlock, stepRule, devRule, peerBlock, newsBlock].filter(Boolean).join("\n\n");
    const full = preamble && !bare ? `${preamble}\n\n${prompt}` : prompt;

    // ACP path: one long-lived session drives the chosen ACP agent over the
    // protocol. The selected model is baked into the launch command (env prefix
    // for Claude, `-m` for Gemini). Approval & terminal wiring land in acp.rs
    // iteration 2; resume is implicit (the session stays alive across prompts).
    if (isAcp(this.agentProvider)) {
      this.acpAccount = this.turnAccount;
      const effort = this.turnChoice?.effort ?? this.agentEffort;
      // When the global sandbox setting is on, the backend runs the whole adapter
      // inside Docker using these params (image + Linux command); otherwise it
      // ignores them and launches `command` on the host.
      const sandbox = acpSandboxCommandFor(this.agentProvider, this.agentModel);
      // For local (acp-ollama) runs, generate the OpenCode config (base URL +
      // temperature + context window) first and inject it via OPENCODE_CONFIG.
      void prepareOpencodeConfig(this.agentProvider, settingsStore.getSnapshot().ollama).then((cfg) => {
        invoke("acp_send", {
          id: this.sessionId,
          prompt: full,
          cwd: this.cwd,
          command: acpCommandFor(this.agentProvider, this.agentModel, {
            opencodeConfig: cfg,
            configDir: this.agentConfigDir,
          }),
          sessionConfig: acpSessionConfigFor(this.agentProvider, model, effort),
          sandboxImage: sandbox?.image ?? null,
          sandboxCommand: sandbox?.command ?? null,
          // 🛡 Approve = prompt per tool; ⚡ Auto = approve without prompting.
          autoApprove: !this.agentApproval,
        }).catch((err) => {
          this.onAgentDone(String(err), 1);
        });
      });
      return;
    }

    const claude = this.agentProvider === "claude";
    const setup = Promise.all([claude ? agentFolders(this.cwd).catch(() => []) : [], claude ? mcpOff(this.cwd) : []]);
    void setup.then(([folders, without]) => {
      // Stopped before there was anything to stop, so nothing else would end the turn.
      if (this.turnCancelled) return this.onAgentDone(undefined, -1);
      return invoke("agent_send", {
        id: this.sessionId,
        prompt: full,
        cwd: this.cwd,
        resume,
        model,
        provider: this.agentProvider,
        approval: this.agentApproval,
        configDir: this.agentConfigDir,
        effort: supportsEffort(this.agentProvider) ? this.turnChoice?.effort ?? this.agentEffort : null,
        // Read at dispatch time, not cached: toggling a skill in Settings should
        // apply to the next turn without restarting anything.
        skillsOff: settingsStore.getSnapshot().skillsOff,
        guardProtectedFolders: settingsStore.getSnapshot().workspace.guardProtectedFolders,
        keepOut: this.agentProvider === "claude" && isReport(prompt),
        folders,
        mcpOff: without,
      });
    }).catch((err) => {
      // A spawn failure (CLI not on PATH, bad cwd) is a failed turn: report it
      // with a non-zero code so the error block actually renders.
      this.onAgentDone(String(err), 1);
    });
  }

  cancelAgent(): void {
    if (this.dropCheck()) {
      this.checked = { tests: "stopped", command: "", why: "", review: "held" };
      this.emit();
    }
    this.turnCancelled = true;
    this.takeOver = false;
    const acp = isAcp(this.agentProvider);
    invoke(acp ? "acp_interrupt" : "agent_cancel", { id: this.sessionId }).catch(() => {});
    // Its session goes on, and would wait for these forever.
    if (acp) for (const b of this.blocks) if (b.kind === "agentApproval" && b.status === "pending") this.respondApproval(b.requestId, false);
  }

  /** User pressed Stop in the agent bar: abort the in-flight turn AND unlock the
   *  orchestrator's live-watch hold on this agent, so stopping means stopped — no
   *  auto-continuation kicks it off again. Queued messages stay, but wait for you. */
  stop(): void {
    if (!this.agentBusy && !this.checking) return;
    this.onUserStopped();
    this.cancelAgent();
  }

  /** Parse one stream-json line (provider-specific) into normalized events and
   *  append/update blocks. Streaming text deltas (gemini) accumulate into one
   *  assistant block; complete messages (claude) each get their own. */
  private onAgentEvent(data: string): void {
    const events = parseAgentLine(this.agentProvider, data);
    if (!events.length) return;
    const now = Date.now();

    for (const e of events) {
      if (e.session) {
        // A report is not saved, so it leaves no session to go on from.
        if (!this.upkeepTurn || this.agentSessionId) this.agentSessionId = e.session;
      } else if (e.command) {
        this.streamingTextId = null;
        const { text, ...command } = e.command;
        this.blocks.push({ id: crypto.randomUUID(), kind: "agentText", role: "assistant", text, startedAt: now, provider: this.agentProvider, command });
        // Its window can differ from the one turns report (400k against 1M), so
        // taking it would make the reading jump back and forth.
        if (command.context && this.agentContext) this.agentContext = { ...this.agentContext, used: command.context.used };
      } else if (e.thought !== undefined) {
        // Reasoning never becomes a feed block: it is not something the agent
        // said, and a wrong turn in its working-out should not sit in the
        // transcript looking like a claim. It accumulates for the live view and
        // dies with the turn.
        this.agentThought += e.thought;
      } else if (e.text !== undefined) {
        const open = this.blocks.find((b) => b.id === this.streamingTextId);
        if (e.delta && open && open.kind === "agentText") {
          open.text += e.text;
        } else {
          const id = crypto.randomUUID();
          this.streamingTextId = e.delta ? id : null;
          this.blocks.push({ id, kind: "agentText", role: "assistant", text: e.text + (e.signedOut ? SIGN_IN : ""), startedAt: now, provider: this.agentProvider });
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
          this.agentTools.set(e.tool.id, id);
          this.blocks.push({ id, kind: "agentTool", toolName: e.tool.name, toolInput: e.tool.input, status: "running", startedAt: now });
        }
      } else if (e.result) {
        const block = this.blocks.find((b) => b.id === this.agentTools.get(e.result!.id));
        if (block && block.kind === "agentTool") {
          block.result = e.result.content;
          block.isError = e.result.isError;
          block.status = e.result.isError ? "error" : "success";
          if (e.result.pictures) void keepPictures(e.result.pictures).then((paths) => {
            block.pictures = paths;
            this.emit();
          });
        }
      } else if (e.steps) {
        // ACP plan update: the agent re-sends its whole plan, so replace the
        // trace-bar progress wholesale (the native path's count-based machinery
        // doesn't apply — ACP gives explicit per-step status).
        this.agentProgress = e.steps.length ? e.steps : null;
      } else if (e.usage) {
        // Accumulate the turn's usage into the session running total.
        const t = this.agentTokens ?? { input: 0, output: 0, costUsd: 0 };
        this.agentTokens = {
          input: t.input + e.usage.input,
          output: t.output + e.usage.output,
          costUsd: t.costUsd + (e.usage.costUsd ?? 0),
        };
        this.keptHour = !!e.usage.keptHour;
      } else if (e.context) {
        // Merge, don't replace: occupancy arrives on every message_start and the
        // window size only on the final result, so each event carries one half.
        // Replacing wholesale would blank the other half every time.
        const prev = this.agentContext;
        if (e.context.used) this.lastRequestAt = now;
        this.agentContext = {
          used: e.context.used ?? prev?.used ?? 0,
          window: e.context.window ?? prev?.window ?? 0,
        };
      } else if (e.commands) {
        this.agentCommands = e.commands;
        saveJSON(KEY.agentCommands(this.sessionId), e.commands);
      } else if (e.mcp) {
        this.agentMcp = e.mcp.without;
        void noteMcp(this.cwd, e.mcp.all);
      } else if (e.apiKey !== undefined) {
        this.agentApiKey = e.apiKey;
      } else if (e.limits) {
        noteLimits(this.turnAccount, e.limits);
      } else if (e.quota) {
        noteLimits(this.acpAccount, e.quota);
      } else if (e.compacted) {
        this.streamingTextId = null;
        this.rulesOwed = true;
        saveJSON(KEY.rulesOwed(this.sessionId), true);
        // Unknown until the next request reports it; the window stays the same.
        if (this.agentContext) this.agentContext = { ...this.agentContext, used: 0 };
        const before = e.compacted.before;
        this.blocks.push({
          id: crypto.randomUUID(),
          kind: "agentText",
          role: "assistant",
          text: `🗜 Conversation compacted${this.quietTurn ? " by OctoShell, as nothing happened here for a while" : ""}${before ? ` (it was ${before.toLocaleString()} tokens)` : ""}. The agent goes on from a summary of it, and its next turn shows the new size.`,
          startedAt: now,
          provider: this.agentProvider,
        });
      }
    }
    this.emit();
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

  /** Any tool still "running" — or approval still pending — means the turn ended
   *  (or was cancelled) before resolving; settle them so the UI isn't stuck. */
  private settleOpenBlocks(): void {
    for (const b of this.blocks) {
      if (b.kind === "agentTool" && b.status === "running") b.status = "error";
      if (b.kind === "agentApproval" && b.status === "pending") b.status = "denied";
    }
    this.asked.forEach((answer) => answer(false));
    this.asked.clear();
    this.agentTools.clear();
  }

  private onAgentDone(error?: string, code = 0): void {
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
      !this.upkeepTurn && // nothing to replay it on
      !this.resumeRetried
    ) {
      this.resumeRetried = true;
      this.agentSessionId = null;
      saveJSON(KEY.agent(this.sessionId), null);
      this.agentTools.clear();
      this.streamingTextId = null;
      this.sendToAgent(this.lastAgentPrompt, null);
      return;
    }

    if (code !== 0 && this.goOnElsewhere()) return;

    recordingStore.turnEnded(this.sessionId);
    this.agentBusy = false;
    this.takingOver = "";
    if (!this.upkeepTurn) this.agentTurns++;
    this.agentOrchestrated = false;
    this.streamingTextId = null;
    this.settleOpenBlocks();
    // Only surface stderr as an error block on a real failure — many CLIs (e.g.
    // gemini) print harmless warnings to stderr while exiting 0.
    const failed = code !== 0;
    if (failed && error) {
      const signedOut = this.agentProvider === "acp-codex" && /authentication required|not logged in|unauthorized/i.test(error);
      const signIn = !signedOut ? "" : this.lent ? "\n\nSign in to Codex in Settings, AI & accounts." : SIGN_IN;
      this.blocks.push({
        id: crypto.randomUUID(),
        kind: "agentText",
        role: "assistant",
        text: `⚠️ ${this.quietTurn ? "OctoShell could not compact the conversation: " : ""}${error}${signIn}`,
        startedAt: Date.now(),
        provider: this.agentProvider,
      });
    }
    this.giveBack();
    if (!this.upkeepTurn) {
      this.markTurnEnd(failed);
      this.compactLater();
    }
    // Only a whole piece of work is reviewed.
    if (failed || this.turnCancelled) this.reviewTask = null;
    // A message that waited for this turn was written expecting it to finish. If
    // it didn't, sending it anyway could build on work that isn't there, or burn
    // the whole queue against a usage limit.
    if ((failed || this.turnCancelled) && !this.takeOver && !this.quietTurn) this.agentQueue = hold(this.agentQueue);
    this.emit();

    if (this.runNextQueued()) return;

    // A dispatched task just finished cleanly: check it. It starts in this same
    // call, so whoever watches this agent never sees it idle in between.
    const reviewTask = this.reviewTask;
    this.reviewTask = null;
    if (reviewTask && this.cwd && this.checksOn()) void this.checkWork(reviewTask, this.workStart);

    if (this.quietTurn) return;
    // Ping the user if they've tabbed away — "fan out & walk away".
    const where = this.displayName || "OctoShell";
    const title = failed ? `🐙 ${where}: the agent stopped` : `🐙 ${where}: the agent finished`;
    notify(title, failed && error ? error : "The turn completed.");
    // ...and their phone, if one is subscribed. The desktop notification only
    // reaches someone at the desk, which is the one place this event is already
    // visible. Says WHAT happened and WHERE, never the report: the payload is
    // encrypted, but it still lands on a lock screen, and the detail is one tap
    // away in the app.
    // The scope setting is about being interrupted, and a phone is the most
    // interrupting of the two, so it answers to the same switch.
    if (notifyAllowed("agent")) {
      void invoke("push_notify", {
        title,
        body: failed ? "It stopped early — open OctoShell to see why." : "Open OctoShell to read the report.",
      }).catch(() => {
        /* nothing subscribed, or no network — never worth interrupting the turn */
      });
    }
    playSfx(failed ? "error" : "done");
  }

  /** Look at this conversation again just before Claude lets go of it. */
  private compactLater(): void {
    clearTimeout(this.idleTimer);
    if (this.agentProvider !== "claude" || !this.keptHour || (this.agentContext?.used ?? 0) < COMPACT_FROM) return;
    this.idleTimer = setTimeout(() => this.compactIdle(), Math.max(0, this.lastRequestAt + COMPACT_AFTER - Date.now()));
  }

  private compactIdle(): void {
    const { workspace, system } = settingsStore.getSnapshot();
    if (!workspace.idleCompact || this.disposed || !this.agentSessionId || this.agentProvider !== "claude") return;
    if (this.agentBusy || this.checking || this.errand?.holdsSession || this.agentQueue.length || this.review.getSnapshot().busy) return;
    const now = Date.now();
    const limits = currentLimits(limitsOf(accountKey(this.agentConfigDir, system.sandboxAgentCommands, "claude")), now / 1000);
    const worth = worthCompacting({
      now,
      lastRequestAt: this.lastRequestAt,
      kept: this.keptHour,
      tokens: this.agentContext?.used ?? 0,
      otherModel: this.turnModel !== this.agentModel,
      typedAt: this.typedAt,
      used: [limits?.session?.used, limits?.week?.used],
    });
    if (worth) this.startTurn("/compact", { quiet: true });
  }

  /** Shell commands may have run meanwhile, so the turn's last block is not
   *  always the feed's. */
  private markTurnEnd(failed: boolean): void {
    const at = Date.now();
    const mine = this.blocks.filter((b) => b.kind !== "command" && b.startedAt >= this.turnStartedAt);
    const last = mine[mine.length - 1];
    if (!last) return;
    last.turn = {
      how: this.turnCancelled ? "stopped" : failed ? "failed" : "finished",
      at,
      ms: at - this.turnStartedAt,
      tools: mine.filter((b) => b.kind === "agentTool").length,
    };
  }

  private checksOn(): boolean {
    const { checkTests, enabled } = settingsStore.getSnapshot().reviewAgent;
    return checkTests || enabled;
  }

  /** End the check that is running, and answer the task it was for. */
  private dropCheck(): string | null {
    const was = this.checking;
    if (!was) return null;
    this.checking = null;
    this.testsOwed = true;
    stopTests(was.id);
    return was.task;
  }

  /** Run the tests and put what they printed in the feed. Null when they are no
   *  longer wanted. */
  private async testsRun(id: string, command: string, wanted: () => boolean): Promise<{ passed: boolean; why: string } | null> {
    const cwd = this.cwd;
    const at = Date.now();
    const end = await runTests(id, cwd, command, wanted).catch((e) => ({ output: String(e), code: 1, timedOut: false }));
    if (!end || !wanted()) return null;
    const text = stripAnsi(end.output);
    const passed = end.code === 0;
    this.blocks.push({
      id, kind: "command", command, cwd, startedAt: at,
      status: passed ? "success" : "error", exitCode: end.code ?? undefined,
      outputText: text, frozenHtml: ansiToHtml(end.output),
    });
    return { passed, why: passed ? "" : whyFailed(end, text) };
  }

  /** Run the project's tests now, on no task's account. */
  async runProjectTests(): Promise<{ tests: "passed" | "failed" | "none" | "stopped"; command: string; why: string }> {
    const mine = { id: crypto.randomUUID(), task: "", command: "" };
    const wanted = () => this.checking === mine;
    this.checking = mine;
    this.emit();
    try {
      const command = await testsOf(this.cwd).catch(() => null);
      if (!command) return { tests: wanted() ? "none" : "stopped", command: "", why: "" };
      mine.command = command;
      this.emit();
      const ran = wanted() ? await this.testsRun(mine.id, command, wanted) : null;
      return { tests: !ran ? "stopped" : ran.passed ? "passed" : "failed", command, why: ran?.why ?? "" };
    } finally {
      if (wanted()) {
        this.checking = null;
        this.emit();
      }
    }
  }

  /** Check a finished task: the project's tests when it changed code, then the
   *  review agent when they pass and there is a new commit. */
  private async checkWork(task: string, start: Promise<WorkMark | null> | null): Promise<void> {
    const mine = { id: crypto.randomUUID(), task, command: "" };
    const wanted = () => this.checking === mine;
    const cwd = this.cwd;
    const { checkTests, enabled } = settingsStore.getSnapshot().reviewAgent;
    const result: TaskCheck = { tests: checkTests ? "skipped" : "off", command: "", why: "", review: enabled ? "no commit" : "off" };
    this.checking = mine;
    this.emit();
    try {
      const before = await start;
      const now = await markWork(cwd);
      if (!wanted()) return;
      if (checkTests && (this.testsOwed || !now || changed(before, now))) {
        const command = await testsOf(cwd).catch(() => null);
        if (!wanted()) return;
        result.tests = "none";
        if (command) {
          mine.command = result.command = command;
          this.emit();
          const ran = await this.testsRun(mine.id, command, wanted);
          if (!ran) return;
          this.testsOwed = !ran.passed;
          result.tests = ran.passed ? "passed" : "failed";
          if (!ran.passed) {
            result.why = ran.why;
            if (enabled) result.review = "held";
            notify(`🐙 ${this.displayName || "OctoShell"}: the tests failed`, `The agent finished, but ${command} did not pass.`);
            return;
          }
        }
      }
      const fresh = enabled && now ? await takeNewCommits(cwd, now.head) : null;
      if (!fresh) return;
      if (!wanted()) return fresh.release();
      result.review = "started";
      await this.startReviewPass(task, fresh, result.tests === "passed" ? result.command : null);
    } catch (e) {
      console.error("checking a finished task", e);
    } finally {
      if (wanted()) {
        this.checking = null;
        this.checked = result;
        this.emit();
      }
    }
  }

  /** Assemble and launch a review pass for the work just completed: the
   *  orchestrator's task prompt as context + a compact git orientation. Best-effort;
   *  an orientation-fetch failure still starts the review (the agent inspects git). */
  private async startReviewPass(context: string, fresh: NewCommits | null, tested: string | null): Promise<void> {
    const overview = [
      await fetchReviewOverview(this.cwd),
      fresh?.range && `NOT REVIEWED YET: the commits ${fresh.range}`,
      tested && `TESTS: \`${tested}\` just passed on this. Don't run it again.`,
    ].filter(Boolean).join("\n");
    await this.review.start({ contextPrompt: context, prompt: buildReviewPrompt(context, overview), cwd: this.cwd, onFailed: fresh?.release });
  }

  /** Manually (re)start the independent review agent on this session's diff — used
   *  by the orchestrator's `review` action and any "review this now" affordance.
   *  Same pass as the automatic one; no-op without a cwd (nothing to inspect). */
  async requestReview(): Promise<void> {
    if (!this.cwd) return;
    // Asked for, so it runs without a new commit too: on what is not committed.
    const now = await markWork(this.cwd);
    await this.startReviewPass(this.lastAgentPrompt ?? "", now && (await takeNewCommits(this.cwd, now.head)), null);
  }

  getBlocks(): Block[] {
    return this.blocks;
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

  dispose(): void {
    this.disposed = true;
    this.dropCheck();
    this.atPrompt();
    this.agentQueue = [];
    clearTimeout(this.leftTimer);
    clearTimeout(this.idleTimer);
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.unlisteners.forEach((u) => u());
    this.endShell();
    this.cancelAgent();
    if (isAcp(this.agentProvider) || this.codexOpen) this.resetAcpSession();
    this.review.dispose();
    this.offPalette();
    this.liveTerm.dispose();
    this.liveHost.remove();
  }
}
