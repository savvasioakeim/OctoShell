import { test } from "node:test";
import assert from "node:assert/strict";
import { chainWrite } from "../../src/util/writeChain.ts";

const tick = (ms) => new Promise((r) => setTimeout(r, ms));

test("a slow write finishes before a later delete starts", async () => {
  const chains = new Map(), log = [];
  chainWrite(chains, "a", async () => { await tick(20); log.push("save"); });
  const del = chainWrite(chains, "a", async () => { log.push("delete"); });
  await del;
  assert.deepEqual(log, ["save", "delete"]);
  await tick(0);
  assert.equal(chains.size, 0);
});

test("a rejected write does not skip later jobs or leak a rejection", async () => {
  const chains = new Map(), log = [];
  const bad = chainWrite(chains, "a", async () => { throw new Error("x"); });
  const ok = chainWrite(chains, "a", async () => { log.push("after"); });
  await ok;
  await assert.rejects(bad);
  assert.deepEqual(log, ["after"]);
});

test("different keys do not wait on each other", async () => {
  const chains = new Map(), log = [];
  chainWrite(chains, "a", async () => { await tick(20); log.push("a"); });
  await chainWrite(chains, "b", async () => { log.push("b"); });
  assert.deepEqual(log, ["b"]);
});
