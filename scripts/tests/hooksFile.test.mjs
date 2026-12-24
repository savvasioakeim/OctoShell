import { test } from "node:test";
import assert from "node:assert/strict";
import { addHook, changeHook, listHooks, parseRoot, printRoot, removeHook } from "../../src/settings/hooksFile.ts";

const cmd = (command) => ({ type: "command", command });
const root = {
  model: "opus",
  hooks: {
    PreToolUse: [{ matcher: "Bash", hooks: [cmd("one"), cmd("two")] }, { hooks: [cmd("all")] }],
    Stop: [{ hooks: [cmd("bell")] }],
  },
};
const before = structuredClone(root);
const names = (r) => listHooks(r).map((h) => `${h.event}/${h.matcher}/${h.config.command}`);

test("lists every hook, and skips what is not one", () => {
  assert.deepEqual(names(root), ["PreToolUse/Bash/one", "PreToolUse/Bash/two", "PreToolUse//all", "Stop//bell"]);
  assert.deepEqual(names({ hooks: { Stop: "x", Setup: [null, { hooks: "y" }, { hooks: [null, cmd("ok")] }] } }), ["Setup//ok"]);
  assert.deepEqual(names({}), []);
});

test("adds to the group for the same tools, or a new one", () => {
  const next = addHook(addHook(root, { event: "PreToolUse", matcher: "Bash", config: cmd("three") }), { event: "PreToolUse", matcher: "Edit", config: cmd("four") });
  assert.deepEqual(next.hooks.PreToolUse.map((g) => g.hooks.length), [3, 1, 1]);
  assert.deepEqual(addHook({}, { event: "Stop", matcher: "", config: cmd("x") }), { hooks: { Stop: [{ hooks: [cmd("x")] }] } });
  assert.deepEqual(root, before);
});

test("removing the last one leaves nothing empty behind", () => {
  let next = root;
  while (listHooks(next).length) next = removeHook(next, listHooks(next)[0]);
  assert.deepEqual(next, { model: "opus" });
  assert.deepEqual(root, before);
});

test("a change stays in its place unless the tools or event differ", () => {
  const [one] = listHooks(root);
  assert.deepEqual(names(changeHook(root, one, { ...one, config: cmd("uno") }))[0], "PreToolUse/Bash/uno");
  assert.deepEqual(names(changeHook(root, one, { ...one, matcher: "Edit" })), ["PreToolUse/Bash/two", "PreToolUse//all", "PreToolUse/Edit/one", "Stop//bell"]);
});

test("a file that is not an object is not taken for an empty one", () => {
  assert.deepEqual(parseRoot(null), {});
  for (const bad of ["", "[1]", "null", "{,}"]) assert.equal(parseRoot(bad), null);
  assert.equal(printRoot({ a: 1 }), '{\n  "a": 1\n}\n');
});
