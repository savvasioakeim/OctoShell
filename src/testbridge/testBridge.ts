// The page's half of the test bridge: answers what src-tauri/src/testbridge.rs
// passes on. App imports it only in a debug build made for another bundle id, so
// neither a release nor a debug build of the real app ever runs it.
//
// The ops here are the ones every feature needs. One that serves a single
// feature is added together with that feature. scripts/test-bridge/README.md
// lists them.
import { emit, listen } from "@tauri-apps/api/event";
import type { Block, ShellController } from "../shell/ShellController";
import { statusOf } from "../shell/agentStatus";
import { settingsStore } from "../settings/settingsStore";
import type { AgentProvider } from "../agents/providers";
import { accountKey, limitsOf } from "../agents/planLimits";
import { leftAgo } from "../away/AwayCard";
import { orchestratorView } from "../strategy/orchestratorBridge";
import {
  BridgeError, cap, click, drag, describe, flags, idOf, press, promptOf, query, reachable, roleOf, scrollerOf, setValue,
  snapshot, str, target, wheel, type Args, type Reply,
} from "./dom";

export interface BridgeTab {
  id: string;
  name: string;
  cwd: string;
  controller: ShellController;
  worktree?: { parentId: string };
}

/** What App lets the bridge see and do, as of its latest render. */
export interface BridgeHost {
  tabs: BridgeTab[];
  activeId: string;
  select: (id: string) => void;
  open: (cwd: string) => Promise<void>;
  /** The sidebar's own close: a worktree tab still asks first. */
  close: (id: string) => void;
}

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

/** Wait for React to render what an op changed. */
async function settle(done: () => boolean, what: string, ms = 10_000): Promise<void> {
  for (const end = Date.now() + ms; !done(); ) {
    if (Date.now() > end) throw new BridgeError(`${what} (waited ${ms} ms)`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** A tab by id or name; the active one when `ref` is empty. */
function findTab(host: BridgeHost, ref: unknown): BridgeTab {
  const want = str(ref) ?? host.activeId;
  const tab = host.tabs.find((t) => t.id === want) ?? host.tabs.find((t) => t.name === want);
  if (!tab) throw new BridgeError(`no tab "${want}" (tabs: ${host.tabs.map((t) => t.name).join(", ")})`);
  return tab;
}

function wireBlock(b: Block): Reply {
  return { ...wireKind(b), ...(b.turn && { turn: b.turn }) };
}

function wireKind(b: Block): Reply {
  switch (b.kind) {
    case "command":
      return { kind: b.kind, command: b.command, status: b.status, exitCode: b.exitCode ?? null, output: cap(b.outputText, 2000) };
    case "agentText":
      return { kind: b.kind, role: b.role, text: cap(b.text, 2000), ...(b.command && { command: b.command.name }), ...(b.choice && { choice: b.choice }) };
    case "agentTool":
      return { kind: b.kind, tool: b.toolName, input: cap(b.toolInput, 400), status: b.status, isError: !!b.isError };
    case "agentApproval":
      return { kind: b.kind, tool: b.toolName, input: cap(b.toolInput, 400), status: b.status };
  }
}

function tabState(t: BridgeTab, active: boolean, blocks: number): Reply {
  const s = t.controller.getSnapshot();
  return {
    id: t.id,
    name: t.name,
    cwd: s.cwd || t.cwd,
    active,
    worktree: !!t.worktree,
    mode: s.mode,
    busy: s.busy,
    input: s.input,
    agent: {
      status: statusOf(s),
      busy: s.agentBusy,
      checking: s.agentChecking,
      checked: s.agentChecked,
      reviewing: t.controller.review.getSnapshot().busy,
      review: t.controller.review.getSnapshot().verdict,
      needsInput: s.agentNeedsInput,
      provider: s.agentProvider,
      lent: s.agentLent,
      model: s.agentModel,
      effort: s.agentEffort,
      approval: s.agentApproval,
      queue: s.agentQueue.map((q) => cap(q.text, 400)),
      sessionId: s.agentSessionId,
      context: s.agentContext,
      limits: limitsOf(accountKey(s.agentConfigDir, settingsStore.getSnapshot().system.sandboxAgentCommands, s.agentProvider)),
      progress: s.agentProgress,
      mcp: s.agentMcp,
    },
    blockCount: s.blocks.length,
    blocks: blocks > 0 ? s.blocks.slice(-blocks).map(wireBlock) : [],
  };
}

function orchestratorState(n: number): Reply | null {
  const v = orchestratorView();
  if (!v) return null;
  return {
    thinking: v.thinking,
    messageCount: v.messages.length,
    messages: n > 0 ? v.messages.slice(-n).map((m) => ({ role: m.role, text: cap(m.content, 400) })) : [],
  };
}

/** Settings with every secret blanked: answers end up in logs and evidence. */
function redact(v: unknown, key = ""): unknown {
  if (typeof v === "string" && /token|secret|password|api_?key/i.test(key)) return v ? "(set)" : "";
  if (Array.isArray(v)) return v.map((x) => redact(x));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redact(x, k)]));
  return v;
}

function settingsAt(path: string | undefined): unknown {
  let v: unknown = redact(settingsStore.getSnapshot());
  for (const k of path?.split(".") ?? []) v = v && typeof v === "object" ? (v as Record<string, unknown>)[k] : undefined;
  return v ?? null;
}

type Patch<F extends (v: never) => unknown> = Parameters<F>[0];
const SETTERS: Record<string, (v: never) => unknown> = {
  agent: (v: Patch<typeof settingsStore.setAgentDefaults>) => settingsStore.setAgentDefaults(v),
  orchestrator: (v: Patch<typeof settingsStore.setOrchestratorDefaults>) => settingsStore.setOrchestratorDefaults(v),
  workspace: (v: Patch<typeof settingsStore.setWorkspace>) => settingsStore.setWorkspace(v),
  appearance: (v: Patch<typeof settingsStore.setAppearance>) => settingsStore.setAppearance(v),
  system: (v: Patch<typeof settingsStore.setSystem>) => settingsStore.setSystem(v),
  reviewAgent: (v: Patch<typeof settingsStore.setReviewAgent>) => settingsStore.setReviewAgent(v),
  taskChoice: (v: Patch<typeof settingsStore.setTaskChoice>) => settingsStore.setTaskChoice(v),
  profile: (v: { name: string; configDir: string; provider?: AgentProvider }) => settingsStore.addProfile(v.name, v.configDir, v.provider),
  notifications: (v: Patch<typeof settingsStore.setNotifications>) => settingsStore.setNotifications(v),
  memory: (v: Patch<typeof settingsStore.setMemory>) => settingsStore.setMemory(v),
  globalRules: (v: string) => settingsStore.setGlobalRules(v),
};

function boxOf(el: Element): Reply {
  const { x, y, width, height } = el.getBoundingClientRect();
  return { x, y, width, height };
}

/** The element a `type` or `key` call means, else the tab's prompt box. For
 *  `type`, `text` is what to type and never a way to find the field. */
function fieldFor(host: BridgeHost, a: Args, byText: boolean): Element {
  const pick = byText ? a : { ...a, text: undefined };
  return str(pick.id) || str(pick.role) || str(pick.name) || str(pick.text) ? target(pick) : promptOf(findTab(host, a.tab).controller);
}

async function handle(getHost: () => BridgeHost, op: string, a: Args): Promise<Reply> {
  const host = getHost();
  switch (op) {
    case "state": {
      const blocks = typeof a.blocks === "number" ? a.blocks : 5;
      const tabs = str(a.tab) ? [findTab(host, a.tab)] : host.tabs;
      return {
        page: { visibility: document.visibilityState, focused: document.hasFocus() },
        activeTab: host.activeId,
        tabs: tabs.map((t) => tabState(t, t.id === host.activeId, blocks)),
        orchestrator: orchestratorState(blocks),
      };
    }
    case "snapshot":
      return snapshot(str(a.id) ? target(a) : document.body, typeof a.max_chars === "number" ? a.max_chars : 40_000);
    case "find":
      return { matches: query(a).slice(0, 50).map((el) => ({ ...describe(el), flags: flags(el, roleOf(el) ?? ""), box: boxOf(el), ...(el instanceof HTMLTextAreaElement && { value: el.value }) })) };
    case "scroll": {
      const el = target(a);
      if (a.to === undefined) el.scrollIntoView({ block: "center", behavior: "instant" });
      else if (a.to === "top" || a.to === "bottom") {
        const box = scrollerOf(el);
        if (!box) throw new BridgeError("scroll: that element isn't inside anything that scrolls");
        box.scrollTo({ top: a.to === "top" ? 0 : box.scrollHeight, behavior: "instant" });
      } else throw new BridgeError('scroll: "to" is "top" or "bottom"');
      await tick();
      return { scrolled: describe(el) };
    }
    case "click": {
      const el = target(a);
      reachable(el, a, "click");
      const clicked = describe(el);
      click(el, a.button === "right");
      await tick();
      return { clicked };
    }
    case "wheel":
    case "drag": {
      const el = target(a);
      const n = (v: unknown) => (typeof v === "number" ? v : undefined);
      if (op === "wheel") wheel(el, n(a.by) ?? 100, n(a.x), n(a.y));
      else drag(el, n(a.dx) ?? 0, n(a.dy) ?? 0);
      await tick();
      return { [op]: describe(el), box: boxOf(el) };
    }
    case "type": {
      const el = fieldFor(host, a, false);
      const text = typeof a.text === "string" ? a.text : "";
      reachable(el, a, "type into");
      if (el instanceof HTMLSelectElement) {
        const opt = [...el.options].find((o) => o.text.trim() === text || o.value === text);
        if (!opt) throw new BridgeError(`[${idOf(el)}] has no option "${text}" (has: ${[...el.options].map((o) => o.text.trim()).join(", ")})`);
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(el, opt.value);
        el.dispatchEvent(new Event("change", { bubbles: true }));
      } else if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
        setValue(el, a.replace === false ? el.value + text : text);
      } else throw new BridgeError(`[${idOf(el)}] is not a text field`);
      await tick();
      const { value } = el;
      if (a.submit === true) {
        press(el, "Enter");
        await tick();
      }
      return { field: describe(el), value };
    }
    case "key": {
      const key = str(a.key);
      if (!key) throw new BridgeError("key needs key, like Enter or Ctrl+Enter");
      const el = fieldFor(host, a, true);
      reachable(el, a, "press a key on");
      const handled = press(el, key);
      await tick();
      return { field: describe(el), handled };
    }
    case "paste": {
      const el = fieldFor(host, a, false);
      reachable(el, a, "paste into");
      const data = new DataTransfer();
      if (str(a.text)) data.setData("text/plain", str(a.text)!);
      if (a.image === true) {
        const canvas = Object.assign(document.createElement("canvas"), { width: 8, height: 8 });
        const png = await new Promise<Blob | null>((r) => canvas.toBlob(r));
        data.items.add(new File([png!], "image.png", { type: "image/png" }));
      }
      // False when the page left it to the text box, which a synthetic paste
      // does not reach: the text itself is not inserted.
      const handled = !el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
      await tick();
      return { field: describe(el), handled };
    }
    case "open_tab": {
      const cwd = str(a.cwd);
      if (!cwd) throw new BridgeError("open_tab needs cwd");
      await host.open(cwd);
      const opened = () => getHost().tabs.find((t) => t.cwd === cwd);
      await settle(() => opened()?.id === getHost().activeId, `open_tab: ${cwd} never came to the front`);
      return { tab: tabState(opened()!, true, 0) };
    }
    case "select_tab": {
      const { id } = findTab(host, a.tab);
      host.select(id);
      await settle(() => getHost().activeId === id, "select_tab: the tab never came to the front");
      return { tab: tabState(findTab(getHost(), id), true, 0) };
    }
    case "close_tab": {
      const tab = findTab(host, a.tab);
      // Closing a worktree tab opens a dialog that can delete its folder. That
      // answer belongs to whoever drives the dialog, not to this op.
      if (tab.worktree) throw new BridgeError("close_tab: a worktree tab asks first; use the dialog");
      host.close(tab.id);
      await settle(() => !getHost().tabs.some((t) => t.id === tab.id), `close_tab: "${tab.name}" is still open`);
      return {};
    }
    case "settings_get":
      return { value: settingsAt(str(a.path)) };
    case "settings_set": {
      const section = str(a.section);
      const set = section && Object.keys(SETTERS).includes(section) ? SETTERS[section] : undefined;
      if (!set) throw new BridgeError(`settings_set section must be one of: ${Object.keys(SETTERS).join(", ")}`);
      set(a.value as never);
      return { value: settingsAt(section) };
    }
    case "storage_set": {
      // For seeding a store before a relaunch. The running page has already read
      // its own copy and may write it back, so relaunch right after.
      const key = str(a.key);
      if (!key?.startsWith("octoshell.")) throw new BridgeError("storage_set needs a key that starts with octoshell.");
      localStorage.setItem(key, JSON.stringify(a.value ?? null));
      return {};
    }
    case "long_waits": {
      // Timers of 50 minutes and more fire after `ms`, and find that long gone by.
      const ms = Number(a.ms);
      const [wait, clock] = [window.setTimeout, Date.now];
      let ahead = 0;
      Date.now = () => clock.call(Date) + ahead;
      window.setTimeout = ((run: () => void, delay = 0, ...more: unknown[]) =>
        delay < 50 * 60_000 ? wait(run, delay, ...more) : wait(() => { ahead += delay; run(); }, ms)) as typeof window.setTimeout;
      return {};
    }
    case "next_folder": {
      // The system's folder window cannot be driven, so its answer is given here.
      const cwd = str(a.cwd) ?? null;
      const real = window.fetch;
      window.fetch = (...args) => {
        const url = String(args[0] instanceof Request ? args[0].url : args[0]);
        if (!decodeURIComponent(url).includes("plugin:dialog|open")) return real(...args);
        window.fetch = real;
        return Promise.resolve(new Response(JSON.stringify(cwd), { headers: { "content-type": "application/json", "Tauri-Response": "ok" } }));
      };
      return {};
    }
    case "come_back": {
      leftAgo((typeof a.minutes === "number" ? a.minutes : 0) * 60_000);
      window.dispatchEvent(new Event("focus"));
      await tick();
      return {};
    }
    case "logs": {
      const since = typeof a.since_seq === "number" ? a.since_seq : 0;
      return { entries: logs.filter((l) => l.seq > since) };
    }
    default:
      throw new BridgeError(`unknown op "${op}"`);
  }
}

/** Errors and warnings the page logged, newest last. An exception inside a
 *  handler shows up nowhere else in a build that has no console open. */
const logs: { seq: number; at: number; level: string; text: string }[] = [];
let logSeq = 0;
const LOG_CAP = 200;

function logText(p: unknown): string {
  if (p instanceof Error) return `${p.message}\n${p.stack ?? ""}`;
  if (typeof p === "string") return p;
  try {
    return JSON.stringify(p) ?? String(p);
  } catch {
    return Object.prototype.toString.call(p); // cyclic, or a toJSON that throws
  }
}

function keepLog(level: string, parts: unknown[]): void {
  logs.push({ seq: ++logSeq, at: Date.now(), level, text: cap(parts.map(logText).join(" "), 4000) });
  if (logs.length > LOG_CAP) logs.shift();
}

function captureLogs(): () => void {
  const { error, warn } = console;
  console.error = (...p: unknown[]) => { error.apply(console, p); keepLog("error", p); };
  console.warn = (...p: unknown[]) => { warn.apply(console, p); keepLog("warn", p); };
  const onError = (e: ErrorEvent) => keepLog("uncaught", [e.error ?? e.message]);
  const onRejection = (e: PromiseRejectionEvent) => keepLog("unhandled rejection", [e.reason]);
  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", onRejection);
  return () => {
    console.error = error;
    console.warn = warn;
    window.removeEventListener("error", onError);
    window.removeEventListener("unhandledrejection", onRejection);
  };
}

/** Answer requests until the returned function is called. `getHost` is read on
 *  every request, so an op always sees App's latest render. */
export function startTestBridge(getHost: () => BridgeHost): () => void {
  const uncapture = captureLogs();
  const un = listen<{ id: number; op: string; args: Args | null }>("testbridge://request", (e) => {
    const { id, op, args } = e.payload;
    void handle(getHost, op, args ?? {})
      .then((r) => ({ ok: true, ...r }))
      .catch((err: unknown) => ({ ok: false, error: err instanceof Error ? err.message : String(err) }))
      .then((data) => emit("testbridge://response", { id, data }));
  });
  void un.then(() => emit("testbridge://ready"));
  return () => {
    uncapture();
    void un.then((f) => f());
  };
}
