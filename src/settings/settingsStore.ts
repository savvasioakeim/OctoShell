// Shared app settings: the single source of truth for Claude Code profiles and
// the per-surface defaults (agents vs the orchestrator). A module singleton (like
// serviceStore) so the Settings page, the orchestrator sidebar, and every agent
// read/write one consistent set without prop-threading.

import type { TaskSteps } from "../agents/taskSteps";
import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { KEY, loadJSON, saveJSON } from "../util/persist";
import { configDirEnvFor, type AgentProvider } from "../agents/providers";
import { DEFAULT_THEME, isKnownTheme } from "../util/theme";

/** An account: a named folder with a login of its own (`CLAUDE_CONFIG_DIR`, or
 *  `CODEX_HOME` for one of Codex). */
export interface Profile {
  id: string;
  name: string;
  configDir: string;
  /** Absent for Claude, and for the CLIs that have no list of their own. */
  cli?: "codex";
}

/** The accounts a provider can use. */
export function profilesFor(profiles: readonly Profile[], provider: AgentProvider): Profile[] {
  if (!configDirEnvFor(provider)) return [];
  return profiles.filter((p) => (p.cli === "codex") === (provider === "acp-codex"));
}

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
export interface OrchestratorDefaults {
  /** Which CLI backs the orchestrator (claude / gemini). */
  provider: AgentProvider;
  model: string | null;
  profileId: string | null;
}

/** What the orchestrator may choose for each task it sends. */
export interface TaskChoiceSettings {
  /** The model and effort. */
  enabled: boolean;
  /** Profiles that may take a task when the project's own account is full. "" is the
   *  default login of Claude, "codex" that of Codex. */
  accounts: string[];
  /** A task may go to Codex in a project whose agent is Claude. */
  codex: boolean;
}

/** When OctoShell auto-removes a worktree (and its local folder). */
export type AutoCleanMode = "off" | "onApprove" | "onMerge";
/** Which native shell the PTY launches — an id from the backend's shell table
 *  (`platform().shells`): "powershell" | "cmd" | "wsl" on Windows, "zsh" |
 *  "bash" | "powershell" on macOS/Linux. The backend resolves an id this
 *  platform doesn't have to its default, so a workspace moved between machines
 *  keeps working. */
export type DefaultShell = string;
/** How fast the PCB trace animations flow while agents work. */
export type TraceSpeed = "fast" | "normal" | "stealth" | "static";
/** The three columns of the workspace, as the layout setting names them:
 *  the project list, the terminal/feed panel, and the orchestrator chat. */
export type ColumnId = "projects" | "work" | "orchestrator";
/** Left to right. Always a permutation of the three, never fewer. */
export type ColumnOrder = [ColumnId, ColumnId, ColumnId];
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
  /** Tunnel token from the Cloudflare dashboard. Only for "named". */
  token: string;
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
  /** Tasks from the orchestrator wait while this many agents are at work. 0 is no limit. */
  maxAgents: number;
  /** Branch new worktrees are created from ("" = the main worktree's HEAD). */
  baseBranch: string;
  /** Copy `.env*` files into a freshly-created worktree. */
  copyEnv: boolean;
  /** Copy the base repo's installed dependency dirs (node_modules, vendor, …) into
   *  a freshly-created worktree, so its dev server / tests run without a reinstall.
   *  A git worktree never inherits these. */
  copyDeps: boolean;
  /** Ports to always show in the Ports panel (even when free), on top of whatever
   *  is actually listening. The "basic ports we use", editable by the user. */
  trackedPorts: number[];
  /** Which native shell the terminal launches. */
  defaultShell: DefaultShell;
  /** macOS: tell agents to stay out of the folders the OS guards (other apps'
   *  containers, Mail, Music, Pictures). OctoShell is the responsible process for
   *  everything it spawns, so an agent wandering in there makes the OS show a
   *  permission prompt with OctoShell's name on it, once per folder. Off: the
   *  agent may go anywhere and you answer the prompts. */
  guardProtectedFolders: boolean;
  /** What Enter does with a message while the agent is working: let it wait for
   *  the turn to end, or end the turn and send it. Ctrl+Enter does the other. */
  whileAgentWorks: "queue" | "interrupt";
  /** Say so beside the context reading once a conversation passes 250k, 400k
   *  and 600k tokens. */
  contextWarnings: boolean;
  /** Compact a long Claude conversation that nobody goes on with, just before
   *  Claude would have to read all of it again. */
  idleCompact: boolean;
  /** Which messages make an agent plan its steps for the bar above the feed. */
  taskSteps: TaskSteps;
}
export interface AppearanceSettings {
  /** Monospace font family for terminals and code ("" = theme default). */
  fontFamily: string;
  /** Font of menus and settings ("" = theme default). */
  uiFont: string;
  /** Font of what you and the agents write ("" = the same as menus). */
  chatFont: string;
  /** Root font size in px. Every rem-based size in the app scales from it,
   *  so this is the one knob for "make the whole UI bigger". */
  fontSize: number;
  /** A Shiki/VS Code theme id — the window's colours and the code
   *  highlighting both come from it. See util/theme.ts. */
  theme: string;
  /** PCB trace animation speed. */
  traceSpeed: TraceSpeed;
  /** Play subtle sci-fi SFX on task done / error. */
  sfx: boolean;
  /** Which column each of the three panels sits in, left to right. */
  columns: ColumnOrder;
}
export interface SystemSettings {
  /** Max terminal output lines kept per command block before trimming. */
  scrollback: number;
  /** Run ACP agents' shell commands inside a Docker sandbox (host isolation)
   *  instead of directly on the host. Off by default (needs a Docker daemon). */
  sandboxAgentCommands: boolean;
  /** Dev servers that ran when OctoShell closed, when it opens again. */
  devServers: "ask" | "restart" | "stop";
}
/** The automated review agent: a second agent that vets each coding agent's diff
 *  (with the orchestrator's task context) BEFORE QA is ever offered. Distinct from
 *  QA mode (the human acceptance window). */
export interface ReviewAgentSettings {
  /** Run the project's tests when a dispatched task ends, before it counts as done. */
  checkTests: boolean;
  /** Check the steps of a new QA with commands, without showing them first. */
  checkQa: boolean;
  /** Master switch — when off, no review agents ever spawn. */
  enabled: boolean;
  /** Which CLI backs the review agent (same provider list as coding agents). */
  provider: AgentProvider;
  /** Selected model (null = provider default). */
  model: string | null;
  /** Selected profile (a Claude Code CLAUDE_CONFIG_DIR account); null = home
   *  default. Lets the reviewer run under a different account than the coder. */
  profileId: string | null;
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
  /** Session $ spend brake (null = off). Stops everything when exceeded. */
  spendLimitUsd: number | null;
  /** Speech-to-text engine for the mic button (default: free Web Speech API). */
  dictationLanguage: DictationLanguage;
  workspace: WorkspaceSettings;
  appearance: AppearanceSettings;
  system: SystemSettings;
  /** Automated pre-QA review agent (global). */
  reviewAgent: ReviewAgentSettings;
  taskChoice: TaskChoiceSettings;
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
  /** Which side may notify you (agents, the orchestrator, both, neither). */
  notifications: NotifySettings;
  /** Extra environment variable NAMES to take from the login shell, beyond the
   *  built-in infrastructure allowlist. Names only; the values never leave the
   *  shell. This is how a token an MCP server needs gets in, as a decision. */
  envVars: string[];
}

/** Desktop (and phone) notifications: what is allowed to reach you when the
 *  window is not in front. The taskbar dot follows the same scope, since it is
 *  the orchestrator telling you something too, only quietly. */
export interface NotifySettings {
  scope: NotifyScope;
  /** What the agents did, on coming back to the window after a long time. */
  awayCard: boolean;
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

const DEFAULT_MOBILE: MobileSettings = {
  // Quick by default: it works with nothing configured, and its address dying
  // with the session is a security property, not a shortcoming.
  mode: "quick",
  token: "",
  hostname: "",
  port: 8787,
  lan: false,
  allowDispatch: false,
};

const DEFAULT_WORKSPACE: WorkspaceSettings = {
  orchestratorWorktrees: true,
  autoClean: "off",
  maxAgents: 0,
  baseBranch: "",
  copyEnv: true,
  copyDeps: true,
  trackedPorts: [3000, 5173, 1420, 8080, 4000],
  defaultShell: "powershell",
  guardProtectedFolders: true,
  whileAgentWorks: "queue",
  contextWarnings: true,
  idleCompact: false,
  taskSteps: "always",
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
  uiFont: "",
  chatFont: "",
  fontSize: FONT_SIZE_DEFAULT,
  theme: DEFAULT_THEME,
  traceSpeed: "normal",
  sfx: false,
  columns: DEFAULT_COLUMNS,
};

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
const DEFAULT_SYSTEM: SystemSettings = { scrollback: 1000, sandboxAgentCommands: false, devServers: "ask" };
const DEFAULT_MEMORY: MemorySettings = { enabled: false, retentionMonths: 6, topK: 6 };
// Everything, as before this setting existed: a workspace that never touches
// it keeps the behaviour it already had.
const DEFAULT_NOTIFY: NotifySettings = { scope: "all", awayCard: true };
const DEFAULT_REVIEW_AGENT: ReviewAgentSettings = { checkTests: false, checkQa: false, enabled: false, provider: "claude", model: null, profileId: null };
const DEFAULT_TASK_CHOICE: TaskChoiceSettings = { enabled: false, accounts: [], codex: false };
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
      dictationLanguage: loadJSON<DictationLanguage>(KEY.dictationLanguage, "auto"),
      // Merge persisted over defaults so a new field added later is filled in.
      workspace: { ...DEFAULT_WORKSPACE, ...loadJSON<Partial<WorkspaceSettings>>(KEY.workspaceSettings, {}) },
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
      system: { ...DEFAULT_SYSTEM, ...loadJSON<Partial<SystemSettings>>(KEY.systemSettings, {}) },
      reviewAgent: { ...DEFAULT_REVIEW_AGENT, ...loadJSON<Partial<ReviewAgentSettings>>(KEY.reviewAgent, {}) },
      taskChoice: { ...DEFAULT_TASK_CHOICE, ...loadJSON<Partial<TaskChoiceSettings>>(KEY.taskChoice, {}) },
      ollama: { ...DEFAULT_OLLAMA, ...loadJSON<Partial<OllamaSettings>>(KEY.ollamaSettings, {}) },
      orchestratorMcp: loadJSON<string[]>(KEY.orchestratorMcp, []),
      skillsOff: loadJSON<string[]>(KEY.skillsOff, []),
      autoUpdateCheck: loadJSON<boolean>(KEY.autoUpdateCheck, true),
      orchestratorReadonly: loadJSON<boolean>(KEY.orchestratorReadonly, true),
      memory: { ...DEFAULT_MEMORY, ...loadJSON<Partial<MemorySettings>>(KEY.memorySettings, {}) },
      mobile: { ...DEFAULT_MOBILE, ...loadJSON<Partial<MobileSettings>>(KEY.mobileSettings, {}) },
      notifications: { ...DEFAULT_NOTIFY, ...loadJSON<Partial<NotifySettings>>(KEY.notifySettings, {}) },
      envVars: loadJSON<string[]>(KEY.envVars, []),
    };
    // Push the persisted sandbox flag to the backend once at startup so the ACP
    // terminal routing matches the UI from the first turn (fire-and-forget).
    this.pushSandbox();
    this.pushEnvVars();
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
    saveJSON(KEY.dictationLanguage, next.dictationLanguage);
    saveJSON(KEY.workspaceSettings, next.workspace);
    saveJSON(KEY.appearanceSettings, next.appearance);
    saveJSON(KEY.systemSettings, next.system);
    saveJSON(KEY.reviewAgent, next.reviewAgent);
    saveJSON(KEY.taskChoice, next.taskChoice);
    saveJSON(KEY.ollamaSettings, next.ollama);
    saveJSON(KEY.orchestratorMcp, next.orchestratorMcp);
    saveJSON(KEY.skillsOff, next.skillsOff);
    saveJSON(KEY.autoUpdateCheck, next.autoUpdateCheck);
    saveJSON(KEY.orchestratorReadonly, next.orchestratorReadonly);
    saveJSON(KEY.memorySettings, next.memory);
    saveJSON(KEY.mobileSettings, next.mobile);
    saveJSON(KEY.notifySettings, next.notifications);
    this.listeners.forEach((l) => l());
  }

  setOrchestratorReadonly(on: boolean): void {
    this.commit({ ...this.state, orchestratorReadonly: on });
  }

  setNotifications(patch: Partial<NotifySettings>): void {
    this.commit({ ...this.state, notifications: { ...this.state.notifications, ...patch } });
  }

  /** Take this build's default phone port, unless one was saved. A test build has
   *  its own, so it can never sit on the installed app's (see platform.rs). */
  adoptPhonePort(port: number): void {
    if (loadJSON<Partial<MobileSettings>>(KEY.mobileSettings, {}).port !== undefined) return;
    this.state = { ...this.state, mobile: { ...this.state.mobile, port } };
  }

  setMobile(patch: Partial<MobileSettings>): void {
    this.commit({ ...this.state, mobile: { ...this.state.mobile, ...patch } });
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

  addProfile(name: string, configDir: string, provider: AgentProvider = "claude"): Profile {
    const p: Profile = { id: crypto.randomUUID(), name, configDir, ...(provider === "acp-codex" && { cli: "codex" }) };
    this.commit({ ...this.state, profiles: [...this.state.profiles, p] });
    return p;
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
  setDictationLanguage(code: DictationLanguage): void {
    this.commit({ ...this.state, dictationLanguage: code });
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
  setSystem(patch: Partial<SystemSettings>): void {
    this.commit({ ...this.state, system: { ...this.state.system, ...patch } });
    if (patch.sandboxAgentCommands !== undefined) this.pushSandbox();
  }
  setReviewAgent(patch: Partial<ReviewAgentSettings>): void {
    this.commit({ ...this.state, reviewAgent: { ...this.state.reviewAgent, ...patch } });
  }
  setTaskChoice(patch: Partial<TaskChoiceSettings>): void {
    this.commit({ ...this.state, taskChoice: { ...this.state.taskChoice, ...patch } });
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

  /** Resolve a profile id to its config dir (null = home default, also for an account
   *  of another CLI). */
  configDirFor(profileId: string | null, provider: AgentProvider): string | null {
    return profilesFor(this.state.profiles, provider).find((p) => p.id === profileId)?.configDir ?? null;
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
