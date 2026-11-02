// Run with `node --test "scripts/tests/*.test.mjs"` (Node 22.18+ loads the .ts module as is).
import { test } from "node:test";
import assert from "node:assert/strict";
import { contextNudge, nudgeWord, NUDGE_AT } from "../../src/blocks/contextNudge.ts";

test("the highest threshold reached", () => {
  assert.deepEqual(NUDGE_AT, [250_000, 400_000, 600_000]);
  assert.equal(contextNudge(249_999), 0);
  assert.equal(contextNudge(250_000), 250_000);
  assert.equal(contextNudge(410_000), 400_000);
  assert.equal(contextNudge(900_000), 600_000);
  assert.equal(contextNudge(NaN), 0);
});

test("the word and its tone for Claude, which can compact", () => {
  assert.equal(nudgeWord(0, true), null);
  assert.deepEqual(nudgeWord(250_000, true), { word: "large", tone: "amber" });
  assert.deepEqual(nudgeWord(400_000, true), { word: "compact soon", tone: "amber" });
  assert.deepEqual(nudgeWord(600_000, true), { word: "compact now", tone: "red" });
});

test("providers without compact are told to start a new session", () => {
  assert.deepEqual(nudgeWord(250_000, false), { word: "large", tone: "amber" });
  assert.deepEqual(nudgeWord(400_000, false), { word: "new session soon", tone: "amber" });
  assert.deepEqual(nudgeWord(600_000, false), { word: "new session now", tone: "red" });
});
