import { test } from "node:test";
import assert from "node:assert/strict";
import { createHistoryGuard } from "../../src/util/historyGuard.ts";

function fake(readResult) {
  const saves = [], warns = [];
  const guard = createHistoryGuard({
    load: async () => readResult,
    save: async (id, data, at) => { saves.push([id, data, at]); return true; },
    warn: (m) => warns.push(m),
  });
  return { guard, saves, warns };
}

test("a failed read never upserts blocks, and warns once", async () => {
  const { guard, saves, warns } = fake({ ok: false });
  assert.equal(await guard.load("a"), null);
  assert.equal(guard.readFailed, true);
  assert.equal(await guard.save("a", "[1]", 1), false);
  assert.equal(await guard.save("a", "[1,2]", 2), false);
  assert.deepEqual(saves, []);
  assert.equal(warns.length, 1);
});

test("no row still saves normally", async () => {
  const { guard, saves, warns } = fake({ ok: true, data: null });
  assert.equal(await guard.load("a"), null);
  assert.equal(guard.readFailed, false);
  assert.equal(await guard.save("a", "[1]", 1), true);
  assert.deepEqual(saves, [["a", "[1]", 1]]);
  assert.equal(warns.length, 0);
});

test("a stored row is returned", async () => {
  const { guard } = fake({ ok: true, data: "[9]" });
  assert.equal(await guard.load("a"), "[9]");
});
