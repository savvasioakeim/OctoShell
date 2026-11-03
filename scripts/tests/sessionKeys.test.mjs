// Run with `node --test "scripts/tests/*.test.mjs"`.
// ShellController imports Tauri and xterm, so node cannot load it: dispose({ save })
// and forgetSession are covered by CK3/CK4/CK6 in the app. The key list is pure.
import { test } from "node:test";
import assert from "node:assert/strict";
import { sessionKeys } from "../../src/util/persist.ts";

test("sessionKeys is exactly what forget removes today", () => {
  assert.deepEqual(sessionKeys("X"), [
    "octoshell.blocks.X", "octoshell.agent.X", "octoshell.mode.X", "octoshell.turnFailed.X",
    "octoshell.rulesowed.X", "octoshell.model.X", "octoshell.provider.X", "octoshell.cfgdir.X",
    "octoshell.approval.X", "octoshell.edits.X", "octoshell.mcp.X",
  ]);
});

test("sessionKeys leaves peers, declseen, effort and pr alone", () => {
  const keys = sessionKeys("X").join(" ");
  for (const k of ["peers", "declseen", "effort", "pr"]) assert.ok(!keys.includes(`octoshell.${k}.`));
});

test("sessionKeys leaves drafts to the drafts module", () =>
  assert.equal(sessionKeys("t9").some((k) => k.startsWith("octoshell.draft.")), false));
