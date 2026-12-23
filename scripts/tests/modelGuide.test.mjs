// Run with `node --test "scripts/tests/*.test.mjs"`.
// modelGuide.ts imports the settings store, so this reads its built-in guide as
// text rather than importing it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const src = readFileSync(new URL("../../src/ai/modelGuide.ts", import.meta.url), "utf8");
const guide = /export const BUILTIN_GUIDE = `([\s\S]*?)`;/.exec(src)?.[1] ?? "";
const claude = guide.slice(guide.indexOf("## Claude"), guide.indexOf("## Codex"));

// What the picker's aliases resolve to for a Claude account: Claude Code
// 2.1.311's model catalog, `aliases.<alias>.default`.
const ALIASES = {
  fable: "Fable 5.1",
  opus: "Opus 5.5",
  sonnet: "Sonnet 5.5",
  haiku: "Haiku 5.5",
};

test("the Claude section names the model each alias runs", () => {
  const line = claude.split("\n").find((l) => l.startsWith("Models (pass as model):")) ?? "";
  for (const [alias, model] of Object.entries(ALIASES)) {
    assert.match(line, new RegExp(`\\b${alias} = ${model.replace(".", "\\.")}(,|\\.|$)`), `${alias} should be ${model}`);
  }
});

test("no facts left over from Haiku 4.5", () => {
  assert.doesNotMatch(claude, /haiku takes none/, "Haiku 5.5 takes every effort level");
  assert.doesNotMatch(claude, /200K/, "Haiku 5.5 has a 1M window");
});
