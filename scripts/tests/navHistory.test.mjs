import { test } from "node:test";
import assert from "node:assert/strict";
import { EMPTY_NAV, NAV_MAX, prune, step, target, visit } from "../../src/util/navHistory.ts";

const all = () => true;
const walk = (...ids) => ids.reduce((h, id) => visit(h, id), EMPTY_NAV);

test("visits pile up with the cursor on the last one", () => {
  const h = walk("a", "b", "c");
  assert.deepEqual(h, { ids: ["a", "b", "c"], at: 2 });
  assert.equal(target(h, -1, all), "b");
  assert.equal(target(h, 1, all), null);
  assert.equal(target(EMPTY_NAV, -1, all), null);
});

test("visiting the shown id again records nothing", () => {
  const h = walk("a", "b");
  assert.equal(visit(h, "b"), h);
});

test("back and forward move the cursor without recording", () => {
  const h = walk("a", "b", "c");
  const back = step(h, -1, all);
  assert.deepEqual(back, { ids: ["a", "b", "c"], at: 1 });
  // What the app does next: it shows ids[at], and records that, which is a no-op.
  assert.equal(visit(back, back.ids[back.at]), back);
  const fwd = step(back, 1, all);
  assert.deepEqual(fwd, { ids: ["a", "b", "c"], at: 2 });
  assert.equal(step(fwd, 1, all), null);
  assert.equal(step(walk("a"), -1, all), null);
});

test("a new visit after going back drops what was ahead", () => {
  const back = step(step(walk("a", "b", "c"), -1, all), -1, all);
  assert.equal(back.at, 0);
  assert.deepEqual(visit(back, "d"), { ids: ["a", "d"], at: 1 });
});

test("only the last 50 are kept", () => {
  let h = EMPTY_NAV;
  for (let i = 0; i < NAV_MAX + 10; i++) h = visit(h, `p${i}`);
  assert.equal(h.ids.length, NAV_MAX);
  assert.equal(h.ids[0], "p10");
  assert.equal(h.at, NAV_MAX - 1);
  assert.equal(visit(walk("a", "b", "c"), "d", 3).ids.join(), "b,c,d");
});

test("closed projects are skipped and pruned", () => {
  const h = walk("a", "b", "c");
  const open = (id) => id !== "b";
  assert.equal(target(h, -1, open), "a");
  const back = step(h, -1, open);
  assert.deepEqual(back, { ids: ["a", "c"], at: 0 });
  assert.equal(target(back, 1, open), "c");
});

test("pruning folds the repeats a closed project leaves", () => {
  const h = walk("a", "b", "a", "c");
  assert.deepEqual(prune(h, (id) => id !== "b"), { ids: ["a", "c"], at: 1 });
  // The shown entry closed: the cursor falls back to the one before it.
  assert.deepEqual(prune(h, (id) => id !== "c"), { ids: ["a", "b", "a"], at: 2 });
  assert.deepEqual(prune(walk("a", "b"), (id) => id !== "a"), { ids: ["b"], at: 0 });
  assert.deepEqual(prune(walk("a"), () => false), EMPTY_NAV);
  // Nothing closed: the same object back, so React sees no change.
  assert.equal(prune(h, all), h);
});
