import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { initDrafts, flushAll, readStored, DRAFT } from "../../src/util/drafts.ts";
import { addPlacePart, launchPlace, mergeParts, pickActive, resetPlace, setLaunchMode, startPlace } from "../../src/util/place.ts";

function mem(init = {}) {
  const m = new Map(Object.entries(init));
  return { m, load: () => new Map(m), write: (k, v) => (v === null ? m.delete(k) : m.set(k, v), true) };
}
beforeEach(() => resetPlace());

test("fresh start ignores what was stored", () => assert.deepEqual(startPlace("fresh", { activeId: "a", overlay: "settings" }), {}));
test("resume keeps it", () => assert.equal(startPlace("resume", { activeId: "a" }).activeId, "a"));
test("a stored value that isn't an object gives nothing", () => assert.deepEqual(startPlace("resume", "junk"), {}));

test("a remembered tab that is gone falls back (Review Focus 3)", () => {
  assert.equal(pickActive({ activeId: "gone" }, ["a", "b"], "a"), "a");
  assert.equal(pickActive({ activeId: "b" }, ["a", "b"], "a"), "b");
  assert.equal(pickActive({}, ["a"], "a"), "a");
});

test("parts merge, feeds by tab", () =>
  assert.deepEqual(
    mergeParts([{ activeId: "a", feeds: { a: { id: "x", offset: 4 } } }, { pane: "usage", feeds: { b: { id: "y", offset: 0 } } }]),
    { activeId: "a", pane: "usage", feeds: { a: { id: "x", offset: 4 }, b: { id: "y", offset: 0 } } },
  ));

test("a feed at the bottom drops its spot", () =>
  assert.deepEqual(mergeParts([{ feeds: { a: { id: "x", offset: 4 } } }, { feeds: { a: undefined } }]), {}));

test("the place is written at flush only, and read back next launch", async () => {
  const b = mem();
  initDrafts(b, () => false);
  let tab = "t1";
  addPlacePart(() => ({ activeId: tab }));
  assert.equal(b.m.size, 0, "registering writes nothing");
  tab = "t2";
  await flushAll();
  assert.deepEqual(JSON.parse(b.m.get(DRAFT.place)), { activeId: "t2" });
  // Next launch.
  resetPlace();
  initDrafts(b, () => false);
  assert.equal(launchPlace().activeId, "t2");
});

test("fresh start launches with nothing even when a place is stored", () => {
  initDrafts(mem({ [DRAFT.place]: JSON.stringify({ activeId: "t2" }) }), () => false);
  setLaunchMode(() => "fresh");
  assert.deepEqual(launchPlace(), {});
});

test("an unchanged place is not written twice", async () => {
  let writes = 0;
  const b = mem();
  const counting = { load: b.load, write: (k, v) => (writes++, b.write(k, v)) };
  initDrafts(counting, () => false);
  addPlacePart(() => ({ pane: "usage" }));
  await flushAll();
  await flushAll();
  assert.equal(writes, 1);
  assert.deepEqual(readStored(DRAFT.place, null), { pane: "usage" });
});
