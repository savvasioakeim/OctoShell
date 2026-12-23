// Node fakes for the orchestrator engine (lane 3). Pure data, no Tauri.
import { SessionRegistry } from "../../../src/orchestrator/sessionRegistry.ts";
import { OrchestratorSession } from "../../../src/orchestrator/OrchestratorSession.ts";
import { createSessionStore } from "../../../src/sessions/sessionStore.ts";
import { worktreeCtxOf } from "../../../src/orchestrator/resolve.ts";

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

export const LEGACY = { sessions: "octoshell.assistant.sessions", single: "octoshell.assistant", actions: "octoshell.actions", watch: "octoshell.watch" };
/** Where today's tab lists live, and the mark that they moved into the chats (Task 4.2). */
export const PROJECT_KEYS = { open: "octoshell.projects", closed: "octoshell.projects.closed", migrated: "octoshell.sessions.v1", reconciled: "octoshell.sessions.reconciled" };
/** Where autonomy and live watch are stored: the global pair and each chat's own (Task 4.3). */
export const FLAG_KEYS = { global: "octoshell.orchestrator", of: (id) => `octoshell.orchestrator.${id}` };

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
  const { rows = [], local = {}, settings: settingsOver, live, liveNever, steerJoins, autonomy = "confirm", liveWatch = false, ...rest } = over;
  const store = new Map(Object.entries(local));
  // A registry reads the flags from storage: the options seed the global pair.
  if ((over.autonomy !== undefined || over.liveWatch !== undefined) && !store.has(FLAG_KEYS.global)) store.set(FLAG_KEYS.global, { autonomy, liveWatch });
  let n = 0;
  let clock = 10_000;
  let settings = fakeSettings(settingsOver);
  const settingsSubs = new Set();
  const listeners = new Map();
  const clientOpts = { live: liveNever ? "never" : live, steerJoins };
  // Autonomy and live watch for a session built on its own (a registry reads
  // and writes them through storage, per chat).
  let flagState = { autonomy, liveWatch };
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
    flags: () => flagState,
    flagWrites: [],
    setFlags(_id, f) {
      flagState = { ...f };
      deps.flagWrites.push({ ...f });
    },
    /** A session on its own is the chat on screen; the registry overrides this. */
    isFront: () => true,
    /** Every prompt input built, in order. */
    systemInputs: [],
    buildSystem(i) {
      deps.systemInputs.push(i);
      return `SYSTEM names=${i.names} recalled=${i.recalled.length}`;
    },
    /** The worktree root and what the tabs say, as engineDeps.ts builds it. */
    worktreeCtx: (tabs) => worktreeCtxOf(settings.workspace?.worktreeRoot ?? "", tabs),
    memorySection: (items) => (items.length ? `MEMORY ${items.length}` : ""),
    accountsForPrompt: () => "ACCOUNTS",
    guideStamp: () => "guide",
    supportsProfile: (p) => p === "claude",
    recall: async () => [],
    ensureUsageFresh: async () => {},
    haltKind: () => null,
    limitResetFor: async () => null,
    nextOrchestratorAccount: async () => null,
    orchestratorRoomAt: () => null,
    moveOrchestrator: () => {},
    fmtResume: (until) => `at ${until}`,
    notify(id, icon, title, body, meta, opts) {
      deps.notified.push({ id, icon, title, body, meta, opts });
    },
    journal: () => [],
    modMcp: () => ({}),
    remembered: [],
    remember(m) {
      deps.remembered.push(m);
    },
    applyChoice: async () => {},
    sentBriefs: new Map(),
    normCwd: (cwd) => cwd.trim().split("\\").join("/").replace(/\/+$/, "").toLowerCase(),
    aggregateReviews: () => ({ anyActive: false, pending: 0, blocking: [], readyForQa: false }),
    qa: fakeQa(),
    services: fakeServices(),
    projectDev: () => undefined,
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
      /** Every key saved and removed, in order. */
      writes: [],
      removes: [],
      load: (k, f) => (store.has(k) ? structuredClone(store.get(k)) : f),
      save: (k, v) => {
        deps.storage.writes.push(k);
        store.set(k, structuredClone(v));
      },
      remove: (k) => {
        deps.storage.removes.push(k);
        store.delete(k);
      },
    },
    legacy: LEGACY,
    projectKeys: PROJECT_KEYS,
    flagKeys: FLAG_KEYS,
    /** Each registry's own session store, so tests don't share rows. */
    sessions: createSessionStore(),
    now: () => ++clock,
    uuid: () => `id-${++n}`,
    ...rest,
  };
  return deps;
}

/** One session on its own, outside a registry, with its own fake client.
 *  `o`: fakeDeps overrides plus `row` (the stored chat), `host`, `tabs` (the
 *  host's open tabs, see fakeTab), `provider`, `autonomy`, `reset` (the
 *  usage-limit reset, epoch seconds). */
export function session(o = {}) {
  const { row: r, tabs = [], host = fakeHost({ list: tabs }), provider, reset, autonomy, ...over } = o;
  const deps = fakeDeps({
    ...(provider ? { settings: { orchestrator: { provider, model: null, profileId: "p1" } } } : {}),
    ...(reset !== undefined ? { limitResetFor: async () => reset } : {}),
    ...(autonomy ? { autonomy } : {}),
    ...over,
  });
  deps.timers = over.timers ?? deps.timers;
  // On its own, the spend brake sums the host's tabs (in a registry it sums
  // every chat's, S18).
  deps.overSpend ??= () => {
    const limit = deps.settings().spendLimitUsd;
    return limit != null && host.tabs().reduce((n, t) => n + (t.controller.getSnapshot().agentTokens?.costUsd ?? 0), 0) >= limit;
  };
  const client = deps.makeClient("s");
  const s = new OrchestratorSession(r ?? { id: "s", title: "New chat", updatedAt: 1, messages: [], actionState: {} }, host, { ...deps, client });
  return { s, client, deps, host, tabs };
}

/** A host over the tabs in `list` (none by default). It records every tab it
 *  selects, every worktree it is asked for (the tab it made, and the chat it
 *  was made for when a registry asks), and every Remove. A new worktree is not
 *  in `list` yet, as in the app until React renders it. A tab's `session`
 *  names the chat that owns it (the app's Tab.session).
 *
 *  `lazy` holds tabs that aren't built yet (Task 4.3b): `unbuilt()` lists
 *  them as data, and `build(id)` moves one into `list`, records it in
 *  `built`, and hands it back (null for one it doesn't hold). */
export function fakeHost(over = {}) {
  const h = {
    list: [],
    lazy: [],
    built: [],
    selected: [],
    created: [],
    createdIn: [],
    createdTabs: [],
    removed: [],
    tabs: () => h.list,
    /** The row's order: `rowOrder` when a test sets one, else the built tabs then the lazy ones. */
    rowOrder: null,
    order: () => h.rowOrder ?? [...h.list, ...h.lazy].map((t) => t.id),
    unbuilt: () => h.lazy.map((t) => ({ id: t.id, name: t.name, cwd: t.controller.getCwd(), ...(t.worktree ? { worktree: t.worktree } : {}) })),
    async build(id) {
      h.built.push(id);
      const t = h.lazy.find((x) => x.id === id);
      if (!t) return h.list.find((x) => x.id === id) ?? null;
      h.lazy = h.lazy.filter((x) => x !== t);
      h.list = [...h.list, t];
      return t;
    },
    activeId: () => "",
    select(id) {
      h.selected.push(id);
    },
    async createWorktree(src, branch, sessionId) {
      h.created.push([src, branch]);
      h.createdIn.push(sessionId);
      const from = h.list.find((t) => t.id === src) ?? h.lazy.find((t) => t.id === src);
      const name = branch.replace(/\//g, "-");
      const t = fakeTab(`wt${h.created.length}`, name, `${from?.controller.getCwd() ?? ""}/.octoshell/worktrees/${name}`);
      t.session = sessionId ?? from?.session;
      h.createdTabs.push(t);
      return t;
    },
    requestRemove(id) {
      h.removed.push(id);
      return "asked";
    },
    ...over,
  };
  return h;
}

/** An open tab whose controller records what the engine does to it. `snap`
 *  overrides the controller's snapshot (agentBusy, agentHalt, blocks, …);
 *  `set(p)` changes it later. runAgent refuses while the agent is busy, and
 *  otherwise makes it busy, as the real one does. */
export function fakeTab(id, name, cwd, snap = {}) {
  let s = { cwd, agentBusy: false, agentHalt: null, agentTokens: null, agentWaiting: null, blocks: [], ...snap };
  let rev = { active: false, busy: false, verdict: null };
  let peers = [];
  const subs = new Set();
  const revSubs = new Set();
  const t = {
    id,
    name,
    runs: [],
    cancels: 0,
    reviews: 0,
    modes: [],
    set(p) {
      s = { ...s, ...p };
      for (const fn of [...subs]) fn();
    },
    /** Change the tab's review agent state, as the review store does. */
    setReview(p) {
      rev = { ...rev, ...p };
      for (const fn of [...revSubs]) fn();
    },
    /** How many listeners the tab's controller and review store have. */
    subCount: () => subs.size + revSubs.size,
    controller: {
      getSnapshot: () => s,
      subscribe(fn) {
        subs.add(fn);
        return () => subs.delete(fn);
      },
      getCwd: () => s.cwd,
      setMode: (m) => void t.modes.push(m),
      runAgent(prompt, opts) {
        if (s.agentBusy) return false;
        t.runs.push({ prompt, opts });
        t.set({ agentBusy: true });
        return true;
      },
      cancelAgent() {
        t.cancels++;
        t.set({ agentBusy: false });
      },
      clearHalt: () => {},
      requestReview: async () => void t.reviews++,
      setPeers: (p) => void (peers = p),
      getPeers: () => peers,
      addPeer: (l) => void (peers = [...peers, l]),
      dismissWaiting: () => {},
      setAgentProvider: () => {},
      setAgentConfigDir: () => {},
      setAgentModel: () => {},
      setAgentEffort: () => {},
      onAskAi: null,
      onUserStopped: null,
      review: {
        getSnapshot: () => rev,
        subscribe(fn) {
          revSubs.add(fn);
          return () => revSubs.delete(fn);
        },
      },
    },
  };
  return t;
}

/** QA history and the QA window. `open` records each opening with its handlers,
 *  so a test can start a server or close the window by hand. */
export function fakeQa() {
  let n = 0;
  const q = {
    sessions: [],
    opened: [],
    add({ items, key }) {
      const have = key && q.sessions.find((s) => s.key === key);
      if (have) return have.id;
      const s = { id: `qa${++n}`, key, items, results: null };
      q.sessions.push(s);
      return s.id;
    },
    get: (id) => q.sessions.find((s) => s.id === id),
    setResults(id, results) {
      const s = q.get(id);
      if (s) s.results = results;
    },
    async open(items, handlers, results) {
      q.opened.push({ items, handlers, results });
    },
    key: (text) => `k:${text}`,
  };
  return q;
}

/** Managed dev servers: records starts and stops. */
export function fakeServices() {
  let n = 0;
  const v = {
    started: [],
    stopped: [],
    async start(o) {
      v.started.push(o);
      return { id: `svc${++n}`, url: `http://localhost:${5000 + n}` };
    },
    async stop(id) {
      v.stopped.push(id);
    },
  };
  return v;
}

/** The last stored copy of chat `id`. */
export const lastSaved = (deps, id) => deps.saved.filter((c) => c.id === id).at(-1);

/** A started registry over chats `ids`, each with one message, the first newest
 *  (or the stored `rows` given), with a host over `tabs`. A tab belongs to the
 *  chat its `session` names, else to the first chat; `tabsBySession` gives
 *  each chat its own (Task 4.4), and `lazyBySession` the tabs the host holds
 *  unbuilt (Task 4.3b; list them in the chat's stored `projects` too). */
export async function started(ids, over = {}) {
  const { tabs: plain = [], tabsBySession = {}, lazyBySession = {}, rows, ...rest } = over;
  const first = ids[0] ?? rows?.[0]?.id;
  for (const t of plain) t.session ??= first;
  const tabs = [...plain];
  for (const [sid, list] of Object.entries(tabsBySession)) {
    for (const t of list) t.session = sid;
    tabs.push(...list);
  }
  const lazy = [];
  for (const [sid, list] of Object.entries(lazyBySession)) {
    for (const t of list) t.session = sid;
    lazy.push(...list);
  }
  const deps = fakeDeps({ rows: rows ?? ids.map((id, i) => row(id, 1, 1000 - i)), ...rest });
  const r = new SessionRegistry(deps);
  r.host = fakeHost({ list: tabs, lazy });
  await r.start(r.host);
  r.deps = deps;
  /** The fake client of chat `id`, building its session if need be. */
  r.clientOf = (id) => (r.get(id), deps.clients.get(id));
  return r;
}
