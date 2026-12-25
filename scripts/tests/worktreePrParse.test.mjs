import { test } from "node:test";
import assert from "node:assert/strict";
import { SPLIT, parseFinishedWorktrees } from "../../src/projects/worktreePrParse.ts";

const A = "a".repeat(40);
const B = "b".repeat(40);
const TREES = `worktree C:/r
HEAD ${A}
branch refs/heads/main

worktree C:/r/.octoshell/worktrees/One
HEAD ${A}
branch refs/heads/feat/one

worktree C:/r/.octoshell/worktrees/two
HEAD ${A}
detached
`;
const done = (prs) => Object.fromEntries(parseFinishedWorktrees(`${TREES}${SPLIT}\r\n${prs.join("\r\n")}\r\n`));
const ONE = "c:/r/.octoshell/worktrees/one";

test("a merged or closed pull request finishes its worktree, with its last commit", () => {
  assert.deepEqual(done([`feat/one MERGED ${B}`]), { [ONE]: B });
  assert.deepEqual(done([`other OPEN ${A}`, `feat/one CLOSED ${B}`]), { [ONE]: B });
});

test("only the newest pull request of a branch counts", () => {
  assert.deepEqual(done([`feat/one OPEN ${B}`, `feat/one MERGED ${A}`]), {});
  assert.deepEqual(done([`feat/one CLOSED ${B}`, `feat/one MERGED ${A}`]), { [ONE]: B });
});

test("what can't be read finishes nothing", () => {
  assert.deepEqual(done(["feat/one MERGED", "To get started with GitHub CLI, please run: gh auth login"]), {});
  assert.equal(parseFinishedWorktrees(TREES).size, 0);
  assert.equal(parseFinishedWorktrees("").size, 0);
});
