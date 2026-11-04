// Tiny localStorage-backed persistence. WebView2 keeps localStorage in the app's
// user-data folder, so it survives restarts. All access is guarded — a quota
// error or disabled storage degrades gracefully to "no persistence".

export function loadJSON<T>(key: string, fallback: T): T {
  try {
    const s = localStorage.getItem(key);
    return s ? (JSON.parse(s) as T) : fallback;
  } catch {
    return fallback;
  }
}

export function saveJSON(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* quota exceeded / storage unavailable — skip */
  }
}

export function removeKey(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    /* ignore */
  }
}

// ---- key helpers (one namespace, per-session suffixes) ----
/** How many times Send now has been used; the tip about it stops after a few. */
export const SEND_NOW_USES = "octoshell.tips.sendNowUses";

export const KEY = {
  // The open tabs of the chat in front, written for a rollback to an older
  // build (risk 11). Each chat's own projects live in its row (Task 4.3).
  projects: "octoshell.projects",
  // The app-wide closed list of older builds. Nothing writes it now: the
  // registry reads it for the one-time moves, then removes it (Task 4.3).
  legacyClosedProjects: "octoshell.projects.closed",
  // Set once today's open and closed tabs have moved into the chats (Task 4.2).
  sessionsMigrated: "octoshell.sessions.v1",
  // Set once the tabs a 4.2-only build left in the old lists were taken in (Task 4.3).
  sessionsReconciled: "octoshell.sessions.reconciled",
  assistant: "octoshell.assistant",
  layout: "octoshell.layout",
  groups: "octoshell.groups",
  actions: "octoshell.actions",
  assistantSessions: "octoshell.assistant.sessions",
  // Autonomy and live watch: the last pair set in any chat, which new chats start with.
  orchestrator: "octoshell.orchestrator",
  // A chat's own pair (Task 4.3, S4). Its delete removes it.
  orchestratorFor: (id: string) => `octoshell.orchestrator.${id}`,
  // Read by nothing: the registry removes it once at launch (older builds stored the live-watch set).
  watch: "octoshell.watch",
  agentsPanelH: "octoshell.agents.panelH",
  /** Each side panel\'s open and pinned settings, and which was opened last. */
  panels: "octoshell.layout.panels",
  /** The old hand-fold record, read once to fill `panels`, then removed. */
  folded: "octoshell.layout.folded",
  aiModel: "octoshell.ai.model",
  aiProfiles: "octoshell.ai.profiles",
  aiProfile: "octoshell.ai.profile",
  agentDefaults: "octoshell.defaults.agent",
  orchestratorDefaults: "octoshell.defaults.orchestrator",
  globalRules: "octoshell.settings.globalRules",
  spendLimit: "octoshell.settings.spendLimit",
  questionTimeout: "octoshell.settings.questionTimeout",
  workspaceSettings: "octoshell.settings.workspace",
  appearanceSettings: "octoshell.settings.appearance",
  notifications: "octoshell.settings.notifications",
  codexSeeded: "octoshell.accounts.codexSeeded",
  systemSettings: "octoshell.settings.system",
  sttEngine: "octoshell.settings.sttEngine",
  whisperModel: "octoshell.settings.whisperModel",
  dictationLanguage: "octoshell.settings.dictationLanguage",
  reviewAgent: "octoshell.settings.reviewAgent",
  ollamaSettings: "octoshell.settings.ollama",
  orchestratorMcp: "octoshell.settings.orchestratorMcp",
  skillsOff: "octoshell.settings.skillsOff",
  autoUpdateCheck: "octoshell.settings.autoUpdateCheck",
  taskJournal: "octoshell.tasks.journal",
  qaHistory: "octoshell.qa.history",
  manualTests: "octoshell.qa.manualTests",
  contracts: "octoshell.contracts",
  updateLastCheck: "octoshell.updates.lastCheck",
  orchestratorReadonly: "octoshell.settings.orchestratorReadonly",
  dispatchTiers: "octoshell.settings.dispatchTiers",
  memorySettings: "octoshell.settings.memory",
  mobileSettings: "octoshell.settings.mobile",
  notifySettings: "octoshell.settings.notifications",
  envVars: "octoshell.settings.envVars",
  contextStrategy: "octoshell.settings.contextStrategy",
  contextOverrides: "octoshell.settings.contextOverrides",
  progressSteps: "octoshell.settings.progressSteps",
  lastTunnelUrl: "octoshell.mobile.lastTunnelUrl",
  modsDisabled: "octoshell.mods.disabled",
  projectScripts: "octoshell.settings.projectScripts",
  strategyRoster: "octoshell.strategy.roster",
  strategyPlans: "octoshell.strategy.plans",
  strategyRoles: "octoshell.strategy.roles",
  onboardingDone: "octoshell.onboardingDone",
  agentCfgDir: (id: string) => `octoshell.cfgdir.${id}`,
  collapsed: "octoshell.collapsed",
  blocks: (id: string) => `octoshell.blocks.${id}`,
  agent: (id: string) => `octoshell.agent.${id}`,
  mode: (id: string) => `octoshell.mode.${id}`,
  turnFailed: (id: string) => `octoshell.turnFailed.${id}`,
  model: (id: string) => `octoshell.model.${id}`,
  effort: (id: string) => `octoshell.effort.${id}`,
  provider: (id: string) => `octoshell.provider.${id}`,
  approval: (id: string) => `octoshell.approval.${id}`,
  edits: (id: string) => `octoshell.edits.${id}`,
  pr: (id: string) => `octoshell.pr.${id}`,
  peers: (id: string) => `octoshell.peers.${id}`,
  declSeen: (id: string) => `octoshell.declseen.${id}`,
  rulesOwed: (id: string) => `octoshell.rulesowed.${id}`,
  /** The MCP servers this tab picked (null: the Settings default). */
  mcp: (id: string) => `octoshell.mcp.${id}`,
};

/** Every key a tab stores under its id, which is what forgetting a tab removes.
 *  `effort`, `pr`, `peers` and `declSeen` stay out on purpose: forget() has never
 *  removed them. */
export function sessionKeys(id: string): string[] {
  return [
    KEY.blocks(id), // legacy localStorage history, if any
    KEY.agent(id),
    KEY.mode(id),
    KEY.turnFailed(id),
    KEY.rulesOwed(id),
    KEY.model(id),
    KEY.provider(id),
    KEY.agentCfgDir(id),
    KEY.approval(id),
    KEY.edits(id),
    KEY.mcp(id),
  ];
}

/** The input mode a tab comes back in after a restart: the one it was left in.
 *  A tab saved before the mode was stored comes back as an agent when it has an
 *  agent conversation, since that is how it was being used. Before this, every
 *  restored tab came back as a shell, and the next prompt ran as a command. */
export function loadMode(id: string): "shell" | "agent" {
  const saved = loadJSON<unknown>(KEY.mode(id), null);
  if (saved === "shell" || saved === "agent") return saved;
  return loadJSON<string | null>(KEY.agent(id), null) ? "agent" : "shell";
}
