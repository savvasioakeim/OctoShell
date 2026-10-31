// Node fakes for the orchestrator engine (lane 3). Pure data, no Tauri.
import { SessionRegistry } from "../../../src/orchestrator/sessionRegistry.ts";
import { OrchestratorSession } from "../../../src/orchestrator/OrchestratorSession.ts";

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

/** A promise the test settles by hand. */
function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** The orchestrator's AiClient. Each `chatSession` call waits until the test
 *  settles it with `reply(i, r)` or `fail(i, err)`; either may come first.
 *  `live`: what `liveInput` answers (`"never"` leaves it pending). */
export function fakeClient(o = {}) {
  const { live = false, steerJoins = true } = o;
  const turns = [];
  const turn = (i) => (turns[i] ??= deferred());
  const c = {
    calls: [],
    steers: [],
    sendNows: [],
    cancels: [],
    chatSession(msgs, system, opts) {
      const i = c.calls.length;
      c.calls.push({ msgs: structuredClone(msgs), system, opts: { ...opts } });
      return turn(i).promise;
    },
    liveInput: () => (live === "never" ? new Promise(() => {}) : Promise.resolve(live)),
    steer(reqId, prompt, uuid, now) {
      const d = deferred();
      c.steers.push({ reqId, prompt, uuid, now, join: d.resolve });
      if (steerJoins !== "manual") d.resolve(steerJoins);
      return d.promise;
    },
    sendNow: async (id) => void c.sendNows.push(id),
    cancel: async (id) => void c.cancels.push(id),
    reply: (i, r) => turn(i).resolve({ sessionId: null, ...r }),
    fail: (i, err) => turn(i).reject(new Error(err)),
    lastReq: () => c.calls.at(-1)?.opts.requestId,
  };
  return c;
}

/** The settings fields the turn engine reads, with today's defaults. */
export function fakeSettings(over = {}) {
  return {
    profiles: [{ id: "p1", name: "work", configDir: "/cfg/work" }],
    orchestrator: { provider: "claude", model: null, profileId: "p1" },
    memory: { enabled: false, topK: 6, retentionMonths: 6 },
    dispatchTiers: { enabled: false, preference: "balanced" },
    ollama: { baseUrl: "http://localhost:11434", contextWindow: 8192, temperature: 0.2 },
    orchestratorMcp: [],
    orchestratorReadonly: true,
    workspace: { orchestratorWorktrees: true, autoClean: "off" },
    reviewAgent: { enabled: false },
    globalRules: "",
    spendLimitUsd: null,
    ...over,
  };
}

/** Timers the test fires by hand. */
export function fakeTimers() {
  const t = {
    pending: [],
    set(fn, ms) {
      const h = { fn, ms };
      t.pending.push(h);
      return h;
    },
    clear(h) {
      t.pending = t.pending.filter((x) => x !== h);
    },
    fireAll() {
      const due = t.pending.splice(0);
      for (const h of due) h.fn();
    },
  };
  return t;
}

/** Registry deps. `rows` are the database's chat rows (null = database unavailable);
 *  `local` is what localStorage holds, by key. Records every save and delete,
 *  every notice, and every client the registry makes (by chat id). */
export function fakeDeps(over = {}) {
  const { rows = [], local = {}, settings: settingsOver, live, liveNever, steerJoins, ...rest } = over;
  const store = new Map(Object.entries(local));
  let n = 0;
  let clock = 10_000;
  let settings = fakeSettings(settingsOver);
  const settingsSubs = new Set();
  const listeners = new Map();
  const clientOpts = { live: liveNever ? "never" : live, steerJoins };
  const deps = {
    saved: [],
    deleted: [],
    notified: [],
    clients: new Map(),
    timers: fakeTimers(),
    makeClient(id) {
      const c = fakeClient(clientOpts);
      deps.clients.set(id, c);
      return c;
    },
    listen(event, cb) {
      listeners.set(event, [...(listeners.get(event) ?? []), cb]);
      return Promise.resolve(() => {});
    },
    /** A Tauri event from the backend. */
    emit(event, payload) {
      for (const cb of listeners.get(event) ?? []) cb({ payload });
    },
    onSettings(cb) {
      settingsSubs.add(cb);
      return () => settingsSubs.delete(cb);
    },
    /** Change the settings the way the Settings page does. */
    setSettings(p) {
      settings = { ...settings, ...p };
      for (const cb of [...settingsSubs]) cb();
    },
    settings: () => settings,
    flags: () => ({ autonomy: "confirm", liveWatch: false }),
    buildSystem: (i) => `SYSTEM names=${i.names} recalled=${i.recalled.length}`,
    memorySection: (items) => (items.length ? `MEMORY ${items.length}` : ""),
    accountsForPrompt: () => "ACCOUNTS",
    guideStamp: () => "guide",
    supportsProfile: (p) => p === "claude",
    recall: async () => [],
    ensureUsageFresh: async () => {},
    haltKind: () => null,
    limitResetFor: async () => null,
    fmtResume: (until) => `at ${until}`,
    notify(id, icon, title, body, meta, opts) {
      deps.notified.push({ id, icon, title, body, meta, opts });
    },
    journal: () => [],
    modMcp: () => ({}),
    osName: () => "macOS",
    shellLabel: () => "zsh",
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

/** One session on its own, outside a registry, with its own fake client.
 *  `o`: fakeDeps overrides plus `row` (the stored chat), `host`, `provider`,
 *  `reset` (the usage-limit reset, epoch seconds). */
export function session(o = {}) {
  const { row: r, host = fakeHost(), provider, reset, ...over } = o;
  const deps = fakeDeps({
    ...(provider ? { settings: { orchestrator: { provider, model: null, profileId: "p1" } } } : {}),
    ...(reset !== undefined ? { limitResetFor: async () => reset } : {}),
    ...over,
  });
  deps.timers = over.timers ?? deps.timers;
  const client = deps.makeClient("s");
  const s = new OrchestratorSession(r ?? { id: "s", title: "New chat", updatedAt: 1, messages: [], actionState: {} }, host, { ...deps, client });
  return { s, client, deps, host };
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
  /** The fake client of chat `id`, building its session if need be. */
  r.clientOf = (id) => (r.get(id), deps.clients.get(id));
  return r;
}
