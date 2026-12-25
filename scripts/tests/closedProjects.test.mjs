import assert from "node:assert/strict";
import { test } from "node:test";
import { addClosed, closedAt, dropClosed, listedClosed } from "../../src/projects/closedProjects.ts";

const p = (id, cwd, parentId) => ({ id, name: id, cwd, ...(parentId && { worktree: { repoRoot: "C:/r", parentId } }) });

test("the last one closed comes first, once per folder", () => {
  let list = addClosed([], p("a", "C:\\code\\one"), 1);
  list = addClosed(list, p("b", "C:\\code\\two"), 2);
  list = addClosed(list, p("c", "c:/code/one/"), 3);
  assert.deepEqual(list.map((x) => [x.id, x.closedAt]), [["c", 3], ["b", 2]]);
});

test("a folder finds its closed project however it is written", () => {
  const list = addClosed([], p("a", "C:\\code\\one"), 1);
  assert.equal(closedAt(list, "c:/Code/One/").id, "a");
  assert.equal(closedAt(list, "C:/code/one-more"), undefined);
  assert.deepEqual(dropClosed(list, p("a", "C:\\code\\one")), []);
});

test("only what belongs to a project is kept", () => {
  assert.deepEqual(Object.keys(addClosed([], { ...p("a", "/x"), controller: {} }, 1)[0]).sort(), ["closedAt", "cwd", "id", "name", "worktree"]);
});

test("a worktree is listed only while its project is not open", () => {
  const list = [{ ...p("w", "/r/w", "r"), closedAt: 1 }, { ...p("x", "/x"), closedAt: 1 }];
  assert.deepEqual(listedClosed(list, ["r"]).map((x) => x.id), ["x"]);
  assert.deepEqual(listedClosed(list, []).map((x) => x.id), ["w", "x"]);
});
