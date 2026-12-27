import test from "node:test";
import assert from "node:assert/strict";
import { asks, fromCompletion, fromHistory, written } from "../../src/shell/suggest.ts";
import { step } from "../../src/util/historyStep.ts";

const dir = (l, t = `.\\${l}`) => ({ t, l, k: "ProviderContainer" });
const file = (l, t = `.\\${l}`) => ({ t, l, k: "ProviderItem" });
const from = (line, ri, ...m) => fromCompletion(line, { ri, rl: line.length - ri, m });

test("a folder is suggested the way it was typed", () => {
  assert.deepEqual(from("cd o", 3, file("one.txt"), dir("OctoShell")), { value: "cd OctoShell", rest: "ctoShell" });
  assert.deepEqual(from("cd src/pl", 3, dir("platform", ".\\src\\platform")), { value: "cd src/platform", rest: "atform" });
  assert.deepEqual(from("cd sr", 3, dir("src/", "src/")), { value: "cd src/", rest: "c/" });
});

test("a name that needs quotes gets them", () => {
  assert.deepEqual(from("cd my", 3, dir("my dir", "'.\\my dir'")), { value: "cd '.\\my dir'", rest: " dir" });
});

test("nothing when it is already whole, or the answer is for something else", () => {
  assert.equal(from("cd src", 3, dir("src")), null);
  assert.equal(from("cd zz", 3, dir("src")), null);
  assert.equal(from("cd o", 3, file("one.txt")), null);
  assert.equal(fromCompletion("cd oc", { ri: 3, rl: 1, m: [dir("OctoShell")] }), null);
});

test("a parameter is suggested whole", () => {
  assert.deepEqual(from("Get-ChildItem -Rec", 14, { t: "-Recurse", l: "Recurse", k: "ParameterName" }), { value: "Get-ChildItem -Recurse", rest: "urse" });
});

test("a script that is run keeps the .\\ it needs", () => {
  assert.equal(written("bui", 0, "bui", file("build.ps1")), ".\\build.ps1");
  assert.equal(written("cd a; bui", 6, "bui", file("build.ps1")), ".\\build.ps1");
  assert.equal(written("cat bui", 4, "bui", file("build.ps1")), "build.ps1");
});

test("the newest command that starts the same, but not a cd", () => {
  const ran = ["git status", "git checkout main", "cd old", "git checkout dev", "npm test"];
  assert.deepEqual(fromHistory(ran, "git ch"), { value: "git checkout dev", rest: "eckout dev" });
  assert.equal(fromHistory(ran, "npm test"), null);
  assert.equal(fromHistory(ran, "cd o"), null);
  assert.equal(fromHistory(ran, " "), null);
});

test("files are looked up only where one is likely", () => {
  for (const line of ["cd o", "cat R", "git add src/a", "ls ./x", "npm test; cd o", "Get-ChildItem -R"]) assert.ok(asks(line), line);
  for (const line of ["", "o", "git ch", "npm run d", "cd ", "cd src/", "cd \\\\server\\x"]) assert.ok(!asks(line), line);
});

test("Up goes through the commands that start with the draft", () => {
  const ran = ["git status", "npm test", "git push", "npm run dev"];
  let r = step("up", ran, { at: -1, draft: "" }, "git", 3, true);
  assert.equal(r.value, "git push");
  r = step("up", ran, r.browse, r.value, 0, true);
  assert.equal(r.value, "git status");
  assert.equal(step("up", ran, r.browse, r.value, 0, true).value, "git status");
  r = step("down", ran, r.browse, r.value, 0, true);
  assert.equal(r.value, "git push");
  assert.equal(step("down", ran, r.browse, r.value, 0, true).value, "git");
  assert.equal(step("up", ran, { at: -1, draft: "" }, "zz", 2, true), null);
  assert.equal(step("up", ran, { at: -1, draft: "" }, "", 0, true).value, "npm run dev");
});
