// The webview half of the test bridge (src-tauri/src/testbridge.rs), which the
// unattended run's verifier drives through scripts/test-bridge/mcp.mjs.
//
// Only a debug build contains this module: App imports it behind
// `__TEST_BRIDGE__` (see vite.config.ts), so a release bundle has none of it.
// Everything happens inside the page. Clicks and keys are synthetic DOM events,
// so the bridge never moves the cursor or takes focus from the app in front.

import { emit, listen } from "@tauri-apps/api/event";
import type { Block, ShellController } from "../shell/ShellController";
import { statusOf } from "../shell/agentStatus";
import { PROVIDER_DEFS, type AgentProvider } from "../agents/providers";
import { settingsStore, type SettingsState } from "../settings/settingsStore";

/** A tab as App hands it over. */
export interface BridgeTab {
  id: string;
  name: string;
  cwd: string;
  controller: ShellController;
}

/** What App lets the bridge see and do. */
export interface BridgeHost {
  tabs: () => BridgeTab[];
  activeId: () => string;
  select: (id: string) => void;
  /** Open `cwd` as a project tab (or return the one already open there). */
  open: (cwd: string, name?: string) => Promise<BridgeTab>;
}

type Args = Record<string, unknown>;
type Reply = Record<string, unknown>;

class BridgeError extends Error {}

const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
const tick = () => new Promise<void>((r) => setTimeout(r, 0));

// ─────────────────────────────── tabs ───────────────────────────────

/** A tab by id or name; the active tab when `ref` is empty. */
function findTab(host: BridgeHost, ref: unknown): BridgeTab {
  const tabs = host.tabs();
  const want = str(ref);
  const tab = want
    ? tabs.find((t) => t.id === want) ?? tabs.find((t) => t.name === want)
    : tabs.find((t) => t.id === host.activeId());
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
  }
}

function tabState(t: BridgeTab, active: boolean, blocks: number): Reply {
  const s = t.controller.getSnapshot();
  return {
    id: t.id,
    name: t.name,
    cwd: s.cwd || t.cwd,
    active,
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
      context: s.agentContext,
      tokens: s.agentTokens,
      halt: s.agentHalt,
      queue: s.blocks.flatMap((b) => (b.kind === "agentText" && b.queued ? [b.text] : [])),
    },
    blockCount: s.blocks.length,
    blocks: blocks > 0 ? s.blocks.slice(-blocks).map(wireBlock) : [],
  };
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

/** Name roughly as an accessibility tree would give it. */
function nameOf(el: Element, role: string): string {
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
    el.getAttribute("title") ||
    (role === "textbox" ? "" : el.textContent || "");
  return cap(squash(named), NAME_CAP);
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
  return out;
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
      if (LEAF_ROLES.has(role) || role === "textbox") return;
      inner = depth + 1;
    }
    for (const n of Array.from(el.childNodes)) {
      if (n.nodeType === Node.TEXT_NODE) {
        const t = squash(n.textContent ?? "");
        if (t) push(inner, `- text: ${cap(t, 300)}`);
      } else if (n.nodeType === Node.ELEMENT_NODE) walk(n as Element, inner);
    }
  };
  walk(root, 0);
  return { tree: lines.join("\n"), truncated };
}

/** Every visible element matching `role` / `name` / `text`. */
function query(a: Args): Element[] {
  const role = str(a.role);
  const name = str(a.name)?.toLowerCase();
  const text = str(a.text)?.toLowerCase();
  const exact = a.exact === true;
  const match = (have: string, want: string) => (exact ? have.toLowerCase() === want : have.toLowerCase().includes(want));
  const out: Element[] = [];
  for (const el of Array.from(document.body.querySelectorAll("*"))) {
    if (SKIP_TAGS.has(el.tagName)) continue;
    const r = roleOf(el);
    if (role && r !== role) continue;
    if (!role && !r && !text) continue;
    if (name && !(r && match(nameOf(el, r), name))) continue;
    // By text: the innermost element holding it, so a click lands on it and
    // not on a whole panel that happens to contain the words.
    if (text && !(match(squash(el.textContent ?? ""), text) && !Array.from(el.children).some((c) => match(squash(c.textContent ?? ""), text)))) continue;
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

/** A tab's prompt box: the textarea React rendered for that tab's controller. */
function promptOf(tab: BridgeTab): HTMLTextAreaElement {
  const el = Array.from(document.querySelectorAll("textarea")).find((t) => controllerOf(t) === tab.controller);
  if (!el) throw new BridgeError(`tab "${tab.name}" has no prompt box on screen`);
  return el;
}

function describe(el: Element): Reply {
  const role = roleOf(el) ?? el.tagName.toLowerCase();
  return { id: idOf(el), role, name: nameOf(el, role) };
}

function click(el: Element): void {
  const r = el.getBoundingClientRect();
  const at = { bubbles: true, cancelable: true, composed: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0, view: window };
  el.dispatchEvent(new PointerEvent("pointerdown", { ...at, pointerId: 1, isPrimary: true, buttons: 1 }));
  el.dispatchEvent(new MouseEvent("mousedown", { ...at, buttons: 1 }));
  el.dispatchEvent(new PointerEvent("pointerup", { ...at, pointerId: 1, isPrimary: true }));
  el.dispatchEvent(new MouseEvent("mouseup", at));
  el.dispatchEvent(new MouseEvent("click", at));
}

type Field = HTMLTextAreaElement | HTMLInputElement;

/** Set a field's value the way typing does, so React's onChange sees it. */
function setValue(el: Field, value: string): void {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
  el.selectionStart = el.selectionEnd = value.length;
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

// ─────────────────────────────── ops ───────────────────────────────

async function handle(host: BridgeHost, op: string, a: Args): Promise<Reply> {
  switch (op) {
    case "state": {
      const active = host.activeId();
      const blocks = typeof a.blocks === "number" ? a.blocks : 5;
      const tabs = str(a.tab) ? [findTab(host, a.tab)] : host.tabs();
      return { ok: true, activeTab: active, tabs: tabs.map((t) => tabState(t, t.id === active, blocks)), settings: settingsAt(undefined) };
    }
    case "snapshot": {
      const root = str(a.id) ? target(a) : document.body;
      const max = typeof a.max_chars === "number" ? a.max_chars : 40_000;
      return { ok: true, ...snapshot(root, max) };
    }
    case "find":
      return { ok: true, matches: query(a).slice(0, 50).map(describe) };
    case "click": {
      const el = target(a);
      click(el);
      await tick();
      return { ok: true, clicked: describe(el) };
    }
    case "type": {
      const el = fieldFor(host, a, false);
      if (!(el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement)) throw new BridgeError(`[${idOf(el)}] is not a text field`);
      const text = typeof a.text === "string" ? a.text : "";
      setValue(el, a.replace === false ? el.value + text : text);
      await tick();
      if (a.submit === true) {
        press(el, "Enter");
        await tick();
      }
      return { ok: true, field: describe(el), value: el.value };
    }
    case "key": {
      const key = str(a.key);
      if (!key) throw new BridgeError("key needs key, like Enter or Ctrl+Enter");
      const el = fieldFor(host, a, true);
      const handled = press(el, key);
      await tick();
      return { ok: true, field: describe(el), handled, value: (el as Field).value ?? null };
    }
    case "open_tab":
      return openTab(host, a);
    case "select_tab": {
      const tab = findTab(host, a.tab);
      host.select(tab.id);
      await tick();
      return { ok: true, tab: tabState(tab, true, 0) };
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
    default:
      throw new BridgeError(`unknown op "${op}"`);
  }
}

/** Answer `testbridge://request` until the returned function is called. Tells
 *  the backend once it listens, so a request before that fails at once. */
export function startTestBridge(host: BridgeHost): () => void {
  const un = listen<{ id: number; op: string; args: Args | null }>("testbridge://request", (e) => {
    const { id, op, args } = e.payload;
    void handle(host, op, args ?? {})
      .catch((err: unknown) => ({ ok: false, error: err instanceof Error ? err.message : String(err) }))
      .then((data) => emit("testbridge://response", { id, data }));
  });
  void un.then(() => emit("testbridge://ready"));
  return () => void un.then((f) => f());
}
