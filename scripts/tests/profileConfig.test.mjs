import { test } from "node:test";
import assert from "node:assert/strict";
import {
  addHook,
  flattenHooks,
  guardConfirmation,
  guardLosses,
  hasHook,
  hookName,
  isGuard,
  lineDiff,
  looksSecret,
  maskCommand,
  maskText,
  parseRoot,
  printRoot,
  removeHook,
  replaceHook,
  unknownKeys,
  validateConfig,
} from "../../src/settings/profileConfig.ts";

const hook = (command, x = {}) => ({ type: "command", command, ...x });
const file = (hooks, x = {}) => JSON.stringify({ hooks, ...x }, null, 2) + "\n";
const GG = 'sh "/x/commit-guard.sh"';

test("what a settings.json can't be", () => {
  const v = (t, disk = "{}") => validateConfig("settings.json", t, disk, "claude");
  assert.match(v("{"), /Not valid JSON/);
  assert.match(v("[1]"), /one JSON object/);
  assert.equal(v("{}"), null);
  assert.match(v(file({ PreToolUse: [{ hooks: [{ type: "command", commmand: "x" }] }] })), /unknown field "commmand"/);
  assert.match(v(file({ PreToolUse: [{ hooks: [{ type: "command" }] }] })), /needs "command"/);
  assert.match(v(file({ PreToolUse: [{ hooks: [{ type: "nope", command: "x" }] }] })), /\.type: has to be one of/);
  assert.match(v(file({ PreToolUse: [{ hooks: [hook("x", { timeout: -1 })] }] })), /timeout: has to be a number above 0/);
  assert.match(v(file({ PreTool: [{ hooks: [hook("x")] }] })), /no such hook event/);
  assert.match(v(JSON.stringify({ env: { A: ["x"] } })), /env\.A/);
  assert.match(v(JSON.stringify({ env: "x" })), /env: has to be an object/);
});

test("the CLI's own list of events counts, so a new one isn't refused", () => {
  const t = file({ BrandNew: [{ hooks: [hook("x")] }] });
  assert.match(validateConfig("settings.json", t, "{}", "claude"), /no such hook event/);
  assert.equal(validateConfig("settings.json", t, "{}", "claude", ["BrandNew"]), null);
});

test("what's already on disk passes, so a newer CLI's file never locks the editor", () => {
  const disk = file({ Future: [{ extra: 1, hooks: [{ type: "future", x: 1 }] }] });
  assert.equal(validateConfig("settings.json", disk, disk, "claude"), null);
});

test("an unknown key in settings.json warns and saves; in Codex's file it's refused", () => {
  const t = JSON.stringify({ modle: "x", model: "y" });
  assert.equal(validateConfig("settings.json", t, "{}", "claude"), null);
  assert.deepEqual(unknownKeys("settings.json", t, "{}"), ["modle"]);
  assert.deepEqual(unknownKeys("settings.json", t, JSON.stringify({ modle: 1 })), [], "already in the file");
  assert.deepEqual(unknownKeys("settings.json", "{", "{}"), []);
  assert.match(validateConfig("hooks.json", JSON.stringify({ other: 1 }), null, "codex"), /Unknown key: other/);
});

test("Codex takes only its own hook types", () => {
  assert.match(validateConfig("hooks.json", file({ Stop: [{ hooks: [{ type: "prompt", prompt: "x" }] }] }), null, "codex"), /has to be one of/);
  assert.equal(validateConfig("hooks.json", file({ Stop: [{ hooks: [hook("x")] }] }), null, "codex"), null);
});

test("add, replace and remove keep everything else in the file", () => {
  const root = parseRoot(file({ PreToolUse: [{ matcher: "Bash", hooks: [hook("a"), hook("b")] }] }, { model: "opus" }));
  const added = addHook(root, "PreToolUse", { matcher: "Bash", config: hook("c") });
  assert.deepEqual(added.hooks.PreToolUse[0].hooks.map((h) => h.command), ["a", "b", "c"]);
  assert.equal(root.hooks.PreToolUse[0].hooks.length, 2, "the original isn't touched");
  assert.equal(added.model, "opus");
  const elsewhere = addHook(root, "PreToolUse", { matcher: "Edit", config: hook("d") });
  assert.equal(elsewhere.hooks.PreToolUse.length, 2);

  const replaced = replaceHook(root, "PreToolUse", { matcher: "Bash", config: hook("a") }, { matcher: "Bash", config: hook("z") });
  assert.deepEqual(replaced.hooks.PreToolUse[0].hooks.map((h) => h.command), ["z", "b"], "the order they run in stays");
  const moved = replaceHook(root, "PreToolUse", { matcher: "Bash", config: hook("a") }, { matcher: "Edit", config: hook("a") });
  assert.deepEqual(moved.hooks.PreToolUse.map((g) => g.matcher), ["Bash", "Edit"]);
  assert.equal(replaceHook(root, "PreToolUse", { matcher: "Bash", config: hook("gone") }, { matcher: "", config: hook("z") }), null);

  const one = removeHook(root, "PreToolUse", { matcher: "Bash", config: hook("a") });
  assert.deepEqual(one.hooks.PreToolUse[0].hooks.map((h) => h.command), ["b"]);
  const empty = removeHook(one, "PreToolUse", { matcher: "Bash", config: hook("b") });
  assert.deepEqual(empty.hooks, {}, "an empty group and event go");
  assert.equal(removeHook(root, "Stop", { matcher: "", config: hook("a") }), null);
});

test("a hook is matched whatever the order of its keys", () => {
  const root = parseRoot(file({ Stop: [{ hooks: [{ command: "a", type: "command" }] }] }));
  assert.ok(hasHook(root, "Stop", { matcher: "", config: { type: "command", command: "a" } }));
  assert.equal(flattenHooks(root).length, 1);
});

test("a file saves in the CLI's own format", () => assert.equal(printRoot({ a: 1 }), '{\n  "a": 1\n}\n'));
test("an unreadable file parses as empty", () => {
  assert.deepEqual(parseRoot(null), {});
  assert.deepEqual(parseRoot("{"), {});
  assert.deepEqual(parseRoot("[1]"), {});
});

test("what counts as a guard, and its name", () => {
  assert.ok(isGuard(GG));
  assert.ok(isGuard('sh "/x/load-guard.sh"'));
  assert.ok(!isGuard("echo hi"));
  assert.ok(!isGuard("echo hi", "PostToolUse"), "a hook that can't block isn't a guard");
  assert.ok(isGuard('bash "/x/file-lock.sh"', "PreToolUse"), "any PreToolUse hook can block, whatever its name");
  assert.ok(isGuard("node -e 'answer()'", "PermissionRequest"), "an inline PermissionRequest hook decides asks");
  assert.equal(hookName(GG), "commit-guard");
});

test("turning off a PreToolUse hook without guard in its name still needs the typed word", () => {
  const claims = 'bash "/x/file-lock.sh"';
  const before = file({ PreToolUse: [{ matcher: "Edit|Write", hooks: [hook(claims)] }] });
  const after = file({});
  assert.equal(guardConfirmation([guardLosses(before, after)]).word, "file-lock");
  const post = file({ PostToolUse: [{ matcher: "Edit", hooks: [hook("echo done")] }] });
  assert.equal(guardConfirmation([guardLosses(post, file({}))]), null, "a PostToolUse hook goes without asking");
});

test("a save that drops or changes a guard needs the typed word, however it was made", () => {
  const before = file({ PreToolUse: [{ matcher: "Bash", hooks: [hook(GG), hook("echo a")] }] });
  const gone = file({ PreToolUse: [{ matcher: "Bash", hooks: [hook("echo a")] }] });
  const edited = file({ PreToolUse: [{ matcher: "Bash", hooks: [hook(`${GG} --off`), hook("echo a")] }] });
  assert.equal(guardConfirmation([guardLosses(before, gone)]).word, "commit-guard");
  assert.equal(guardConfirmation([guardLosses(before, edited)]).word, "commit-guard");
  assert.equal(guardConfirmation([guardLosses(before, before)]), null);
  assert.equal(guardConfirmation([guardLosses(gone, before)]), null, "adding one asks nothing");
  const noHooks = JSON.stringify({ hooks: {}, disableAllHooks: true });
  assert.equal(guardConfirmation([guardLosses(JSON.stringify({ hooks: {} }), noHooks)]).word, "turn off all hooks");
  const two = file({ PreToolUse: [{ matcher: "Bash", hooks: [hook(GG), hook('sh "/x/load-guard.sh"')] }] });
  assert.equal(guardConfirmation([guardLosses(two, file({}))]).word, "turn off guards");
});

test("the diff never shows a credential, in any layout", () => {
  const secret = "sk-ant-oat01-abcdefghij";
  for (const text of [
    `{\n  "env": {\n    "CLAUDE_CODE_OAUTH_TOKEN": "${secret}"\n  }\n}\n`,
    `{"env":{"CLAUDE_CODE_OAUTH_TOKEN":"${secret}"}}`,
    `{"env":{"CLAUDE_CODE_OAUTH_TOKEN":\n"${secret}"}}`,
    `{"list":["${secret}"]}`,
  ]) {
    const masked = maskText(text);
    assert.ok(!masked.includes(secret), text);
    assert.match(masked, /hidden, \d+ characters/);
    assert.equal(masked.split("\n").length, text.split("\n").length, "the same lines, so the diff lines up");
  }
  const a = maskText('{"API_KEY":"aaaaaaaa"}');
  const b = maskText('{"API_KEY":"bbbbbbbb"}');
  assert.notEqual(a, b, "a changed token of the same length still shows as changed");
});

test("a credential is seen under more names, and inside longer values", () => {
  for (const [name, value] of [
    ["x-api-key", "abc"],
    ["X-Auth-Token", "abc"],
    ["OPENAI_KEY", "abc"],
    ["DB_PASS", "abc"],
    ["STRIPE_KEY", "sk_live_abc"],
    ["DATABASE_URL", "postgres://u:p@host/db"],
    ["HOOK", "API=sk-x ./hook.sh"],
  ]) assert.ok(looksSecret(name, value), `${name}=${value}`);
  for (const [name, value] of [["apiKeyHelper", "/bin/helper"], ["model", "opus"], ["PATH", "/usr/bin"], ["SITE", "https://example.com:8080/a"], ["task", "task-sk-list"]])
    assert.ok(!looksSecret(name, value), `${name}=${value}`);
  assert.match(maskCommand("API=sk-x ./hook.sh"), /hidden/);
  assert.equal(maskCommand("echo hi"), "echo hi");
});

test("the line diff marks what changed", () => {
  const kinds = lineDiff("a\nb\nc", "a\nx\nc").map((l) => `${l.kind}${l.text}`);
  assert.ok(kinds.includes("-b") && kinds.includes("+x"));
});
