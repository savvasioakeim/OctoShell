// npm run test:unit (Node 22.18+ loads the .ts module as it is).
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseQuota, accountKey, current, limitsOf, noteLimits, parseLimits, tightest } from "../../src/agents/planLimits.ts";

// As claude 2.1.357 sent it.
const REAL = {
  status: "allowed", resetsAt: 1798057200, rateLimitType: "five_hour", isUsingOverage: false,
  unifiedWindows: {
    five_hour: { utilization: 0.17, resetsAt: 1798057200, status: "allowed" },
    seven_day: { utilization: 0.04, resetsAt: 1798358400, status: "allowed" },
  },
};
const w = (used, resetsAt = 100) => ({ used, resetsAt });

test("both windows come out of the CLI's event", () => {
  assert.deepEqual(parseLimits(REAL), { session: w(17, 1798057200), week: w(4, 1798358400) });
});

test("an older CLI gives one window, under its own name", () => {
  assert.deepEqual(parseLimits({ resetsAt: 5, rateLimitType: "five_hour" }), { session: w(null, 5), week: null });
  assert.deepEqual(parseLimits({ resetsAt: 5, rateLimitType: "seven_day" }), { session: null, week: w(null, 5) });
  assert.equal(parseLimits({ status: "allowed" }), null);
  assert.equal(parseLimits(undefined), null);
});

test("the fuller window is shown, and the week on a tie", () => {
  assert.equal(tightest({ session: w(60), week: w(20) }).label, "5h");
  assert.equal(tightest({ session: w(20), week: w(60) }).label, "week");
  assert.equal(tightest({ session: w(20), week: w(20) }).label, "week");
  assert.equal(tightest({ session: w(20), week: null }).label, "5h");
});

test("a window that has reset since is dropped", () => {
  assert.deepEqual(current({ session: w(90, 10), week: w(30, 99) }, 50), { session: null, week: w(30, 99) });
  assert.equal(current({ session: w(90, 10), week: null }, 50), null);
  assert.equal(current(null, 50), null);
});

test("readings belong to an account, and a partial one keeps the rest", () => {
  const [home, work] = [accountKey(null, false, "claude"), accountKey("C:/work", false, "claude")];
  noteLimits(home, { session: w(10), week: w(20) });
  noteLimits(home, { session: w(15), week: null });
  assert.deepEqual(limitsOf(home), { session: w(15), week: w(20) });
  assert.equal(limitsOf(work), null);
  assert.equal(accountKey("C:/work", true, "claude"), accountKey(null, true, "claude"));
});

test("Codex reports its windows by their length", () => {
  const at = "2026-12-27T14:54:13.000Z";
  const sec = Date.parse(at) / 1000;
  const quota = (state, ...meters) => parseQuota({ sessionUpdate: "quota", pools: [{ poolId: "credits", state: "exhausted", meters: [] }, { poolId: "codex", state, meters }] }, 1000);
  const m = (meterId, window, usedPercent) => ({ meterId, window, usedPercent, resetsAt: at });
  assert.deepEqual(quota("available", m("primary", "PT5H", 12.4), m("secondary", "P7D", 3)), { session: { used: 12, resetsAt: sec }, week: { used: 3, resetsAt: sec, name: "Week" } });
  // A free plan has one window, of a month.
  assert.deepEqual(quota("available", m("primary", "P30D", 50)), { session: null, week: { used: 50, resetsAt: sec, name: "30 days" } });
  assert.equal(quota("exhausted", m("primary", "PT5H", 100)).refusedUntil, sec);
  assert.equal(parseQuota({ sessionUpdate: "quota", pools: null }, 1000), null);
  assert.equal(parseQuota({ sessionUpdate: "quota_refused", resetsAt: at }, 1000).refusedUntil, sec);
  assert.equal(parseQuota({ sessionUpdate: "quota_refused", resetsAt: null }, 1000).refusedUntil, 4600);
});

test("the default login of Codex is not the one of Claude", () => {
  assert.notEqual(accountKey(null, false, "acp-codex"), accountKey(null, false, "claude"));
});
