// npm run test:unit (Node 22.18+ loads the .ts module as it is).
import { test } from "node:test";
import assert from "node:assert/strict";
import { codexNote, forCodex, fullUntil, limitNote, pickAccount, readChoice, usable } from "../../src/agents/taskChoice.ts";
import { limitsOf, noteLimits, parseLimits } from "../../src/agents/planLimits.ts";

const NOW = 1_000_000;
const H = 3600;
const at = (session, week, more) => ({ session: { used: session, resetsAt: NOW + 2 * H }, week: { used: week, resetsAt: NOW + 48 * H }, ...more });
const acc = (dir, limits = null) => ({ dir, name: dir ?? "default", limits });
const picked = (own, ...others) => { const r = pickAccount(own, others, NOW); return "account" in r ? r.account.dir : { until: r.until }; };

test("a choice is read from the task, and is none without a model or an effort", () => {
  assert.deepEqual(readChoice({ model: " Sonnet ", effort: "LOW", why: "a  small\nchange" }), { model: "sonnet", effort: "low", why: "a small change" });
  assert.equal(readChoice({ why: "no reason" }), undefined);
  assert.equal(readChoice({ model: 5, effort: {} }), undefined);
});

test("what cannot run leaves the project its own", () => {
  const ok = (model, effort, context = 0) => usable({ model, effort, why: "" }, [null, "haiku", "opus"], [null, "low"], context);
  assert.deepEqual(ok("opus", "low"), { model: "opus", effort: "low", why: "" });
  assert.deepEqual(ok("opus", "extreme"), { model: "opus", effort: null, why: "" });
  assert.deepEqual(ok(null, "low"), { model: null, effort: "low", why: "" });
  assert.equal(ok("gpt", "low"), null);
  assert.equal(ok(null, "extreme"), null);
  assert.equal(ok("haiku", null, 300_000), null);
  assert.ok(ok("opus", null, 300_000));
});

test("the project's own account keeps its tasks while it has room", () => {
  assert.equal(picked(acc("a", at(90, 90)), acc("b", at(0, 0))), "a");
  assert.equal(picked(acc("a"), acc("b", at(0, 0))), "a");
});

test("else the account whose week would expire with the most left", () => {
  const soon = { session: null, week: { used: 50, resetsAt: NOW + 5 * H } };
  assert.equal(picked(acc("a", at(100, 10)), acc("b", at(0, 10)), acc("c", soon), acc("d")), "c");
  assert.equal(picked(acc("a", at(10, 97)), acc("b", at(98, 10)), acc(null)), null);
});

test("a nearly full account is still used when no other has room", () => {
  assert.equal(picked(acc("a", at(97, 10))), "a");
  assert.equal(picked(acc("a", at(97, 10)), acc("b", at(100, 10))), "a");
  assert.equal(picked(acc("a", at(100, 10)), acc("b", at(97, 10))), "b");
});

test("all full, it is the first reset that gives room again", () => {
  assert.deepEqual(picked(acc("a", at(100, 100)), acc("b", at(100, 20))), { until: NOW + 2 * H });
  assert.deepEqual(picked(acc("a", at(100, 100))), { until: NOW + 48 * H });
  assert.equal(fullUntil({ session: { used: 100, resetsAt: NOW - 1 }, week: null }, NOW), null);
});

test("a refused turn makes its account full, until it resets or a turn is allowed", () => {
  const event = (status) => parseLimits({ status, rateLimitType: "seven_day_opus", resetsAt: NOW + H, unifiedWindows: { five_hour: { utilization: 0.2, resetsAt: NOW + 2 * H } } });
  noteLimits("x", event("rejected"));
  assert.equal(fullUntil(limitsOf("x"), NOW), NOW + H);
  assert.equal(fullUntil(limitsOf("x"), NOW + H), null);
  noteLimits("x", event("allowed"));
  assert.equal(fullUntil(limitsOf("x"), NOW), null);
});

test("the orchestrator hears of the plan in steps of ten", () => {
  assert.equal(limitNote(at(10, 79), NOW), limitNote(null, NOW));
  assert.match(limitNote(at(10, 87), NOW), /over 80%/);
  assert.match(limitNote(at(100, 87), NOW), /over 90%/);
});

test("a choice is for Codex by its name or by a model it has", () => {
  const is = (model) => forCodex(model === undefined ? undefined : { model, effort: null, why: "" }, [null, "gpt-6.2-sol"]);
  assert.deepEqual(["codex", "gpt-6.2-sol", "gpt-9", "opus", null, undefined].map(is), [true, true, false, false, false, false]);
});

test("the orchestrator hears of the limits of Codex", () => {
  assert.equal(codexNote(null, NOW), "Codex limits: enough left.");
  assert.equal(codexNote(at(85, 10), NOW), "Codex limits: over 80% used.");
  assert.match(codexNote(at(100, 10), NOW), /reached/);
});
