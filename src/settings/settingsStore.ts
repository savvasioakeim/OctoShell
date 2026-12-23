// Shared app settings: the single source of truth for Claude Code profiles and
// the per-surface defaults (agents vs the orchestrator). A module singleton (like
// serviceStore) so the Settings page, the orchestrator sidebar, and every agent
// read/write one consistent set without prop-threading.

import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { KEY, loadJSON, saveJSON } from "../util/persist";
import type { AgentProvider } from "../agents/providers";
import type { GuardSettings } from "../agents/machineGuard";
import { readMcpPolicy, type McpPolicy } from "../agents/mcpPick";
import { migrateDispatchCap } from "../ai/accountRank";
import { NOTIFY_EVENTS, type NotifyAction, type NotifyEventId } from "../notifications/events";
import { DEFAULT_THEME, isKnownTheme } from "../util/theme";
import type { ContextOverride, ContextStrategy } from "../agents/contextStrategy";

/** Which CLI an account belongs to. A Claude account is a `CLAUDE_CONFIG_DIR`,
 *  a Codex account a `CODEX_HOME`; each holds its own login. */
export type AccountKind = "claude" | "codex";

/** An account = a named config dir with its own login (a profile). */
export interface Profile {
  id: string;
  name: string;
  configDir: string;
  /** Absent on profiles saved before Codex accounts existed: those are Claude. */
  provider?: AccountKind;
  /** May automatic dispatch pick this account? Absent = yes. Off keeps the
   *  account for when you choose it yourself (a shared one you want to spare). */
  autoAllowed?: boolean;
  /** Smart dispatch: how big the plan is, on the vendor's own scale. Absent =
   *  what the reported plan suggests (see accountRank.ts). */
  size?: number | null;
  /** Smart dispatch: positive spares this account, negative drains it first. */
  weight?: number | null;
  /** Smart dispatch: this account's own cap in percent; absent = the global one. */
  maxUsedPercent?: number | null;
}

export function accountKind(p: Profile): AccountKind {
  return p.provider ?? "claude";
}

/** The account kind a provider logs in with, or null when its profiles are not
 *  tied to one CLI (OpenCode, Cursor, Copilot: offered every profile, as before). */
export function accountKindFor(provider: AgentProvider): AccountKind | null {
  if (provider === "claude" || provider === "acp-claude") return "claude";
  if (provider === "acp-codex") return "codex";
  return null;
}

/** The profiles a provider can actually use. */
export function profilesFor(profiles: Profile[], provider: AgentProvider): Profile[] {
  const kind = accountKindFor(provider);
  return kind ? profiles.filter((p) => accountKind(p) === kind) : profiles;
}

/** When agents get OctoShell's task-steps protocol, which drives the progress
 *  bar over a tab's feed. "bigger" lets an errand of 1 to 3 obvious actions go
 *  without one; "off" sends no protocol and shows no bar. */
export type ProgressSteps = "always" | "bigger" | "off";

export interface AgentDefaults {
  provider: AgentProvider;
  model: string | null;
  profileId: string | null;
  /** Whether a new agent starts with approvals ON (it asks before Bash, Edit
   *  and Write) or OFF (`--dangerously-skip-permissions`). Defaults to ON: an
   *  agent that can run any command in your repository without asking is a
   *  choice a person should make, not one they inherit from an installer. A
   *  project that has been toggled keeps its own setting. */
  approval: boolean;
}
/** Smart dispatch: the orchestrator chooses, per NEW agent, which provider,
 *  account, model and effort it gets, from the model guide (src/ai/modelGuide.ts)
 *  and each account's live usage. An agent that already has a conversation
 *  keeps what it has; switching would throw its context away. Off = every
 *  agent runs with its tab's own pills, as before. */
export type DispatchTier = "cheap" | "standard" | "capable";
export type DispatchPreference = "cheapest" | "balanced" | "best";
export interface DispatchTiersSettings {
  enabled: boolean;
  /** How to weigh quality against usage when the guide leaves room. */
  preference: DispatchPreference;
  /** An account whose 5-hour or weekly window is past this (percent) is not
   *  picked for new work. Null = no cap: only a full account is skipped. */
  maxUsedPercent: number | null;
  /** When an agent hits a usage limit, carry the task over to another allowed
   *  account of the same provider that has room, instead of waiting. */
  moveOnLimit: boolean;
  /** In auto mode, the orchestrator moves itself to the best account when its
   *  own runs out, with a hand-off, instead of waiting for you. */
  moveSelfOnLimit: boolean;
  /** Your edited or re-researched guide; null = the built-in one. */
  guide: string | null;
  /** Model per rung, for an older reply that names a tier instead of a model.
   *  Claude aliases; kept from the first version of Smart dispatch. */
  ladder: Record<DispatchTier, string | null>;
}

export interface OrchestratorDefaults {
  /** Which CLI backs the orchestrator (claude / gemini). */
  provider: AgentProvider;
  model: string | null;
  profileId: string | null;
}

/** When OctoShell auto-removes a worktree (and its local folder). */
export type AutoCleanMode = "off" | "onApprove" | "onMerge";
/** Which native shell the PTY launches — an id from the backend's shell table
 *  (`platform().shells`): "powershell" | "cmd" | "wsl" on Windows, "zsh" |
 *  "bash" | "powershell" on macOS/Linux. The backend resolves an id this
 *  platform doesn't have to its default, so a workspace moved between machines
 *  keeps working. Empty (the default) means that platform default. */
export type DefaultShell = string;
/** How fast the PCB trace animations flow while agents work. */
export type TraceSpeed = "fast" | "normal" | "stealth" | "static";
/** The three columns of the workspace, as the layout setting names them:
 *  the project list, the terminal/feed panel, and the orchestrator chat. */
export type ColumnId = "projects" | "work" | "orchestrator";
/** Left to right. Always a permutation of the three, never fewer. */
export type ColumnOrder = [ColumnId, ColumnId, ColumnId];
/** Speech-to-text backend: the browser's free Web Speech API, or Whisper. */
export type SttEngine = "web" | "whisper";
/** Language to dictate in: a bare ISO code, or "auto" to follow the computer.
 *  Not the interface language — an English Windows is no reason to assume
 *  English speech, and the recogniser has to be told which one to expect. */
export type DictationLanguage = string;
/** Which side may interrupt you. "agents" is every dispatched agent (each
 *  one finishing, and each approval it waits on); "orchestrator" is the turn
 *  in the sidebar landing, which on a fanned-out run is one ping instead of
 *  five. "all" is both, "off" is neither. */
export type NotifyScope = "all" | "agents" | "orchestrator" | "off";

/** How the phone companion is exposed to the internet.
 *
 *  "quick" needs nothing but cloudflared and gives a random address that dies
 *  with the session. "named" is a tunnel you created in Cloudflare's dashboard:
 *  the address is yours and stays put, which is the only way an app saved to a
 *  phone's home screen still works tomorrow. */
export interface MobileSettings {
  mode: "quick" | "named";
  /** A tunnel token typed in Settings and not yet saved. Only for "named".
   *
   *  Never stored here: `saveTunnelToken` moves it to the OS keychain and
   *  clears it, and the backend reads it from there when the tunnel starts.
   *  So it stays out of localStorage and out of a workspace export. */
  token: string;
  /** A token is saved in the keychain. Only this flag is stored. */
  tokenSaved: boolean;
  /** The public hostname routed to that tunnel, e.g. mobile.example.com. */
  hostname: string;
  /** Port the companion binds to in "named" mode — must match the dashboard's
   *  ingress, because dashboard ingress ignores --url. */
  port: number;
  /** Also listen on the local network, so a phone on the same WiFi can reach it
   *  without any tunnel. Off by default: it widens exposure from this machine to
   *  everyone on the network. */
  lan: boolean;
  /** Let the phone send new tasks to agents, not just read and approve.
   *
   *  Off by default and deliberately separate from sharing itself: reading is a
   *  window onto the machine, this is a hand on it. Whoever holds the access code
   *  can then make an agent run code here. */
  allowDispatch: boolean;
}

export interface WorkspaceSettings {
  /** The orchestrator isolates each dispatched task in its own git worktree. */
  orchestratorWorktrees: boolean;
  /** When to auto-delete a finished worktree. */
  autoClean: AutoCleanMode;
  /** Branch new worktrees are created from ("" = the main worktree's HEAD). */
  baseBranch: string;
  /** Copy `.env*` files into a freshly-created worktree. */
  copyEnv: boolean;
  /** Copy the base repo's installed dependency dirs (node_modules, vendor, …) into
   *  a freshly-created worktree, so its dev server / tests run without a reinstall.
   *  A git worktree never inherits these. */
  copyDeps: boolean;
  /** When a project's port is held by a process OctoShell did not start, start
   *  the server on the next free port and say so, instead of stopping that
   *  process. On by default, so an agent's server never stops yours or another
   *  session's. Off = the original "newest start wins" behaviour. */
  keepForeignServers: boolean;
  /** Where new worktrees are created, relative to the repository root. `{repo}`
   *  stands for the repo's folder name, so `../{repo}--wt` puts them in a sibling
   *  folder instead of inside the working tree. Empty = the built-in default,
   *  `.octoshell/worktrees`. */
  worktreeRoot: string;
  /** A command to run once in a freshly-created worktree, after the .env and
   *  dependency copies. `{path}` stands for the worktree's directory. Empty =
   *  nothing runs. Failures are logged, never fatal — the worktree is already
   *  usable by the time this runs. */
  postWorktreeCommand: string;
  /** Merge a PR on GitHub (`gh pr merge --merge`) once every box in its manual
   *  testing QA tab is ticked, and only while its head is still the commit that
   *  was tested. Off by default: merging is outward, and a person should say so. */
  manualTestAutoMerge: boolean;
  /** macOS: tell agents to stay out of the folders the OS guards (other apps'
   *  containers, Mail, Music, Pictures). OctoShell is the responsible process for
   *  everything it spawns, so an agent wandering in there makes the OS show a
   *  permission prompt with OctoShell's name on it, once per folder. Off: the
   *  agent may go anywhere and you answer the prompts. */
  guardProtectedFolders: boolean;
  /** Ports to always show in the Ports panel (even when free), on top of whatever
   *  is actually listening. The "basic ports we use", editable by the user. */
  trackedPorts: number[];
  /** Which native shell the terminal launches. */
  defaultShell: DefaultShell;
}
export interface AppearanceSettings {
  /** Monospace font family for the terminal/feed ("" = theme default). */
  fontFamily: string;
  /** Root font size in px. Every rem-based size in the app scales from it,
   *  so this is the one knob for "make the whole UI bigger". */
  fontSize: number;
  /** A Shiki/VS Code theme id — the window's colours and the code
   *  highlighting both come from it. See util/theme.ts. */
  theme: string;
  /** PCB trace animation speed. */
  traceSpeed: TraceSpeed;
  /** Which column each of the three panels sits in, left to right. */
  columns: ColumnOrder;
  /** The thin line under each tab's input (model, context, limits, branch,
   *  machine pressure), and its short form in the orchestrator header. */
  statusRow: boolean;
}
/** One row of Settings → Notifications: what a given event does. */
export interface NotifyEventSettings {
  action: NotifyAction;
  /** `bundled:<name>` · `system:<label>` · `custom` · `none`. */
  sound: string;
  /** Used when `sound` is "custom". */
  customSoundPath?: string;
  /** Say it even while OctoShell is the focused window. Off for almost
   *  everything: what is being announced is already on screen. */
  whenFocused?: boolean;
}
/** Desktop notifications: OS banners + sounds, one row per event.
 *  The shape mirrors the Claude Notifications VS Code extension so the two
 *  read the same way (and so a host can turn one of them off wholesale). */
export interface NotificationSettings {
  /** Master switch. Nothing is announced while this is on. */
  muted: boolean;
  /** 0-100, applied to every sound (the OS master volume still applies). */
  volume: number;
  /** Allow banners while the window is focused for events that ask for it.
   *  Off = a focused window only ever gets sounds. */
  bannerWhenFocused: boolean;
  events: Record<NotifyEventId, NotifyEventSettings>;
  /** Which side may interrupt you at all (agents, the orchestrator, both,
   *  neither). Checked before the per-event row; the phone push and the
   *  taskbar dot answer to it too. */
  scope: NotifyScope;
  /** The "While you were away" card after 15 min out of focus, and a recap
   *  under any turn that ran over 5 min. Each recap is one `/recap` call. */
  recaps: boolean;
}
export interface SystemSettings {
  /** Max terminal output lines kept per command block before trimming. */
  scrollback: number;
  /** Run ACP agents' shell commands inside a Docker sandbox (host isolation)
   *  instead of directly on the host. Off by default (needs a Docker daemon). */
  sandboxAgentCommands: boolean;
  /** At launch: back where you left off, or a fresh view (projects and
   *  history come back either way). */
  onLaunch: "resume" | "fresh";
  /** Dev servers that were running when OctoShell closed: ask, restart them,
   *  or leave them stopped. Nothing starts by itself unless this is restart. */
  devServers: "ask" | "restart" | "stop";
  /** Agents and machine load: how many run at once and when new turns wait for
   *  room. Read through `readGuard`, which fills in what's missing. */
  agents?: Partial<GuardSettings>;
  /** Which MCP servers agent tabs start with, and whether an agent may load
   *  more on its own. Fixed at the first launch that has this setting. */
  agentMcp?: McpPolicy;
}
/** The automated review agent: a second agent that vets each coding agent's diff
 *  (with the orchestrator's task context) BEFORE QA is ever offered. Distinct from
 *  QA mode (the human acceptance window). */
export interface ReviewAgentSettings {
  /** Master switch — when off, no review agents ever spawn. */
  enabled: boolean;
  /** Which CLI backs the review agent (same provider list as coding agents). */
  provider: AgentProvider;
  /** Selected model (null = provider default). */
  model: string | null;
  /** Selected profile (a Claude Code CLAUDE_CONFIG_DIR account); null = home
   *  default. Lets the reviewer run under a different account than the coder. */
  profileId: string | null;
  /** A turn that ends on `STATUS: DONE` counts as done only once the project's
   *  Tests command (Project scripts) passes in its folder. Off by default. */
  doneGate: boolean;
  /** After a manual-testing pass is built, an agent on this provider and model
   *  turns each PR's points into checks, OctoShell runs them, and ticks the
   *  points they prove. Never marks a PR tested. Off by default. */
  autoQa: boolean;
}

/** Local LLM (Ollama) integration: the base endpoint plus the shared generation
 *  knobs applied when an agent runs on a local model. Model *assignment* stays on
 *  each surface's provider/model picker (pick the `Local · Ollama (ACP)` provider);
 *  these are the connection + inference defaults. */
export interface OllamaSettings {
  /** Ollama HTTP endpoint (default http://localhost:11434). */
  baseUrl: string;
  /** Context window (num_ctx) for local runs, in tokens. */
  contextWindow: number;
  /** Sampling temperature (0 = strict/deterministic … 1 = creative). */
  temperature: number;
}

export interface SettingsState {
  profiles: Profile[];
  agent: AgentDefaults;
  orchestrator: OrchestratorDefaults;
  /** Global rules appended to the orchestrator and every agent's instructions. */
  globalRules: string;
  /** Per-task model/effort tiers the orchestrator may pick for a dispatch. */
  dispatchTiers: DispatchTiersSettings;
  /** Session $ spend brake (null = off). Stops everything when exceeded. */
  spendLimitUsd: number | null;
  /** Minutes an agent's question waits before the agent goes with its best
   *  guess (null = wait until you answer, however long that takes). */
  questionTimeoutMin: number | null;
  /** Speech-to-text engine for the mic button (default: free Web Speech API). */
  sttEngine: SttEngine;
  /** Which downloaded Whisper model dictation runs on, when the engine is
   *  Whisper. Only meaningful once that model is actually on disk. */
  whisperModel: string;
  /** Language the Web Speech engine is asked to recognise ("auto" = the
   *  computer's). Whisper detects the spoken language on its own. */
  dictationLanguage: DictationLanguage;
  workspace: WorkspaceSettings;
  appearance: AppearanceSettings;
  notifications: NotificationSettings;
  system: SystemSettings;
  /** Automated pre-QA review agent (global). */
  reviewAgent: ReviewAgentSettings;
  /** Local LLM (Ollama) connection + inference defaults. */
  ollama: OllamaSettings;
  /** MCP server names the ORCHESTRATOR is allowed to use (from the user's Claude
   *  config). Empty = planner-only (no MCP loaded). Ticked per server in Settings
   *  → MCP access; only their tools are pre-approved, never file/Bash tools. */
  orchestratorMcp: string[];
  /** Skill names the user has switched OFF for agents. Sent as `skillOverrides`
   *  in the CLI's `--settings`, which stops a skill being offered to the model
   *  without uninstalling it. Empty = every installed skill is available. */
  skillsOff: string[];
  /** Look for a new release on launch and once a day. The prompt's "Don't ask
   *  again" turns this off; Settings is where it comes back, along with a manual
   *  check — so declining once is never a one-way door. */
  autoUpdateCheck: boolean;
  /** Give the orchestrator READ-ONLY inspection tools (Read/Grep/Glob + a git/gh/ls
   *  read-only Bash allowlist) so it can verify state instead of guessing. Never
   *  Edit/Write or unrestricted Bash — code is written only by dispatched agents. */
  orchestratorReadonly: boolean;
  /** Workspace memory: semantic recall over past reports/reviews/dispatches. */
  memory: MemorySettings;
  /** Phone companion exposure. */
  mobile: MobileSettings;
  /** Extra environment variable NAMES to take from the login shell, beyond the
   *  built-in infrastructure allowlist. Names only; the values never leave the
   *  shell. This is how a token an MCP server needs gets in, as a decision. */
  envVars: string[];
  /** When agents compact their conversation (Settings → Context strategy). */
  contextStrategy: ContextStrategy;
  /** Per account and model, keyed by `contextKey`. */
  contextOverrides: Record<string, ContextOverride>;
  /** Task-steps protocol for every project; a project's own setting wins. */
  progressSteps: ProgressSteps;
}

export interface MemorySettings {
  /** Off by default: the first use downloads ~90 MB of model weights, and the
   *  index costs resident RAM. Both should be the user's choice, not a surprise. */
  enabled: boolean;
  /** Memories older than this are deleted. The primary bound on RAM — and a
   *  quality control, since stale history misleads more than it helps. */
  retentionMonths: number;
  /** How many memories are injected into the orchestrator's context. */
  topK: number;
}

/** The installed app's phone port. A build with another bundle id (the test
 *  build) has its own default, taken at startup by `adoptPhonePort`. */
const MAIN_PHONE_PORT = 8787;
let phonePortDefault = MAIN_PHONE_PORT;

/** This build's phone port default (`phonePortDefault` from `runtime_paths`). */
export function defaultPhonePort(): number {
  return phonePortDefault;
}

const DEFAULT_MOBILE: MobileSettings = {
  // Quick by default: it works with nothing configured, and its address dying
  // with the session is a security property, not a shortcoming.
  mode: "quick",
  token: "",
  tokenSaved: false,
  hostname: "",
  port: MAIN_PHONE_PORT,
  lan: false,
  allowDispatch: false,
};

const DEFAULT_WORKSPACE: WorkspaceSettings = {
  orchestratorWorktrees: true,
  autoClean: "onMerge",
  baseBranch: "",
  copyEnv: true,
  copyDeps: true,
  keepForeignServers: true,
  worktreeRoot: "",
  postWorktreeCommand: "",
  manualTestAutoMerge: false,
  guardProtectedFolders: true,
  trackedPorts: [3000, 5173, 1420, 8080, 4000],
  // Empty: this platform's own default (PowerShell on Windows, zsh on macOS),
  // so a fresh profile on a Mac with pwsh installed doesn't open PowerShell.
  defaultShell: "",
};
/** One-time fixes to stored workspace settings. Every settings change saves
 *  every key, so a stored value can be an old default nobody picked. */
function migrateWorkspace(w: WorkspaceSettings): WorkspaceSettings {
  // "Never stop a server OctoShell didn't start" became the default once
  // OctoShell could see servers on IPv6 (which it would otherwise stop).
  if (!loadJSON<boolean>(KEEP_FOREIGN_MIGRATED, false)) {
    saveJSON(KEEP_FOREIGN_MIGRATED, true);
    if (!w.keepForeignServers) {
      w = { ...w, keepForeignServers: true };
      saveJSON(KEY.workspaceSettings, w);
    }
  }
  return w;
}
const KEEP_FOREIGN_MIGRATED = "octoshell.migrated.keepForeignServers";
const DISPATCH_CAP_MIGRATED = "octoshell.migrated.dispatchNoCap";

/** Sensible claude aliases; other providers fall back to the tab's own model. */
const DEFAULT_DISPATCH_TIERS: DispatchTiersSettings = {
  enabled: false,
  preference: "balanced",
  maxUsedPercent: null,
  moveOnLimit: true,
  moveSelfOnLimit: false,
  guide: null,
  ladder: { cheap: "haiku", standard: "sonnet", capable: "opus" },
};
/** Root font size bounds. The low end still fits the sidebar labels; the high
 *  end is where a 1280px window stops holding three columns. */
export const FONT_SIZE_MIN = 13;
export const FONT_SIZE_MAX = 22;
/** 17px matches the user's VS Code and is what styles.css has always set. */
export const FONT_SIZE_DEFAULT = 17;

export const DEFAULT_COLUMNS: ColumnOrder = ["projects", "work", "orchestrator"];

const DEFAULT_APPEARANCE: AppearanceSettings = {
  fontFamily: "",
  fontSize: FONT_SIZE_DEFAULT,
  theme: DEFAULT_THEME,
  traceSpeed: "normal",
  columns: DEFAULT_COLUMNS,
  statusRow: true,
};
/** Defaults come from the event catalogue, so adding an event there is enough. */
const DEFAULT_NOTIFICATIONS: NotificationSettings = {
  muted: false,
  volume: 50,
  bannerWhenFocused: false,
  events: Object.fromEntries(
    NOTIFY_EVENTS.map((e) => [e.id, { action: e.action, sound: e.sound }]),
  ) as Record<NotifyEventId, NotifyEventSettings>,
  // Everything, as before this setting existed: a workspace that never touches
  // it keeps the behaviour it already had.
  scope: "all",
  recaps: true,
};
const NOTIFY_SCOPES: NotifyScope[] = ["all", "agents", "orchestrator", "off"];

/** Persisted settings over the defaults, per event, so an event added in a later
 *  version arrives configured instead of undefined.
 *
 *  Two shapes live under this key: the scope-only `{ scope }` the scope setting
 *  first shipped with, and the per-event table (`muted`, `volume`, `events`, ...)
 *  without a scope. Either one, or both merged, reads back with every stored
 *  value kept as it was. Only what was never stored takes today's default. */
function mergeNotifications(saved: Partial<NotificationSettings>): NotificationSettings {
  const events = { ...DEFAULT_NOTIFICATIONS.events };
  for (const e of NOTIFY_EVENTS) {
    const s = saved.events?.[e.id];
    if (s) events[e.id] = { ...events[e.id], ...s };
  }
  const scope = NOTIFY_SCOPES.includes(saved.scope as NotifyScope) ? (saved.scope as NotifyScope) : DEFAULT_NOTIFICATIONS.scope;
  return { ...DEFAULT_NOTIFICATIONS, ...saved, events, scope };
}

/** Repair a persisted column order. A dropped, duplicated or unknown id would
 *  otherwise hide a whole panel with no way back to it from the UI, so anything
 *  missing is appended in its default position. */
export function normalizeColumns(saved: unknown): ColumnOrder {
  const list = Array.isArray(saved) ? saved : [];
  const seen: ColumnId[] = [];
  for (const id of list) {
    if (DEFAULT_COLUMNS.includes(id as ColumnId) && !seen.includes(id as ColumnId)) seen.push(id as ColumnId);
  }
  for (const id of DEFAULT_COLUMNS) if (!seen.includes(id)) seen.push(id);
  return seen as ColumnOrder;
}
const DEFAULT_SYSTEM: SystemSettings = { scrollback: 1000, sandboxAgentCommands: false, onLaunch: "resume", devServers: "ask" };
const DEFAULT_MEMORY: MemorySettings = { enabled: false, retentionMonths: 6, topK: 6 };
const DEFAULT_REVIEW_AGENT: ReviewAgentSettings = {
  enabled: false,
  provider: "claude",
  model: null,
  profileId: null,
  doneGate: false,
  autoQa: false,
};
const DEFAULT_OLLAMA: OllamaSettings = {
  baseUrl: "http://localhost:11434",
  contextWindow: 8192,
  temperature: 0.2,
};

/** Keep a persisted or typed font size inside the usable range, and integral.
 *  A 4px UI is not a preference, it is a locked door. */
function clampFontSize(px: number | undefined): number {
  const n = Math.round(Number(px));
  if (!Number.isFinite(n)) return FONT_SIZE_DEFAULT;
  return Math.max(FONT_SIZE_MIN, Math.min(FONT_SIZE_MAX, n));
}

class SettingsStore {
  private state: SettingsState;
  private listeners = new Set<() => void>();
  /** A token from localStorage that the keychain doesn't have yet. */
  private legacyToken: string | null = null;
  /** `mobile.token` was typed and hasn't been saved. */
  private tokenDirty = false;

  constructor() {
    this.state = {
      profiles: loadJSON<Profile[]>(KEY.aiProfiles, []),
      agent: (() => {
        const saved = loadJSON<AgentDefaults>(KEY.agentDefaults, {
          provider: "claude",
          model: null,
          profileId: null,
          approval: true,
        });
        // A workspace saved before `approval` existed has no value for it, and
        // that absence must not read as "off": fall back to asking.
        return { ...saved, approval: saved.approval ?? true };
      })(),
      // Seed the orchestrator default from the older standalone orchestrator keys
      // (model/profile) so existing setups carry over.
      // Seed from the older standalone keys, then overlay the persisted object.
      // Typed Partial so an older persisted blob (pre-provider) leaves the
      // "claude" default in place instead of resolving to undefined.
      orchestrator: {
        provider: "claude",
        model: loadJSON<string | null>(KEY.aiModel, null),
        profileId: loadJSON<string | null>(KEY.aiProfile, null),
        ...loadJSON<Partial<OrchestratorDefaults>>(KEY.orchestratorDefaults, {}),
      },
      globalRules: loadJSON<string>(KEY.globalRules, ""),
      spendLimitUsd: loadJSON<number | null>(KEY.spendLimit, null),
      questionTimeoutMin: loadJSON<number | null>(KEY.questionTimeout, null),
      sttEngine: loadJSON<SttEngine>(KEY.sttEngine, "web"),
      // "small" is the smallest size that holds up outside English, which is the
      // trade-off most people want without having to think about it.
      whisperModel: loadJSON<string>(KEY.whisperModel, "small"),
      dictationLanguage: loadJSON<DictationLanguage>(KEY.dictationLanguage, "auto"),
      // Merge persisted over defaults so a new field added later is filled in.
      workspace: migrateWorkspace({ ...DEFAULT_WORKSPACE, ...loadJSON<Partial<WorkspaceSettings>>(KEY.workspaceSettings, {}) }),
      appearance: (() => {
        const saved = { ...DEFAULT_APPEARANCE, ...loadJSON<Partial<AppearanceSettings>>(KEY.appearanceSettings, {}) };
        // Validate what came off disk: a theme id that no longer exists (Shiki
        // dropped it, or the file was edited) would leave the app with the
        // stylesheet palette and no way to tell why.
        //
        // The default theme also changed name. It used to be stored as the VS
        // Code theme the app was drawn alongside, while what it actually painted
        // was our own palette; now that we ship themes under our own names it is
        // "octo". Without this line everyone already running the app would be
        // moved onto the derived Palenight instead, which is a different window.
        const theme = saved.theme === "material-theme-palenight" ? DEFAULT_THEME : saved.theme;
        return {
          ...saved,
          theme: isKnownTheme(theme) ? theme : DEFAULT_THEME,
          fontSize: clampFontSize(saved.fontSize),
          columns: normalizeColumns(saved.columns),
        };
      })(),
      // One stored object for both: the per-event table and the scope share the
      // "octoshell.settings.notifications" key, so a value saved by either side
      // is read back here unchanged.
      notifications: mergeNotifications(loadJSON<Partial<NotificationSettings>>(KEY.notifications, {})),
      system: (() => {
        const saved = loadJSON<Partial<SystemSettings>>(KEY.systemSettings, {});
        const sys: SystemSettings = { ...DEFAULT_SYSTEM, ...saved };
        // Set once: an install from before this setting keeps every configured
        // MCP server; a new one starts with only OctoShell's own tools.
        if (!saved.agentMcp) {
          sys.agentMcp = readMcpPolicy(undefined, loadJSON<boolean>(KEY.onboardingDone, false));
          saveJSON(KEY.systemSettings, sys);
        }
        return sys;
      })(),
      reviewAgent: { ...DEFAULT_REVIEW_AGENT, ...loadJSON<Partial<ReviewAgentSettings>>(KEY.reviewAgent, {}) },
      ollama: { ...DEFAULT_OLLAMA, ...loadJSON<Partial<OllamaSettings>>(KEY.ollamaSettings, {}) },
      orchestratorMcp: loadJSON<string[]>(KEY.orchestratorMcp, []),
      skillsOff: loadJSON<string[]>(KEY.skillsOff, []),
      autoUpdateCheck: loadJSON<boolean>(KEY.autoUpdateCheck, true),
      orchestratorReadonly: loadJSON<boolean>(KEY.orchestratorReadonly, true),
      dispatchTiers: (() => {
        const saved = loadJSON<Partial<DispatchTiersSettings>>(KEY.dispatchTiers, {});
        const done = loadJSON<boolean>(DISPATCH_CAP_MIGRATED, false);
        const migrated = migrateDispatchCap(saved, done);
        // Written now: the flag below means it won't run a second time.
        if (migrated !== saved) saveJSON(KEY.dispatchTiers, migrated);
        if (!done) saveJSON(DISPATCH_CAP_MIGRATED, true);
        return { ...DEFAULT_DISPATCH_TIERS, ...migrated };
      })(),
      memory: { ...DEFAULT_MEMORY, ...loadJSON<Partial<MemorySettings>>(KEY.memorySettings, {}) },
      mobile: (() => {
        const saved = loadJSON<Partial<MobileSettings>>(KEY.mobileSettings, {});
        // Builds before the keychain kept the token here in plain text. Hold it
        // until the keychain has it (`migrateTunnelToken`), then drop it.
        if (typeof saved.token === "string" && saved.token.trim()) this.legacyToken = saved.token.trim();
        return { ...DEFAULT_MOBILE, ...saved, token: "" };
      })(),
      envVars: loadJSON<string[]>(KEY.envVars, []),
      contextStrategy: loadJSON<ContextStrategy>(KEY.contextStrategy, "default"),
      contextOverrides: loadJSON<Record<string, ContextOverride>>(KEY.contextOverrides, {}),
      progressSteps: loadJSON<ProgressSteps>(KEY.progressSteps, "bigger"),
    };
    // Push the persisted sandbox flag to the backend once at startup so the ACP
    // terminal routing matches the UI from the first turn (fire-and-forget).
    this.pushSandbox();
    this.pushEnvVars();
    this.migrateTunnelToken();
  }

  /** Move a token saved by an older build into the keychain, once. Until that
   *  works it stays where it was, so a failed keychain never loses it. */
  private migrateTunnelToken(): void {
    const token = this.legacyToken;
    if (!token) return;
    invoke("tunnel_token_set", { token })
      .then(() => {
        this.legacyToken = null;
        this.setMobile({ tokenSaved: true });
      })
      .catch((e) => console.warn("tunnel token stays in localStorage until the keychain works", e));
  }

  /** Save a typed tunnel token to the keychain and clear it here. Call on the
   *  field's blur; starting the tunnel calls it too. An empty field changes
   *  nothing (use `forgetTunnelToken` to remove a saved one). */
  async saveTunnelToken(): Promise<void> {
    if (!this.tokenDirty) return;
    const token = this.state.mobile.token.trim();
    if (!token) {
      this.tokenDirty = false;
      return;
    }
    await invoke("tunnel_token_set", { token });
    this.legacyToken = null;
    // Clear the field unless it changed again while the keychain was busy.
    if (this.state.mobile.token.trim() === token) {
      this.tokenDirty = false;
      this.setMobile({ token: "", tokenSaved: true });
    } else {
      this.setMobile({ tokenSaved: true });
    }
  }

  /** Remove the saved tunnel token from the keychain. */
  async forgetTunnelToken(): Promise<void> {
    await invoke("tunnel_token_set", { token: "" });
    this.tokenDirty = false;
    this.legacyToken = null;
    this.setMobile({ token: "", tokenSaved: false });
  }

  /** The token `tunnel_start` should be handed, after saving a typed one.
   *  Normally null: the backend reads the keychain itself. Only when the
   *  keychain can't be written does the token travel with the call. */
  async tunnelTokenForStart(): Promise<string | null> {
    try {
      await this.saveTunnelToken();
    } catch (e) {
      console.warn("could not save the tunnel token to the keychain", e);
      return this.state.mobile.token.trim() || this.legacyToken;
    }
    return this.legacyToken;
  }

  /** Mirror the global sandbox flag to the Rust `SandboxConfig` so acp.rs routes
   *  terminal commands accordingly. Fire-and-forget (harmless before Tauri is up). */
  /** Ask the backend to take these named variables from the login shell. Startup
   *  adoption only covers the built-in allowlist (no credentials), so this runs
   *  as soon as settings load — still long before anything is spawned. */
  private pushEnvVars(): void {
    if (!this.state.envVars.length) return;
    invoke("adopt_env_vars", { names: this.state.envVars }).catch(() => {});
  }

  private pushSandbox(): void {
    invoke("set_sandbox_enabled", { enabled: this.state.system.sandboxAgentCommands }).catch(() => {});
  }

  getSnapshot = (): SettingsState => this.state;
  subscribe = (cb: () => void): (() => void) => {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  };

  private commit(next: SettingsState): void {
    this.state = next;
    saveJSON(KEY.envVars, next.envVars);
    saveJSON(KEY.aiProfiles, next.profiles);
    saveJSON(KEY.agentDefaults, next.agent);
    saveJSON(KEY.orchestratorDefaults, next.orchestrator);
    saveJSON(KEY.globalRules, next.globalRules);
    saveJSON(KEY.spendLimit, next.spendLimitUsd);
    saveJSON(KEY.questionTimeout, next.questionTimeoutMin);
    saveJSON(KEY.sttEngine, next.sttEngine);
    saveJSON(KEY.whisperModel, next.whisperModel);
    saveJSON(KEY.dictationLanguage, next.dictationLanguage);
    saveJSON(KEY.workspaceSettings, next.workspace);
    saveJSON(KEY.appearanceSettings, next.appearance);
    saveJSON(KEY.notifications, next.notifications);
    saveJSON(KEY.systemSettings, next.system);
    saveJSON(KEY.reviewAgent, next.reviewAgent);
    saveJSON(KEY.ollamaSettings, next.ollama);
    saveJSON(KEY.orchestratorMcp, next.orchestratorMcp);
    saveJSON(KEY.skillsOff, next.skillsOff);
    saveJSON(KEY.autoUpdateCheck, next.autoUpdateCheck);
    saveJSON(KEY.orchestratorReadonly, next.orchestratorReadonly);
    saveJSON(KEY.dispatchTiers, next.dispatchTiers);
    saveJSON(KEY.memorySettings, next.memory);
    // The token itself is never stored, except one an older build left here
    // that the keychain hasn't taken yet.
    saveJSON(KEY.mobileSettings, { ...next.mobile, token: this.legacyToken ?? undefined });
    saveJSON(KEY.contextStrategy, next.contextStrategy);
    saveJSON(KEY.contextOverrides, next.contextOverrides);
    saveJSON(KEY.progressSteps, next.progressSteps);
    this.listeners.forEach((l) => l());
  }

  setContextStrategy(strategy: ContextStrategy): void {
    this.commit({ ...this.state, contextStrategy: strategy });
  }

  setProgressSteps(mode: ProgressSteps): void {
    this.commit({ ...this.state, progressSteps: mode });
  }

  /** Change one account and model's overrides; an undefined field goes back to
   *  following the global choice, and an empty override is dropped. */
  setContextOverride(key: string, patch: ContextOverride): void {
    const next: ContextOverride = { ...this.state.contextOverrides[key], ...patch };
    for (const k of Object.keys(next) as (keyof ContextOverride)[]) if (next[k] === undefined) delete next[k];
    const all = { ...this.state.contextOverrides };
    if (Object.keys(next).length) all[key] = next;
    else delete all[key];
    this.commit({ ...this.state, contextOverrides: all });
  }

  setOrchestratorReadonly(on: boolean): void {
    this.commit({ ...this.state, orchestratorReadonly: on });
  }

  setDispatchTiers(patch: Partial<DispatchTiersSettings>): void {
    this.commit({ ...this.state, dispatchTiers: { ...this.state.dispatchTiers, ...patch } });
  }

  setNotifyScope(scope: NotifyScope): void {
    this.commit({ ...this.state, notifications: { ...this.state.notifications, scope } });
  }

  setMobile(patch: Partial<MobileSettings>): void {
    if (patch.token) this.tokenDirty = true;
    this.commit({ ...this.state, mobile: { ...this.state.mobile, ...patch } });
    if (patch.port !== undefined) this.pushPhonePort();
  }

  /** Take this build's phone port default, then tell the backend the port in
   *  effect. A saved port always wins. Only a build that never saved one takes
   *  the default, which in the installed app is the 8787 it already has. */
  adoptPhonePort(port: number): void {
    phonePortDefault = port;
    const saved = loadJSON<Partial<MobileSettings>>(KEY.mobileSettings, {}).port;
    if (saved === undefined && this.state.mobile.port !== port) this.setMobile({ port });
    else this.pushPhonePort();
  }

  /** Mirror the phone port in effect to the backend, for `runtime_paths`.
   *  Fire-and-forget, like `pushSandbox`. */
  private pushPhonePort(): void {
    invoke("set_phone_port", { port: this.state.mobile.port }).catch(() => {});
  }

  /** Replace the opt-in variable list. Adoption is additive within a run: a name
   *  removed here stops being taken at the NEXT launch, because a variable
   *  already in this process cannot be un-inherited by the children it spawned. */
  setEnvVars(names: string[]): void {
    const clean = [...new Set(names.map((n) => n.trim()).filter(Boolean))];
    this.commit({ ...this.state, envVars: clean });
    this.pushEnvVars();
  }

  setMemory(patch: Partial<MemorySettings>): void {
    this.commit({ ...this.state, memory: { ...this.state.memory, ...patch } });
  }

  addProfile(name: string, configDir: string, provider: AccountKind = "claude"): Profile {
    const p: Profile = { id: crypto.randomUUID(), name, configDir, provider };
    this.commit({ ...this.state, profiles: [...this.state.profiles, p] });
    return p;
  }

  setProfile(id: string, patch: Partial<Omit<Profile, "id">>): void {
    this.commit({ ...this.state, profiles: this.state.profiles.map((p) => (p.id === id ? { ...p, ...patch } : p)) });
  }

  /** First run with Codex support: offer the Codex homes this machine already has
   *  (`~/.codex-*` and `~/.codex`), once. Deleting one afterwards sticks. */
  async seedCodexAccounts(home: string): Promise<void> {
    if (!home || loadJSON<boolean>(KEY.codexSeeded, false)) return;
    saveJSON(KEY.codexSeeded, true);
    if (this.state.profiles.some((p) => accountKind(p) === "codex")) return;
    let names: string[] = [];
    try {
      names = await invoke<string[]>("list_codex_homes", { home });
    } catch {
      return;
    }
    for (const dir of names) {
      const name = dir.split(/[\\/]/).filter(Boolean).pop() || "codex";
      this.addProfile(name, dir, "codex");
    }
  }

  removeProfile(id: string): void {
    const { agent, orchestrator } = this.state;
    this.commit({
      ...this.state,
      profiles: this.state.profiles.filter((p) => p.id !== id),
      agent: agent.profileId === id ? { ...agent, profileId: null } : agent,
      orchestrator: orchestrator.profileId === id ? { ...orchestrator, profileId: null } : orchestrator,
    });
  }

  setAgentDefaults(patch: Partial<AgentDefaults>): void {
    this.commit({ ...this.state, agent: { ...this.state.agent, ...patch } });
  }
  setOrchestratorDefaults(patch: Partial<OrchestratorDefaults>): void {
    this.commit({ ...this.state, orchestrator: { ...this.state.orchestrator, ...patch } });
  }
  setGlobalRules(rules: string): void {
    this.commit({ ...this.state, globalRules: rules });
  }
  setSpendLimit(usd: number | null): void {
    this.commit({ ...this.state, spendLimitUsd: usd });
  }
  setQuestionTimeout(min: number | null): void {
    this.commit({ ...this.state, questionTimeoutMin: min });
  }
  setSttEngine(engine: SttEngine): void {
    this.commit({ ...this.state, sttEngine: engine });
  }
  setDictationLanguage(code: DictationLanguage): void {
    this.commit({ ...this.state, dictationLanguage: code });
  }
  setWhisperModel(id: string): void {
    this.commit({ ...this.state, whisperModel: id });
  }
  setWorkspace(patch: Partial<WorkspaceSettings>): void {
    this.commit({ ...this.state, workspace: { ...this.state.workspace, ...patch } });
  }
  setAppearance(patch: Partial<AppearanceSettings>): void {
    const next = { ...this.state.appearance, ...patch };
    if (patch.fontSize !== undefined) next.fontSize = clampFontSize(patch.fontSize);
    if (patch.columns !== undefined) next.columns = normalizeColumns(patch.columns);
    this.commit({ ...this.state, appearance: next });
  }

  /** Move one panel into the column `index` (0 left, 2 right), sliding the
   *  others along. Swapping the two would be simpler, but it makes "put the
   *  orchestrator on the left" also move the project list to the right, which
   *  is not what anyone asked for. */
  moveColumn(id: ColumnId, index: number): void {
    const rest = this.state.appearance.columns.filter((c) => c !== id);
    const at = Math.max(0, Math.min(rest.length, index));
    this.setAppearance({ columns: [...rest.slice(0, at), id, ...rest.slice(at)] as ColumnOrder });
  }
  setNotifications(patch: Partial<Omit<NotificationSettings, "events">>): void {
    this.commit({ ...this.state, notifications: { ...this.state.notifications, ...patch } });
  }
  setNotifyEvent(id: NotifyEventId, patch: Partial<NotifyEventSettings>): void {
    const events = { ...this.state.notifications.events, [id]: { ...this.state.notifications.events[id], ...patch } };
    this.commit({ ...this.state, notifications: { ...this.state.notifications, events } });
  }
  setSystem(patch: Partial<SystemSettings>): void {
    this.commit({ ...this.state, system: { ...this.state.system, ...patch } });
    if (patch.sandboxAgentCommands !== undefined) this.pushSandbox();
  }
  setReviewAgent(patch: Partial<ReviewAgentSettings>): void {
    this.commit({ ...this.state, reviewAgent: { ...this.state.reviewAgent, ...patch } });
  }
  setOllama(patch: Partial<OllamaSettings>): void {
    this.commit({ ...this.state, ollama: { ...this.state.ollama, ...patch } });
  }
  /** Toggle whether the orchestrator may use a given MCP server. */
  setOrchestratorMcp(name: string, allowed: boolean): void {
    const set = new Set(this.state.orchestratorMcp);
    if (allowed) set.add(name);
    else set.delete(name);
    this.commit({ ...this.state, orchestratorMcp: [...set] });
  }

  /** Turn one skill on or off for agents. Off is what we store, so a skill
   *  installed later is available by default rather than silently missing. */
  setSkillEnabled(name: string, enabled: boolean): void {
    const set = new Set(this.state.skillsOff);
    if (enabled) set.delete(name);
    else set.add(name);
    this.commit({ ...this.state, skillsOff: [...set] });
  }

  setAutoUpdateCheck(on: boolean): void {
    this.commit({ ...this.state, autoUpdateCheck: on });
  }

  /** Resolve a profile id to its config dir (null = home default). */
  configDirFor(profileId: string | null): string | null {
    return this.state.profiles.find((p) => p.id === profileId)?.configDir ?? null;
  }
}

export const settingsStore = new SettingsStore();

/** Subscribe a component to the shared settings. */
export function useSettings(): SettingsState {
  return useSyncExternalStore(settingsStore.subscribe, settingsStore.getSnapshot);
}

// Model lists and `modelsFor` moved into agents/providers.ts, where they belong:
// they are provider data, and keeping them here meant a new agent had to be
// registered in two files that could silently disagree. Re-exported so the many
// callers that import them from settings keep working.
export { CLAUDE_MODELS, GEMINI_MODELS, OLLAMA_MODELS, modelsFor } from "../agents/providers";
