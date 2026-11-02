import { test } from "node:test";
import assert from "node:assert/strict";
import { expandWorktreeRoot, isWorktreeCwd, isWorktreeOf, findWorktreeTab, findAllTabs, resolveProject, resolveByBranch, resolveBackend, worktreeCtxOf } from "../../src/orchestrator/resolve.ts";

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

// Task 4.4 (H19, S10): the worktree root is the one set in Settings.

test("the worktree root follows Settings", () => {
  assert.equal(expandWorktreeRoot("", "/x/fe"), "/x/fe/.octoshell/worktrees");
  assert.equal(expandWorktreeRoot("../{repo}--wt", "/x/fe"), "/x/fe--wt");
  assert.equal(expandWorktreeRoot("/wt/{repo}", "C:\\x\\fe"), "/wt/fe");
  const ctx = { template: "../{repo}--wt", repoRoots: ["/x/fe"], known: [] };
  assert.equal(isWorktreeCwd("/x/fe--wt/feat-a", ctx), true); assert.equal(isWorktreeCwd("/x/fe", ctx), false);
  assert.equal(isWorktreeCwd("/x/fe/.octoshell/worktrees/old", ctx), true);
});

test("a known worktree counts wherever it is, and a repo's own checkout never does", () => {
  const ctx = { template: "..", repoRoots: ["/x/fe", "/x/be"], known: ["/elsewhere/feat-b"] };
  assert.equal(isWorktreeCwd("/elsewhere/feat-b", ctx), true);
  // A root this wide holds the other repos too: their checkouts stay base tabs.
  assert.equal(isWorktreeCwd("/x/be", ctx), false);
  assert.equal(isWorktreeCwd("/x/feat-a", ctx), true);
  assert.equal(isWorktreeCwd("C:\\x\\fe--wt\\feat-a", { template: "../{repo}--wt", repoRoots: ["C:\\x\\fe"], known: [] }), true);
});

test("the ctx is built from the tabs: repo checkouts give roots, worktree tabs are known", () => {
  const ctx = worktreeCtxOf("../{repo}--wt", [{ cwd: "/x/fe" }, { cwd: "/y/wt/a", worktree: { repoRoot: "/x/be" } }]);
  assert.deepEqual(ctx, { template: "../{repo}--wt", repoRoots: ["/x/fe", "/x/be"], known: ["/y/wt/a"] });
  // A worktree opened as a plain folder is no repo root: it is under fe's root.
  const opened = worktreeCtxOf("../{repo}--wt", [{ cwd: "/x/fe" }, { cwd: "/x/fe--wt/feat-a" }]);
  assert.deepEqual(opened.repoRoots, ["/x/fe"]);
  assert.equal(isWorktreeCwd("/x/fe--wt/feat-a", opened), true);
  // A root of ".." holds the repo's neighbours: another open repo stays a repo.
  const wide = worktreeCtxOf("..", [{ cwd: "/x/fe" }, { cwd: "/x/be" }]);
  assert.deepEqual(wide.repoRoots, ["/x/fe", "/x/be"]);
  assert.equal(isWorktreeCwd("/x/be", wide), false);
});

test("branch matching, cancel and QA use the configured root (S10)", () => {
  const ctx = { template: "../{repo}--wt", repoRoots: ["/r/app-fe", "/r/app-be"], known: [] };
  const sib = [t("1", "app-fe", "/r/app-fe"), t("2", "feat-x", "/r/app-fe--wt/feat-x"), t("3", "feat-x", "/r/app-be--wt/feat-x")];
  assert.equal(isWorktreeOf(sib[1], "app-fe", "feat/x"), false);
  assert.equal(isWorktreeOf(sib[1], "app-fe", "feat/x", ctx), true);
  assert.equal(findWorktreeTab(sib, "app-fe", "feat/x"), undefined);
  assert.equal(findWorktreeTab(sib, "app-fe", "feat/x", ctx).id, "2");
  assert.deepEqual(findAllTabs(sib, "app-be", "feat/x", ctx).map((x) => x.id), ["3"]);
  assert.equal(resolveByBranch(sib, { project: "app-be", branch: "feat/x" }, ctx).id, "3");
});

test("a backend worktree under a root with no {repo} in it is found by its repo (fix 3)", () => {
  const ctx = { template: "/wt", repoRoots: ["/r/app-fe", "/r/app-be"], known: ["/wt/feat-x"] };
  const tabs = [
    { id: "1", name: "app-be", cwd: "/r/app-be", busy: false },
    { id: "2", name: "feat-x", cwd: "/wt/feat-x", busy: false, repoRoot: "/r/app-be" },
  ];
  assert.equal(resolveBackend(tabs, { branch: "feat/x", backend: { project: "app-be" } }, ctx).id, "2");
  // Its repo alone finds it, with no ctx at all.
  assert.equal(resolveBackend(tabs, { branch: "feat/x", backend: { project: "app-be" } }).id, "2");
  // Without its repo the folder alone can't say, and the base is the fallback.
  const bare = tabs.map(({ repoRoot: _r, ...t }) => t);
  assert.equal(resolveBackend(bare, { branch: "feat/x", backend: { project: "app-be" } }, ctx).id, "1");
});

test("a UNC repo keeps its leading slashes (fix 4)", () => {
  assert.equal(expandWorktreeRoot("../{repo}--wt", "\\\\srv\\share\\fe"), "//srv/share/fe--wt");
  assert.equal(expandWorktreeRoot("", "\\\\srv\\share\\fe"), "//srv/share/fe/.octoshell/worktrees");
  const ctx = { template: "../{repo}--wt", repoRoots: ["\\\\srv\\share\\fe"], known: [] };
  assert.equal(isWorktreeCwd("\\\\srv\\share\\fe--wt\\feat-a", ctx), true);
  assert.equal(isWorktreeCwd("\\\\srv\\share\\fe", ctx), false);
});
