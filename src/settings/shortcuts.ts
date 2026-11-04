// Every keyboard shortcut in OctoShell, in one static list, for the Shortcuts
// page in Settings and for the hints that name a key elsewhere. Nothing here
// listens for keys; the handlers live where they work (App.tsx, InputBar,
// AiSidebar, ProjectSidebar, useDismiss). When one of those changes, change its
// row here too.
//
// Keys are written once in a platform-neutral form and turned into what each
// OS prints on its keys: "Mod+Enter" is ⌘↵ on macOS and Ctrl+Enter elsewhere.
// Pure on purpose (no platform probe, no DOM), so a node test can load it.

/** Which keyboard to spell keys for. */
export type KeyPlatform = "mac" | "other";

/** Keys as written in the list: combos joined by "+", alternatives by " or ",
 *  a range by " to ". "Mod" is ⌘ on macOS and Ctrl elsewhere; "Ctrl" is Ctrl
 *  everywhere (Ctrl+C interrupts on a Mac too). A per-platform pair names a
 *  key that differs, and `null` leaves the row out on that platform. */
export type KeySpec = string | { mac: string | null; other: string | null };

export type GroupId =
  | "window"
  | "overlays"
  | "input"
  | "orchestrator"
  | "terminal"
  | "sidebar"
  | "other"
  | "qa"
  | "editing"
  | "app";

export interface ShortcutGroup {
  id: GroupId;
  label: string;
  /** One line under the group's name, when it works with conditions. */
  note?: string;
}

export interface Shortcut {
  group: GroupId;
  what: string;
  /** `null` for a row that has no key to press ("select text to copy"). */
  keys: KeySpec | null;
  /** When or where, if the group doesn't already say it. */
  note?: string;
  /** Added in this round, flagged on the page. */
  isNew?: boolean;
}

export const SHORTCUT_GROUPS: ShortcutGroup[] = [
  { id: "window", label: "Everywhere", note: "In the main window, while Settings and dialogs are closed." },
  { id: "overlays", label: "Menus, panels and dialogs" },
  { id: "input", label: "Agent and shell input" },
  { id: "orchestrator", label: "Orchestrator input" },
  { id: "terminal", label: "Terminal", note: "While it has focus, every other key goes to the program." },
  { id: "sidebar", label: "Projects sidebar" },
  { id: "other", label: "Other places" },
  { id: "qa", label: "QA window" },
  { id: "editing", label: "Editing text" },
  { id: "app", label: "App and window", note: "From the macOS menu bar." },
];

/** QA capture: ⌘⇧2 on macOS, one slip away from nothing (⌘⌥Q sat next to
 *  ⌘Q, quit). Elsewhere Ctrl+Alt+Q, never Alt+Shift+something, which is the
 *  Windows keyboard-layout switch. */
export const QA_CAPTURE_KEYS: KeySpec = { mac: "Mod+Shift+2", other: "Ctrl+Alt+Q" };

/** Back and Forward through the projects you looked at. Not Ctrl+[ elsewhere:
 *  that's Escape in a terminal. */
export const BACK_KEYS: KeySpec = { mac: "Mod+[", other: "Alt+Left" };
export const FORWARD_KEYS: KeySpec = { mac: "Mod+]", other: "Alt+Right" };
/** The title bar's project box and command palette. */
export const FIND_KEYS = "Mod+K";
/** Read a queued message now: Ctrl+Enter on every platform, as Claude Code's
 *  own `chat:sendNow`. ⌘↵ still works on macOS, unlisted. */
export const SEND_NOW_KEYS = "Ctrl+Enter";
export const PROJECTS_KEYS = "Mod+B";
export const ORCHESTRATOR_KEYS = "Mod+Alt+B";

/** A window shortcut that a terminal keeps on Windows and Linux, where Ctrl+K
 *  and Ctrl+B mean something to the shell: one row per platform, so the note
 *  shows only where it's true. */
function notInTerminal(what: string, keys: string): Shortcut[] {
  return [
    { group: "window", what, keys: { mac: keys, other: null }, isNew: true },
    { group: "window", what, keys: { mac: null, other: keys }, note: "Not from a terminal", isNew: true },
  ];
}

export const SHORTCUTS: Shortcut[] = [
  // App.tsx, the window's keydown listener.
  { group: "window", what: "Open a project", keys: "Mod+T" },
  { group: "window", what: "Close this project", keys: "Mod+W", note: "Asks first for a worktree" },
  { group: "window", what: "Switch to project 1 to 9", keys: "Mod+1 to 9" },
  { group: "window", what: "Shell or Agent for this tab", keys: "Mod+J", note: "Not from the orchestrator column" },
  { group: "window", what: "Clear this tab's feed", keys: "Mod+Shift+K", note: "Not while it's busy" },
  { group: "window", what: "This page", keys: "Mod+/", isNew: true },
  ...notInTerminal("Find a project or command", FIND_KEYS),
  { group: "window", what: "Back to the previous project", keys: BACK_KEYS, isNew: true },
  { group: "window", what: "Forward again", keys: FORWARD_KEYS, isNew: true },
  ...notInTerminal("Fold or open Projects", PROJECTS_KEYS),
  ...notInTerminal("Fold or open the orchestrator", ORCHESTRATOR_KEYS),

  // useDismiss.ts, every overlay.
  { group: "overlays", what: "Close the top menu, panel or dialog", keys: "Esc", note: "Focus goes back where it was" },
  { group: "overlays", what: "Move through a dialog's controls", keys: "Tab or Shift+Tab", note: "Stays inside the dialog" },

  // InputBar.tsx.
  { group: "input", what: "Send, or run the command", keys: "Enter", note: "While the agent works it queues; while a command runs it goes to the command" },
  { group: "input", what: "New line", keys: "Shift+Enter" },
  { group: "input", what: "Have the agent read it now", keys: SEND_NOW_KEYS, note: "On an empty input, sends the queue now" },
  { group: "input", what: "Earlier or later prompts", keys: "Up or Down", note: "Caret on the first or last line" },
  { group: "input", what: "Complete a path", keys: "Tab", note: "Agent mode: path-like words only" },
  { group: "input", what: "Leave the input", keys: "Shift+Tab", note: "Tab too, on an empty input" },
  { group: "input", what: "Interrupt the command or the agent's turn", keys: "Ctrl+C", note: "Not while text is selected" },
  { group: "input", what: "Move in the completion menu", keys: "Up or Down", note: "Tab and Shift+Tab too" },
  { group: "input", what: "Accept the completion", keys: "Enter" },
  { group: "input", what: "Close the completion menu", keys: "Esc" },

  // AiSidebar.tsx.
  { group: "orchestrator", what: "Ask, or queue during a turn", keys: "Enter", note: "Providers other than Claude stop and ask again with it added" },
  { group: "orchestrator", what: "Have it read it now", keys: SEND_NOW_KEYS, note: "During a Claude turn; on an empty input, sends the queue" },
  { group: "orchestrator", what: "New line", keys: "Shift+Enter" },
  { group: "orchestrator", what: "Earlier or later prompts", keys: "Up or Down" },
  { group: "orchestrator", what: "Keep a chat you were about to delete", keys: "Esc" },

  // xterm, through ShellController.
  { group: "terminal", what: "Interrupt the program", keys: "Ctrl+C" },
  { group: "terminal", what: "Paste", keys: "Mod+V" },
  { group: "terminal", what: "Copy: select the text", keys: null },

  // ProjectSidebar.tsx.
  { group: "sidebar", what: "Open the focused project", keys: "Enter or Space" },
  { group: "sidebar", what: "Its menu, on a project or a group", keys: { mac: "Shift+F10", other: "Shift+F10 or Menu" } },
  { group: "sidebar", what: "Create the new worktree", keys: "Enter", note: "In the branch name field" },
  { group: "sidebar", what: "Cancel the new worktree", keys: "Esc" },
  { group: "sidebar", what: "Send the task", keys: "Enter", note: "Give the agent a task, in a project's menu" },
  { group: "sidebar", what: "Send the task to every project", keys: "Enter", note: "Task for every project, in a group's menu" },
  { group: "sidebar", what: "Rename the group", keys: "Enter", note: "In a group's menu" },

  // ReviewView, AgentBlock, StrategyPanel, Settings fields, the phone page.
  { group: "other", what: "Send a review reply", keys: "Enter", note: "Shift+Enter for a new line" },
  { group: "other", what: "Submit the answers", keys: "Enter", note: "In an agent's question, from Other, once every question is answered" },
  { group: "other", what: "Close saved plans, then the Strategy panel", keys: "Esc" },
  { group: "other", what: "Pull a model tag", keys: "Enter", note: "Settings, Local models" },
  { group: "other", what: "Add a port", keys: "Enter", note: "Settings, ports list" },
  { group: "other", what: "Save a context strategy number", keys: "Enter", note: "Settings, Accounts & models" },
  { group: "other", what: "Connect the phone", keys: "Enter", note: "On the phone's pairing page" },

  // QaWindow.tsx, a global shortcut while the QA window is open.
  { group: "qa", what: "Capture the screen under the pointer", keys: QA_CAPTURE_KEYS, note: "Works in any app while the QA window is open", isNew: true },

  // macos.rs Edit menu on macOS; the webview's own keys elsewhere.
  { group: "editing", what: "Copy, cut, paste", keys: "Mod+C or Mod+X or Mod+V" },
  { group: "editing", what: "Select all", keys: "Mod+A" },
  { group: "editing", what: "Undo", keys: "Mod+Z" },
  { group: "editing", what: "Redo", keys: "Mod+Shift+Z" },

  // macos.rs App and Window menus. Window > Close is left out so ⌘W stays
  // "close project".
  { group: "app", what: "Hide OctoShell", keys: { mac: "Mod+H", other: null } },
  { group: "app", what: "Hide other apps", keys: { mac: "Mod+Alt+H", other: null } },
  { group: "app", what: "Quit", keys: { mac: "Mod+Q", other: null } },
  { group: "app", what: "Minimise", keys: { mac: "Mod+M", other: null } },
  { group: "app", what: "Full screen", keys: { mac: "Mod+Ctrl+F", other: null } },
];

/** The keys of a window shortcut by its row's name, for the command palette,
 *  so a key is written in one place. */
export function shortcutKeys(what: string): KeySpec | undefined {
  return SHORTCUTS.find((s) => s.group === "window" && s.what === what)?.keys ?? undefined;
}

const MAC_KEYS: Record<string, string> = {
  Mod: "⌘", Shift: "⇧", Alt: "⌥", Ctrl: "⌃", Enter: "↵", Esc: "esc", Tab: "⇥", Up: "↑", Down: "↓",
  Left: "←", Right: "→",
};
const OTHER_KEYS: Record<string, string> = {
  Mod: "Ctrl", Esc: "Esc", Up: "↑", Down: "↓", Left: "←", Right: "→",
};
/** Words a person might type to find a key, per platform, for the filter. */
const MAC_NAMES: Record<string, string> = {
  Mod: "cmd command", Shift: "shift", Alt: "option opt alt", Ctrl: "control ctrl", Enter: "return enter",
  Esc: "escape esc", Up: "up arrow", Down: "down arrow", Left: "left arrow", Right: "right arrow",
};
const OTHER_NAMES: Record<string, string> = {
  Mod: "ctrl control", Ctrl: "ctrl control", Esc: "escape esc", Up: "up arrow", Down: "down arrow",
  Left: "left arrow", Right: "right arrow",
};

/** The spec for one platform, or null when the row isn't on it. */
export function specFor(keys: KeySpec | null, p: KeyPlatform): string | null {
  if (keys === null) return null;
  return typeof keys === "string" ? keys : keys[p];
}

/** One keycap's text. */
export function keyLabel(key: string, p: KeyPlatform): string {
  return (p === "mac" ? MAC_KEYS : OTHER_KEYS)[key] ?? key;
}

/** What the page draws: keycap groups, with "or" and "to" between them. */
export type KeyPart = { kind: "combo"; keys: string[] } | { kind: "word"; text: string };

export function keyParts(spec: string, p: KeyPlatform): KeyPart[] {
  return spec.split(" ").filter(Boolean).map((tok) =>
    tok === "or" || tok === "to"
      ? { kind: "word", text: tok }
      : { kind: "combo", keys: tok.split("+").map((k) => keyLabel(k, p)) },
  );
}

/** Keys as running text, for hints and placeholders: "⌘↵" on macOS (keys side
 *  by side, as the menus print them), "Ctrl+Enter" elsewhere. */
export function keyText(spec: string, p: KeyPlatform): string {
  return keyParts(spec, p)
    .map((part) => (part.kind === "word" ? part.text : part.keys.join(p === "mac" ? "" : "+")))
    .join(" ");
}

/** The same combo in Tauri's accelerator form, for a global shortcut. */
export function accelerator(spec: string, p: KeyPlatform): string {
  const names: Record<string, string> = { Mod: p === "mac" ? "Command" : "Control", Ctrl: "Control", Alt: "Alt", Shift: "Shift" };
  return spec.split("+").map((k) => names[k] ?? k).join("+");
}

export interface ShownGroup {
  group: ShortcutGroup;
  rows: { shortcut: Shortcut; spec: string | null }[];
}

/** The rows a platform has, grouped in page order, filtered by what was typed.
 *  Every word of the query has to appear in the row: its action, note, group,
 *  or the keys as printed or as named ("cmd", "ctrl", "escape"). */
export function shortcutsFor(p: KeyPlatform, query = "", list: Shortcut[] = SHORTCUTS): ShownGroup[] {
  const words = query.toLowerCase().split(/[\s+]+/).filter(Boolean);
  const names = p === "mac" ? MAC_NAMES : OTHER_NAMES;
  const out: ShownGroup[] = [];
  for (const group of SHORTCUT_GROUPS) {
    const rows: ShownGroup["rows"] = [];
    for (const s of list) {
      if (s.group !== group.id) continue;
      const spec = specFor(s.keys, p);
      // A row with keys on another platform only is not on this one.
      if (spec === null && s.keys !== null) continue;
      if (words.length) {
        const keyWords = spec
          ? spec.split(/[\s+]+/).map((k) => `${keyLabel(k, p)} ${names[k] ?? k}`).join(" ")
          : "";
        const hay = `${s.what} ${s.note ?? ""} ${group.label} ${spec ? keyText(spec, p) : ""} ${keyWords}`.toLowerCase();
        if (!words.every((w) => hay.includes(w))) continue;
      }
      rows.push({ shortcut: s, spec });
    }
    if (rows.length) out.push({ group, rows });
  }
  return out;
}
