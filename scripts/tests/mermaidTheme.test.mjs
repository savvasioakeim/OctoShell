// Run with `node --test "scripts/tests/*.test.mjs"` (Node 22.18+ loads the .ts module as is).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mermaidThemeVariables, svgDataUrl } from "../../src/util/mermaidTheme.ts";

const palette = (mode) => ({
  mode,
  chrome: "#101010",
  ink: "#0a0a0a",
  panel: "#151515",
  card: "#1c1c1c",
  well: "#121212",
  edge: "#2a2a2a",
  accent: "#7aa2f7",
  muted: "#8a8a8a",
  fg: "#e0e0e0",
});

test("dark palette maps tokens and dark mode", () => {
  const p = palette("dark");
  const v = mermaidThemeVariables(p);
  assert.equal(v.darkMode, true);
  assert.equal(v.primaryColor, p.card);
  assert.equal(v.lineColor, p.muted);
  assert.equal(v.primaryBorderColor, p.accent);
  assert.equal(v.background, p.well);
  assert.equal(v.primaryTextColor, p.fg);
  assert.equal(v.textColor, p.fg);
  assert.equal(v.secondaryColor, p.panel);
  assert.equal(v.tertiaryColor, p.well);
});

test("light palette sets darkMode false", () => {
  assert.equal(mermaidThemeVariables(palette("light")).darkMode, false);
});

test("svg data url is encoded and inert", () => {
  const url = svgDataUrl("<svg><text>a#b</text></svg>");
  assert.ok(url.startsWith("data:image/svg+xml;charset=utf-8,"));
  assert.ok(url.includes("%23"));
  assert.ok(!url.includes("<"));
});
