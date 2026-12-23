import { test } from "node:test";
import assert from "node:assert/strict";
import {
  accountSize,
  describeUsage,
  hasRoom,
  limitEvidence,
  migrateDispatchCap,
  pickAccount,
  rankProfiles,
  scoreAccount,
  sizeFromPlan,
  soonestRoom,
  windowUsed,
} from "../../src/ai/accountRank.ts";

const NOW = 1_000_000;
const H = 3600;
const acct = (id, x = {}) => ({ id, name: id, configDir: `/${id}`, ...x });
const usage = (used, hours, x = {}) => ({ session: null, week: { usedPercent: used, resetsAt: NOW + hours * H }, error: null, plan: null, ...x });
const rank = (list, readings, opts = {}) =>
  rankProfiles(list, (p) => readings[p.id], { cap: null, nowSec: NOW, ...opts }).map((p) => p.id);

test("example: 30% left with 24h beats 80% left with 120h", () => {
  assert.equal(scoreAccount(acct("a"), usage(70, 24), NOW), 1.25);
  assert.ok(Math.abs(scoreAccount(acct("b"), usage(20, 120), NOW) - 80 / 120) < 1e-9);
  assert.deepEqual(rank([acct("b"), acct("a")], { a: usage(70, 24), b: usage(20, 120) }), ["a", "b"]);
});

test("a near reset first: 40% left at 3h goes before 60% left at 6 days", () => {
  assert.deepEqual(rank([acct("b"), acct("a")], { a: usage(60, 3), b: usage(40, 144) }), ["a", "b"]);
});

test("size multiplies the score", () => {
  const readings = { small: usage(50, 24), big: usage(90, 24) };
  // 10% left of a 20x plan is more work than 50% left of a 1x one.
  assert.deepEqual(rank([acct("small", { size: 1 }), acct("big", { size: 20 })], readings), ["big", "small"]);
});

test("size: the user's value wins, then the plan, then 1", () => {
  assert.equal(accountSize(acct("a", { size: 7 }), usage(0, 1, { plan: "max 20x" })), 7);
  assert.equal(accountSize(acct("a"), usage(0, 1, { plan: "max 20x" })), 20);
  assert.equal(accountSize(acct("a", { size: 0 }), usage(0, 1, { plan: "max 5x" })), 5);
  assert.equal(accountSize(acct("a", { size: -3 }), null), 1);
  assert.equal(sizeFromPlan("codex", "pro"), 10);
  assert.equal(sizeFromPlan("codex", "Plus"), 1);
  assert.equal(sizeFromPlan("claude", "pro"), 1, "each vendor has its own scale");
  assert.ok(sizeFromPlan("claude", "pro") < sizeFromPlan("claude", "max 5x"));
  assert.equal(sizeFromPlan("claude", "something new"), 1);
  assert.equal(sizeFromPlan("codex", null), 1);
  assert.equal(accountSize(acct("a", { provider: "codex" }), usage(0, 1, { plan: "pro" })), 10);
  assert.equal(accountSize(acct("a"), usage(0, 1, { plan: "pro" })), 1);
});

test("weight: positive spares, negative drains first, unset does nothing", () => {
  const u = usage(50, 10);
  const base = scoreAccount(acct("a"), u, NOW);
  assert.equal(scoreAccount(acct("a", { weight: 1 }), u, NOW), base / 2);
  assert.equal(scoreAccount(acct("a", { weight: -1 }), u, NOW), base * 2);
  assert.equal(scoreAccount(acct("a", { weight: 0 }), u, NOW), base);
  assert.equal(scoreAccount(acct("a", { weight: null }), u, NOW), base);
  const readings = { shared: usage(50, 10), mine: usage(50, 10) };
  assert.deepEqual(rank([acct("shared", { weight: 2 }), acct("mine")], readings), ["mine", "shared"]);
  assert.deepEqual(rank([acct("shared"), acct("mine", { weight: -2 })], readings), ["mine", "shared"]);
});

test("a window whose reset has passed counts as 0% used, with a week ahead", () => {
  const past = { usedPercent: 100, resetsAt: NOW - 5 };
  assert.equal(windowUsed(past, NOW), 0);
  const u = { session: null, week: past, error: null, plan: null };
  assert.equal(scoreAccount(acct("a"), u, NOW), 100 / 168);
  assert.equal(hasRoom(acct("a"), u, null, NOW), true);
});

test("the last minutes before a reset don't send the score to infinity", () => {
  assert.equal(scoreAccount(acct("a"), { session: null, week: { usedPercent: 50, resetsAt: NOW + 1 }, error: null, plan: null }, NOW), 50);
});

test("order: scored, then read without a reset time by least used, then no reading", () => {
  const readings = {
    scored: usage(90, 100),
    noResetFull: { session: null, week: { usedPercent: 80, resetsAt: null }, error: null, plan: null },
    noResetEmpty: { session: null, week: { usedPercent: 10, resetsAt: null }, error: null, plan: null },
    sessionOnly: { session: { usedPercent: 40, resetsAt: NOW + H }, week: null, error: null, plan: null },
    failed: { session: null, week: null, error: "401", plan: null },
  };
  const list = ["failed", "nothing", "noResetFull", "sessionOnly", "noResetEmpty", "scored"].map((n) => acct(n));
  assert.deepEqual(rank(list, readings), ["scored", "noResetEmpty", "sessionOnly", "noResetFull", "failed", "nothing"]);
});

test("no cap by default: only an account at its limit is skipped, on either window", () => {
  const readings = {
    ninety: usage(99, 24),
    full: usage(100, 24),
    fiveHourFull: usage(10, 24, { session: { usedPercent: 100, resetsAt: NOW + H } }),
  };
  assert.deepEqual(rank([acct("ninety"), acct("full"), acct("fiveHourFull")], readings), ["ninety"]);
});

test("caps: the global one, and an account's own in its place", () => {
  const readings = { a: usage(70, 24), b: usage(70, 24) };
  assert.deepEqual(rank([acct("a"), acct("b")], readings, { cap: 60 }), []);
  assert.deepEqual(rank([acct("a", { maxUsedPercent: 80 }), acct("b")], readings, { cap: 60 }), ["a"]);
  assert.deepEqual(rank([acct("a", { maxUsedPercent: 50 }), acct("b")], readings), ["b"]);
});

test("unknown usage is never excluded, whatever the cap", () => {
  assert.deepEqual(rank([acct("a")], {}, { cap: 1 }), ["a"]);
});

test("not allowed for auto and the excepted accounts are left out", () => {
  const list = [acct("off", { autoAllowed: false }), acct("was"), acct("next")];
  assert.deepEqual(rank(list, {}, { except: ["/was"] }), ["next"]);
});

test("a dispatch takes the named account if usable, else the best", () => {
  const ranked = [acct("best"), acct("Other")];
  assert.equal(pickAccount(ranked, "other").id, "Other");
  assert.equal(pickAccount(ranked, "gone").id, "best");
  assert.equal(pickAccount(ranked, undefined).id, "best", "unnamed takes the best, not the tab's");
  assert.equal(pickAccount([], "x"), null);
});

test("waiting: the first account to get room, and each account's last blocking window", () => {
  const a = acct("a");
  const b = acct("b");
  const both = usage(100, 50, { session: { usedPercent: 100, resetsAt: NOW + 2 * H } });
  assert.equal(soonestRoom([a, b], (p) => (p === a ? both : usage(100, 10)), null, NOW), NOW + 10 * H);
  assert.equal(soonestRoom([a], () => usage(100, 3), null, NOW), NOW + 3 * H);
  assert.equal(soonestRoom([a], () => null, null, NOW), null);
  assert.equal(soonestRoom([acct("off", { autoAllowed: false })], () => usage(100, 3), null, NOW), null);
  assert.equal(soonestRoom([a], () => usage(70, 3), 60, NOW), NOW + 3 * H, "a cap blocks too");
});

test("the prompt line gives reset times", () => {
  assert.equal(describeUsage(usage(30, 24), NOW), "week 30% used, resets in 24h");
  assert.equal(describeUsage(usage(30, 120), NOW), "week 30% used, resets in 5d");
  assert.equal(
    describeUsage(usage(30, 0.5, { session: { usedPercent: 12, resetsAt: null } }), NOW),
    "week 30% used, resets in 30m; 5h 12% used, reset time unknown",
  );
  assert.equal(describeUsage({ session: null, week: { usedPercent: 90, resetsAt: NOW - 1 }, error: null, plan: null }, NOW), "week 0% used, just reset");
  assert.equal(describeUsage(null, NOW), "usage unknown");
  assert.equal(describeUsage({ session: null, week: null, error: "x", plan: null }, NOW), "usage unknown");
});

test("stops that may be a limit with no message saying so", () => {
  const e = (x) => limitEvidence({ failed: false, rejected: false, text: "All done, the tests pass. ".repeat(20), limitWords: false, ...x });
  assert.equal(e({}), null, "an ordinary long reply");
  assert.equal(e({ text: "Done." }), null, "an ordinary short reply");
  assert.equal(e({ failed: true }), "check");
  assert.equal(e({ text: "" }), "check", "said nothing");
  assert.equal(e({ text: "You've hit your limit", limitWords: true }), "check");
  assert.equal(e({ limitWords: true }), null, "a long report that mentions a limit");
  assert.equal(e({ rejected: true, failed: true }), "certain");
  assert.equal(e({ rejected: true, text: "" }), "certain");
  assert.equal(e({ rejected: true }), null, "rejected once but it went on to finish");
});

test("the migration clears the saved 85 once, and leaves real choices", () => {
  assert.equal(migrateDispatchCap({ maxUsedPercent: 85 }, false).maxUsedPercent, null);
  assert.equal(migrateDispatchCap({ maxUsedPercent: 85 }, true).maxUsedPercent, 85, "set after the migration ran");
  assert.equal(migrateDispatchCap({ maxUsedPercent: 70 }, false).maxUsedPercent, 70);
  const none = {};
  assert.equal(migrateDispatchCap(none, false), none, "a fresh install stores nothing");
});
