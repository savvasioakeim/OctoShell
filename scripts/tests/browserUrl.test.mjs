// Run with `node --test "scripts/tests/*.test.mjs"` (Node 22.18+ loads the .ts module as is).
import { test } from "node:test";
import assert from "node:assert/strict";
import { portUrl, httpOnly } from "../../src/ports/browserUrl.ts";

test("ports map to localhost http", () => {
  assert.equal(portUrl(3022), "http://localhost:3022");
  assert.equal(portUrl(1), "http://localhost:1");
  assert.equal(portUrl(65535), "http://localhost:65535");
  for (const bad of [0, 65536, 1.5, NaN, -80, Infinity]) assert.equal(portUrl(bad), null, String(bad));
});

test("only http passes", () => {
  assert.equal(httpOnly("http://localhost:5173"), "http://localhost:5173");
  assert.equal(httpOnly("  http://localhost:5173 "), "http://localhost:5173", "trimmed");
  for (const bad of ["https://x", "file:///etc", "javascript:alert(1)", "", "http://", undefined]) {
    assert.equal(httpOnly(bad), null, String(bad));
  }
});
