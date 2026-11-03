import { test } from "node:test";
import assert from "node:assert/strict";
import { LIGHTEST, readMcpPolicy, runs, tabServers, toggled } from "../../src/agents/mcpPick.ts";

test("a new install starts with the lightest; an existing one keeps everything", () => {
  assert.deepEqual(readMcpPolicy(undefined, false), LIGHTEST);
  assert.equal(readMcpPolicy(undefined, true).startWith, "all");
  assert.equal(readMcpPolicy({ startWith: "octo" }, true).startWith, "octo", "a stored choice wins");
  assert.equal(readMcpPolicy({ startWith: "bogus", onRequest: "allow" }, false).onRequest, "allow");
});

test("a tab runs its own pick, else what the policy starts with", () => {
  assert.deepEqual(tabServers(LIGHTEST, null), []);
  assert.equal(tabServers({ ...LIGHTEST, startWith: "all" }, null), null);
  assert.deepEqual(tabServers({ ...LIGHTEST, startWith: "list", list: ["slack"] }, null), ["slack"]);
  assert.deepEqual(tabServers({ ...LIGHTEST, startWith: "all" }, ["blender"]), ["blender"]);
});

test("switching a server on and off", () => {
  const catalog = ["github", "blender", "slack"];
  assert.deepEqual(toggled([], catalog, "blender", true), ["blender"]);
  assert.deepEqual(toggled(["blender"], catalog, "blender", true), ["blender"], "no duplicate");
  assert.deepEqual(toggled(null, catalog, "slack", false), ["github", "blender"], "from everything, the rest stay on");
  assert.equal(runs(null, "anything"), true);
  assert.equal(runs(["slack"], "blender"), false);
});
