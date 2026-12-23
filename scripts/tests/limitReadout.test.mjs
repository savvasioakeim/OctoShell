import { test } from "node:test";
import assert from "node:assert/strict";
import { limitReadout } from "../../src/agents/limitReadout.ts";

const NOW = 1_000_000;
const w = (usedPercent, resetsAt = NOW + 3600) => ({ usedPercent, resetsAt });

test("example: 5-hour at 20% used, weekly at 98%, so the weekly shows with 2% left", () => {
  assert.deepEqual(limitReadout({ session: w(20), week: w(98) }, NOW), { label: "wk", left: 2, used: 98 });
});
test("the 5-hour shows when it has less left", () => {
  assert.deepEqual(limitReadout({ session: w(90), week: w(30) }, NOW), { label: "5h", left: 10, used: 90 });
});
test("a tie shows the weekly, as it matters more", () => {
  assert.equal(limitReadout({ session: w(98), week: w(98) }, NOW).label, "wk");
  assert.equal(limitReadout({ session: w(98.2), week: w(98.9) }, NOW).label, "wk", "same whole percent");
});
test("an account with only one window shows that one", () => {
  assert.deepEqual(limitReadout({ session: null, week: w(40) }, NOW), { label: "wk", left: 60, used: 40 });
  assert.deepEqual(limitReadout({ session: w(40), week: null }, NOW), { label: "5h", left: 60, used: 40 });
});
test("a window whose reset has passed counts as fresh", () => {
  assert.equal(limitReadout({ session: w(95, NOW - 1), week: w(30) }, NOW).label, "wk");
  assert.deepEqual(limitReadout({ session: w(95, NOW - 1), week: null }, NOW), { label: "5h", left: 100, used: 0 });
});
test("nothing to show without a reading", () => {
  assert.equal(limitReadout(null, NOW), null);
  assert.equal(limitReadout({ session: null, week: null }, NOW), null);
});
test("over the limit reads 0 left", () => {
  assert.equal(limitReadout({ session: null, week: w(104) }, NOW).left, 0);
});
