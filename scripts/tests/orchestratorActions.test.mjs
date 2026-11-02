// Run with `node --test "scripts/tests/*.test.mjs"` (Node 22.18+ loads the .ts module as is).
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseActions } from "../../src/ai/actions.ts";

const fence = (j) => "Doing it.\n```octo-actions\n" + j + "\n```\nThen.";
test("a dispatch keeps project, prompt, branch and peers, and the fence leaves the prose", () => {
  const r = parseActions(fence('[{"action":"dispatch","project":"fe","branch":"feat/x","prompt":"do x","peers":[{"project":"be","branch":"feat/x-be"},"api#main"]}]'));
  assert.equal(r.clean, "Doing it.\n\nThen.");
  assert.deepEqual(r.actions, [{ kind: "dispatch", project: "fe", prompt: "do x", branch: "feat/x", peers: [{ project: "be", branch: "feat/x-be" }, { project: "api", branch: "main" }] }]);
});
test("send and run are dispatch, stop is cancel, worktree is branch", () => {
  const r = parseActions(fence('[{"action":"send","project":"a","prompt":"p"},{"action":"stop","project":"b","worktree":"w"}]'));
  assert.deepEqual(r.actions.map((a) => [a.kind, a.branch]), [["dispatch", undefined], ["cancel", "w"]]);
});
test("smart-dispatch fields are normalized and bad ones dropped", () => {
  const [a] = parseActions(fence('{"action":"dispatch","project":"a","prompt":"p","provider":"Codex","effort":"HIGH","tier":"capable","model":" m "}')).actions;
  assert.deepEqual([a.provider, a.effort, a.tier, a.model], ["codex", "high", "capable", "m"]);
  const [b] = parseActions(fence('{"action":"dispatch","project":"a","prompt":"p","effort":"huge","tier":"mega"}')).actions;
  assert.equal("effort" in b || "tier" in b, false);
});
test("malformed JSON gives no actions and still hides the fence", () => {
  const r = parseActions("a\n```octo-actions\n[{oops\n```");
  assert.deepEqual(r.actions, []); assert.equal(r.clean, "a");
});
test("no project, or a dispatch without a prompt, is dropped", () => {
  assert.deepEqual(parseActions(fence('[{"action":"dispatch","project":"a"},{"action":"review","project":""}]')).actions, []);
});
test("review carries branch only when given; text without a fence is untouched", () => {
  assert.deepEqual(parseActions(fence('{"action":"review","project":"a"}')).actions, [{ kind: "review", project: "a" }]);
  assert.deepEqual(parseActions("hello"), { clean: "hello", actions: [] });
});
