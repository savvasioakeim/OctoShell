// Run with `node --test "scripts/tests/*.test.mjs"` (Node 22.18+ loads the .ts module as is).
import { test } from "node:test";
import assert from "node:assert/strict";
import { startedByOctoShell } from "../../src/ports/portOwner.ts";

const svc = (port, status = "running") => ({ port, status });

test("a port no OctoShell server holds is not ours", () => {
  assert.equal(startedByOctoShell(5000, []), false, "Control Center on :5000");
  assert.equal(startedByOctoShell(5000, [svc(3000)]), false);
});

test("a port a running or starting OctoShell server holds is ours", () => {
  assert.equal(startedByOctoShell(3000, [svc(3000)]), true);
  assert.equal(startedByOctoShell(3001, [svc(3001, "starting")]), true);
});

test("a server that exited no longer owns its old port", () => {
  assert.equal(startedByOctoShell(3000, [svc(3000, "exited")]), false);
});

test("a server with no port yet owns nothing", () => {
  assert.equal(startedByOctoShell(3000, [{ status: "starting" }]), false);
});
