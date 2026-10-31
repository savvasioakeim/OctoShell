// The real dependencies of the orchestrator's sessions, and the one registry
// the app uses. This is the only orchestrator file that value-imports the
// Tauri-backed stores; OrchestratorSession.ts and sessionRegistry.ts stay pure
// so node tests can load them with fakes.
import { listen } from "@tauri-apps/api/event";
import { AiClient } from "../ai/AiClient";
import { accountsForPrompt } from "../ai/dispatchChoice";
import { fmtResume, haltKind, limitResetFor } from "../ai/limits";
import { guideDate, guideText } from "../ai/modelGuide";
import { usageStore } from "../ai/usageStore";
import { supportsProfile, type AgentProvider } from "../agents/providers";
import { memoryStore } from "../memory/memoryStore";
import { modStore } from "../mods/modStore";
import { notifyEvent } from "../notifications/notify";
import { platform, shellLabel } from "../platform/platform";
import { settingsStore } from "../settings/settingsStore";
import { taskJournal } from "../tasks/taskJournal";
import { deleteChatDb, loadChatsDb, saveChatDb } from "../util/db";
import { KEY, loadJSON, removeKey, saveJSON } from "../util/persist";
import type { Autonomy } from "./chatState";
import { buildSystem, memorySection } from "./prompt";
import { SessionRegistry, type RegistryDeps } from "./sessionRegistry";

/** Autonomy and live watch as the chat panel stores them (global until 3.4).
 *  `autoRun` is the old boolean; "autonomous" was a short-lived third state
 *  that is now what Auto means. */
function flags(): { autonomy: Autonomy; liveWatch: boolean } {
  const f = loadJSON<{ autoRun?: boolean; autonomy?: string; liveWatch?: boolean }>(KEY.orchestrator, {});
  return {
    autonomy: f.autonomy === "confirm" || (!f.autonomy && !f.autoRun) ? "confirm" : "auto",
    liveWatch: !!f.liveWatch,
  };
}

const realDeps: RegistryDeps = {
  saveChat: saveChatDb,
  deleteChat: deleteChatDb,
  loadChats: loadChatsDb,
  storage: { load: loadJSON, save: saveJSON, remove: removeKey },
  legacy: { sessions: KEY.assistantSessions, single: KEY.assistant, actions: KEY.actions },
  now: () => Date.now(),
  uuid: () => crypto.randomUUID(),
  // AiClient holds no state, so one per chat costs nothing (H1).
  makeClient: () => new AiClient(),
  listen: (event, cb) => listen(event, cb),
  onSettings: (cb) => settingsStore.subscribe(cb),
  settings: () => settingsStore.getSnapshot(),
  flags,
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
  fmtResume,
  notify: notifyEvent,
  journal: (cwd) => taskJournal.get(cwd)?.entries ?? [],
  modMcp: () => modStore.mcpServers(),
  timers: { set: (fn, ms) => setTimeout(fn, ms), clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) },
};

export const sessionRegistry = new SessionRegistry(realDeps);
