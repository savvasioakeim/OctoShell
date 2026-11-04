// Run with `node --test "scripts/tests/*.test.mjs"` (Node 22.18+ loads the .ts module as is).
import { test } from "node:test";
import assert from "node:assert/strict";
import { aliasFor, effortPillText, modelPillText } from "../../src/agents/pillLabels.ts";

const MODELS = [
  { label: "Default", value: null },
  { label: "Opus", value: "opus" },
  { label: "Haiku", value: "haiku" },
];
const LEVELS = [
  { label: "Default", value: null },
  { label: "High", value: "high" },
  { label: "Extra high", value: "xhigh" },
];
const pretty = (id) => `pretty ${id}`;

test("the model pill prefers the pick, then the session, then the CLI's settings", () => {
  assert.equal(modelPillText(MODELS, "haiku", "claude-opus-5-5", "opus", "Claude", pretty), "Haiku");
  assert.equal(modelPillText(MODELS, null, "claude-opus-5-5", "haiku", "Claude", pretty), "pretty claude-opus-5-5");
  assert.equal(modelPillText(MODELS, null, null, "opus", "Claude", pretty), "Opus");
  assert.equal(modelPillText(MODELS, null, null, "custom-model", "Claude", pretty), "pretty custom-model");
});

test("the model pill never says default: with nothing known it names the agent", () => {
  assert.equal(modelPillText(MODELS, null, null, null, "Claude", pretty), "Claude");
});

test("the effort pill names the level in force, and auto when nothing does", () => {
  assert.equal(effortPillText(LEVELS, "xhigh", "high"), "extra high effort");
  assert.equal(effortPillText(LEVELS, null, "high"), "high effort");
  assert.equal(effortPillText(LEVELS, null, null), "auto effort");
  assert.equal(effortPillText(LEVELS, null, "brand-new"), "brand-new effort");
});

test("a settings file's full model id lands on its alias row", () => {
  assert.equal(aliasFor(MODELS, "opus"), "opus");
  assert.equal(aliasFor(MODELS, "claude-opus-5-5[1m]"), "opus");
  assert.equal(aliasFor(MODELS, "gpt-5"), null);
  assert.equal(aliasFor(MODELS, null), null);
});
