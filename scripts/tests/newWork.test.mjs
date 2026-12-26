import assert from "node:assert/strict";
import { test } from "node:test";
import { changed, checkLines, parseMark } from "../../src/review/newWork.ts";

const A = "a".repeat(40), B = "b".repeat(40);

test("a folder's state is its commit and its loose changes", () => {
  assert.deepEqual(parseMark(`${A}\r\n${B}\r\n`.trim()), { head: A, loose: B });
  assert.deepEqual(parseMark(`\n${B}`), { head: "", loose: B });
  // Trimmed on the way here, so without a commit one line is left.
  assert.deepEqual(parseMark(B), { head: "", loose: B });
  assert.deepEqual(parseMark("fatal: no\nfatal: no"), { head: "", loose: "" });
});

test("a task changed the code when it committed or left changes, or when nobody can tell", () => {
  const at = { head: A, loose: A };
  assert.equal(changed(at, { ...at }), false);
  assert.equal(changed(at, { head: B, loose: A }), true);
  assert.equal(changed(at, { head: A, loose: B }), true);
  assert.equal(changed(null, at), true);
  assert.equal(changed({ head: "", loose: A }, { head: "", loose: A }), true);
});

test("the orchestrator hears that failed or stopped tests leave the task open", () => {
  const c = { tests: "failed", command: "npm test", why: "They ended with code 1.", review: "held" };
  assert.match(checkLines(c), /FAILED \(npm test\).*NOT done.*code 1/);
  assert.match(checkLines({ ...c, tests: "stopped" }), /NOT verified/);
  assert.match(checkLines({ ...c, tests: "passed", review: "no commit" }), /passed[^]*no new commit/);
  assert.equal(checkLines({ ...c, tests: "off", review: "off" }), "");
  assert.equal(checkLines(null), "");
});
