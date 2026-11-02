import { test } from "node:test";
import assert from "node:assert/strict";
import { planAction, briefKey } from "../../src/orchestrator/actionPlan.ts";

const NOW = 10_000_000;
const pt = (id, name, cwd, o = {}) => ({ id, name, cwd, busy: false, halt: null, report: null, ...o });
const d = { kind: "dispatch", project: "fe", prompt: "do it" };
const ctx = (o = {}) => ({ tabs: [pt("1", "fe", "/r/fe")], overSpend: false, canCreateWorktree: true, sentBriefs: new Map(), now: NOW, fmtResume: () => "14:00", ...o });
test("over the spend limit a dispatch fails and a cancel still goes", () => {
  assert.match(planAction(d, ctx({ overSpend: true })).reason, /^session cost limit reached/);
  assert.equal(planAction({ kind: "cancel", project: "fe" }, ctx({ overSpend: true })).kind, "cancel");
});
test("the same brief within 30 min is refused while it runs", () => {
  const p = planAction(d, ctx({ tabs: [pt("1", "fe", "/r/fe", { busy: true })], sentBriefs: new Map([[briefKey(d), { at: NOW - 60_000, tabId: "1" }]]) }));
  assert.equal(p.kind, "fail"); assert.match(p.reason, /^this exact task went to "fe" 1m ago and is still running/);
});
test("it goes again after a failed report, or after 30 min", () => {
  const sent = new Map([[briefKey(d), { at: NOW - 60_000, tabId: "1" }]]);
  assert.equal(planAction(d, ctx({ sentBriefs: sent, tabs: [pt("1", "fe", "/r/fe", { report: { text: "⚠️ broke", at: NOW } })] })).kind, "dispatch");
  assert.equal(planAction(d, ctx({ sentBriefs: new Map([[briefKey(d), { at: NOW - 1_900_000, tabId: "1" }]]) })).kind, "dispatch");
});
test("a paused agent is never sent a new task", () => {
  assert.match(planAction(d, ctx({ tabs: [pt("1", "fe", "/r/fe", { halt: { kind: "login" } })] })).reason, /is paused because its account is not logged in/);
});
test("a branch dispatch runs in its open worktree, else creates one off the idle base", () => {
  const b = { ...d, branch: "feat/x" };
  assert.deepEqual(planAction(b, ctx({ tabs: [pt("1", "fe", "/r/fe"), pt("2", "feat-x", "/r/fe/.octoshell/worktrees/feat-x")] })), { kind: "dispatch", tabId: "2", worktree: true });
  assert.deepEqual(planAction(b, ctx()), { kind: "createWorktree", sourceId: "1", branch: "feat/x" });
  assert.equal(planAction(b, ctx({ canCreateWorktree: false })).reason, "worktree creation is unavailable in this window.");
  assert.equal(planAction({ ...b, project: "zz" }, ctx()).reason, 'no open project matches "zz" — open the repo, then retry.');
});
test("cancel by a branch that has no worktree fails; cancel by name stops every match", () => {
  assert.match(planAction({ kind: "cancel", project: "fe", branch: "nope" }, ctx()).reason, /^no open worktree for "fe" on branch "nope"/);
  assert.deepEqual(planAction({ kind: "cancel", project: "fe" }, ctx({ tabs: [pt("1", "fe", "/a", { busy: true }), pt("2", "fe", "/b")] })).tabIds, ["1", "2"]);
});
test("review targets the idle match", () => assert.deepEqual(planAction({ kind: "review", project: "fe" }, ctx()), { kind: "review", tabId: "1" }));

test("with a sibling worktree root a branch dispatch and cancel find the open worktree (S10)", () => {
  const b = { ...d, branch: "feat/x" };
  const worktree = { template: "../{repo}--wt", repoRoots: ["/r/fe"], known: [] };
  const tabs = [pt("1", "fe", "/r/fe"), pt("2", "feat-x", "/r/fe--wt/feat-x", { busy: true })];
  // Without the root the open worktree is missed, and git would be asked for a second one.
  assert.equal(planAction(b, ctx({ tabs })).kind, "createWorktree");
  assert.deepEqual(planAction(b, ctx({ tabs, worktree })), { kind: "dispatch", tabId: "2", worktree: true });
  assert.deepEqual(planAction({ kind: "cancel", project: "fe", branch: "feat/x" }, ctx({ tabs, worktree })), { kind: "cancel", tabIds: ["2"], selectId: "2" });
});
