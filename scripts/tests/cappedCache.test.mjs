// Run with `node --test "scripts/tests/*.test.mjs"` (Node 22.18+ loads the .ts module as is).
import { test } from "node:test";
import assert from "node:assert/strict";
import { CappedCache } from "../../src/util/cappedCache.ts";

test("keeps at most cap entries, dropping the oldest", () => {
  const c = new CappedCache(2);
  c.set("a", 1);
  c.set("b", 2);
  c.set("c", 3);
  assert.equal(c.size, 2);
  assert.equal(c.get("a"), undefined);
  assert.equal(c.get("b"), 2);
  assert.equal(c.get("c"), 3);
});

test("a hit counts as recent use", () => {
  const c = new CappedCache(2);
  c.set("a", 1);
  c.set("b", 2);
  c.get("a");
  c.set("c", 3);
  assert.equal(c.get("a"), 1);
  assert.equal(c.get("b"), undefined);
});

test("setting an existing key replaces it without growing", () => {
  const c = new CappedCache(2);
  c.set("a", 1);
  c.set("a", 9);
  assert.equal(c.size, 1);
  assert.equal(c.get("a"), 9);
});

test("delete and clear", () => {
  const c = new CappedCache(3);
  c.set("a", 1);
  c.set("b", 2);
  c.delete("a");
  assert.equal(c.get("a"), undefined);
  c.clear();
  assert.equal(c.size, 0);
});
