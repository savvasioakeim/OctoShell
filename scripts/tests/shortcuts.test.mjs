import { test } from "node:test";
import assert from "node:assert/strict";
import {
  SHORTCUTS,
  SHORTCUT_GROUPS,
  QA_CAPTURE_KEYS,
  BACK_KEYS,
  FORWARD_KEYS,
  ORCHESTRATOR_KEYS,
  shortcutKeys,
  accelerator,
  keyParts,
  keyText,
  shortcutsFor,
  specFor,
} from "../../src/settings/shortcuts.ts";

test("keys are spelled the way each keyboard prints them", () => {
  assert.equal(keyText("Mod+Enter", "mac"), "⌘↵");
  assert.equal(keyText("Mod+Enter", "other"), "Ctrl+Enter");
  assert.equal(keyText("Mod+Shift+K", "mac"), "⌘⇧K");
  assert.equal(keyText("Mod+Shift+K", "other"), "Ctrl+Shift+K");
  // Ctrl stays Ctrl on a Mac: Ctrl+C interrupts there too.
  assert.equal(keyText("Ctrl+C", "mac"), "⌃C");
  assert.equal(keyText("Ctrl+Alt+Q", "other"), "Ctrl+Alt+Q");
  assert.equal(keyText("Mod+/", "mac"), "⌘/");
  assert.equal(keyText("Up or Down", "other"), "↑ or ↓");
});

test("ranges and alternatives become keycap groups with words between", () => {
  assert.deepEqual(keyParts("Mod+1 to 9", "mac"), [
    { kind: "combo", keys: ["⌘", "1"] },
    { kind: "word", text: "to" },
    { kind: "combo", keys: ["9"] },
  ]);
  assert.deepEqual(keyParts("Tab or Shift+Tab", "other"), [
    { kind: "combo", keys: ["Tab"] },
    { kind: "word", text: "or" },
    { kind: "combo", keys: ["Shift", "Tab"] },
  ]);
});

test("QA capture is ⌘⇧2 on macOS and Ctrl+Alt+Q elsewhere, as accelerators too", () => {
  assert.equal(keyText(specFor(QA_CAPTURE_KEYS, "mac"), "mac"), "⌘⇧2");
  assert.equal(keyText(specFor(QA_CAPTURE_KEYS, "other"), "other"), "Ctrl+Alt+Q");
  assert.equal(accelerator(specFor(QA_CAPTURE_KEYS, "mac"), "mac"), "Command+Shift+2");
  assert.equal(accelerator(specFor(QA_CAPTURE_KEYS, "other"), "other"), "Control+Alt+Q");
});

test("every row belongs to a known group and macOS menu rows stay on macOS", () => {
  const ids = new Set(SHORTCUT_GROUPS.map((g) => g.id));
  for (const s of SHORTCUTS) assert.ok(ids.has(s.group), `${s.what}: unknown group ${s.group}`);
  const other = shortcutsFor("other").map((g) => g.group.id);
  assert.ok(!other.includes("app"));
  assert.ok(shortcutsFor("mac").some((g) => g.group.id === "app"));
  // A row with no key to press shows on both.
  const terminalRows = (p) => shortcutsFor(p).find((g) => g.group.id === "terminal").rows.length;
  assert.equal(terminalRows("mac"), terminalRows("other"));
});

test("the filter needs every word, and finds keys by name or symbol", () => {
  const whats = (p, q) => shortcutsFor(p, q).flatMap((g) => g.rows.map((r) => r.shortcut.what));
  assert.deepEqual(whats("mac", "clear feed"), ["Clear this tab's feed"]);
  assert.ok(whats("mac", "cmd shift k").includes("Clear this tab's feed"));
  assert.ok(whats("other", "ctrl+shift+k").includes("Clear this tab's feed"));
  assert.ok(whats("mac", "⌘/").includes("This page"));
  assert.ok(whats("mac", "escape").includes("Close the top menu, panel or dialog"));
  assert.deepEqual(whats("mac", "nothing matches this"), []);
  // An empty query is the whole list for that platform.
  const all = shortcutsFor("other", "  ").reduce((n, g) => n + g.rows.length, 0);
  assert.equal(all, SHORTCUTS.filter((s) => specFor(s.keys, "other") !== null || s.keys === null).length);
});

test("the title bar's keys: ⌘[ and Alt+← for Back, never Ctrl+[", () => {
  assert.equal(keyText(specFor(BACK_KEYS, "mac"), "mac"), "⌘[");
  assert.equal(keyText(specFor(FORWARD_KEYS, "mac"), "mac"), "⌘]");
  assert.equal(keyText(specFor(BACK_KEYS, "other"), "other"), "Alt+←");
  assert.equal(keyText(specFor(FORWARD_KEYS, "other"), "other"), "Alt+→");
  assert.equal(keyText(ORCHESTRATOR_KEYS, "mac"), "⌘⌥B");
  assert.equal(keyText(ORCHESTRATOR_KEYS, "other"), "Ctrl+Alt+B");
  const whats = (p, q) => shortcutsFor(p, q).flatMap((g) => g.rows.map((r) => r.shortcut));
  // Ctrl+K and Ctrl+B are the shell's in a terminal, and only Windows and Linux say so.
  assert.equal(whats("other", "find a project")[0].note, "Not from a terminal");
  assert.equal(whats("mac", "find a project")[0].note, undefined);
  assert.equal(whats("mac", "find a project").length, 1);
});

test("the command palette finds its keys by row name", () => {
  for (const what of ["Open a project", "Close this project", "Shell or Agent for this tab", "Clear this tab's feed", "This page"]) {
    assert.ok(shortcutKeys(what), what);
  }
  assert.equal(shortcutKeys("No such row"), undefined);
});
