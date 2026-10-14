// The settings registry: every setting OctoShell has, declared once. Each entry
// names where it sits on the Settings page (tab, section, common or under
// Advanced), what it does (the tooltip), and whether changing it is risky.
// The Settings page takes its labels and tooltips from here, plain toggles,
// selects and fields render straight from an entry, and search covers every
// entry. Defaults are read from DEFAULT_SETTINGS, so they can't drift from
// what the store falls back to.
//
// An id is the setting's dotted path in SettingsState (`workspace.autoClean`).
// Settings kept elsewhere (per project, mods, the phone link, skills) have an
// id outside that shape and kind "custom": their section draws them, and the
// registry only makes them findable.

import { modelsFor, PROVIDERS, type AgentProvider } from "../agents/providers";
import { installedOllamaModels, ollamaModelOptions } from "../agents/ollamaModels";
import { STRATEGY_OPTIONS } from "../agents/contextStrategy";
import { NOTIFY_EVENTS, DONE_EVENTS, type NotifyEventId } from "../notifications/events";
import { platform } from "../platform/platform";
import { THEMES } from "../util/theme";
import { DEFAULT_SETTINGS, defaultPhonePort, profilesFor, settingsStore, type DispatchTier, type SettingsState } from "./settingsStore";

export type TabId = "ai" | "local" | "roles" | "skills" | "projects" | "workspace" | "appearance" | "notifications" | "system";
export const TABS: { id: TabId; label: string }[] = [
  { id: "ai", label: "Profiles & AI" },
  { id: "local", label: "Local LLM" },
  { id: "roles", label: "Strategy Roles" },
  { id: "skills", label: "Agent Skills" },
  { id: "projects", label: "Project Scripts" },
  { id: "workspace", label: "Workspace & Git" },
  { id: "appearance", label: "Appearance" },
  { id: "notifications", label: "Notifications" },
  { id: "system", label: "System & Database" },
];

/** How the page draws a setting. "custom" ones are drawn by their section. */
export type SettingKind = "toggle" | "select" | "number" | "text" | "textarea" | "custom";
/** "risky" is anything that lets an agent act without asking, reaches outside
 *  this machine, runs a command, or turns off a guard. */
export type SettingRisk = "low" | "risky";

export interface SettingOption {
  value: string;
  label: string;
}

export interface SettingDef {
  id: string;
  kind: SettingKind;
  label: string;
  /** What it does, in full. Shown under a toggle, on hover elsewhere, and in
   *  search results. `code` in backticks shows as code. */
  tooltip: string;
  risk: SettingRisk;
  tab: TabId;
  /** The title of the Section it sits in. */
  section: string;
  /** Sits under the section's Advanced instead of on top. */
  advanced?: boolean;
  /** Words to find it by that the label and tooltip don't contain. */
  keywords?: string;
  /** Selects: a fixed list, or one worked out when drawn (themes, shells). */
  options?: SettingOption[] | (() => SettingOption[]);
  /** Numbers: the range a value is clamped to. */
  min?: number;
  max?: number;
  step?: number;
  /** A unit shown after a number field. */
  unit?: string;
  placeholder?: string;
  /** A number field left empty stores null (off, no limit). */
  nullable?: boolean;
  /** Selects: turn the chosen option back into the stored value (a number,
   *  or null for an empty choice). The option's text by default. */
  parse?: (v: string) => unknown;
  /** A model picker: the provider whose models it offers. Drawn with the
   *  page's live picker, so local Ollama shows what is installed. */
  modelFor?: (s: SettingsState) => AgentProvider;
  /** A default that depends on the build, read when asked. */
  defaultValue?: () => unknown;
  /** Only shown on macOS. */
  macOnly?: boolean;
  /** How to store a new value, when it's more than writing the one field
   *  (switching provider also clears the model). */
  apply?: (v: unknown) => void;
}

const PROVIDER_OPTIONS = (): SettingOption[] => PROVIDERS.map((p) => ({ label: p.label, value: p.value }));
/** Local Ollama offers the models installed on this machine, like the page's
 *  own picker; every other provider its fixed list. */
const modelOptions = (provider: AgentProvider): SettingOption[] =>
  (provider === "acp-ollama" ? ollamaModelOptions(installedOllamaModels()) : modelsFor(provider)).map((m) => ({
    label: m.label,
    value: m.value ?? "",
  }));
/** One rung of Smart dispatch's ladder, kept whole when another rung changes. */
const setRung = (tier: DispatchTier) => (v: unknown) =>
  settingsStore.setDispatchTiers({ ladder: { ...snap().dispatchTiers.ladder, [tier]: v as string | null } });
const profileOptions = (provider: AgentProvider): SettingOption[] => [
  { label: "Default (home)", value: "" },
  ...profilesFor(settingsStore.getSnapshot().profiles, provider).map((p) => ({ label: p.name, value: p.id })),
];
/** An empty choice stores null ("Default"). */
const orNull = (v: string): string | null => v || null;
const snap = () => settingsStore.getSnapshot();

const NOTIFY_ACTION_OPTIONS: SettingOption[] = [
  { value: "none", label: "Nothing" },
  { value: "sound", label: "Sound" },
  { value: "banner", label: "Banner" },
  { value: "both", label: "Sound + banner" },
];

/** Every setting, in page order. */
export const SETTINGS: SettingDef[] = [
  // ---- Profiles & AI -------------------------------------------------------
  {
    id: "profiles",
    kind: "custom",
    label: "Accounts",
    tooltip:
      "Each account is a config folder with its own login. Agents, the orchestrator and the review agent pick one per provider: Claude runs with CLAUDE_CONFIG_DIR, Codex with CODEX_HOME. 'Auto may use' decides whether automatic dispatch can choose that account; switch it off for one you want to save.",
    risk: "low",
    tab: "ai",
    section: "Accounts",
    keywords: "profile login config folder CLAUDE_CONFIG_DIR CODEX_HOME auto may use add remove",
  },
  {
    id: "agent.provider",
    kind: "select",
    label: "Provider",
    tooltip: "Which agent CLI new agents start with.",
    risk: "low",
    tab: "ai",
    section: "Agent defaults",
    keywords: "agent cli claude codex gemini",
    options: PROVIDER_OPTIONS,
    apply: (v) => settingsStore.setAgentDefaults({ provider: v as AgentProvider, model: null }),
  },
  {
    id: "agent.model",
    kind: "select",
    label: "Model",
    tooltip: "The model new agents start with. Default leaves it to the CLI.",
    risk: "low",
    tab: "ai",
    section: "Agent defaults",
    keywords: "agent",
    options: () => modelOptions(snap().agent.provider),
    modelFor: (s) => s.agent.provider,
    parse: orNull,
  },
  {
    id: "agent.profileId",
    kind: "select",
    label: "Profile",
    tooltip: "The account new agents log in with. Default (home) uses the CLI's own config folder.",
    risk: "low",
    tab: "ai",
    section: "Agent defaults",
    keywords: "agent account",
    options: () => profileOptions(snap().agent.provider),
    parse: orNull,
  },
  {
    id: "agent.approval",
    kind: "toggle",
    label: "Ask before running commands",
    tooltip:
      "New agents ask you before each Bash, Edit and Write call. Turn it off and they run with --dangerously-skip-permissions, which is faster and means an agent can run any command in that project without asking. Each project keeps whichever setting you last gave it.",
    risk: "risky",
    tab: "ai",
    section: "Agent defaults",
    keywords: "approval approve permissions auto-approve skip",
  },
  {
    id: "progressSteps",
    kind: "select",
    label: "Progress steps",
    tooltip:
      "Whether agents plan their task as 3 to 7 steps that fill the progress bar over the feed. For Claude and Codex agents in every project. A project can have its own in Project scripts. Applies from the next message.",
    risk: "low",
    tab: "ai",
    section: "Agent defaults",
    advanced: true,
    keywords: "task steps progress bar plan",
    options: [
      { label: "Always", value: "always" },
      { label: "Only for bigger tasks", value: "bigger" },
      { label: "Off", value: "off" },
    ],
  },
  {
    id: "dispatchTiers.enabled",
    kind: "toggle",
    label: "Orchestrator picks who does each new task",
    tooltip:
      "Each dispatch card shows the pick. OctoShell only uses accounts marked 'Auto may use' that have room, and fixes a pick that doesn't fit.",
    risk: "low",
    tab: "ai",
    section: "Smart dispatch",
    keywords: "smart dispatch automatic model account",
  },
  {
    id: "dispatchTiers.preference",
    kind: "select",
    label: "Prefer",
    tooltip: "How smart dispatch weighs quality against usage when the model guide leaves room.",
    risk: "low",
    tab: "ai",
    section: "Smart dispatch",
    keywords: "cheapest balanced best quality",
    options: [
      { value: "cheapest", label: "Cheapest that does the job" },
      { value: "balanced", label: "Balanced (the guide's pick)" },
      { value: "best", label: "Best quality" },
    ],
  },
  {
    id: "dispatchTiers.moveOnLimit",
    kind: "toggle",
    label: "Move a task to another account when one runs out",
    tooltip:
      "When an agent hits its usage limit, it carries on in a fresh session on another allowed account with room, with a hand-off note. Off, or no account has room: it waits for the reset.",
    risk: "low",
    tab: "ai",
    section: "Smart dispatch",
    keywords: "usage limit hand-off",
  },
  {
    id: "dispatchTiers.maxUsedPercent",
    kind: "number",
    label: "Don't pick an account past (percent of its 5-hour or weekly limit)",
    tooltip: "Smart dispatch skips an account whose 5-hour or weekly window is past this percent.",
    risk: "low",
    tab: "ai",
    section: "Smart dispatch",
    advanced: true,
    keywords: "usage cap",
    min: 10,
    max: 100,
    step: 5,
    unit: "%",
  },
  {
    id: "dispatchTiers.guide",
    kind: "custom",
    label: "Model guide",
    tooltip:
      "What smart dispatch knows about each model: what it's good at and what it costs. Edit it by hand, research an update, or reset it to the built-in one. Only the sections for providers you use reach the orchestrator.",
    risk: "low",
    tab: "ai",
    section: "Smart dispatch",
    advanced: true,
    keywords: "research update built-in",
  },
  ...(
    [
      ["cheap", "Cheap tier model", "the cheap tier"],
      ["standard", "Standard tier model", "the standard tier"],
      ["capable", "Capable tier model", "the capable tier"],
    ] as const
  ).map(
    ([tier, label, name]): SettingDef => ({
      id: `dispatchTiers.ladder.${tier}`,
      kind: "select",
      label,
      tooltip: `The Claude model for a dispatch that asks for ${name} instead of naming a model. Only replies in the first version's shape do that; the model guide names models.`,
      risk: "low",
      tab: "ai",
      section: "Smart dispatch",
      advanced: true,
      keywords: "ladder tier rung haiku sonnet opus",
      options: () => modelOptions("claude"),
      parse: orNull,
      apply: setRung(tier),
    }),
  ),
  {
    id: "contextStrategy",
    kind: "select",
    label: "Context strategy",
    tooltip:
      "Provider default leaves compaction to each CLI. Save tokens compacts at half the model's context window and compacts an idle Claude tab before its prompt cache expires. Keep more context compacts at 90% and never while idle.",
    risk: "low",
    tab: "ai",
    section: "Context strategy",
    keywords: "compact compaction tokens summary cache",
    options: STRATEGY_OPTIONS,
  },
  {
    id: "contextOverrides",
    kind: "custom",
    label: "Each account and model",
    tooltip:
      "Per account and model: compact at a percent of the context window, idle compaction, its minimum size and its timer. An empty field follows the context strategy.",
    risk: "low",
    tab: "ai",
    section: "Context strategy",
    advanced: true,
    keywords: "compact at idle compaction minimum timer override",
  },
  {
    id: "orchestrator.provider",
    kind: "select",
    label: "Provider",
    tooltip: "Which CLI the orchestrator (the Workspace Assistant) runs on.",
    risk: "low",
    tab: "ai",
    section: "Orchestrator defaults",
    keywords: "orchestrator workspace assistant",
    options: PROVIDER_OPTIONS,
    apply: (v) => settingsStore.setOrchestratorDefaults({ provider: v as AgentProvider, model: null }),
  },
  {
    id: "orchestrator.model",
    kind: "select",
    label: "Model",
    tooltip: "The orchestrator's model. Default leaves it to the CLI.",
    risk: "low",
    tab: "ai",
    section: "Orchestrator defaults",
    keywords: "orchestrator workspace assistant",
    options: () => modelOptions(snap().orchestrator.provider),
    modelFor: (s) => s.orchestrator.provider,
    parse: orNull,
  },
  {
    id: "orchestrator.profileId",
    kind: "select",
    label: "Profile",
    tooltip: "The account the orchestrator logs in with.",
    risk: "low",
    tab: "ai",
    section: "Orchestrator defaults",
    keywords: "orchestrator workspace assistant account",
    options: () => profileOptions(snap().orchestrator.provider),
    parse: orNull,
  },
  {
    id: "orchestratorReadonly",
    kind: "toggle",
    label: "Read-only inspection",
    tooltip:
      "Let the orchestrator run read-only commands (git status/log/diff, git worktree list, gh pr view, ls/cat/rg…) and read files, so it checks what's real instead of guessing. It can never write code or run other commands. Only dispatched agents do that.",
    risk: "risky",
    tab: "ai",
    section: "Orchestrator defaults",
    advanced: true,
    keywords: "orchestrator bash read files",
  },
  {
    id: "orchestratorMcp",
    kind: "custom",
    label: "Orchestrator MCP access",
    tooltip:
      "Which of your configured MCP servers the orchestrator may use. Only the ticked servers' tools are turned on, and they're pre-approved. Leave all unticked for a pure planner.",
    risk: "risky",
    tab: "ai",
    section: "Orchestrator MCP access",
    keywords: "mcp servers tools orchestrator",
  },
  {
    id: "memory.enabled",
    kind: "toggle",
    label: "Remember past work",
    tooltip:
      "First use downloads a ~90 MB embedding model (once). While on, memories are indexed in RAM for instant recall; turning it off frees that memory immediately.",
    risk: "low",
    tab: "ai",
    section: "Workspace memory",
    keywords: "memory recall embedding",
  },
  {
    id: "memory.retentionMonths",
    kind: "select",
    label: "Keep history for",
    tooltip:
      "Memories older than this are deleted. Shorter retention uses less memory and usually gives better answers, since a two-year-old note about since-rewritten code misleads more than it helps.",
    risk: "low",
    tab: "ai",
    section: "Workspace memory",
    advanced: true,
    keywords: "memory retention months",
    options: [1, 3, 6, 12, 24].map((n) => ({ label: n === 1 ? "1 month" : `${n} months`, value: String(n) })),
    parse: Number,
  },
  {
    id: "memory.topK",
    kind: "select",
    label: "Memories per answer",
    tooltip: "How many past memories go into the orchestrator's context with each answer.",
    risk: "low",
    tab: "ai",
    section: "Workspace memory",
    advanced: true,
    keywords: "memory recall",
    options: [3, 6, 10].map((n) => ({ label: String(n), value: String(n) })),
    parse: Number,
  },
  {
    id: "reviewAgent.enabled",
    kind: "toggle",
    label: "Use a review agent",
    tooltip:
      "When on, a dispatched task that makes a new commit or opens a PR gets a review before QA. A task that commits nothing gets none. Off = straight to QA as before.",
    risk: "low",
    tab: "ai",
    section: "Review agent",
    keywords: "review reviewer diff qa",
  },
  {
    id: "reviewAgent.provider",
    kind: "select",
    label: "Provider",
    tooltip: "Which CLI the review agent runs on.",
    risk: "low",
    tab: "ai",
    section: "Review agent",
    keywords: "review reviewer",
    options: PROVIDER_OPTIONS,
    apply: (v) => settingsStore.setReviewAgent({ provider: v as AgentProvider, model: null }),
  },
  {
    id: "reviewAgent.model",
    kind: "select",
    label: "Model",
    tooltip: "The review agent's model. Default leaves it to the CLI.",
    risk: "low",
    tab: "ai",
    section: "Review agent",
    keywords: "review reviewer",
    options: () => modelOptions(snap().reviewAgent.provider),
    modelFor: (s) => s.reviewAgent.provider,
    parse: orNull,
  },
  {
    id: "reviewAgent.profileId",
    kind: "select",
    label: "Profile",
    tooltip: "The account the review agent logs in with, so it can run on a different one than the coder.",
    risk: "low",
    tab: "ai",
    section: "Review agent",
    keywords: "review reviewer account",
    options: () => profileOptions(snap().reviewAgent.provider),
    parse: orNull,
  },
  {
    id: "globalRules",
    kind: "textarea",
    label: "Global rules",
    tooltip: "Rules added to the instructions of every agent and the orchestrator, for example \"Write only TypeScript with strict types\".",
    risk: "low",
    tab: "ai",
    section: "Global rules (system prompt)",
    keywords: "system prompt instructions",
    placeholder: "- Follow the project's linting rules\n- Don't add dependencies without a reason",
  },
  {
    id: "questionTimeoutMin",
    kind: "number",
    label: "Go with its best guess after",
    tooltip:
      "An agent that asks you something pauses until you answer, and costs nothing while it waits. Leave it empty to wait for you, or give the minutes after which the agent goes with its best guess (it says what it assumed).",
    risk: "risky",
    tab: "ai",
    section: "When an agent asks and nobody answers",
    keywords: "question timeout wait answer",
    min: 1,
    step: 5,
    unit: "minutes",
    nullable: true,
    placeholder: "Wait for me",
  },
  {
    id: "spendLimitUsd",
    kind: "number",
    label: "Cost limit per session ($)",
    tooltip:
      "When a session costs more than this, OctoShell stops the orchestrator and every agent. Only applies with per-token billing (API key); on a subscription no cost is reported. Empty means no limit.",
    risk: "risky",
    tab: "ai",
    section: "Token spend limit (safety brake)",
    keywords: "spend budget money dollars brake",
    min: 0,
    step: 0.5,
    unit: "/ session",
    nullable: true,
    placeholder: "No limit",
  },

  // ---- Local LLM -------------------------------------------------------------
  {
    id: "ollama.baseUrl",
    kind: "text",
    label: "Ollama base URL",
    tooltip: "Where your Ollama daemon listens. OctoShell drives local models through it.",
    risk: "low",
    tab: "local",
    section: "Ollama connection",
    keywords: "local llm endpoint",
    placeholder: "http://localhost:11434",
  },
  {
    id: "localAssignment",
    kind: "custom",
    label: "Agent assignment",
    tooltip:
      "Run the orchestrator, coding agents or the reviewer on a local model instead of the cloud, and pick which downloaded model powers each. The same as choosing the Local · Ollama (ACP) provider in Profiles & AI.",
    risk: "low",
    tab: "local",
    section: "Agent assignment",
    keywords: "local cloud ollama orchestrator coding reviewer",
  },
  {
    id: "ollama.contextWindow",
    kind: "number",
    label: "Context window",
    tooltip: "The context window for local runs, in tokens (num_ctx).",
    risk: "low",
    tab: "local",
    section: "Ollama connection",
    advanced: true,
    keywords: "num_ctx tokens local",
    min: 2048,
    max: 131072,
    step: 2048,
    unit: "tokens",
  },
  {
    id: "ollama.temperature",
    kind: "number",
    label: "Temperature",
    tooltip: "Lower is stricter and more predictable, good for review and refactors. Higher is more creative.",
    risk: "low",
    tab: "local",
    section: "Ollama connection",
    advanced: true,
    keywords: "sampling local",
    min: 0,
    max: 1,
    step: 0.05,
  },

  // ---- Strategy Roles, Agent Skills, Project Scripts --------------------------
  {
    id: "strategyRoles",
    kind: "custom",
    label: "Strategy Roles",
    tooltip:
      "A role gives a Strategy Mode participant an identity and a short prompt before it reads your request. Built-in roles are locked; clone one or add your own.",
    risk: "low",
    tab: "roles",
    section: "Strategy Roles",
    keywords: "strategy mode participant prompt clone",
  },
  {
    id: "skillsOff",
    kind: "custom",
    label: "Agent Skills",
    tooltip:
      "Every skill the agent can load, and where it comes from. Untick one and it stays installed but stops being offered to the model.",
    risk: "low",
    tab: "skills",
    section: "Agent Skills",
    keywords: "skill skills SKILL.md plugin",
  },
  {
    id: "project.dev",
    kind: "custom",
    label: "Dev server",
    tooltip: "The command that starts this project's dev server, for QA and managed runs. Blank keeps auto-detection.",
    risk: "risky",
    tab: "projects",
    section: "Project scripts",
    keywords: "per project script command npm run dev",
  },
  {
    id: "project.test",
    kind: "custom",
    label: "Tests",
    tooltip: "The command that runs this project's tests. Blank keeps auto-detection.",
    risk: "risky",
    tab: "projects",
    section: "Project scripts",
    keywords: "per project script command npm test",
  },
  {
    id: "project.seed",
    kind: "custom",
    label: "Seed test data",
    tooltip:
      "Runs in the testing worktree after the PRs are merged, for manual testing only. A worktree without its own uses its repo's.",
    risk: "risky",
    tab: "projects",
    section: "Project scripts",
    keywords: "per project script manual testing",
  },
  {
    id: "project.strictMcp",
    kind: "custom",
    label: "Load only the MCP servers this project lists",
    tooltip:
      "Claude agents in this folder get the servers in its .mcp.json and the ones added for this folder, plus OctoShell's own. Your user-wide and plugin servers don't load. Applies from the next message.",
    risk: "low",
    tab: "projects",
    section: "Project scripts",
    keywords: "per project mcp strict-mcp-config",
  },
  {
    id: "project.progressSteps",
    kind: "custom",
    label: "Progress steps for this project",
    tooltip: "Gives one folder its own Progress steps setting. Applies from the next message.",
    risk: "low",
    tab: "projects",
    section: "Project scripts",
    keywords: "per project task steps progress bar override",
  },

  // ---- Workspace & Git ---------------------------------------------------------
  {
    id: "workspace.orchestratorWorktrees",
    kind: "toggle",
    label: "Orchestrator creates worktrees",
    tooltip: "Each task runs in its own git worktree, isolated and in parallel, instead of the project's own agent.",
    risk: "low",
    tab: "workspace",
    section: "Worktrees",
    keywords: "git worktree isolate",
  },
  {
    id: "workspace.autoClean",
    kind: "select",
    label: "Auto-clean: when a worktree is deleted",
    tooltip:
      "When OctoShell deletes a finished worktree and its folder. A worktree you close but keep on disk loses its build folders (.next, dist, target and the like) that git ignores. The next build makes them again.",
    risk: "risky",
    tab: "workspace",
    section: "Worktrees",
    keywords: "delete remove cleanup merge",
    options: [
      { label: "Never (manual)", value: "off" },
      { label: "After review approve", value: "onApprove" },
      { label: "After PR merge/close", value: "onMerge" },
    ],
  },
  {
    id: "workspace.copyEnv",
    kind: "toggle",
    label: "Auto-copy .env* into new worktrees",
    tooltip: "Copies .env, .env.local and the like (untracked secrets) so the app runs inside the worktree.",
    risk: "low",
    tab: "workspace",
    section: "Worktrees",
    advanced: true,
    keywords: "env secrets",
  },
  {
    id: "workspace.copyDeps",
    kind: "toggle",
    label: "Copy dependencies into new worktrees",
    tooltip:
      "Copies the base repo's installed dependencies (node_modules, vendor and the like) so the worktree's dev server and tests run without a reinstall. A git worktree never inherits these.",
    risk: "low",
    tab: "workspace",
    section: "Worktrees",
    advanced: true,
    keywords: "node_modules vendor install",
  },
  {
    id: "workspace.keepForeignServers",
    kind: "toggle",
    label: "Never stop a server OctoShell didn't start",
    tooltip:
      "If the project's port is already held by a process OctoShell doesn't manage (your own dev server, a worktree's twin), start on the next free port and say so in the log. Off: the newest start wins and the other process is stopped.",
    risk: "low",
    tab: "workspace",
    section: "Worktrees",
    advanced: true,
    keywords: "port dev server kill",
  },
  {
    id: "workspace.guardProtectedFolders",
    kind: "toggle",
    label: "Keep agents out of macOS protected folders",
    tooltip:
      "macOS treats OctoShell as responsible for every shell and agent it runs, so an agent that reads another app's data, Mail, Music or Pictures makes the system show a permission prompt with OctoShell's name on it, one per folder. On: agents are told those folders are off limits. Off: they may read anything and you answer the prompts. Your projects in Desktop, Documents and Downloads are never restricted.",
    risk: "risky",
    tab: "workspace",
    section: "Worktrees",
    advanced: true,
    keywords: "privacy permission prompt tcc",
    macOnly: true,
  },
  {
    id: "workspace.worktreeRoot",
    kind: "text",
    label: "Where to put new worktrees",
    tooltip:
      "Relative to the repository root. `{repo}` stands for the repo's folder name, so `../{repo}--wt` keeps worktrees out of the working tree, in a sibling folder. Leave empty for the default, `.octoshell/worktrees`. Existing worktrees stay where they are.",
    risk: "low",
    tab: "workspace",
    section: "Worktrees",
    advanced: true,
    keywords: "folder path location",
    placeholder: ".octoshell/worktrees",
  },
  {
    id: "workspace.postWorktreeCommand",
    kind: "text",
    label: "Run in every new worktree",
    tooltip:
      "Runs once in a new worktree, after the .env and dependency copies. `{path}` stands for the worktree's folder. If it fails, the worktree is still created and the error goes to the console.",
    risk: "risky",
    tab: "workspace",
    section: "Worktrees",
    advanced: true,
    keywords: "command hook setup install",
    placeholder: "(nothing)",
  },
  {
    id: "workspace.trackedPorts",
    kind: "custom",
    label: "Tracked ports",
    tooltip: "Always shown in the sidebar's Ports panel (even when free), on top of whatever is actually listening.",
    risk: "low",
    tab: "workspace",
    section: "Worktrees",
    advanced: true,
    keywords: "ports panel",
  },
  {
    id: "workspace.baseBranch",
    kind: "text",
    label: "Base branch for new worktrees",
    tooltip: "The branch new worktrees start from. Empty uses the main worktree's HEAD.",
    risk: "low",
    tab: "workspace",
    section: "Worktrees",
    advanced: true,
    keywords: "git branch main dev",
    placeholder: "(default: main worktree HEAD, e.g. main/dev)",
  },
  {
    id: "workspace.manualTestAutoMerge",
    kind: "toggle",
    label: "Allow automatic merge after manual testing",
    tooltip:
      "When the last box in a PR's tab is ticked, merge the PR on GitHub with a merge commit, only if its head is still the commit you tested. Off: OctoShell marks the PR tested and you merge it yourself.",
    risk: "risky",
    tab: "workspace",
    section: "Manual testing",
    keywords: "auto-merge github pr qa",
  },
  {
    id: "workspace.defaultShell",
    kind: "select",
    label: "Default shell",
    tooltip: "Which shell new terminals start. Per-command blocks and exit codes need a shell OctoShell integrates with.",
    risk: "low",
    tab: "workspace",
    section: "Terminal",
    keywords: "zsh bash powershell pty terminal",
    options: () =>
      platform().shells.map((s) => ({ label: s.available ? s.label : `${s.label} (not installed)`, value: s.id })),
  },

  // ---- Appearance --------------------------------------------------------------
  {
    id: "appearance.theme",
    kind: "select",
    label: "Colour theme",
    tooltip: "Sets the window, the code blocks and the terminal together. Three are dark and three are light.",
    risk: "low",
    tab: "appearance",
    section: "Theme",
    keywords: "color palette dark light",
    options: () => THEMES.map((t) => ({ label: t.label, value: t.id })),
  },
  {
    id: "appearance.fontFamily",
    kind: "custom",
    label: "Font",
    tooltip: "The font for the whole interface, terminal and feed included. Only fonts this machine has are listed.",
    risk: "low",
    tab: "appearance",
    section: "Typography",
    keywords: "typeface monospace",
  },
  {
    id: "appearance.fontSize",
    kind: "number",
    label: "Interface size",
    tooltip:
      "Every size and gap in the app is relative to this one number, so it scales the whole interface rather than only the text. It applies as you drag.",
    risk: "low",
    tab: "appearance",
    section: "Typography",
    keywords: "font size zoom scale",
    min: 13,
    max: 22,
    step: 1,
    unit: "px",
  },
  {
    id: "appearance.columns",
    kind: "custom",
    label: "Layout",
    tooltip: "Which panel sits in which column. Pick a panel for a position and the others slide along.",
    risk: "low",
    tab: "appearance",
    section: "Layout",
    keywords: "columns panels order projects orchestrator terminal feed",
  },
  {
    id: "appearance.traceSpeed",
    kind: "select",
    label: "Speed",
    tooltip: "How fast the circuit-board traces flow while agents are working.",
    risk: "low",
    tab: "appearance",
    section: "PCB trace animation",
    keywords: "animation pcb trace",
    options: [
      { label: "Fast", value: "fast" },
      { label: "Normal", value: "normal" },
      { label: "Stealth (slow)", value: "stealth" },
      { label: "Static (none)", value: "static" },
    ],
  },
  {
    id: "appearance.statusRow",
    kind: "toggle",
    label: "Status row",
    tooltip:
      "Shows the model, effort, how full the context is, the plan's 5-hour and weekly limits, the git branch and how loaded the machine is. Hover a part for its details.",
    risk: "low",
    tab: "appearance",
    section: "Status row",
    keywords: "status line context limits",
  },
  {
    id: "sttEngine",
    kind: "select",
    label: "Engine",
    tooltip: "What the microphone button in the input uses. Web is the browser's free speech engine. Whisper isn't there yet.",
    risk: "low",
    tab: "appearance",
    section: "Speech-to-text (dictation)",
    keywords: "speech dictation microphone voice whisper",
    options: [
      { label: "Web (free)", value: "web" },
      { label: "Whisper (soon)", value: "whisper" },
    ],
  },

  // ---- Notifications -----------------------------------------------------------
  {
    id: "notifications.scope",
    kind: "select",
    label: "Notify me about",
    tooltip:
      "Agents means every dispatched agent, each one finishing and each approval it waits on. Orchestrator means the turn in the sidebar landing, which on a fanned-out run is one ping instead of five, and it is also what the dot on the taskbar icon follows.",
    risk: "low",
    tab: "notifications",
    section: "Desktop notifications",
    keywords: "notification scope banner",
    options: [
      { label: "Everything", value: "all" },
      { label: "Agents only", value: "agents" },
      { label: "Orchestrator only", value: "orchestrator" },
      { label: "Nothing", value: "off" },
    ],
  },
  {
    id: "notifications.muted",
    kind: "toggle",
    label: "Mute everything",
    tooltip:
      "No banners, no sounds and no phone push, whatever the scope and the rows under Advanced say. The dot on the taskbar icon still shows.",
    risk: "low",
    tab: "notifications",
    section: "Desktop notifications",
    keywords: "silence quiet",
  },
  {
    id: "notifications.volume",
    kind: "number",
    label: "Volume",
    tooltip: "How loud every notification sound plays. The system volume still applies.",
    risk: "low",
    tab: "notifications",
    section: "Desktop notifications",
    keywords: "sound loud",
    min: 0,
    max: 100,
    step: 1,
    unit: "%",
  },
  {
    id: "notifications.bannerWhenFocused",
    kind: "toggle",
    label: "Banners for what is on screen",
    tooltip:
      "Applies to rows with 'even when on screen' ticked. Off: while you are looking at the tab an event is about, it only plays its sound.",
    risk: "low",
    tab: "notifications",
    section: "Desktop notifications",
    advanced: true,
    keywords: "focused banner",
  },
  {
    id: "notifications.recaps",
    kind: "toggle",
    label: "Recaps",
    tooltip:
      "Come back after 15 minutes away and a 'While you were away' card lists, per tab, the turns that finished, what waits on you, what failed and how long it worked. Each tab that did real work adds a one line recap. A turn that ran over 5 minutes gets a recap under it too. Each recap is one small model call.",
    risk: "low",
    tab: "notifications",
    section: "Desktop notifications",
    advanced: true,
    keywords: "while you were away recap summary",
  },
  ...NOTIFY_EVENTS.flatMap((e): SettingDef[] => [
    {
      id: `notifications.events.${e.id}.action`,
      kind: "select",
      label: e.label,
      tooltip: e.desc,
      risk: "low",
      tab: "notifications",
      section: "Desktop notifications",
      advanced: true,
      keywords: `${e.group} event banner sound`,
      options: NOTIFY_ACTION_OPTIONS,
    },
    {
      id: `notifications.events.${e.id}.sound`,
      kind: "custom",
      label: `${e.label}: sound`,
      tooltip: `The sound for "${e.label}": a bundled one, a system sound or a file of your own.`,
      risk: "low",
      tab: "notifications",
      section: "Desktop notifications",
      advanced: true,
      keywords: `${e.group} event`,
    },
    ...(DONE_EVENTS.includes(e.id)
      ? []
      : [
          {
            id: `notifications.events.${e.id}.whenFocused`,
            kind: "toggle" as const,
            label: `${e.label}: even when on screen`,
            tooltip: `Announce "${e.label}" even while you're looking at the tab it's about.`,
            risk: "low" as const,
            tab: "notifications" as const,
            section: "Desktop notifications",
            advanced: true,
            keywords: `${e.group} event focused`,
          },
        ]),
  ]),

  // ---- System & Database -------------------------------------------------------
  {
    id: "autoUpdateCheck",
    kind: "toggle",
    label: "Check for updates on launch and once a day",
    tooltip:
      "OctoShell checks GitHub for a new release and offers to install it. Downloads are checked against a signing key built into the app. The update prompt's \"Don't ask again\" turns this off.",
    risk: "low",
    tab: "system",
    section: "Updates",
    keywords: "update release version upgrade",
  },
  {
    id: "envVars",
    kind: "custom",
    label: "Environment variables from your shell",
    tooltip:
      "Extra variables to take from your login shell, by name. Anything named here is visible to every agent and MCP server OctoShell runs, so name one only when something needs it, like an MCP server's token.",
    risk: "risky",
    tab: "system",
    section: "Environment variables from your shell",
    keywords: "env token secret path login shell",
  },
  {
    id: "system.scrollback",
    kind: "number",
    label: "Scrollback buffer",
    tooltip:
      "How many lines of output each terminal keeps in memory. More keeps more history and uses a bit more RAM. Applies to new terminals.",
    risk: "low",
    tab: "system",
    section: "Scrollback buffer",
    keywords: "terminal history lines",
    min: 200,
    max: 50000,
    step: 500,
    unit: "lines",
  },
  {
    id: "system.sandboxAgentCommands",
    kind: "toggle",
    label: "Sandbox agent commands",
    tooltip:
      "Runs every ACP agent command inside a throwaway Docker container instead of on this machine. Needs Docker Desktop running. It doesn't protect the worktree itself or stop data leaving. Off runs commands on the host.",
    risk: "risky",
    tab: "system",
    section: "Docker sandbox for ACP agents",
    keywords: "docker container isolation acp",
  },
  {
    id: "mobile.mode",
    kind: "select",
    label: "Public address",
    tooltip:
      "Quick needs nothing set up and gives a random address that's gone when you stop sharing. Named is a Cloudflare tunnel on your own domain, so an app saved to your phone's home screen keeps working.",
    risk: "risky",
    tab: "system",
    section: "Phone companion",
    keywords: "phone mobile tunnel cloudflare quick named",
    options: [
      { label: "Quick tunnel, a random address that's gone when you stop", value: "quick" },
      { label: "Named tunnel, your own domain that stays put", value: "named" },
    ],
  },
  {
    id: "mobile.token",
    kind: "custom",
    label: "Tunnel token",
    tooltip: "The named tunnel's token, from Cloudflare, Zero Trust, Networks, Tunnels.",
    risk: "risky",
    tab: "system",
    section: "Phone companion",
    keywords: "phone mobile cloudflare named tunnel secret",
  },
  {
    id: "mobile.hostname",
    kind: "text",
    label: "Public hostname you routed to it",
    tooltip: "The hostname you routed to the named tunnel in Cloudflare.",
    risk: "risky",
    tab: "system",
    section: "Phone companion",
    keywords: "phone mobile cloudflare named tunnel domain",
    placeholder: "mobile.example.com",
  },
  {
    id: "mobile.port",
    kind: "number",
    label: "Local port",
    tooltip: "The port the phone companion listens on for a named tunnel. It must match the tunnel's public-hostname service.",
    risk: "low",
    tab: "system",
    section: "Phone companion",
    keywords: "phone mobile named tunnel",
    defaultValue: defaultPhonePort,
    min: 1,
    max: 65535,
    step: 1,
  },
  {
    id: "mobile.allowDispatch",
    kind: "toggle",
    label: "Let the phone send tasks to agents",
    tooltip:
      "Without this, the phone can read and answer approvals but never start work. With it, anyone holding the access code can make an agent run code on this machine. Tasks that arrive this way are marked 📱 in the feed so they are never mistaken for something you typed here.",
    risk: "risky",
    tab: "system",
    section: "Phone companion",
    advanced: true,
    keywords: "phone mobile dispatch remote",
  },
  {
    id: "mobile.lan",
    kind: "toggle",
    label: "Also allow phones on this WiFi",
    tooltip:
      "Listens on the local network as well, so a phone on the same WiFi can connect with no tunnel and nothing in between, which also means Cloudflare never sees your agents' output. It does open this machine to everyone on the network, and it's plain HTTP, so the app can't be installed to a home screen over it.",
    risk: "risky",
    tab: "system",
    section: "Phone companion",
    advanced: true,
    keywords: "phone mobile lan wifi local network",
  },
  {
    id: "mods",
    kind: "custom",
    label: "Mods",
    tooltip:
      "Add agents, project types and MCP servers by dropping a folder into the mods directory, then turn each mod on or off. A mod is data only and can only add what its manifest declares.",
    risk: "risky",
    tab: "system",
    section: "Mods",
    keywords: "plugins extensions manifest",
  },
];

const BY_ID = new Map(SETTINGS.map((d) => [d.id, d]));

export function settingDef(id: string): SettingDef {
  const d = BY_ID.get(id);
  if (!d) throw new Error(`no setting "${id}" in the registry`);
  return d;
}

export function settingOptions(d: SettingDef): SettingOption[] {
  return typeof d.options === "function" ? d.options() : (d.options ?? []);
}

/** Store sections written with a partial object, each to its own setter. */
const OBJECT_SETTERS: Partial<Record<keyof SettingsState, (patch: Record<string, unknown>) => void>> = {
  agent: (p) => settingsStore.setAgentDefaults(p),
  orchestrator: (p) => settingsStore.setOrchestratorDefaults(p),
  dispatchTiers: (p) => settingsStore.setDispatchTiers(p),
  workspace: (p) => settingsStore.setWorkspace(p),
  appearance: (p) => settingsStore.setAppearance(p),
  notifications: (p) => settingsStore.setNotifications(p),
  system: (p) => settingsStore.setSystem(p),
  reviewAgent: (p) => settingsStore.setReviewAgent(p),
  ollama: (p) => settingsStore.setOllama(p),
  memory: (p) => settingsStore.setMemory(p),
  mobile: (p) => settingsStore.setMobile(p),
};
/** Store fields written whole. */
const VALUE_SETTERS: Partial<Record<keyof SettingsState, (v: never) => void>> = {
  globalRules: (v: string) => settingsStore.setGlobalRules(v),
  spendLimitUsd: (v: number | null) => settingsStore.setSpendLimit(v),
  questionTimeoutMin: (v: number | null) => settingsStore.setQuestionTimeout(v),
  sttEngine: (v: SettingsState["sttEngine"]) => settingsStore.setSttEngine(v),
  autoUpdateCheck: (v: boolean) => settingsStore.setAutoUpdateCheck(v),
  orchestratorReadonly: (v: boolean) => settingsStore.setOrchestratorReadonly(v),
  envVars: (v: string[]) => settingsStore.setEnvVars(v),
  contextStrategy: (v: SettingsState["contextStrategy"]) => settingsStore.setContextStrategy(v),
  progressSteps: (v: SettingsState["progressSteps"]) => settingsStore.setProgressSteps(v),
};

function at(s: SettingsState, id: string): unknown {
  let v: unknown = s;
  for (const part of id.split(".")) v = v && typeof v === "object" ? (v as Record<string, unknown>)[part] : undefined;
  return v;
}

/** Whether the registry can read and write this setting itself. */
export function isStored(d: SettingDef): boolean {
  if (d.kind === "custom") return false;
  if (d.apply) return true;
  const [top, field, ...rest] = d.id.split(".") as [keyof SettingsState, string?, ...string[]];
  if (top === "notifications" && field === "events") return rest.length === 2;
  return field === undefined ? top in VALUE_SETTERS : rest.length === 0 && top in OBJECT_SETTERS;
}

export function getSetting(id: string, s: SettingsState = settingsStore.getSnapshot()): unknown {
  return at(s, id);
}

/** The default, as the store falls back to it. For whoever reads the registry
 *  from outside the page, such as settings over MCP. */
export function settingDefault(id: string): unknown {
  const d = settingDef(id);
  return d.defaultValue ? d.defaultValue() : at(DEFAULT_SETTINGS, id);
}

/** Write a setting through the store's own setter, the way the page does. A
 *  number is clamped to the entry's range. */
export function setSetting(id: string, value: unknown): void {
  const d = settingDef(id);
  let v = value;
  if (d.kind === "number" && typeof v === "number") {
    if (d.min !== undefined) v = Math.max(d.min, v as number);
    if (d.max !== undefined) v = Math.min(d.max, v as number);
  }
  if (d.apply) return d.apply(v);
  const [top, field, event, key] = id.split(".") as [keyof SettingsState, string?, string?, string?];
  if (top === "notifications" && field === "events" && event && key) {
    settingsStore.setNotifyEvent(event as NotifyEventId, { [key]: v });
    return;
  }
  if (field === undefined) {
    const set = VALUE_SETTERS[top];
    if (!set) throw new Error(`"${id}" can't be set from the registry`);
    (set as (x: unknown) => void)(v);
    return;
  }
  const set = OBJECT_SETTERS[top];
  if (!set) throw new Error(`"${id}" can't be set from the registry`);
  set({ [field]: v });
}

/** Settings whose label, tooltip, section, tab or keywords hold every word of
 *  the query, in page order. "advanced" and "risky" find those too. */
export function searchSettings(query: string): SettingDef[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  return SETTINGS.filter((d) => {
    const tab = TABS.find((t) => t.id === d.tab)?.label ?? "";
    const hay = `${d.label} ${d.tooltip} ${d.section} ${tab} ${d.keywords ?? ""} ${d.advanced ? "advanced" : ""} ${d.risk === "risky" ? "risky" : ""}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}
