// Run with `node --test "scripts/tests/*.test.mjs"` (Node 22.18+ loads the .ts module as is).
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { KEY, loadMode, saveJSON } from "../../src/util/persist.ts";

/** localStorage as the WebView keeps it: string values, JSON-encoded. */
class FakeStorage {
  constructor(entries = {}) { this.m = new Map(Object.entries(entries)); }
  getItem(k) { return this.m.has(k) ? this.m.get(k) : null; }
  setItem(k, v) { this.m.set(k, String(v)); }
  removeItem(k) { this.m.delete(k); }
}

const ID = "275f7454-175b-4a7e-a186-436d0d67723e";

beforeEach(() => {
  globalThis.localStorage = new FakeStorage();
});

test("an agent tab saved by today's build comes back as an agent", () => {
  // What a real install holds for an agent tab: a conversation id and a turn
  // outcome, and no mode at all (the mode was never stored).
  globalThis.localStorage = new FakeStorage({
    [`octoshell.agent.${ID}`]: JSON.stringify("0b9f6c1e-1111-4222-8333-944455556666"),
    [`octoshell.turnFailed.${ID}`]: "null",
    [`octoshell.provider.${ID}`]: JSON.stringify("claude"),
  });
  assert.equal(loadMode(ID), "agent");
});

test("a shell tab with no agent conversation stays a shell", () => {
  globalThis.localStorage = new FakeStorage({ [`octoshell.agent.${ID}`]: "null" });
  assert.equal(loadMode(ID), "shell");
});

test("the stored mode wins once there is one", () => {
  saveJSON(KEY.agent(ID), "0b9f6c1e-1111-4222-8333-944455556666");
  saveJSON(KEY.mode(ID), "shell");
  assert.equal(loadMode(ID), "shell", "switched to the shell on purpose");
  saveJSON(KEY.agent(ID), null);
  saveJSON(KEY.mode(ID), "agent");
  assert.equal(loadMode(ID), "agent", "agent mode before the first turn");
});

test("a junk stored value falls back instead of breaking the tab", () => {
  globalThis.localStorage = new FakeStorage({ [`octoshell.mode.${ID}`]: JSON.stringify("powershell") });
  assert.equal(loadMode(ID), "shell");
});
