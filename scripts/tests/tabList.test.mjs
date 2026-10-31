import test from "node:test";
import assert from "node:assert/strict";
import {
  dedupeSaved,
  toSaved,
  insertWorktreeTab,
  removeTab,
  findByCwd,
  findByPath,
  parseUnopened,
} from "../../src/projects/tabList.ts";

const p = (id, cwd, parentId) => ({ id, name: id, cwd, ...(parentId ? { worktree: { repoRoot: "/r", parentId } } : {}) });
test("restore drops repeated folders and empty cwds, first wins", () => assert.deepEqual(dedupeSaved([p("a", "/x"), p("b", "/x"), p("c", "")]).map((x) => x.id), ["a"]));
test("the saved list leaves out the home tab", () => assert.deepEqual(toSaved([p("home", "/h"), p("a", "/x")], "home").map((x) => x.id), ["a"]));
test("a worktree tab goes after its parent's other worktrees; an orphan goes last", () => {
  assert.deepEqual(insertWorktreeTab([p("a", "/a"), p("w1", "/w1", "a"), p("b", "/b")], p("w2", "/w2", "a")).map((x) => x.id), ["a", "w1", "w2", "b"]);
  assert.deepEqual(insertWorktreeTab([p("b", "/b")], p("w", "/w", "zz")).map((x) => x.id), ["b", "w"]);
});
test("closing the active tab picks the last remaining; the last tab stays", () => {
  assert.deepEqual(removeTab([p("a", "/a"), p("b", "/b"), p("c", "/c")], "b", "b").activeId, "c");
  assert.deepEqual(removeTab([p("a", "/a")], "a", "a").tabs.length, 1);
});
test("opening matches a folder exactly; adopting matches it loosely", () => {
  assert.equal(findByCwd([p("a", "/R/x")], "/r/x"), undefined); assert.equal(findByPath([p("a", "C:\\R\\x\\")], "c:/r/x").id, "a");
});
test("unopened worktrees: every record after the main checkout without a tab", () => {
  const out = "worktree /r/fe\nbranch refs/heads/main\n\nworktree /r/fe/.octoshell/worktrees/x\nbranch refs/heads/feat/x\n\nworktree /r/fe--wt/y\nbranch refs/heads/y";
  assert.deepEqual(parseUnopened(out, { id: "1", cwd: "/r/fe" }, [{ cwd: "/R/FE/.octoshell/worktrees/x" }]).map((w) => [w.name, w.branch, w.parentId]), [["y", "y", "1"]]);
});
