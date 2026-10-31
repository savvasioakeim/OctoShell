// Node fakes for the orchestrator engine (lane 3). Pure data, no Tauri.
import { SessionRegistry } from "../../../src/orchestrator/sessionRegistry.ts";

/** Let pending promises and queued microtasks run. */
export const flush = () => new Promise((r) => setTimeout(r, 0));

export const user = (content, x = {}) => ({ role: "user", content, ...x });
export const asst = (content, x = {}) => ({ role: "assistant", content, ...x });

/** A stored chat row: `n` user messages named `<id>0..`, saved at `at`. */
export const row = (id, n, at, x = {}) => ({
  id,
  title: id,
  updatedAt: at,
  messages: Array.from({ length: n }, (_, i) => user(`${id}${i}`)),
  actionState: {},
  ...x,
});

export const LEGACY = { sessions: "octoshell.assistant.sessions", single: "octoshell.assistant", actions: "octoshell.actions" };

/** Registry deps. `rows` are the database's chat rows (null = database unavailable);
 *  `local` is what localStorage holds, by key. Records every save and delete. */
export function fakeDeps(over = {}) {
  const { rows = [], local = {}, ...rest } = over;
  const store = new Map(Object.entries(local));
  let n = 0;
  let clock = 10_000;
  const deps = {
    saved: [],
    deleted: [],
    db: rows === null ? null : new Map(rows.map((r) => [r.id, r])),
    async loadChats() {
      if (deps.db === null) return null;
      return [...deps.db.values()].map((r) => ({ id: r.id, data: JSON.stringify(r) }));
    },
    async saveChat(c) {
      deps.saved.push(structuredClone(c));
      deps.db?.set(c.id, structuredClone(c));
      return true;
    },
    async deleteChat(id) {
      deps.deleted.push(id);
      deps.db?.delete(id);
    },
    storage: {
      store,
      load: (k, f) => (store.has(k) ? structuredClone(store.get(k)) : f),
      save: (k, v) => void store.set(k, structuredClone(v)),
      remove: (k) => void store.delete(k),
    },
    legacy: LEGACY,
    now: () => ++clock,
    uuid: () => `id-${++n}`,
    ...rest,
  };
  return deps;
}

/** A host with no tabs. */
export function fakeHost(over = {}) {
  return {
    selected: [],
    tabs: () => [],
    activeId: () => "",
    select(id) { this.selected.push(id); },
    createWorktree: async () => null,
    requestRemove: () => {},
    ...over,
  };
}

/** The last stored copy of chat `id`. */
export const lastSaved = (deps, id) => deps.saved.filter((c) => c.id === id).at(-1);

/** A started registry over chats `ids`, each with one message, the first newest. */
export async function started(ids, over = {}) {
  const deps = fakeDeps({ rows: ids.map((id, i) => row(id, 1, 1000 - i)), ...over });
  const r = new SessionRegistry(deps);
  await r.start(fakeHost());
  r.deps = deps;
  return r;
}
