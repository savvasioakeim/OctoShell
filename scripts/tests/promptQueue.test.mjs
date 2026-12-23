// npm run test:unit (Node 22.18+ loads the .ts module as it is).
import { test } from "node:test";
import assert from "node:assert/strict";
import { enqueue, hold, promote, takeNext } from "../../src/agents/promptQueue.ts";

const ids = (q) => q.map((x) => x.id).join("");
const queue = (...ids) => ids.reduce((q, id) => enqueue(q, { id, text: id }), []);

test("messages run in the order they were sent", () => {
  const { next, rest } = takeNext(queue("a", "b", "c"));
  assert.equal(next.id, "a");
  assert.equal(ids(rest), "bc");
});

test("the ones sent now go first, in their own order", () => {
  let q = enqueue(queue("a", "b"), { id: "x", text: "x", now: true });
  q = enqueue(q, { id: "y", text: "y", now: true });
  assert.equal(ids(q), "xyab");
  assert.equal(ids(promote(q, "b")), "xyba");
});

test("a held message never goes by itself, and does not block a new one", () => {
  const held = hold(queue("a", "b"));
  assert.deepEqual(takeNext(held), { next: null, rest: held });
  assert.equal(takeNext(enqueue(held, { id: "c", text: "c" })).next.id, "c");
  assert.equal(takeNext(promote(held, "b")).next.id, "b");
});

test("promoting something that already ran changes nothing", () => {
  assert.equal(ids(promote(queue("a"), "gone")), "a");
});
