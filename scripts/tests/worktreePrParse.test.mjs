// Run with `node --test "scripts/tests/*.test.mjs"` (Node 22.18+ loads the .ts module as is).
import { test } from "node:test";
import assert from "node:assert/strict";
import { SPLIT, parseFinishedWorktrees } from "../../src/projects/worktreePrParse.ts";

const trees = [
  "worktree /r/main", "branch refs/heads/main", "",
  "worktree /r/wt/a", "branch refs/heads/feat/a", "",
  "worktree /r/wt/b", "detached", "",
].join("\n");
const out = (...prs) => `${trees}\n${SPLIT}\n${prs.join("\n")}\n`;
const only = (o) => parseFinishedWorktrees(o).filter((w) => w.path === "/r/wt/a");

test("MERGED skips the origin check", () => {
  assert.deepEqual(only(out("feat/a MERGED 7")), [{ path: "/r/wt/a", merged: true }]);
});

test("CLOSED without a merge gets the full check", () => {
  assert.deepEqual(only(out("feat/a CLOSED 7")), [{ path: "/r/wt/a", merged: false }]);
});

test("MERGED plus an OPEN PR on the same branch gets the full check", () => {
  assert.deepEqual(only(out("feat/a OPEN 9", "feat/a MERGED 7")), [{ path: "/r/wt/a", merged: false }]);
});

test("an old MERGED plus a newer CLOSED gets the full check, whatever the order", () => {
  assert.deepEqual(only(out("feat/a MERGED 3", "feat/a CLOSED 12")), [{ path: "/r/wt/a", merged: false }]);
  assert.deepEqual(only(out("feat/a CLOSED 12", "feat/a MERGED 3")), [{ path: "/r/wt/a", merged: false }]);
  // A newer MERGED over an old CLOSED is merged.
  assert.deepEqual(only(out("feat/a CLOSED 3", "feat/a MERGED 12")), [{ path: "/r/wt/a", merged: true }]);
});

test("without numbers the first listed (gh's newest) wins", () => {
  assert.deepEqual(only(out("feat/a CLOSED", "feat/a MERGED")), [{ path: "/r/wt/a", merged: false }]);
  assert.deepEqual(only(out("feat/a MERGED", "feat/a CLOSED")), [{ path: "/r/wt/a", merged: true }]);
});

test("which worktrees count is as before: OPEN only, unknown branches, detached and no gh half give nothing", () => {
  assert.deepEqual(parseFinishedWorktrees(out("feat/a OPEN 1", "other MERGED 2", "main OPEN 3")), []);
  assert.deepEqual(parseFinishedWorktrees(trees), []);
  assert.deepEqual(parseFinishedWorktrees(out("main MERGED 4")), [{ path: "/r/main", merged: true }]);
});
