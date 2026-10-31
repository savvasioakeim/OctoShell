import test from "node:test";
import assert from "node:assert/strict";
import {
  closeGroup, addClosed, takeClosed, findClosedByPath, dropFromClosed, closedRows, allTabIds, loadClosed, saveClosed,
} from "../../src/projects/closedProjects.ts";

class FakeStorage {
  constructor() { this.m = new Map(); }
  getItem(k) { return this.m.has(k) ? this.m.get(k) : null; }
  setItem(k, v) { this.m.set(k, String(v)); }
  removeItem(k) { this.m.delete(k); }
}
const p = (id, cwd, parentId) => ({ id, name: id, cwd, ...(parentId ? { worktree: { repoRoot: "/r", parentId } } : {}) });
const fe = p("fe", "/r/fe"), w1 = p("w1", "/r/fe/.octoshell/worktrees/x", "fe"), be = p("be", "/r/be"), w2 = p("w2", "/r/fe--wt/y", "fe");

test("closing a repo takes its open worktrees with it", () => {
  const r = closeGroup([fe, w1, be, w2], "fe", 5);
  assert.deepEqual(r.closedIds, ["fe", "w1", "w2"]);
  assert.deepEqual(r.entry.worktrees.map((w) => w.id), ["w1", "w2"]);
  assert.equal(r.entry.closedAt, 5);
});
test("closing a worktree alone keeps its parent link", () => {
  const r = closeGroup([fe, w1], "w1", 5);
  assert.equal(r.entry.root.worktree.parentId, "fe");
  assert.deepEqual(r.closedIds, ["w1"]);
});
test("closing an unknown tab gives null", () => assert.equal(closeGroup([fe], "nope", 1), null));
test("closing the same folder again replaces the older entry, newest first", () => {
  const a = addClosed([], { root: fe, worktrees: [], closedAt: 1 });
  assert.deepEqual(a.dropped, []);
  const l = addClosed(a.list, { root: { ...fe, id: "fe2" }, worktrees: [], closedAt: 2 });
  assert.deepEqual(l.list.map((e) => e.root.id), ["fe2"]);
});
test("replacing an entry hands back the dropped tab ids so their state can be forgotten", () => {
  const a = addClosed([], { root: fe, worktrees: [w1, w2], closedAt: 1 });
  const b = addClosed(a.list, { root: be, worktrees: [], closedAt: 2 });
  const c = addClosed(b.list, { root: { ...fe, id: "fe2", cwd: "/R/FE/" }, worktrees: [], closedAt: 3 });
  assert.deepEqual(c.dropped, ["fe", "w1", "w2"]);
  assert.deepEqual(c.list.map((e) => e.root.id), ["fe2", "be"]);
});
test("a closed folder is found by path whatever its case, slashes or trailing slash (Review Focus 3)", () => {
  const l = [{ root: fe, worktrees: [w1], closedAt: 1 }];
  assert.equal(findClosedByPath(l, "/R/FE/").tab.id, "fe");
  assert.equal(findClosedByPath(l, "\\r\\fe\\.octoshell\\worktrees\\x").tab.id, "w1");
  assert.equal(findClosedByPath(l, "/r/f"), null);
});
test("takeClosed pulls an entry out by its root id", () => {
  const l = [{ root: fe, worktrees: [], closedAt: 1 }, { root: be, worktrees: [], closedAt: 2 }];
  const r = takeClosed(l, "be");
  assert.equal(r.entry.root.id, "be"); assert.deepEqual(r.rest.map((e) => e.root.id), ["fe"]);
  assert.equal(takeClosed(l, "zz").entry, null);
});
test("reopening one worktree leaves the rest closed; reopening the root drops the entry", () => {
  const l = [{ root: fe, worktrees: [w1, w2], closedAt: 1 }];
  const r = dropFromClosed(l, "w1");
  assert.deepEqual(r.list[0].worktrees.map((w) => w.id), ["w2"]); assert.deepEqual(r.dropped, []);
  assert.deepEqual(dropFromClosed(l, "fe").list, []);
});
test("reopening a root hands back its still-closed worktrees so their state can be forgotten", () => {
  const l = [{ root: fe, worktrees: [w1, w2], closedAt: 1 }, { root: be, worktrees: [], closedAt: 2 }];
  const r = dropFromClosed(l, "fe");
  assert.deepEqual(r.dropped, ["w1", "w2"]); assert.deepEqual(r.list.map((e) => e.root.id), ["be"]);
});
test("closing a tab again with the same id does not list it as dropped", () => {
  const a = addClosed([], { root: fe, worktrees: [w1], closedAt: 1 });
  const b = addClosed(a.list, { root: fe, worktrees: [w2], closedAt: 2 });
  assert.deepEqual(b.dropped, ["w1"]);
});
test("allTabIds lists the root then its worktrees", () => assert.deepEqual(allTabIds({ root: fe, worktrees: [w1, w2], closedAt: 1 }), ["fe", "w1", "w2"]));
test("the list survives a reload through its key", () => {
  globalThis.localStorage = new FakeStorage();
  saveClosed([{ root: fe, worktrees: [], closedAt: 1 }]);
  assert.deepEqual(loadClosed()[0].root.id, "fe");
  assert.equal(closedRows(loadClosed())[0].worktrees, 0);
  assert.ok(globalThis.localStorage.getItem("octoshell.projects.closed"));
});
test("junk entries in storage are skipped, partial ones repaired", () => {
  globalThis.localStorage = new FakeStorage();
  globalThis.localStorage.setItem("octoshell.projects.closed", JSON.stringify([null, 1, {}, { root: { id: "x" } }, { root: fe, worktrees: [null, w1, "z"] }]));
  const l = loadClosed();
  assert.equal(l.length, 1); assert.deepEqual(l[0].worktrees.map((w) => w.id), ["w1"]); assert.equal(l[0].closedAt, 0);
  assert.doesNotThrow(() => findClosedByPath(l, "/x"));
});
test("loading junk gives an empty list", () => {
  globalThis.localStorage = new FakeStorage();
  globalThis.localStorage.setItem("octoshell.projects.closed", JSON.stringify({ a: 1 }));
  assert.deepEqual(loadClosed(), []);
});
