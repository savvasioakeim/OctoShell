import { test } from "node:test";
import assert from "node:assert/strict";
import { isWorktreeCwd, findWorktreeTab, findAllTabs, resolveProject, resolveByBranch, resolveBackend } from "../../src/orchestrator/resolve.ts";

const t = (id, name, cwd, busy = false) => ({ id, name, cwd, busy });
const tabs = [t("1", "app-fe", "/r/app-fe"), t("2", "feat-x", "/r/app-fe/.octoshell/worktrees/feat-x", true), t("3", "feat-x", "/r/app-be/.octoshell/worktrees/feat-x"), t("4", "app-fe-old", "/r/old")];

test("exact name beats a substring", () => assert.equal(resolveProject(tabs, "App-FE", "idle").id, "1"));
test("among ties the wanted state wins", () => assert.equal(resolveProject([t("a", "x", "/a", true), t("b", "x", "/b")], "x", "idle").id, "b"));
test("a branch dispatch matches only a worktree of that repo", () => {
  assert.equal(findWorktreeTab(tabs, "app-fe", "feat/x").id, "2");
  assert.equal(findWorktreeTab(tabs, "app-fe", "main"), undefined);
});
test("cancel by branch reaches every tab on it in that repo", () => assert.deepEqual(findAllTabs([...tabs, t("5", "feat-x", "/r/app-fe/.octoshell/worktrees/feat-x")], "app-fe", "feat/x").map((x) => x.id), ["2", "5"]));
test("today isWorktreeCwd knows only the default root", () => {
  assert.equal(isWorktreeCwd("/r/fe/.octoshell/worktrees/x"), true); assert.equal(isWorktreeCwd("/r/fe--wt/x"), false);
});
test("QA goes to the item's own repo worktree, then the repo's base, then any tab on the branch", () => {
  assert.equal(resolveByBranch(tabs, { project: "app-be", branch: "feat/x" }).id, "3");
  assert.equal(resolveByBranch(tabs, { project: "app-fe", branch: "nope" }).id, "1");
  assert.equal(resolveByBranch(tabs, { branch: "feat/x" }).id, "2");
});
test("a backend with its own branch runs from that worktree", () => assert.equal(resolveBackend(tabs, { branch: "zzz", backend: { project: "app-be", branch: "feat/x" } }).id, "3"));
