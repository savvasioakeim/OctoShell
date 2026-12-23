// A real ShellController on real stores, with a clock the test moves. Only the
// edge is fake: Tauri commands and events, xterm, the DOM. Agent output goes in
// as the CLI's own stream lines, through the real parser, so a test states what
// the CLI printed and reads back what OctoShell launched next.
import "./shellLoader.mjs";
import { mock } from "node:test";
import { emitFromBackend, world } from "./shellFakes.mjs";

const el = () => ({
  style: {},
  dataset: {},
  children: [],
  appendChild() {},
  append() {},
  remove() {},
  classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
  setAttribute() {},
  getAttribute: () => null,
  addEventListener() {},
  removeEventListener() {},
  getBoundingClientRect: () => ({ width: 0, height: 0, top: 0, left: 0 }),
  querySelector: () => null,
  getContext: () => null,
});
const store = new Map();
globalThis.window = globalThis;
globalThis.__TEST_BRIDGE__ = false; // Vite defines it; the app's normal build has it off
globalThis.addEventListener ??= () => {};
globalThis.removeEventListener ??= () => {};
globalThis.document = {
  createElement: el,
  body: el(),
  head: el(),
  documentElement: el(),
  hasFocus: () => false,
  addEventListener() {},
  removeEventListener() {},
  visibilityState: "visible",
  querySelector: () => null,
};
globalThis.localStorage = {
  getItem: (k) => store.get(k) ?? null,
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
  clear: () => store.clear(),
};
globalThis.getComputedStyle = () => ({ getPropertyValue: () => "", lineHeight: "20px" });
globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
globalThis.cancelAnimationFrame = (h) => clearTimeout(h);

/** Thursday 2026-11-05 12:00 UTC, in epoch seconds. Every test starts here. */
export const NOW = 1_793_880_000;
export const H = 3600;
export const MIN = 60;

// usageStore starts a background interval on import; a test process must not
// wait on it.
const realSetInterval = globalThis.setInterval;
globalThis.setInterval = (...a) => realSetInterval(...a).unref();
mock.timers.enable({ apis: ["setTimeout", "Date"], now: NOW * 1000 });

const { ShellController } = await import("../../../src/shell/ShellController.ts");
const { settingsStore } = await import("../../../src/settings/settingsStore.ts");
const { usageStore } = await import("../../../src/ai/usageStore.ts");
const { taskJournal } = await import("../../../src/tasks/taskJournal.ts");

export { settingsStore, ShellController, taskJournal, usageStore, world };

const realImmediate = globalThis.setImmediate;
/** Let every promise and backend answer that is already due run. */
export async function settle() {
  for (let i = 0; i < 30; i++) await new Promise((r) => realImmediate(r));
}

/** Move the clock and run what comes due. */
export async function advance(seconds) {
  mock.timers.tick(seconds * 1000);
  await settle();
}

export const nowSec = () => Date.now() / 1000;

let tabs = [];
let serial = 0;

/** A reading as the backend's usage command returns it. */
export const reading = (session, week, x = {}) => ({
  session: session && { usedPercent: session[0], resetsAt: session[1] },
  week: week && { usedPercent: week[0], resetsAt: week[1] },
  observedAt: nowSec(),
  error: null,
  plan: null,
  freeResets: null,
  ...x,
});

/** Start a test from nothing: no tabs, no profiles, no readings, the clock at NOW.
 *  `accounts`: { name, provider?, usage?, ...profile fields } where `usage` is a
 *  reading, an Error (the read fails) or a function of the clock. */
export async function reset({ accounts = [], dispatch = {} } = {}) {
  for (const t of tabs) t.dispose({ save: false });
  tabs = [];
  await settle();
  mock.timers.setTime(NOW * 1000);
  world.reset();
  usageStore.entries = {};
  usageStore.inflight.clear();
  for (const p of [...settingsStore.getSnapshot().profiles]) settingsStore.removeProfile(p.id);
  settingsStore.setDispatchTiers({ enabled: true, moveOnLimit: true, moveSelfOnLimit: false, maxUsedPercent: null });
  settingsStore.setDispatchTiers(dispatch);
  const usage = new Map();
  for (const a of accounts) {
    const { name, provider, usage: u, ...extra } = a;
    const dir = `/acct/${name}`;
    const p = settingsStore.addProfile(name, dir, provider ?? "claude");
    if (Object.keys(extra).length) settingsStore.setProfile(p.id, extra);
    usage.set(dir, u);
  }
  const read = (dir) => {
    const u = usage.get(dir);
    if (u instanceof Error) throw u;
    if (u === undefined) return reading(null, null, { error: "no reading" });
    return typeof u === "function" ? u() : u;
  };
  world.commands.claude_usage = (args) => read(args.configDir);
  world.commands.codex_usage = (args) => read(args.codexHome);
  return { usage };
}

/** A tab on `provider`, logged in to `account`. */
export async function openTab({ provider = "claude", account = null, cwd = "/repo" } = {}) {
  const id = `tab-${++serial}`;
  const c = new ShellController(id);
  tabs.push(c);
  await c.init(cwd);
  if (provider !== "claude") c.setAgentProvider(provider);
  if (account) c.setAgentConfigDir(`/acct/${account}`);
  await settle();
  world.calls = [];
  return tab(c, id, provider);
}

function tab(c, id, provider) {
  const native = provider === "claude";
  const t = {
    c,
    id,
    snap: () => c.getSnapshot(),
    /** The CLI prints one stream line. */
    line: (ev) => emitFromBackend("agent://event", { id, data: JSON.stringify(ev) }),
    /** The CLI session reports its id. */
    session: (sid) => t.line(native ? { type: "system", subtype: "init", session_id: sid } : { sessionUpdate: "noop", session_id: sid }),
    /** An ordinary assistant message: Claude's reaches the feed as stream deltas. */
    say: (text) =>
      native
        ? t.line({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } } })
        : t.line({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } }),
    /** The CLI's own failure message: an assistant message from no model. */
    synthetic: (text) => t.line({ type: "assistant", message: { model: "<synthetic>", content: [{ type: "text", text }] } }),
    rateEvent: (status, resetsAt, rateLimitType = "five_hour") =>
      t.line({ type: "rate_limit_event", rate_limit_info: { status, resetsAt, rateLimitType } }),
    /** The turn ends. */
    done: async (code = 0, error) => {
      emitFromBackend("agent://done", { id, code, error });
      await settle();
    },
    /** Start a turn and wait until the CLI was launched. */
    run: async (prompt, opts) => {
      const ok = c.runAgent(prompt, opts);
      await settle();
      return ok;
    },
    /** What was launched for this tab: { cmd, prompt, resume, configDir, command }. */
    sends: () =>
      world.calls
        .filter((x) => (x.cmd === "agent_send" || x.cmd === "acp_send") && x.args.id === id)
        .map((x) => ({ cmd: x.cmd, ...x.args })),
    lastSend: () => t.sends().at(-1),
    cancels: () => world.calls.filter((x) => /^(agent_cancel|acp_cancel|acp_interrupt)$/.test(x.cmd) && x.args.id === id).map((x) => x.cmd),
    /** System lines and replies in the feed. */
    texts: () => c.getBlocks().filter((b) => b.kind === "agentText").map((b) => b.text),
    notes: () => c.getBlocks().filter((b) => b.kind === "agentText" && b.text.startsWith("⏸")).map((b) => b.text),
    dir: () => c.getSnapshot().agentConfigDir,
    halt: () => c.getSnapshot().agentHalt,
    busy: () => c.getSnapshot().agentBusy,
  };
  return t;
}
