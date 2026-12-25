// Reading and driving the page for the test bridge: roles, names, a text
// snapshot, and synthetic clicks and keys. From dimokol's bridge on
// handover/workflow.
import type { ShellController } from "../shell/ShellController";

export type Args = Record<string, unknown>;
export type Reply = Record<string, unknown>;
export class BridgeError extends Error {}

export const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
export const cap = (s: string | undefined, n: number) => (s && s.length > n ? s.slice(0, n) + "…" : s ?? "");

/** Stable ids: an element keeps the id it got in its first snapshot. */
let nextId = 1;
const ID_ATTR = "data-tb";
export function idOf(el: Element): string {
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

export function roleOf(el: Element): string | undefined {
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

export function visible(el: Element): boolean {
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

export function flags(el: Element, role: string): string[] {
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
export function reachable(el: Element, a: Args, what: string): boolean {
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
export function snapshot(root: Element, maxChars: number): { tree: string; truncated: boolean } {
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
export function query(a: Args): Element[] {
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
export function target(a: Args): Element {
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
export function scrollerOf(el: Element): HTMLElement | null {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const oy = getComputedStyle(p).overflowY;
    if ((oy === "auto" || oy === "scroll") && p.scrollHeight > p.clientHeight) return p;
  }
  return null;
}

/** A tab's prompt box: the textarea React rendered for that tab's controller. */
export function promptOf(controller: ShellController): HTMLTextAreaElement {
  const el = Array.from(document.querySelectorAll("textarea")).find((t) => controllerOf(t) === controller);
  if (!el) throw new BridgeError("that tab has no prompt box on screen (select_tab it first)");
  return el;
}

export function describe(el: Element): Reply {
  const role = roleOf(el) ?? el.tagName.toLowerCase();
  return { id: idOf(el), role, name: nameOf(el, role) };
}

export function click(el: Element, right = false): void {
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

/** Turn the wheel over (x, y), as parts of `el`'s box. A minus `by` is away from you. */
export function wheel(el: Element, by: number, x = 0.5, y = 0.5): void {
  const r = el.getBoundingClientRect();
  el.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: by, clientX: r.left + r.width * x, clientY: r.top + r.height * y }));
}

/** Drag `el` by (dx, dy) from its middle, with the click that ends one. */
export function drag(el: Element, dx: number, dy: number): void {
  const r = el.getBoundingClientRect();
  const from = { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  const at = (part: number) => ({ bubbles: true, cancelable: true, pointerId: 1, isPrimary: true, buttons: 1, clientX: from.x + dx * part, clientY: from.y + dy * part });
  el.dispatchEvent(new PointerEvent("pointerdown", at(0)));
  for (const part of [0.5, 1]) el.dispatchEvent(new PointerEvent("pointermove", at(part)));
  el.dispatchEvent(new PointerEvent("pointerup", { ...at(1), buttons: 0 }));
  el.dispatchEvent(new MouseEvent("click", { ...at(1), buttons: 0 }));
}

export type Field = HTMLTextAreaElement | HTMLInputElement;

/** Set a field's value the way typing does, so React's onChange sees it. */
export function setValue(el: Field, value: string): void {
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
export function press(el: Element, combo: string): boolean {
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
