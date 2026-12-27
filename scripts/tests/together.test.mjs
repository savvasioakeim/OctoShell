import { test } from "node:test";
import assert from "node:assert/strict";
import { commonBase, findPrs, noteWantsFix, pointsOf, report, togetherBranch, wantsFix } from "../../src/qa/together.ts";

const pr = (number, headRefName, baseRefName = "main", more = {}) => ({ number, title: `t${number}`, url: "", headRefName, headRefOid: "a".repeat(40), baseRefName, isDraft: false, isCrossRepository: false, body: "", ...more });

test("a stacked pull request leads where the one under it does", () => {
  const open = [pr(1, "one"), pr(2, "two", "one"), pr(3, "three", "dev"), pr(4, "a", "b"), pr(5, "b", "a")];
  assert.equal(commonBase([open[0], open[1]], open), "main");
  assert.equal(commonBase([open[1]], open), "main");
  assert.equal(commonBase([open[0], open[2]], open), null);
  assert.ok(commonBase([open[3]], open), "a circle ends");
  assert.equal(commonBase([], open), null);
});

test("a fork's branch called main is not what the others are stacked on", () => {
  const open = [pr(1, "one"), pr(2, "main", "dev", { isCrossRepository: true })];
  assert.equal(commonBase([open[0]], open), "main");
});

test("finds them by number or branch, once each", () => {
  const open = [pr(1, "one"), pr(12, "feat/two"), pr(3, "three", "main", { isCrossRepository: true })];
  assert.deepEqual(findPrs(["#1", "feat/two", "12"], open).prs.map((p) => p.number), [1, 12]);
  assert.match(findPrs(["1", "9"], open).problem, /no open pull request "9"/);
  assert.match(findPrs(["1", "3"], open).problem, /from a fork/);
  assert.match(findPrs(["1", "three"], open).problem, /no open/);
  assert.match(findPrs(["1", "one"], open).problem, /two or more/);
});

test("what to check comes from the checkboxes about testing", () => {
  assert.deepEqual(pointsOf("## Checklist\n- [x] I read the rules\n\n## Test plan\r\n- [ ] Open the page\r\n* [x] Press **Save**\n"), ["Open the page", "Press **Save**"]);
  assert.deepEqual(pointsOf("- [ ] only this\n- a plain line"), ["only this"]);
  assert.deepEqual(pointsOf("no list"), []);
});

test("the worktree's name is a safe one", () => assert.equal(togetherBranch("release/1.2 x"), "together-release-1.2-x"));

test("the chat hears what was left out and why the tests failed", () => {
  const said = report("shop", { branch: "together-main", base: "main", merged: [pr(1, "one")], leftOut: [{ pr: pr(3, "three"), files: ["a", "b", "c", "d", "e", "f"], with: [1], why: "" }], installs: ["package.json"], tests: "failed", command: "npm test", why: "code 1 ``` x" });
  for (const part of ["Together: #1 (one)", "#3 (three): conflicts with #1 in a, b, c, d, e and 1 more", "failed (npm test)", "They change package.json", "code 1 ''' x", "Nothing was merged on GitHub"]) assert.ok(said.includes(part), part);
});

test("a fix is offered for a conflict or a failure, and the note says the same", () => {
  const o = { branch: "together-main", base: "main", merged: [pr(1, "one")], leftOut: [], installs: [], tests: "passed", command: "npm test", why: "" };
  const out = (more) => ({ leftOut: [{ pr: pr(3, "three"), files: [], with: [], why: "git said no", ...more }] });
  for (const [more, want] of [[{}, false], [out({}), false], [out({ files: ["a"] }), true], [{ tests: "failed" }, true]]) {
    assert.equal(wantsFix({ ...o, ...more }), want);
    assert.equal(noteWantsFix(report("shop", { ...o, ...more })), want);
  }
  assert.ok(report("shop", { ...o, ...out({ files: ["a"] }) }).includes("conflicts with main in a"));
});
