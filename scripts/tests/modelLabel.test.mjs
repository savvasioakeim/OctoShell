// Run with `node --test "scripts/tests/*.test.mjs"` (Node 22.18+ loads the .ts module as is).
import { test } from "node:test";
import assert from "node:assert/strict";
import { modelLabelFor } from "../../src/agents/modelLabel.ts";

// The Claude picker's rows, as in CLAUDE_MODELS (providers.ts).
const CLAUDE = [
  { label: "Default", value: null },
  { label: "Fable", value: "fable" },
  { label: "Opus", value: "opus" },
  { label: "Sonnet", value: "sonnet" },
  { label: "Haiku", value: "haiku" },
];

test("an alias gets its own row's label", () => {
  assert.equal(modelLabelFor(CLAUDE, "haiku"), "Haiku");
  assert.equal(modelLabelFor(CLAUDE, null), "Default");
});

test("a full model id is named by its family row and version, not Default", () => {
  assert.equal(modelLabelFor(CLAUDE, "claude-haiku-5-5"), "Haiku 5.5");
  assert.equal(modelLabelFor(CLAUDE, "claude-opus-5-5[1m]"), "Opus 5.5");
  assert.equal(modelLabelFor(CLAUDE, "claude-haiku-4-5-20251001"), "Haiku 4.5");
  assert.equal(modelLabelFor(CLAUDE, "claude-sonnet-5"), "Sonnet 5");
});

test("an id outside the picker has no label", () => {
  assert.equal(modelLabelFor(CLAUDE, "gpt-6-sol"), undefined);
  // A family word glued into another word is not that family.
  assert.equal(modelLabelFor(CLAUDE, "claude-sonnetx-5"), undefined);
});

test("multi-word values only match exactly", () => {
  const codex = [{ label: "Default", value: null }, { label: "GPT-6 Sol", value: "gpt-6-sol" }];
  assert.equal(modelLabelFor(codex, "gpt-6-sol"), "GPT-6 Sol");
  assert.equal(modelLabelFor(codex, "gpt-6-sol-mini"), undefined);
});
