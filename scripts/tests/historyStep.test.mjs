// npm run test:unit (Node 22.18+ loads the .ts module as it is).
import { test } from "node:test";
import assert from "node:assert/strict";
import { append, step } from "../../src/util/historyStep.ts";

const fresh = { at: -1, draft: "" };

test("Up walks back and stops at the oldest, Down returns to the draft", () => {
  const items = ["a", "b"];
  let r = step("up", items, fresh, "draft", 5);
  assert.equal(r.value, "b");
  r = step("up", items, r.browse, r.value, 1);
  r = step("up", items, r.browse, r.value, 1);
  assert.equal(r.value, "a");
  r = step("down", items, r.browse, r.value, 1);
  r = step("down", items, r.browse, r.value, 1);
  assert.deepEqual(r, { browse: fresh, value: "draft" });
});

test("inside a message of several lines the arrows are left alone", () => {
  assert.equal(step("up", ["a"], fresh, "one\ntwo", 7), null);
  assert.equal(step("up", ["a"], fresh, "one\ntwo", 2).value, "a");
  assert.equal(step("down", ["a", "b\nc"], { at: 1, draft: "" }, "b\nc", 0), null);
});

test("nothing to go to", () => {
  assert.equal(step("up", [], fresh, "", 0), null);
  assert.equal(step("down", ["a"], fresh, "", 0), null);
});

test("a repeated message moves to the end, and the list has a limit", () => {
  assert.deepEqual(append(["a", "b"], "a"), ["b", "a"]);
  const many = Array.from({ length: 150 }, (_, i) => String(i)).reduce(append, []);
  assert.equal(many.length, 100);
  assert.equal(many.at(-1), "149");
});
