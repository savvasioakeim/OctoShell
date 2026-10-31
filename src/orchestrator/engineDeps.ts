// The real dependencies of the orchestrator's sessions, and the one registry
// the app uses. This is the only orchestrator file that value-imports the
// Tauri-backed stores; OrchestratorSession.ts and sessionRegistry.ts stay pure
// so node tests can load them with fakes.
import { deleteChatDb, loadChatsDb, saveChatDb } from "../util/db";
import { KEY, loadJSON, removeKey, saveJSON } from "../util/persist";
import { SessionRegistry, type RegistryDeps } from "./sessionRegistry";

const realDeps: RegistryDeps = {
  saveChat: saveChatDb,
  deleteChat: deleteChatDb,
  loadChats: loadChatsDb,
  storage: { load: loadJSON, save: saveJSON, remove: removeKey },
  legacy: { sessions: KEY.assistantSessions, single: KEY.assistant, actions: KEY.actions },
  now: () => Date.now(),
  uuid: () => crypto.randomUUID(),
};

export const sessionRegistry = new SessionRegistry(realDeps);
