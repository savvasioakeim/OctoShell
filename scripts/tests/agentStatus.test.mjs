// Run with `node --test "scripts/tests/*.test.mjs"` (Node 22.18+ loads the .ts module as is).
import { test } from "node:test";
import assert from "node:assert/strict";
import { statusOf, STATUS_SHORT, QUIET_MS, STUCK_MS } from "../../src/shell/agentStatus.ts";

const NOW = 1_000_000_000;

/** A snapshot after one agent turn that ended cleanly in this session, with
 *  only the fields statusOf reads. */
function snap(over = {}) {
  return {
    touched: true,
    agentBusy: false,
    busy: false,
    agentLastEventAt: null,
    agentStartedAt: null,
    agentLastTurnFailed: false,
    agentWaiting: null,
    agentBlocked: null,
    agentDoneGate: null,
    blocks: [
      { kind: "agentText", role: "user", text: "do it" },
      { kind: "agentText", role: "assistant", text: "Done.\n\nSTATUS: DONE" },
    ],
    ...over,
  };
}

test("a turn that ended on STATUS: DONE is done", () => {
  assert.equal(statusOf(snap(), NOW), "done");
});

test("a project not worked in since launch is idle, whatever its restored history says", () => {
  assert.equal(statusOf(snap({ touched: false, agentLastTurnFailed: true }), NOW), "idle");
});

test("a turn the watchdog flagged as waiting reads waiting, as the strip does", () => {
  const s = snap({ agentWaiting: { on: "on the deploy", at: NOW } });
  assert.equal(statusOf(s, NOW), "waiting");
  assert.equal(STATUS_SHORT.waiting, "waiting");
});

test("a turn that ended on STATUS: BLOCKED reads blocked", () => {
  const s = snap({ agentBlocked: { why: "no access to the repo", at: NOW } });
  assert.equal(statusOf(s, NOW), "blocked");
  assert.equal(STATUS_SHORT.blocked, "blocked");
});

test("a failed turn is an error, even if it also said it was waiting", () => {
  const s = snap({ agentLastTurnFailed: true, agentWaiting: { on: "", at: NOW } });
  assert.equal(statusOf(s, NOW), "error");
});

test("a shell command run after the waiting turn decides", () => {
  const s = snap({ agentWaiting: { on: "", at: NOW } });
  s.blocks.push({ kind: "command", status: "success", command: "ls" });
  assert.equal(statusOf(s, NOW), "done");
});

test("the Done gate still decides while it runs and when it fails", () => {
  assert.equal(statusOf(snap({ agentDoneGate: { state: "running" } }), NOW), "active");
  assert.equal(statusOf(snap({ agentDoneGate: { state: "failed" } }), NOW), "error");
});

test("a running turn is working, then quiet, then stuck", () => {
  const busy = (silentMs) => snap({ agentBusy: true, agentLastEventAt: NOW - silentMs, agentWaiting: null });
  assert.equal(statusOf(busy(0), NOW), "active");
  assert.equal(statusOf(busy(QUIET_MS), NOW), "quiet");
  assert.equal(statusOf(busy(STUCK_MS), NOW), "stuck");
});

test("a tool that failed inside a finished turn isn't an error", () => {
  const s = snap();
  s.blocks.splice(1, 0, { kind: "agentTool", status: "error", toolName: "Bash" });
  assert.equal(statusOf(s, NOW), "done");
});

test("a turn waiting for room reads as working, however long it waits", () =>
  assert.equal(statusOf(snap({ agentBusy: true, agentQueued: true, agentStartedAt: NOW - STUCK_MS * 3 }), NOW), "active"));
