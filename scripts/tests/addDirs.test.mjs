// Run with `node --test "scripts/tests/*.test.mjs"` (Node 22.18+ loads the .ts module as is).
import { test } from "node:test";
import assert from "node:assert/strict";
import { fromFolder } from "../../src/projects/folderPath.ts";

test("a worktree reads an inherited relative folder from its repo", () => {
  assert.equal(fromFolder("..", "/u/app/app-fe"), "/u/app/app-fe/..");
  assert.equal(fromFolder(" ../shared ", "/u/app/app-fe/"), "/u/app/app-fe/../shared");
  assert.equal(fromFolder("..\\shared", "C:/u/repo"), "C:/u/repo/..\\shared");
});

test("absolute, home and drive paths are left as written", () => {
  for (const d of ["/u/app", "~", "~/app", "~\\app", "C:\\u\\app", "D:/x", "\\\\server\\share"]) {
    assert.equal(fromFolder(d, "/u/repo"), d);
  }
  assert.equal(fromFolder("   ", "/u/repo"), "");
});
