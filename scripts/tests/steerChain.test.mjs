// Run with `node --test "scripts/tests/*.test.mjs"` (Node 22.18+ loads the .ts module as is).
import { test } from "node:test";
import assert from "node:assert/strict";
import { SteerChain } from "../../src/shell/steerChain.ts";

/** A promise the test settles by hand. */
function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test("sends one at a time, in the order typed", async () => {
  const chain = new SteerChain();
  const sent = [];
  const first = deferred();
  const a = chain.enqueue(() => true, () => { sent.push("a"); return first.promise; });
  const b = chain.enqueue(() => true, () => { sent.push("b"); return Promise.resolve(true); });
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(sent, ["a"], "b waits for a's answer");
  first.resolve(true);
  assert.equal(await a, true);
  assert.equal(await b, true);
  assert.deepEqual(sent, ["a", "b"]);
});

test("Stop while two steers are pending: the waiting one is never sent", async () => {
  const chain = new SteerChain();
  let stops = 0;
  const captured = stops;
  const valid = () => captured === stops;
  const sent = [];
  const first = deferred();
  const a = chain.enqueue(valid, () => { sent.push("a"); return first.promise; });
  const b = chain.enqueue(valid, () => { sent.push("b"); return Promise.resolve(true); });
  await Promise.resolve();
  stops++; // Stop, while a is in flight and b waits behind it
  first.resolve(false);
  assert.equal(await a, false, "a was already sent, so its answer still comes back");
  assert.equal(await b, null, "b is dropped");
  assert.deepEqual(sent, ["a"]);
});

test("a message typed after Stop is sent", async () => {
  const chain = new SteerChain();
  let stops = 0;
  const before = stops;
  const first = deferred();
  const a = chain.enqueue(() => before === stops, () => first.promise);
  stops++;
  const after = stops;
  const b = chain.enqueue(() => after === stops, () => Promise.resolve(true));
  first.resolve(true);
  assert.equal(await a, true);
  assert.equal(await b, true);
});

test("a failed steer doesn't hold up the next one", async () => {
  const chain = new SteerChain();
  const a = chain.enqueue(() => true, () => Promise.reject(new Error("not-live")));
  const b = chain.enqueue(() => true, () => Promise.resolve(true));
  await assert.rejects(a, /not-live/);
  assert.equal(await b, true);
});
