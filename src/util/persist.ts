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
export const KEY = {
  projects: "octoshell.projects",
  runningServers: "octoshell.servers.running",
  closedProjects: "octoshell.projects.closed",
  assistant: "octoshell.assistant",
  layout: "octoshell.layout",
  groups: "octoshell.groups",
  actions: "octoshell.actions",
  assistantSessions: "octoshell.assistant.sessions",
  orchestrator: "octoshell.orchestrator",
  orchestratorCommands: "octoshell.orchestrator.commands",
  agentsPanelH: "octoshell.agents.panelH",
  aiModel: "octoshell.ai.model",
  aiProfiles: "octoshell.ai.profiles",
  aiProfile: "octoshell.ai.profile",
  agentDefaults: "octoshell.defaults.agent",
  orchestratorDefaults: "octoshell.defaults.orchestrator",
  globalRules: "octoshell.settings.globalRules",
  spendLimit: "octoshell.settings.spendLimit",
  workspaceSettings: "octoshell.settings.workspace",
  appearanceSettings: "octoshell.settings.appearance",
  systemSettings: "octoshell.settings.system",
  dictationLanguage: "octoshell.settings.dictationLanguage",
  reviewAgent: "octoshell.settings.reviewAgent",
  taskChoice: "octoshell.settings.taskChoice",
  ollamaSettings: "octoshell.settings.ollama",
  orchestratorMcp: "octoshell.settings.orchestratorMcp",
  skillsOff: "octoshell.settings.skillsOff",
  autoUpdateCheck: "octoshell.settings.autoUpdateCheck",
  taskJournal: "octoshell.tasks.journal",
  qaHistory: "octoshell.qa.history",
  contracts: "octoshell.contracts",
  updateLastCheck: "octoshell.updates.lastCheck",
  orchestratorReadonly: "octoshell.settings.orchestratorReadonly",
  memorySettings: "octoshell.settings.memory",
  mobileSettings: "octoshell.settings.mobile",
  notifySettings: "octoshell.settings.notifications",
  envVars: "octoshell.settings.envVars",
  lastTunnelUrl: "octoshell.mobile.lastTunnelUrl",
  modsDisabled: "octoshell.mods.disabled",
  projectScripts: "octoshell.settings.projectScripts",
  projectMcp: "octoshell.settings.projectMcp",
  strategyRoster: "octoshell.strategy.roster",
  strategyPlans: "octoshell.strategy.plans",
  strategyRoles: "octoshell.strategy.roles",
  onboardingDone: "octoshell.onboardingDone",
  /** True from the first launch until its steps are done or closed. */
  firstSteps: "octoshell.firstSteps",
  /** The workspace in front, or "hub". */
  openWorkspace: "octoshell.openWorkspace",
  recordingClips: "octoshell.recording.clips",
  recordingAgents: "octoshell.recording.agents",
  recordingLook: "octoshell.recording.look",
  /** Agents get a browser to test with. */
  agentsBrowse: "octoshell.agentsBrowse",
  /** The names and addresses of sign-ins for tests, nothing secret. */
  browserLogins: "octoshell.browserLogins",
  /** A recording that goes on, and what to put back in OBS after it. */
  recordingLeft: "octoshell.recording.left",
  agentCommands: (id: string) => `octoshell.commands.${id}`,
  rulesOwed: (id: string) => `octoshell.rulesowed.${id}`,
  codexNote: (id: string) => `octoshell.codexnote.${id}`,
  agentCfgDir: (id: string) => `octoshell.cfgdir.${id}`,
  collapsed: "octoshell.collapsed",
  blocks: (id: string) => `octoshell.blocks.${id}`,
  agent: (id: string) => `octoshell.agent.${id}`,
  model: (id: string) => `octoshell.model.${id}`,
  effort: (id: string) => `octoshell.effort.${id}`,
  provider: (id: string) => `octoshell.provider.${id}`,
  approval: (id: string) => `octoshell.approval.${id}`,
  pr: (id: string) => `octoshell.pr.${id}`,
  history: (id: string, mode: "shell" | "agent") => `octoshell.history.${mode}.${id}`,
  peers: (id: string) => `octoshell.peers.${id}`,
  /** What a project's input was left with: see ShellController.saveLeft. */
  left: (id: string) => `octoshell.left.${id}`,
  activeProject: "octoshell.activeProject",
  chatProjects: "octoshell.chat.projects",
  assistantUnsent: "octoshell.assistant.unsent",
  declSeen: (id: string) => `octoshell.declseen.${id}`,
};
