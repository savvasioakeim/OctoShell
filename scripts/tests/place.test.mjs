import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { initDrafts, flushAll, readStored, DRAFT } from "../../src/util/drafts.ts";
import { addPlacePart, launchPlace, mergeParts, resetPlace, setLaunchMode, setPlaceTabs, startPlace } from "../../src/util/place.ts";

function mem(init = {}) {
  const m = new Map(Object.entries(init));
  return { m, load: () => new Map(m), write: (k, v) => (v === null ? m.delete(k) : m.set(k, v), true) };
}
beforeEach(() => resetPlace());

test("fresh start ignores what was stored", () => assert.deepEqual(startPlace("fresh", { pane: "usage", overlay: "settings" }), {}));
test("resume keeps it", () => assert.equal(startPlace("resume", { pane: "usage" }).pane, "usage"));
test("a stored value that isn't an object gives nothing", () => assert.deepEqual(startPlace("resume", "junk"), {}));

test("parts merge, feeds by tab", () =>
  assert.deepEqual(
    mergeParts([{ overlay: "settings", feeds: { a: { id: "x", offset: 4 } } }, { pane: "usage", feeds: { b: { id: "y", offset: 0 } } }]),
    { overlay: "settings", pane: "usage", feeds: { a: { id: "x", offset: 4 }, b: { id: "y", offset: 0 } } },
  ));

test("a feed at the bottom drops its spot", () =>
  assert.deepEqual(mergeParts([{ feeds: { a: { id: "x", offset: 4 } } }, { feeds: { a: undefined } }]), {}));

test("the place is written at flush only, and read back next launch", async () => {
  const b = mem();
  initDrafts(b, () => false);
  let pane = "agents";
  addPlacePart(() => ({ pane }));
  assert.equal(b.m.size, 0, "registering writes nothing");
  pane = "usage";
  await flushAll();
  assert.deepEqual(JSON.parse(b.m.get(DRAFT.place)), { pane: "usage" });
  // Next launch.
  resetPlace();
  initDrafts(b, () => false);
  assert.equal(launchPlace().pane, "usage");
});

test("fresh start launches with nothing even when a place is stored", () => {
  initDrafts(mem({ [DRAFT.place]: JSON.stringify({ pane: "usage" }) }), () => false);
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

test("a feed not shown yet keeps the spot launch restored (lazy tabs)", async () => {
  const b = mem({ [DRAFT.place]: JSON.stringify({ feeds: { a: { id: "x", offset: 4 }, b: { id: "y", offset: 9 } } }) });
  initDrafts(b, () => false);
  setLaunchMode(() => "resume");
  // Only tab b's feed mounts, and it's at the bottom.
  addPlacePart(() => ({ feeds: { b: undefined } }));
  await flushAll();
  assert.deepEqual(readStored(DRAFT.place, null), { feeds: { a: { id: "x", offset: 4 } } });
});

test("a feed that unmounts keeps its last spot", async () => {
  initDrafts(mem(), () => false);
  setLaunchMode(() => "resume");
  const off = addPlacePart(() => ({ feeds: { a: { id: "x", offset: 7 } } }));
  off();
  await flushAll();
  assert.deepEqual(readStored(DRAFT.place, null), { feeds: { a: { id: "x", offset: 7 } } });
});

test("a closed tab's spot is dropped at flush", async () => {
  initDrafts(mem({ [DRAFT.place]: JSON.stringify({ feeds: { gone: { id: "x", offset: 4 }, kept: { id: "y", offset: 1 } } }) }), () => false);
  setLaunchMode(() => "resume");
  setPlaceTabs(() => ["kept"]);
  await flushAll();
  assert.deepEqual(readStored(DRAFT.place, null), { feeds: { kept: { id: "y", offset: 1 } } });
});
