import test from "node:test";
import assert from "node:assert/strict";
import { agentFiles, commitCommand, editedFiles, parseChanges, subject } from "../../src/macros/commitPlan.ts";

const tool = (toolName, input, isError) => ({ kind: "agentTool", toolName, toolInput: typeof input === "string" ? input : JSON.stringify(input, null, 2), isError });

test("the changed files, renames under their new name", () => {
  const out = "C:/r\r\nsub/\r\n M a b.txt\0R  new.ts\0old.ts\0?? sub/νέο.ts\0";
  assert.deepEqual(parseChanges(out), { top: "C:/r", prefix: "sub/", files: ["a b.txt", "new.ts", "sub/νέο.ts"] });
  assert.equal(parseChanges("\r\n\r\n"), null);
  assert.deepEqual(parseChanges("/r\n\n").files, []);
});

test("only files written by a tool that worked, also when its input was cut short", () => {
  assert.deepEqual(
    editedFiles([
      tool("Edit", { file_path: "C:\\r\\a.ts", old_string: "x" }),
      tool("Read", { file_path: "read.ts" }),
      tool("Write", { file_path: "failed.ts" }, true),
      tool("Write", '{\n  "file_path": "cut.ts",\n  "content": "abc'),
      tool("Bash", "echo > b.ts"),
    ]),
    ["C:\\r\\a.ts", "cut.ts"],
  );
});

test("the agent's files among the changed ones, however it named them", () => {
  const changes = { top: "C:/Repo", prefix: "app/", files: ["app/a.ts", "app/x/b.ts", "root.ts", "mine.ts"] };
  assert.deepEqual(agentFiles(changes, "c:\\repo\\app", ["c:\\repo\\app\\A.ts", "x/../x/b.ts", "../root.ts", "C:/other/mine.ts"]), ["app/a.ts", "app/x/b.ts", "root.ts"]);
  const mac = { top: "/private/tmp/r", prefix: "", files: ["a.ts", "A.ts"] };
  assert.deepEqual(agentFiles(mac, "/tmp/r", ["/tmp/r/a.ts"]), ["a.ts"]);
});

test("files are named the short way when they can be", () => {
  assert.equal(commitCommand(["app/a b.ts", "root.ts"], "m", "zsh", "app/"), "git add -- 'a b.ts' ':(top,literal)root.ts' && git commit -m 'm' -- 'a b.ts' ':(top,literal)root.ts'");
});

test("a message can't leave its quotes", () => {
  assert.equal(subject('```\n"fix: the “x” thing"\n```\nmore'), "fix: the 'x' thing");
  const bad = "a'; rm -rf / ’; exit";
  assert.equal(commitCommand(["[id].ts"], bad, "powershell"),
    "git add -- ':(top,literal)[id].ts'; if ($?) { git commit -m 'a''; rm -rf / ’’; exit' -- ':(top,literal)[id].ts' }");
  assert.equal(commitCommand(null, bad, "zsh"), "git add -A && git commit -m 'a'\\''; rm -rf / ’; exit'");
  assert.equal(commitCommand(null, 'a" & calc %PATH%', "cmd"), 'git add -A && git commit -m "a & calc PATH"');
});
