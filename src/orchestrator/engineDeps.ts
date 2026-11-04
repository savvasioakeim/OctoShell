// The real dependencies of the orchestrator's sessions, and the one registry
// the app uses. This is the only orchestrator file that value-imports the
// Tauri-backed stores; OrchestratorSession.ts and sessionRegistry.ts stay pure
// so node tests can load them with fakes.
import { listen } from "@tauri-apps/api/event";
import { AiClient } from "../ai/AiClient";
import type { OrchestratorAction } from "../ai/actions";
import { accountsForPrompt, nextRoomAt, rankAccounts, resolveChoice } from "../ai/dispatchChoice";
import { fmtResume, haltKind, limitResetFor } from "../ai/limits";
import { guideDate, guideText } from "../ai/modelGuide";
import { usageStore } from "../ai/usageStore";
import { supportsProfile, type AgentProvider } from "../agents/providers";
import { normCwd } from "../agents/contracts";
import { memoryStore } from "../memory/memoryStore";
import { modStore } from "../mods/modStore";
import { notifyEvent } from "../notifications/notify";
import { platform, shellLabel } from "../platform/platform";
import { projectConfigStore } from "../projects/projectConfig";
import { qaHistory, qaKey } from "../qa/qaHistory";
import { openQaWindow } from "../qa/qaHost";
import { aggregateReviews } from "../review/ReviewAgentController";
import { serviceStore } from "../services/serviceStore";
import { sessionStore } from "../sessions/sessionStore";
import { accountKindFor, settingsStore } from "../settings/settingsStore";
import { taskJournal } from "../tasks/taskJournal";
import { deleteChatDb, loadChatsDb, saveChatDb } from "../util/db";
import { DRAFT, dropDraft, onBeforeFlush, readDraft } from "../util/drafts";
import { KEY, loadJSON, removeKey, saveJSON } from "../util/persist";
import type { EngineController } from "./OrchestratorSession";
import { buildSystem, memorySection } from "./prompt";
import { worktreeCtxOf } from "./resolve";
import { SessionRegistry, type RegistryDeps } from "./sessionRegistry";
import type { TurnRecorderDeps } from "../memory/turnRecorder";

/** An agent that has not started a conversation yet. Smart dispatch sets up
 *  only these: switching one mid-conversation would throw its context away. */
function isNewAgent(c: EngineController): boolean {
  const s = c.getSnapshot();
  return !s.agentBusy && !s.agentSessionId && !s.blocks.some((b) => b.kind === "agentText" && b.role === "user");
}

/** Smart dispatch: set a NEW agent up with the provider, account, model and
 *  effort the orchestrator proposed, after OctoShell has checked them (see
 *  dispatchChoice.ts). An agent already in a conversation keeps its own. */
async function applyChoice(a: Extract<OrchestratorAction, { kind: "dispatch" }>, c: EngineController): Promise<void> {
  const s = settingsStore.getSnapshot();
  if (!s.dispatchTiers.enabled) return;
  if (!isNewAgent(c)) {
    // The orchestrator judged this a limit OctoShell couldn't see and asked to
    // move it. Switching starts a fresh session, and the dispatch's own brief is
    // what that session gets. Asked for by name only, so a stray "account" on a
    // working agent can't throw its conversation away.
    const idle = () => {
      const now = c.getSnapshot();
      return !now.agentBusy && !now.agentHalt;
    };
    if (!a.account || !a.moveAccount || !idle()) return;
    await usageStore.ensureFresh(60_000);
    if (!idle()) return; // someone started a turn during the read
    const now = c.getSnapshot();
    const moved = resolveChoice({ account: a.account }, { provider: now.agentProvider, configDir: now.agentConfigDir }, settingsStore.getSnapshot());
    if (moved.configDir !== now.agentConfigDir) c.setAgentConfigDir(moved.configDir);
    return;
  }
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

const realDeps: RegistryDeps = {
  saveChat: saveChatDb,
  // A deleted chat's draft goes with it.
  deleteChat: (id: string) => {
    dropDraft(DRAFT.chat(id));
    return deleteChatDb(id);
  },
  hasDraft: (id: string) => readDraft(DRAFT.chat(id)) !== "",
  loadChats: loadChatsDb,
  storage: { load: loadJSON, save: saveJSON, remove: removeKey },
  legacy: { sessions: KEY.assistantSessions, single: KEY.assistant, actions: KEY.actions, watch: KEY.watch },
  projectKeys: { open: KEY.projects, closed: KEY.legacyClosedProjects, migrated: KEY.sessionsMigrated, reconciled: KEY.sessionsReconciled },
  flagKeys: { global: KEY.orchestrator, of: KEY.orchestratorFor },
  now: () => Date.now(),
  uuid: () => crypto.randomUUID(),
  // AiClient holds no state, so one per chat costs nothing (H1).
  makeClient: () => new AiClient(),
  listen: (event, cb) => listen(event, cb),
  onSettings: (cb) => settingsStore.subscribe(cb),
  sessions: sessionStore,
  settings: () => settingsStore.getSnapshot(),
  buildSystem,
  memorySection,
  accountsForPrompt: () => accountsForPrompt(settingsStore.getSnapshot()),
  guideStamp: () => {
    const text = guideText(settingsStore.getSnapshot());
    return `${guideDate(text)?.toISOString() ?? ""}:${text.length}`;
  },
  supportsProfile: (p) => supportsProfile(p as AgentProvider),
  osName: () => ({ windows: "Windows", macos: "macOS", linux: "Linux" })[platform().os],
  shellLabel: () => shellLabel(),
  recall: (q, project, k) => memoryStore.recall(q, project, k),
  ensureUsageFresh: (ms) => usageStore.ensureFresh(ms),
  haltKind: (e) => haltKind(e),
  limitResetFor,
  nextOrchestratorAccount: async (provider, except) => {
    const kind = accountKindFor(provider as AgentProvider);
    if (!kind) return null;
    await usageStore.ensureFresh(60_000);
    const best = rankAccounts(settingsStore.getSnapshot(), kind, except)[0];
    return best ? { id: best.id, name: best.name } : null;
  },
  orchestratorRoomAt: (provider) => {
    const kind = accountKindFor(provider as AgentProvider);
    return kind ? nextRoomAt(settingsStore.getSnapshot(), kind) : null;
  },
  moveOrchestrator: (profileId) => settingsStore.setOrchestratorDefaults({ profileId }),
  fmtResume,
  notify: notifyEvent,
  journal: (cwd) => taskJournal.get(cwd)?.entries ?? [],
  modMcp: () => modStore.mcpServers(),
  timers: { set: (fn, ms) => setTimeout(fn, ms), clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) },
  applyChoice,
  remember: (m) => memoryStore.remember(m),
  sentBriefs: new Map(),
  normCwd,
  aggregateReviews,
  qa: {
    add: (p) => qaHistory.add(p),
    get: (id) => qaHistory.get(id),
    setResults: (id, r) => qaHistory.setResults(id, r),
    open: (items, h, results) => openQaWindow(items, h, results),
    key: qaKey,
  },
  services: { start: (o) => serviceStore.start(o), stop: (id) => serviceStore.stop(id) },
  projectDev: (cwd) => projectConfigStore.get(cwd).dev,
  // Settings' root, the chat's repos, and its known worktree tabs (H19).
  worktreeCtx: (tabs) => worktreeCtxOf(settingsStore.getSnapshot().workspace.worktreeRoot, tabs),
};

export const sessionRegistry = new SessionRegistry(realDeps);
// A tab picked in a chat is written with the chat's next save; quit and blur
// write it now, so a restart opens on it.
onBeforeFlush(() => sessionRegistry.saveDirty());

/** The memory recorder's real dependencies (App starts the one recorder). */
export const turnRecorderDeps: TurnRecorderDeps = {
  on: () => settingsStore.getSnapshot().memory.enabled,
  remember: (m) => memoryStore.remember(m),
  worktreeRoot: () => settingsStore.getSnapshot().workspace.worktreeRoot,
};
