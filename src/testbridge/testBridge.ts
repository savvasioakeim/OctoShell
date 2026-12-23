// The webview half of the test bridge (src-tauri/src/testbridge.rs), which the
// unattended run's verifier drives through scripts/test-bridge/mcp.mjs.
//
// Only a debug build contains this module: App imports it behind
// `__TEST_BRIDGE__` (see vite.config.ts), so a release bundle has none of it.
// Everything happens inside the page. Clicks and keys are synthetic DOM events,
// so the bridge never moves the cursor or takes focus from the app in front.

import { emit, listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { homeDir } from "@tauri-apps/api/path";
import type { Block, ShellController } from "../shell/ShellController";
import { statusOf } from "../shell/agentStatus";
import { PROVIDER_DEFS, type AgentProvider } from "../agents/providers";
import { settingsStore, type SettingsState } from "../settings/settingsStore";
import { notifyLog, openNotifiedTab } from "../notifications/notify";
import { debugOverrides } from "../util/debugOverrides";
import { lastAutoVacuum } from "../util/db";
import { awayState, cameBack, goneAway } from "../recaps/recaps";
import { manualTests } from "../qa/manualTesting";
import { orchestratorView } from "../strategy/orchestratorBridge";
import type { ClosedRow } from "../projects/closedProjects";
import { KEY, loadJSON, loadMode } from "../util/persist";
import { sessionStore } from "../sessions/sessionStore";
import type { SessionRow } from "../sessions/sessionTypes";

/** A tab as App hands it over. A tab not built yet (Task 4.3b) has no
 *  controller: `state` reports it from its stored keys, and `select_tab`
 *  builds it. */
export interface BridgeTab {
  id: string;
  name: string;
  cwd: string;
  controller?: ShellController;
  /** Set on a worktree tab: the repo tab it belongs to. */
  worktree?: { parentId: string };
}

/** A tab whose controller is built. */
type BuiltBridgeTab = BridgeTab & { controller: ShellController };

/** What App lets the bridge see and do. `session` names a chat; without it,
 *  each call is about the chat in front. */
export interface BridgeHost {
  /** A chat's tabs, built or not, in the sidebar's order. Another chat's are
   *  there once it was loaded (`load`). */
  tabs: (session?: string) => BridgeTab[];
  /** The tab a chat shows (the chat in front's on screen). */
  activeId: (session?: string) => string;
  /** The chat whose tabs App rendered last. Read in an animation frame, that
   *  render has committed. */
  front: () => string;
  /** Load chat `session`'s tabs from its row, as its first time in front
   *  does. Nothing starts. */
  load: (session: string) => Promise<void>;
  select: (id: string) => void;
  /** Build tab `id` if it isn't yet; null when it isn't open or won't start. */
  build: (id: string) => Promise<BuiltBridgeTab | null>;
  /** Open `cwd` as a project tab (or return the one already open there). */
  open: (cwd: string, name?: string) => Promise<BuiltBridgeTab>;
  /** Close a tab as the sidebar's × does: it goes to the Closed list. */
  close: (id: string) => void;
  /** Reopen a Closed row by its id, or a closed tab by its folder. Null when
   *  nothing came back (not closed, the folder is gone, or it won't start). */
  reopen: (ref: { id?: string; cwd?: string }, session?: string) => Promise<BuiltBridgeTab | null>;
  /** Remove an open tab, or a Closed row by its id, as Remove from OctoShell
   *  does once confirmed (a repo takes its open worktrees with it). Answers
   *  the tab ids it forgot, none when it couldn't. */
  remove: (id: string, deleteFromDisk: boolean, session?: string) => string[];
  /** The Closed list, as the sidebar shows it. */
  closed: (session?: string) => ClosedRow[];
  /** The chats, through the session registry (App holds it; the QA window
   *  has none). */
  chats: {
    /** Bring chat `id` to the front, as a click in the Chats list does. False when it's gone. */
    setForeground: (id: string) => boolean;
    /** Start a fresh chat in front, as New chat does. Answers its id. */
    newSession: () => string;
    /** How many messages chat `id` holds; null for an unknown chat. */
    messageCount: (id: string) => number | null;
    /** How many open projects chat `id`'s row holds, loaded into App or not. */
    storedOpen: (id: string) => number;
  };
}

type Args = Record<string, unknown>;
type Reply = Record<string, unknown>;

class BridgeError extends Error {}

const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
const tick = () => new Promise<void>((r) => setTimeout(r, 0));

/** Wait for React to render what an op changed, up to `ms`. */
async function settle(done: () => boolean, what: string, ms = 5000): Promise<void> {
  for (const end = Date.now() + ms; !done(); ) {
    if (Date.now() > end) throw new BridgeError(`${what} (waited ${ms} ms)`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

// ─────────────────────────────── tabs ───────────────────────────────

/** A tab of chat `session` (the chat in front's when unnamed) by id or name;
 *  the tab it shows when `ref` is empty. */
function findTab(host: BridgeHost, ref: unknown, session?: string): BridgeTab {
  const tabs = host.tabs(session);
  const want = str(ref);
  const tab = want
    ? tabs.find((t) => t.id === want) ?? tabs.find((t) => t.name === want)
    : tabs.find((t) => t.id === host.activeId(session));
  if (!tab) throw new BridgeError(want ? `no tab "${want}" (tabs: ${tabs.map((t) => t.name).join(", ") || "none"})` : "no tab is open");
  return tab;
}

const BLOCK_TEXT = 400;
const cap = (s: string | undefined, n = BLOCK_TEXT) => (s && s.length > n ? s.slice(0, n) + "…" : s ?? "");

function wireBlock(b: Block): Reply {
  switch (b.kind) {
    case "command":
      return { kind: b.kind, command: b.command, status: b.status, exitCode: b.exitCode ?? null, output: cap(b.outputText, 2000) };
    case "agentText":
      return { kind: b.kind, role: b.role, text: cap(b.text, 2000), queued: !!b.queued };
    case "agentTool":
      return { kind: b.kind, tool: b.toolName, input: cap(b.toolInput), status: b.status, isError: !!b.isError };
    case "agentApproval":
      return { kind: b.kind, tool: b.toolName, status: b.status, questions: b.questions?.map((q) => q.question) ?? [] };
    case "agentCommand":
      return {
        kind: b.kind,
        command: b.command,
        args: b.args,
        text: cap(b.text, 2000),
        context: b.context ? { used: b.context.used, window: b.context.window, categories: b.context.categories.length } : null,
        recap: b.recap ?? null,
      };
    case "agentCompact":
      return { kind: b.kind, trigger: b.trigger, before: b.before, after: b.after };
  }
}

function tabState(t: BridgeTab, active: boolean, blocks: number): Reply {
  if (!t.controller) return unbuiltState(t, active);
  const s = t.controller.getSnapshot();
  return {
    id: t.id,
    name: t.name,
    cwd: s.cwd || t.cwd,
    active,
    built: true,
    mode: s.mode,
    busy: s.busy,
    input: s.input,
    agent: {
      status: statusOf(s),
      busy: s.agentBusy,
      needsInput: s.agentNeedsInput,
      activity: s.agentActivity,
      provider: s.agentProvider,
      model: s.agentModel,
      effort: s.agentEffort,
      configDir: s.agentConfigDir,
      approval: s.agentApproval,
      sessionId: s.agentSessionId,
      inTerminal: s.agentInTerminal,
      context: s.agentContext,
      limits: s.agentLimits,
      liveModel: s.agentLiveModel,
      branch: s.branch,
      tokens: s.agentTokens,
      halt: s.agentHalt,
      waiting: s.agentWaiting,
      progress: s.agentProgress,
      doneGate: s.agentDoneGate,
      mcp: s.agentMcp,
      queue: s.blocks.flatMap((b) => (b.kind === "agentText" && b.queued ? [b.text] : [])),
    },
    // The controller's own bookkeeping for the running command, read past
    // TypeScript's `private`: `freezing` means the end marker arrived and the
    // output is being frozen into the block; `ready` is a prompt that arrived
    // meanwhile. A block stuck at "running" with freezing false never got its end.
    shell: shellInternals(t.controller),
    // `fireAt` (epoch ms) is set while an idle-compaction check is armed.
    idleCompact: t.controller.idleCompactInfo(),
    // Settings → Context strategy: each value with its source, and the keys
    // the CLI was last started with (`flags.claude` / `flags.codex`).
    context: t.controller.contextInfo(),
    // The tab's review agent: passes started, the last pass's opening prompt
    // and its verdict.
    review: reviewState(t.controller),
    blockCount: s.blocks.length,
    blocks: blocks > 0 ? s.blocks.slice(-blocks).map(wireBlock) : [],
  };
}

/** A tab not built yet: its row's data, and the mode and agent session it
 *  will come back with, read from the keys `init` reads. Nothing runs there. */
function unbuiltState(t: BridgeTab, active: boolean): Reply {
  return {
    id: t.id,
    name: t.name,
    cwd: t.cwd,
    active,
    built: false,
    mode: loadMode(t.id),
    busy: false,
    agent: { status: "idle", busy: false, sessionId: loadJSON<string | null>(KEY.agent(t.id), null) },
    blockCount: null,
    blocks: [],
  };
}

function reviewState(c: ShellController): Reply {
  const r = c.review.getSnapshot();
  const first = r.blocks.find((b) => b.kind === "agentText" && b.role === "user");
  return {
    active: r.active,
    busy: r.busy,
    passes: c.review.passCount(),
    prompt: first && first.kind === "agentText" ? first.text : null,
    verdict: r.verdict,
  };
}

function shellInternals(c: ShellController): Reply {
  const p = c as unknown as { freezing?: boolean; readyPending?: boolean; current?: { command?: string } | null };
  return { freezing: !!p.freezing, readyPending: !!p.readyPending, running: p.current?.command ?? null };
}

/** Settings with every secret blanked: the answer ends up in evidence files. */
function redact(v: unknown, key = ""): unknown {
  if (typeof v === "string" && /token|secret|password|apikey|api_key/i.test(key)) return v ? "(set)" : "";
  if (Array.isArray(v)) return v.map((x) => redact(x));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redact(x, k)]));
  return v;
}

function settingsAt(path: string | undefined): unknown {
  let v: unknown = redact(settingsStore.getSnapshot());
  for (const part of path ? path.split(".") : []) v = v && typeof v === "object" ? (v as Record<string, unknown>)[part] : undefined;
  return v;
}

/** `settings_set` sections, each to the store's own setter. */
const SETTERS: Record<string, (v: never) => unknown> = {
  agent: (v: Parameters<typeof settingsStore.setAgentDefaults>[0]) => settingsStore.setAgentDefaults(v),
  orchestrator: (v: Parameters<typeof settingsStore.setOrchestratorDefaults>[0]) => settingsStore.setOrchestratorDefaults(v),
  dispatchTiers: (v: Parameters<typeof settingsStore.setDispatchTiers>[0]) => settingsStore.setDispatchTiers(v),
  workspace: (v: Parameters<typeof settingsStore.setWorkspace>[0]) => settingsStore.setWorkspace(v),
  appearance: (v: Parameters<typeof settingsStore.setAppearance>[0]) => settingsStore.setAppearance(v),
  notifications: (v: Parameters<typeof settingsStore.setNotifications>[0]) => settingsStore.setNotifications(v),
  system: (v: Parameters<typeof settingsStore.setSystem>[0]) => settingsStore.setSystem(v),
  reviewAgent: (v: Parameters<typeof settingsStore.setReviewAgent>[0]) => settingsStore.setReviewAgent(v),
  ollama: (v: Parameters<typeof settingsStore.setOllama>[0]) => settingsStore.setOllama(v),
  memory: (v: Parameters<typeof settingsStore.setMemory>[0]) => settingsStore.setMemory(v),
  mobile: (v: Parameters<typeof settingsStore.setMobile>[0]) => settingsStore.setMobile(v),
  globalRules: (v: string) => settingsStore.setGlobalRules(v),
  spendLimitUsd: (v: number | null) => settingsStore.setSpendLimit(v),
  questionTimeoutMin: (v: number | null) => settingsStore.setQuestionTimeout(v),
  sttEngine: (v: SettingsState["sttEngine"]) => settingsStore.setSttEngine(v),
  autoUpdateCheck: (v: boolean) => settingsStore.setAutoUpdateCheck(v),
  orchestratorReadonly: (v: boolean) => settingsStore.setOrchestratorReadonly(v),
  envVars: (v: string[]) => settingsStore.setEnvVars(v),
  contextStrategy: (v: SettingsState["contextStrategy"]) => settingsStore.setContextStrategy(v),
  progressSteps: (v: SettingsState["progressSteps"]) => settingsStore.setProgressSteps(v),
  /** Adds an account: `{ name, configDir, provider? }`. Answers with its id. */
  profiles: (v: { name: string; configDir: string; provider?: "claude" | "codex" }) =>
    settingsStore.addProfile(v.name, v.configDir, v.provider).id,
};

/** "codex" and "claude" as the verifier would say them, or any provider id. */
function providerOf(v: string): AgentProvider {
  const id = v === "codex" ? "acp-codex" : v;
  if (!(id in PROVIDER_DEFS)) throw new BridgeError(`unknown provider "${v}" (try: ${Object.keys(PROVIDER_DEFS).join(", ")})`);
  return id as AgentProvider;
}

async function openTab(host: BridgeHost, a: Args): Promise<Reply> {
  const cwd = str(a.cwd);
  if (!cwd) throw new BridgeError("open_tab needs cwd");
  const tab = await host.open(cwd, str(a.name));
  const c = tab.controller;
  const provider = str(a.provider);
  if (provider) c.setAgentProvider(providerOf(provider));
  if (a.model !== undefined) c.setAgentModel(str(a.model) ?? null);
  if (a.effort !== undefined) c.setAgentEffort(str(a.effort) ?? null);
  const profile = str(a.profile);
  if (profile) {
    const p = settingsStore.getSnapshot().profiles.find((x) => x.id === profile || x.name === profile);
    if (!p) throw new BridgeError(`no profile "${profile}"; add one with settings_set section "profiles", or pass config_dir`);
    c.setAgentConfigDir(p.configDir);
  }
  if (a.config_dir !== undefined) c.setAgentConfigDir(str(a.config_dir) ?? null);
  if (typeof a.approval === "boolean") c.setAgentApproval(a.approval);
  c.setMode(a.kind === "agent" ? "agent" : "shell");
  host.select(tab.id);
  await tick();
  return { ok: true, tab: tabState(tab, true, 0) };
}

// ─────────────────────────────── chats ───────────────────────────────

const frontId = (): string | null => sessionStore.getSnapshot().foregroundId;
/** Every chat as the Chats list has it, newest first, with how many messages it holds. */
const sessionsWire = (host: BridgeHost): Reply[] =>
  sessionStore.getSnapshot().rows.map((r) => ({ ...r, messageCount: host.chats.messageCount(r.id) }));

/** A chat by id, or by title when only one chat has it. */
function findSession(ref: unknown): SessionRow {
  const want = str(ref);
  if (!want) throw new BridgeError("say which chat: session, an id or a title (see sessions)");
  const rows = sessionStore.getSnapshot().rows;
  const byId = rows.find((r) => r.id === want);
  if (byId) return byId;
  const named = rows.filter((r) => r.title === want);
  if (named.length === 1) return named[0];
  throw new BridgeError(
    named.length
      ? `${named.length} chats are titled "${want}"; name it by id (see sessions)`
      : `no chat "${want}" (chats: ${rows.map((r) => r.title).join(", ") || "none"})`,
  );
}

/** The chat a project op names, its tabs loaded; undefined (the chat in
 *  front) when the op names none. */
async function opSession(host: BridgeHost, a: Args): Promise<string | undefined> {
  if (a.session === undefined) return undefined;
  const id = findSession(a.session).id;
  await host.load(id);
  return id;
}

/** The next animation frame, or 100 ms when none comes (a hidden page, where
 *  WebKit stops frames). Answers whether a frame ran. */
function nextFrame(): Promise<boolean> {
  return new Promise((done) => {
    const t = setTimeout(() => {
      cancelAnimationFrame(f);
      done(false);
    }, 100);
    const f = requestAnimationFrame(() => {
      clearTimeout(t);
      done(true);
    });
  });
}

/** A built tab's prompt box is on screen and takes input. */
function composerReady(tab: BridgeTab): boolean {
  if (!tab.controller) return false;
  const el = Array.from(document.querySelectorAll("textarea")).find((t) => controllerOf(t) === tab.controller);
  return !!el && visible(el) && !el.disabled;
}

/** Wait, a frame at a time, until chat `sid` is usable: App rendered its
 *  tabs, and the tab it shows is built with its prompt box on screen (a chat
 *  with no projects: its empty workspace is up). The time runs from `t0`
 *  (performance.now()) to that frame. `frames` is false when the page showed
 *  no animation frame on the way, so the number is a timer's, not a frame's. */
async function untilInteractive(host: BridgeHost, sid: string, t0: number, ms = 15_000): Promise<{ ms: number; frames: boolean; activeTab: string | null }> {
  let frames = true;
  for (;;) {
    frames = (await nextFrame()) && frames;
    const now = performance.now();
    if (host.front() === sid) {
      const tabs = host.tabs();
      // A chat's tabs load from its row after the switch renders: none shown
      // yet is only "no projects" when its row has none.
      if (!tabs.length && !host.chats.storedOpen(sid)) return { ms: now - t0, frames, activeTab: null };
      const shown = tabs.find((t) => t.id === host.activeId());
      if (shown && composerReady(shown)) return { ms: now - t0, frames, activeTab: shown.id };
    }
    if (now - t0 > ms) {
      const shown = host.tabs().find((t) => t.id === host.activeId());
      throw new BridgeError(
        `switch_session: the chat wasn't usable after ${ms} ms (rendered chat ${host.front() || "none"}, ${host.tabs().length} tabs, shown tab ${shown ? `"${shown.name}" ${shown.controller ? "built" : "not built"}` : "none"})`,
      );
    }
  }
}

const round1 = (n: number) => Math.round(n * 10) / 10;

// ─────────────────────────────── DOM ───────────────────────────────

/** Stable ids: an element keeps the id it got in its first snapshot. */
let nextId = 1;
const ID_ATTR = "data-tb";
function idOf(el: Element): string {
  let id = el.getAttribute(ID_ATTR);
  if (!id) el.setAttribute(ID_ATTR, (id = `e${nextId++}`));
  return id;
}

/** React keeps an element's props on the node. Debug-only peeking: it is how a
 *  clickable `<div onClick>` is told apart from a plain one. */
function reactProps(el: Element): Record<string, unknown> | undefined {
  const key = Object.keys(el).find((k) => k.startsWith("__reactProps$"));
  return key ? ((el as unknown as Record<string, unknown>)[key] as Record<string, unknown>) : undefined;
}

/** The tab controller an element belongs to, from React's tree: the nearest
 *  component above it that was given that controller as a prop. */
function controllerOf(el: Element): ShellController | undefined {
  const key = Object.keys(el).find((k) => k.startsWith("__reactFiber$"));
  type Fiber = { memoizedProps?: Record<string, unknown>; return?: Fiber | null };
  let f = key ? ((el as unknown as Record<string, unknown>)[key] as Fiber) : undefined;
  for (; f; f = f.return ?? undefined) {
    const c = f.memoizedProps?.controller;
    if (c && typeof c === "object") return c as ShellController;
  }
  return undefined;
}

function roleOf(el: Element): string | undefined {
  const explicit = el.getAttribute("role");
  if (explicit) return explicit;
  const tag = el.tagName.toLowerCase();
  if (tag === "button") return "button";
  if (tag === "a" && el.hasAttribute("href")) return "link";
  if (tag === "textarea") return "textbox";
  if (tag === "select") return "combobox";
  if (tag === "img") return "img";
  if (tag === "dialog") return "dialog";
  if (/^h[1-6]$/.test(tag)) return "heading";
  if (tag === "input") {
    const type = (el as HTMLInputElement).type;
    if (type === "checkbox") return "checkbox";
    if (type === "radio") return "radio";
    if (type === "range") return "slider";
    if (type === "hidden") return undefined;
    return type === "button" || type === "submit" ? "button" : "textbox";
  }
  if ((el as HTMLElement).isContentEditable && !el.parentElement?.closest("[contenteditable]")) return "textbox";
  if (tag === "canvas" && el.closest(".xterm")) return "terminal";
  const p = reactProps(el);
  if (p && (p.onClick || p.onMouseDown || p.onPointerDown)) return "clickable";
  return undefined;
}

const squash = (s: string) => s.replace(/\s+/g, " ").trim();
const NAME_CAP = 80;

/** Name roughly as an accessibility tree would give it, cut for display. */
function nameOf(el: Element, role: string): string {
  return cap(fullName(el, role), NAME_CAP);
}

/** The whole name, which `find` and `click` match against. */
function fullName(el: Element, role: string): string {
  // A link is named by what it says. Its title often repeats the href (the
  // Markdown renderer puts the target there for hover), and a test looks a
  // link up by the words a person sees.
  if (role === "link") {
    const named = el.textContent || el.getAttribute("aria-label") || el.getAttribute("title") || el.getAttribute("href") || "";
    return squash(named);
  }
  const labelledBy = el.getAttribute("aria-labelledby");
  const fromIds = labelledBy
    ?.split(/\s+/)
    .map((id) => document.getElementById(id)?.textContent ?? "")
    .join(" ");
  const named =
    el.getAttribute("aria-label") ||
    fromIds ||
    el.getAttribute("alt") ||
    (role === "textbox" || role === "combobox" ? el.getAttribute("placeholder") || labelFor(el) : "") ||
    (role === "checkbox" || role === "radio" || role === "slider" ? labelFor(el) : "") ||
    el.getAttribute("title") ||
    (role === "textbox" ? "" : el.textContent || "");
  return squash(named);
}

function labelFor(el: Element): string {
  const id = el.id;
  const label = (id && document.querySelector(`label[for="${CSS.escape(id)}"]`)) || el.closest("label");
  return label?.textContent ?? "";
}

function visible(el: Element): boolean {
  const he = el as HTMLElement & { checkVisibility?: (o?: object) => boolean };
  return he.checkVisibility ? he.checkVisibility({ visibilityProperty: true }) : he.getClientRects().length > 0;
}

/** Roles whose name already says everything inside them. */
const LEAF_ROLES = new Set(["button", "link", "clickable", "heading", "img", "checkbox", "radio", "switch", "tab", "menuitem", "option", "terminal"]);
const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "svg"]);

/** What makes a `clickable` a container rather than a leaf: a modal's
 *  backdrop and panel both close or stop clicks with onClick, and listing
 *  them as one line would hide every control in the dialog. */
const INSIDE_CONTROLS = "button, a[href], input:not([type=hidden]), textarea, select, [role], [contenteditable], h1, h2, h3, h4, h5, h6";

function isLeaf(el: Element, role: string): boolean {
  if (role === "textbox") return true;
  if (!LEAF_ROLES.has(role)) return false;
  return role !== "clickable" || !el.querySelector(INSIDE_CONTROLS);
}

/** What an element says: a text field's value, else its text. */
function textOf(el: Element): string {
  const field = el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement && roleOf(el) === "textbox");
  return squash(field ? (el as Field).value : el.textContent ?? "");
}

function valueOf(el: Element, role: string): string | undefined {
  if (role === "textbox" || role === "combobox" || role === "slider") {
    const v = (el as HTMLInputElement).value ?? (el as HTMLElement).innerText;
    return v === undefined ? undefined : cap(v, 500).replace(/\n/g, "\\n");
  }
  return undefined;
}

function flags(el: Element, role: string): string[] {
  const out: string[] = [];
  if (role === "checkbox" || role === "radio") (el as HTMLInputElement).checked && out.push("checked");
  for (const a of ["checked", "pressed", "selected", "expanded"]) if (el.getAttribute(`aria-${a}`) === "true") out.push(a);
  if ((el as HTMLButtonElement).disabled || el.getAttribute("aria-disabled") === "true") out.push("disabled");
  if (document.activeElement === el) out.push("focused");
  if (coveredBy(el)) out.push("covered");
  return out;
}

/** What a real click at `el`'s centre would hit instead of `el`, when that's
 *  something else: an overlay such as the first-run welcome screen. Only for an
 *  element that's laid out with its centre on screen. */
function coveredBy(el: Element): Element | null {
  const r = el.getBoundingClientRect();
  const x = r.left + r.width / 2;
  const y = r.top + r.height / 2;
  if (!r.width || !r.height || x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) return null;
  const top = document.elementFromPoint(x, y);
  return top && top !== el && !el.contains(top) ? top : null;
}

/** Whether `el`'s centre is out of sight: off the window, or cut off by an
 *  ancestor that clips its overflow, such as a dialog's scrolling body. */
function clipped(el: Element): boolean {
  const r = el.getBoundingClientRect();
  if (!r.width || !r.height) return false;
  const x = r.left + r.width / 2;
  const y = r.top + r.height / 2;
  if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) return true;
  for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
    const s = getComputedStyle(p);
    if (s.overflowX === "visible" && s.overflowY === "visible") continue;
    const b = p.getBoundingClientRect();
    if (x < b.left || x >= b.right || y < b.top || y >= b.bottom) return true;
  }
  return false;
}

/** Scroll `el` to the middle of its scroll container when a person would have
 *  to scroll to reach it: its centre is cut off, or covered by something next
 *  to the list it scrolls in (a dialog's own edge or footer). An overlay from
 *  elsewhere, like the welcome screen, scrolls nothing. Answers whether it
 *  scrolled. */
function intoView(el: Element): boolean {
  const top = coveredBy(el);
  const box = top && scrollerOf(el);
  if (!clipped(el) && !(box && box.parentElement?.contains(top))) return false;
  el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
  return true;
}

/** A user couldn't reach `el` this way, so neither may the bridge, unless the
 *  call says `force`. Without this, a test passes behind an overlay that
 *  would stop a real person. Scrolls `el` into view first, as a person
 *  would, and answers whether it did. */
function reachable(el: Element, a: Args, what: string): boolean {
  const scrolled = intoView(el);
  if (a.force === true) return scrolled;
  const top = coveredBy(el);
  if (top) {
    const t = describe(top);
    throw new BridgeError(`can't ${what} [${idOf(el)}]: it's covered by ${t.role}${t.name ? ` "${t.name}"` : ""} [${t.id}] (pass force: true to do it anyway)`);
  }
  if ((el as HTMLButtonElement).disabled || el.getAttribute("aria-disabled") === "true") {
    throw new BridgeError(`can't ${what} [${idOf(el)}]: it's disabled`);
  }
  return scrolled;
}

/** The visible page as indented lines, `- role "name" [id] flags: value`, with
 *  loose text as `- text: …`. */
function snapshot(root: Element, maxChars: number): { tree: string; truncated: boolean } {
  const lines: string[] = [];
  let size = 0;
  let truncated = false;
  const push = (depth: number, line: string) => {
    if (truncated) return;
    const l = "  ".repeat(depth) + line;
    if (size + l.length > maxChars) { truncated = true; return; }
    lines.push(l);
    size += l.length + 1;
  };
  const walk = (el: Element, depth: number) => {
    if (truncated || SKIP_TAGS.has(el.tagName) || !visible(el) || el.getAttribute("aria-hidden") === "true") return;
    const role = roleOf(el);
    let inner = depth;
    if (role) {
      const name = nameOf(el, role);
      const value = valueOf(el, role);
      const f = flags(el, role);
      push(depth, `- ${role}${name ? ` "${name.replace(/"/g, '\\"')}"` : ""} [${idOf(el)}]${f.length ? " " + f.join(" ") : ""}${value !== undefined ? `: ${value}` : ""}`);
      if (isLeaf(el, role)) return;
      inner = depth + 1;
    }
    for (const n of Array.from(el.childNodes)) {
      if (n.nodeType === Node.TEXT_NODE) {
        const t = squash(n.textContent ?? "");
        if (t) push(inner, `- text: ${t}`);
      } else if (n.nodeType === Node.ELEMENT_NODE) walk(n as Element, inner);
    }
  };
  walk(root, 0);
  return { tree: lines.join("\n"), truncated };
}

/** Every visible element matching `role` / `name` / `text`. Matching ignores
 *  case unless `match_case` (what `wait_for text` asks for). */
function query(a: Args): Element[] {
  const role = str(a.role);
  const fold = (s: string) => (a.match_case === true ? s : s.toLowerCase());
  const name = str(a.name) && fold(str(a.name)!);
  const text = str(a.text) && fold(str(a.text)!);
  const exact = a.exact === true;
  const match = (have: string, want: string) => (exact ? fold(have) === want : fold(have).includes(want));
  const out: Element[] = [];
  for (const el of Array.from(document.body.querySelectorAll("*"))) {
    if (SKIP_TAGS.has(el.tagName)) continue;
    const r = roleOf(el);
    if (role && r !== role) continue;
    if (!role && !r && !text) continue;
    if (name && !(r && match(fullName(el, r), name))) continue;
    // By text: the innermost element holding it, so a click lands on it and
    // not on a whole panel that happens to contain the words.
    if (text && !(match(textOf(el), text) && !Array.from(el.children).some((c) => match(textOf(c), text)))) continue;
    if (!visible(el)) continue;
    out.push(el);
  }
  return out;
}

/** The element a call is about: `id` from a snapshot, else the `nth` (default
 *  0) match of role / name / text. */
function target(a: Args): Element {
  const id = str(a.id);
  if (id) {
    const el = document.querySelector(`[${ID_ATTR}="${CSS.escape(id)}"]`);
    if (!el) throw new BridgeError(`no element [${id}] (take a new snapshot)`);
    return el;
  }
  if (!str(a.role) && !str(a.name) && !str(a.text)) throw new BridgeError("say which element: id, or role / name / text");
  const all = query(a);
  const nth = typeof a.nth === "number" ? a.nth : 0;
  const el = all[nth];
  if (!el) throw new BridgeError(`no visible element matches ${JSON.stringify({ role: a.role, name: a.name, text: a.text })}${all.length ? ` at nth ${nth} (${all.length} match)` : ""}`);
  return el;
}

/** The nearest ancestor that scrolls vertically and has something to scroll. */
function scrollerOf(el: Element): HTMLElement | null {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const oy = getComputedStyle(p).overflowY;
    if ((oy === "auto" || oy === "scroll") && p.scrollHeight > p.clientHeight) return p;
  }
  return null;
}

/** A feed by name: the active tab's (the one `.octo-feed` on screen) or the
 *  orchestrator's chat log. */
function feedOf(name: string): HTMLElement {
  const sel = name === "orchestrator" ? '[data-feed="orchestrator"]' : ".octo-feed";
  const el = Array.from(document.querySelectorAll<HTMLElement>(sel)).find(visible);
  if (!el) throw new BridgeError(name === "orchestrator" ? "the orchestrator's chat isn't on screen" : "no tab feed on screen (open or select a tab)");
  return el;
}

/** A tab's prompt box: the textarea React rendered for that tab's controller. */
function promptOf(tab: BridgeTab): HTMLTextAreaElement {
  if (!tab.controller) throw new BridgeError(`tab "${tab.name}" isn't built yet; select_tab it first`);
  const el = Array.from(document.querySelectorAll("textarea")).find((t) => controllerOf(t) === tab.controller);
  if (!el) throw new BridgeError(`tab "${tab.name}" has no prompt box on screen`);
  return el;
}

function describe(el: Element): Reply {
  const role = roleOf(el) ?? el.tagName.toLowerCase();
  return { id: idOf(el), role, name: nameOf(el, role) };
}

function click(el: Element, right = false): void {
  const r = el.getBoundingClientRect();
  const button = right ? 2 : 0;
  const buttons = right ? 2 : 1;
  const at = { bubbles: true, cancelable: true, composed: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button, view: window };
  el.dispatchEvent(new PointerEvent("pointerdown", { ...at, pointerId: 1, isPrimary: true, buttons }));
  el.dispatchEvent(new MouseEvent("mousedown", { ...at, buttons }));
  el.dispatchEvent(new PointerEvent("pointerup", { ...at, pointerId: 1, isPrimary: true }));
  el.dispatchEvent(new MouseEvent("mouseup", at));
  // A right click opens the context menu instead of clicking, as in WebKit.
  el.dispatchEvent(new MouseEvent(right ? "contextmenu" : "click", at));
}

type Field = HTMLTextAreaElement | HTMLInputElement;

/** Set a field's value the way typing does, so React's onChange sees it. */
function setValue(el: Field, value: string): void {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
  // A number, email or date field has no caret position and throws on one.
  if (el instanceof HTMLTextAreaElement || ["text", "search", "url", "tel", "password"].includes(el.type)) {
    el.selectionStart = el.selectionEnd = value.length;
  }
  el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
}

/** "Enter", "Ctrl+Enter", "Cmd+Enter", "Shift+Enter", "ArrowUp", "Escape", "Tab"… */
function parseKey(combo: string): KeyboardEventInit {
  const parts = combo.split("+").map((p) => p.trim()).filter(Boolean);
  const key = parts.pop();
  if (!key) throw new BridgeError("key needs a key name");
  const mods = new Set(parts.map((p) => p.toLowerCase()));
  const code = key.length === 1 ? (/[a-z]/i.test(key) ? `Key${key.toUpperCase()}` : /\d/.test(key) ? `Digit${key}` : key) : key;
  return {
    key,
    code,
    ctrlKey: mods.has("ctrl") || mods.has("control"),
    metaKey: mods.has("cmd") || mods.has("meta") || mods.has("command"),
    shiftKey: mods.has("shift"),
    altKey: mods.has("alt") || mods.has("option"),
    bubbles: true,
    cancelable: true,
    composed: true,
  };
}

/** Press a key on `el`. A synthetic event has no default action, so the two a
 *  test needs are done here when the app didn't take the key: Shift+Enter's
 *  new line and a typed character. */
function press(el: Element, combo: string): boolean {
  const init = parseKey(combo);
  const down = new KeyboardEvent("keydown", init);
  const handled = !el.dispatchEvent(down);
  if (!handled && (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) && !init.ctrlKey && !init.metaKey) {
    const insert = init.key === "Enter" && init.shiftKey && el instanceof HTMLTextAreaElement ? "\n" : init.key!.length === 1 ? init.key! : "";
    if (insert) {
      const at = el.selectionStart ?? el.value.length;
      setValue(el, el.value.slice(0, at) + insert + el.value.slice(el.selectionEnd ?? at));
    }
  }
  el.dispatchEvent(new KeyboardEvent("keyup", init));
  return handled;
}

/** The field a `type` or `key` call means: an element given by id / role /
 *  name (or text, for `key`), else the given (or active) tab's prompt box.
 *  For `type`, `text` is what to type, never a way to find the field. */
function fieldFor(host: BridgeHost, a: Args, byText: boolean): Element {
  const pick = byText ? a : { ...a, text: undefined };
  return str(pick.id) || str(pick.role) || str(pick.name) || str(pick.text) ? target(pick) : promptOf(findTab(host, a.tab));
}

/** The orchestrator panel: whether a turn runs, what's typed into it and not
 *  read yet, and its last `n` messages. Null when the panel isn't mounted. */
function orchestratorState(n: number): Reply | null {
  const v = orchestratorView();
  if (!v) return null;
  return {
    thinking: v.thinking,
    queue: v.queue,
    messageCount: v.messages.length,
    messages: n > 0 ? v.messages.slice(-n).map((m) => ({ role: m.role, text: cap(m.content) })) : [],
  };
}

// ─────────────────────────────── ops ───────────────────────────────

async function handle(host: BridgeHost, op: string, a: Args): Promise<Reply> {
  switch (op) {
    case "state": {
      const active = host.activeId();
      const blocks = typeof a.blocks === "number" ? a.blocks : 5;
      const tabs = str(a.tab) ? [findTab(host, a.tab)] : host.tabs();
      return {
        ok: true,
        // Hidden means the window is minimized or fully covered, where WebKit
        // slows timers and stops animation frames.
        page: { visibility: document.visibilityState, focused: document.hasFocus() },
        activeTab: active,
        tabs: tabs.map((t) => tabState(t, t.id === active, blocks)),
        // The last notify calls too, so `wait_for state` can wait on one (the
        // orchestrator has no tab whose state would show its turn landing).
        notifyLog: notifyLog.slice(-20),
        // The "While you were away" clock and the card on screen, if any.
        away: awayState(),
        // The last automatic VACUUM (sizes in bytes), or null.
        vacuum: lastAutoVacuum,
        // Closed projects, newest first: {id, name, cwd, closedAt, worktrees, missing?}.
        closed: host.closed(),
        // The chat in front, and every chat as the Chats list has it, newest first.
        foreground: frontId(),
        sessions: sessionsWire(host),
        // Every manual-testing pass: its testing worktree and each PR's ticks.
        manualTesting: manualTests.all(),
        orchestrator: orchestratorState(blocks),
        settings: settingsAt(undefined),
      };
    }
    case "snapshot": {
      const root = str(a.id) ? target(a) : document.body;
      const max = typeof a.max_chars === "number" ? a.max_chars : 40_000;
      return { ok: true, ...snapshot(root, max) };
    }
    case "find":
      return { ok: true, matches: query(a).slice(0, 50).map((el) => ({ ...describe(el), flags: flags(el, roleOf(el) ?? "") })) };
    case "scroll": {
      // `ref` is the same thing as `id`: a snapshot id.
      const pick: Args = { ...a, id: a.id ?? a.ref };
      const named = !!(str(pick.id) || str(pick.role) || str(pick.name) || str(pick.text));
      const to = str(a.to);
      if (to !== undefined && to !== "top" && to !== "bottom") throw new BridgeError('scroll: "to" is "top" or "bottom"');
      if (!to) {
        if (!named) throw new BridgeError("scroll: say which element (ref, role / name / text), or give to: top | bottom");
        const el = target(pick);
        el.scrollIntoView({ block: "center", behavior: "instant" });
        await tick();
        const box = scrollerOf(el);
        return { ok: true, scrolled: describe(el), scrollTop: box?.scrollTop ?? null };
      }
      // With an element, its own scroll container; else the named feed.
      const box = named ? scrollerOf(target(pick)) : feedOf(str(a.feed) ?? "tab");
      if (!box) throw new BridgeError("scroll: that element isn't inside anything that scrolls");
      box.scrollTo({ top: to === "top" ? 0 : box.scrollHeight, behavior: "instant" });
      await tick();
      return { ok: true, to, scrollTop: box.scrollTop, scrollHeight: box.scrollHeight, clientHeight: box.clientHeight };
    }
    case "click": {
      const el = target(a);
      const scrolled = reachable(el, a, "click");
      click(el, a.button === "right");
      await tick();
      return { ok: true, clicked: describe(el), scrolledIntoView: scrolled };
    }
    case "type": {
      const el = fieldFor(host, a, false);
      if (el instanceof HTMLSelectElement) {
        reachable(el, a, "choose in");
        const text = typeof a.text === "string" ? a.text : "";
        const opt = [...el.options].find((o) => o.text.trim() === text || o.value === text);
        if (!opt) throw new BridgeError(`[${idOf(el)}] has no option "${text}" (has: ${[...el.options].map((o) => o.text.trim()).join(", ")})`);
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(el, opt.value);
        el.dispatchEvent(new Event("change", { bubbles: true }));
        await tick();
        return { ok: true, field: describe(el), value: el.value };
      }
      if (!(el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement)) throw new BridgeError(`[${idOf(el)}] is not a text field`);
      reachable(el, a, "type into");
      const text = typeof a.text === "string" ? a.text : "";
      setValue(el, a.replace === false ? el.value + text : text);
      await tick();
      if (a.submit === true) {
        press(el, "Enter");
        await tick();
      }
      return { ok: true, field: describe(el), value: el.value };
    }
    case "focus": {
      // Real focus, which a synthetic click doesn't move: focusing another
      // element blurs this one (onBlur saves), and focus-based guards see it.
      const el = target(a);
      reachable(el, a, "focus");
      (el as HTMLElement).focus();
      await tick();
      return { ok: true, focused: describe(el), active: document.activeElement === el };
    }
    case "script_result": {
      // What the last run_script left (src-tauri/src/testbridge.rs evaluates
      // it natively, outside the page CSP): its value as JSON, or null while it
      // hasn't finished. Read once, then cleared.
      const w = window as unknown as { __octotest_result?: string };
      const result = w.__octotest_result ?? null;
      w.__octotest_result = undefined;
      return { ok: true, result };
    }
    case "key": {
      const key = str(a.key);
      if (!key) throw new BridgeError("key needs key, like Enter or Ctrl+Enter");
      const el = fieldFor(host, a, true);
      reachable(el, a, "press a key on");
      const handled = press(el, key);
      await tick();
      return { ok: true, field: describe(el), handled, value: (el as Field).value ?? null };
    }
    case "open_tab":
      return openTab(host, a);
    case "close_project": {
      const sid = await opSession(host, a);
      const tab = findTab(host, a.tab, sid);
      host.close(tab.id);
      await settle(() => !host.tabs(sid).some((t) => t.id === tab.id), `close_project: "${tab.name}" is still open`);
      const row = host.closed(sid).find((r) => r.id === tab.id);
      if (!row) throw new BridgeError(`close_project: "${tab.name}" closed but has no Closed row`);
      return { ok: true, closed: row };
    }
    case "reopen_project": {
      const id = str(a.id);
      const cwd = str(a.cwd);
      if (!id && !cwd) throw new BridgeError("reopen_project needs id (a Closed row's) or cwd");
      const sid = await opSession(host, a);
      const tab = await host.reopen({ id, cwd }, sid);
      if (!tab) {
        const row = host.closed(sid).find((r) => (id ? r.id === id : r.cwd === cwd));
        throw new BridgeError(`reopen_project: nothing came back for ${id ?? cwd}${row ? (row.missing ? " (its folder is gone)" : " (it is still in closed)") : " (not in closed)"}`);
      }
      await settle(() => host.tabs(sid).some((t) => t.id === tab.id), `reopen_project: "${tab.name}" never showed as a tab`);
      // Only the chat in front shows it; another chat keeps it as the tab it shows next.
      const front = !sid || sid === frontId();
      if (front) host.select(tab.id);
      await tick();
      return { ok: true, tab: tabState(tab, front || host.activeId(sid) === tab.id, 0) };
    }
    case "remove_project": {
      const sid = await opSession(host, a);
      const id = str(a.tab) ? findTab(host, a.tab, sid).id : str(a.id);
      if (!id) throw new BridgeError("remove_project needs tab (an open one) or id (an open tab's or a Closed row's)");
      if (a.delete_from_disk === true) {
        // The bridge never deletes a folder outside the test sandbox: `git worktree
        // remove --force` and rm -rf run with no dialog here.
        const sandbox = `${(await homeDir()).replace(/\/+$/, "")}/Library/Caches/octoshell-run/sandbox/`;
        // A repo takes its open worktrees, and their folders, with it.
        const group = host.tabs(sid).filter((t) => t.id === id || t.worktree?.parentId === id);
        const cwds = group.length ? group.map((t) => t.cwd) : [""];
        for (const cwd of cwds) {
          if (!cwd.startsWith(sandbox) || cwd.split("/").includes("..")) {
            throw new BridgeError(`remove_project: delete_from_disk only works on an open tab under ${sandbox} (this one is ${cwd || "not open"})`);
          }
        }
      }
      const removed = host.remove(id, a.delete_from_disk === true, sid);
      if (!removed.length) throw new BridgeError(`remove_project: nothing removed for ${id} (not open in ${sid ? "that chat" : "the chat in front"}, and not in its closed list)`);
      const gone = new Set(removed);
      await settle(() => !host.tabs(sid).some((t) => gone.has(t.id)) && !host.closed(sid).some((r) => gone.has(r.id)), `remove_project: ${id} is still listed`);
      return { ok: true, removed };
    }
    case "sessions":
      return { ok: true, foreground: frontId(), sessions: sessionsWire(host) };
    case "switch_session": {
      // As a click on a row of the Chats list does, timed in the page.
      const target = findSession(a.session);
      const t0 = performance.now();
      if (!host.chats.setForeground(target.id)) throw new BridgeError(`switch_session: "${target.title}" is gone`);
      const r = await untilInteractive(host, target.id, t0);
      return { ok: true, foreground: frontId(), activeTab: r.activeTab, interactiveMs: round1(r.ms), frames: r.frames };
    }
    case "new_session": {
      // As the Chats list's New chat does.
      const id = host.chats.newSession();
      await settle(() => host.front() === id, "new_session: the new chat never came to the front");
      return { ok: true, session: id };
    }
    case "storage_keys": {
      const match = str(a.match);
      if (!match) throw new BridgeError("storage_keys needs match");
      const keys: string[] = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k?.includes(match)) keys.push(k);
      }
      return { ok: true, keys: keys.sort() };
    }
    case "select_tab": {
      // Selecting a tab builds it, as a click does; the answer waits for that.
      const found = findTab(host, a.tab);
      const tab = await host.build(found.id);
      if (!tab) throw new BridgeError(`select_tab: "${found.name}" couldn't start (see closed)`);
      host.select(tab.id);
      await tick();
      return { ok: true, tab: tabState(tab, true, 0) };
    }
    case "logs": {
      const since = typeof a.since_seq === "number" ? a.since_seq : 0;
      return { ok: true, entries: logs.filter((l) => l.seq > since).slice(-(typeof a.lines === "number" ? a.lines : 50)) };
    }
    case "settings_get":
      return { ok: true, value: settingsAt(str(a.path)) };
    case "settings_set": {
      const section = str(a.section);
      const set = section && SETTERS[section];
      if (!set) throw new BridgeError(`settings_set section must be one of: ${Object.keys(SETTERS).join(", ")}`);
      const result = set(a.value as never);
      return { ok: true, ...(result !== undefined ? { result } : {}), value: settingsAt(section) };
    }
    case "notify_log": {
      const since = typeof a.since_seq === "number" ? a.since_seq : 0;
      return { ok: true, entries: notifyLog.filter((n) => n.seq > since) };
    }
    case "click_notification": {
      const entry = notifyLog.find((n) => n.seq === a.seq);
      if (!entry) throw new BridgeError(`no notification with seq ${String(a.seq)}; see notify_log`);
      if (!entry.banner) throw new BridgeError(`notification ${entry.seq} showed no banner, so there is nothing to click`);
      if (!entry.tab) throw new BridgeError(`notification ${entry.seq} is not about a tab`);
      openNotifiedTab(entry.tab);
      // The selection is React state: it lands with the next render, so wait
      // for it (briefly) rather than answer with the tab that was active before.
      for (let i = 0; i < 40 && host.activeId() !== entry.tab; i++) await new Promise((r) => setTimeout(r, 50));
      return { ok: true, activeTab: host.activeId() };
    }
    case "simulate_focus": {
      // What the window's own blur and focus events call. The real window
      // keeps whatever focus it has.
      if (typeof a.focused !== "boolean") throw new BridgeError("simulate_focus needs focused: true or false");
      if (a.focused) cameBack();
      else goneAway();
      await tick();
      return { ok: true, away: awayState() };
    }
    case "debug_set": {
      // Each key replaces its override; null drops it.
      const v = (a.value ?? {}) as Record<string, unknown>;
      for (const key of ["idleCompactFraction", "idleCompactMinTokens", "recapAwayMs", "recapTurnMs", "autoCleanMs"] as const) {
        if (!(key in v)) continue;
        const n = v[key];
        if (n === null) delete debugOverrides[key];
        else if (typeof n === "number" && Number.isFinite(n) && n > 0) debugOverrides[key] = n;
        else throw new BridgeError(`debug_set ${key} must be a positive number or null`);
      }
      return { ok: true, value: { ...debugOverrides } };
    }
    case "load_storage": {
      const key = str(a.key);
      if (!key) throw new BridgeError("load_storage needs key");
      localStorage.setItem(key, typeof a.value === "string" ? a.value : JSON.stringify(a.value));
      // Reload so the stores read it the way a launch does, once this answer
      // has gone out. From here until the new page listens, the backend turns
      // requests away as "not ready", which mcp.mjs retries.
      await emit("testbridge://unready");
      setTimeout(() => location.reload(), 100);
      return { ok: true, key, reloading: true };
    }
    default:
      throw new BridgeError(`unknown op "${op}"`);
  }
}

/** Errors and warnings the page logged, newest last, for `logs`: an exception
 *  inside a handler shows up nowhere else in a build launched from Finder. */
const logs: { seq: number; at: number; level: string; text: string }[] = [];
let logSeq = 0;
const LOG_CAP = 200;

/** One logged value as text. Never throws: a cyclic object, or one whose
 *  toJSON or toString throws, still gets a line. */
function logText(p: unknown): string {
  if (p instanceof Error) return `${p.message}\n${p.stack ?? ""}`;
  if (typeof p === "string") return p;
  try {
    const seen = new WeakSet<object>();
    const json = JSON.stringify(p, (_k, v: unknown) => {
      if (v && typeof v === "object") {
        if (seen.has(v)) return "[cycle]";
        seen.add(v);
      }
      return v;
    });
    if (json !== undefined) return json;
  } catch {
    // fall through to String()
  }
  try {
    return String(p);
  } catch {
    return Object.prototype.toString.call(p);
  }
}

/** Keep one console call for `logs`. Never throws, so a capture problem can't
 *  stop the original logger from running. */
function keepLog(level: string, parts: unknown[]): void {
  try {
    logs.push({ seq: ++logSeq, at: Date.now(), level, text: cap(parts.map(logText).join(" "), 4000) });
    if (logs.length > LOG_CAP) logs.shift();
  } catch {
    // the page's own logging matters more than our copy of it
  }
}

/** Copy console errors and warnings, uncaught errors and unhandled rejections
 *  into `logs`. Returns the undo. */
function captureLogs(): () => void {
  const { error, warn } = console;
  // The original logger runs first, so even a capture bug can't swallow a line.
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

/** Answer `testbridge://request` until the returned function is called. Tells
 *  the backend once it listens, so a request before that fails at once. Every
 *  window that runs the bridge hears every request, so each answers only the
 *  ones whose `window` arg names it, the main window those with none. */
export function startTestBridge(host: BridgeHost): () => void {
  const uncapture = captureLogs();
  const label = getCurrentWindow().label;
  const un = listen<{ id: number; op: string; args: Args | null }>("testbridge://request", (e) => {
    const { id, op, args } = e.payload;
    if ((str(args?.window) ?? "main") !== label) return;
    void handle(host, op, args ?? {})
      .catch((err: unknown) => ({ ok: false, error: err instanceof Error ? err.message : String(err) }))
      .then((data) => emit("testbridge://response", { id, data }));
  });
  void un.then(() => emit("testbridge://ready"));
  return () => {
    uncapture();
    void un.then((f) => f());
  };
}
