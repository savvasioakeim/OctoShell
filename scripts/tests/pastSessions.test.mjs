// Tests for src/shell/pastSessions.ts, with Node's own runner and the esbuild
// that Vite already brings:  node --test scripts/tests/pastSessions.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("../..", import.meta.url));
const out = join(mkdtempSync(join(tmpdir(), "octoshell-tests-")), "pastSessions.mjs");
await build({ entryPoints: [join(root, "src/shell/pastSessions.ts")], bundle: true, platform: "node", format: "esm", outfile: out, logLevel: "warning" });
const { reopenSession, stripPreamble, pastSessionBlocks } = await import(pathToFileURL(out).href);

/** A stand-in tab: its guard reads `state`, and each wait is a promise the
 *  test settles itself, so it can move the tab on in between. */
function fakeTab() {
  const state = { turn: 0, status: 0, session: "old", cwd: "/p", configDir: null, provider: "claude", busy: false, terminal: false, disposed: false };
  const calls = { adopted: null, failed: null, closed: 0 };
  let finishRead, failRead, finishClose;
  const steps = {
    guard: () => ({ ...state }),
    read: () => new Promise((res, rej) => { finishRead = res; failRead = rej; }),
    closeLive: () => { calls.closed++; return new Promise((res) => { finishClose = res; }); },
    failed: (err) => { calls.failed = err; },
    adopt: (lines) => { calls.adopted = lines; },
  };
  return { state, calls, steps, finishRead: (l) => finishRead(l), failRead: (e) => failRead(e), finishClose: () => finishClose() };
}
const settle = () => new Promise((r) => setTimeout(r, 0));

test("a pick lands when nothing moved", async () => {
  const t = fakeTab();
  const done = reopenSession(t.steps);
  t.finishRead(["line"]);
  await settle();
  t.finishClose();
  assert.equal(await done, true);
  assert.deepEqual(t.calls.adopted, ["line"]);
});

test("a turn that starts and ends during the read drops the pick", async () => {
  const t = fakeTab();
  const done = reopenSession(t.steps);
  // The turn runs to its end while the transcript is read: busy is false again
  // by the check, and only the turn count shows it happened.
  t.state.turn++;
  t.finishRead(["line"]);
  assert.equal(await done, false);
  assert.equal(t.calls.closed, 0);
  assert.equal(t.calls.adopted, null);
});

test("a turn that starts and ends while the process closes drops the pick", async () => {
  const t = fakeTab();
  const done = reopenSession(t.steps);
  t.finishRead(["line"]);
  await settle();
  t.state.turn++;
  t.finishClose();
  assert.equal(await done, false);
  assert.equal(t.calls.adopted, null);
});

test("a switch of account, a closed tab or another reopen drops the pick", async () => {
  for (const move of [
    (s) => { s.configDir = "/other"; },
    (s) => { s.disposed = true; },
    (s) => { s.status++; },
    (s) => { s.terminal = true; },
  ]) {
    const t = fakeTab();
    const done = reopenSession(t.steps);
    move(t.state);
    t.finishRead(["line"]);
    assert.equal(await done, false);
    assert.equal(t.calls.adopted, null);
  }
});

test("a failed read says so only while the pick is still current", async () => {
  const t = fakeTab();
  const done = reopenSession(t.steps);
  t.failRead("gone");
  assert.equal(await done, false);
  assert.equal(t.calls.failed, "gone");

  const u = fakeTab();
  const late = reopenSession(u.steps);
  u.state.turn++;
  u.failRead("gone");
  assert.equal(await late, false);
  assert.equal(u.calls.failed, null);
});

test("OctoShell's rule blocks are stripped from a prompt", () => {
  const text = "<<GLOBAL RULES (always follow these)>>\nbe kind\n\nalways\n<</GLOBAL RULES>>\n\n<<WORK RULES>>\na\n<</WORK RULES>>\n\nRemember plum.\n\nThanks";
  assert.equal(stripPreamble(text), "Remember plum.\n\nThanks");
});

test("a transcript becomes prompts, replies and tools, without what the CLI fed in", () => {
  const lines = [
    { type: "user", message: { content: "<<WORK RULES>>\na\n<</WORK RULES>>\n\nList the files." } },
    { type: "assistant", message: { content: [{ type: "text", text: "Listing." }, { type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "a.txt" }] } },
    { type: "user", origin: { kind: "task-notification" }, message: { content: "<task-notification>x</task-notification>" } },
    { type: "assistant", isSidechain: true, message: { content: [{ type: "text", text: "subagent" }] } },
    { type: "assistant", message: { content: [{ type: "tool_use", id: "t2", name: "mcp__octo_services__set_task_steps", input: {} }] } },
  ].map((l) => JSON.stringify(l));
  const blocks = pastSessionBlocks(lines, "claude", (tool) => tool === "mcp__octo_services__set_task_steps");
  assert.deepEqual(
    blocks.map((b) => [b.kind, b.role ?? b.toolName, b.text ?? b.toolInput, b.result ?? null]),
    [
      ["agentText", "user", "List the files.", null],
      ["agentText", "assistant", "Listing.", null],
      ["agentTool", "Bash", "ls", "a.txt"],
    ],
  );
});
