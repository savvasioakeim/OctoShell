import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveRun, withRun } from "../../src/orchestrator/chatRun.ts";

const D = { model: "sonnet", profileId: "a" };

test("a chat with no picks follows Settings", () => {
  assert.deepEqual(resolveRun(undefined, D), { model: "sonnet", effort: null, profileId: "a" });
  assert.deepEqual(resolveRun({}, D), { model: "sonnet", effort: null, profileId: "a" });
});
test("a pick wins, and null is a pick", () => {
  assert.deepEqual(resolveRun({ model: "opus", effort: "high", profileId: "b" }, D), { model: "opus", effort: "high", profileId: "b" });
  assert.deepEqual(resolveRun({ model: null, profileId: null }, D), { model: null, effort: null, profileId: null });
});
test("undefined goes back to following Settings, and other keys stay", () => {
  const r = withRun({ model: "opus", effort: "high" }, { model: undefined });
  assert.deepEqual(r, { effort: "high" });
  assert.deepEqual(withRun(r, { profileId: null }), { effort: "high", profileId: null });
});
