import { test } from "node:test";
import assert from "node:assert/strict";
import { lastTurnOutcome, statusOf } from "../../src/shell/agentStatus.ts";

const say = (how) => ({ kind: "agentText", role: "assistant", ...(how && { turn: { how } }) });
const tool = (status, how) => ({ kind: "agentTool", status, ...(how && { turn: { how } }) });
const command = (status) => ({ kind: "command", status });
const both = (blocks) => [statusOf({ blocks, touched: true }), lastTurnOutcome(blocks)];

test("the list of projects and the hub agree on how a turn went", () => {
  assert.deepEqual(both([tool("success"), say("finished")]), ["done", "done"]);
  assert.deepEqual(both([say("finished")]), ["done", "done"], "an answer in words alone");
  assert.deepEqual(both([say("failed")]), ["error", "error"]);
  assert.deepEqual(both([tool("error"), say("stopped")]), ["idle", "idle"], "the user stopped it");
});

test("an answer after a failed command is an error", () => {
  assert.deepEqual(both([tool("success"), tool("error"), say("finished")]), ["error", "error"]);
  assert.deepEqual(both([tool("error", "finished")]), ["error", "error"]);
  assert.deepEqual(both([tool("error"), tool("success"), say("finished")]), ["done", "done"], "it got past it");
});

test("only the last turn counts", () => {
  assert.deepEqual(both([tool("error"), say("finished"), say(), say("finished")]), ["done", "done"]);
});

test("a command of the user is news of the project, not of its agent", () => {
  assert.deepEqual(both([say("finished"), command("error")]), ["error", "done"]);
});

test("an agent that asks the user is not just working", () => {
  assert.equal(statusOf({ blocks: [], agentBusy: true, agentNeedsInput: true, touched: true }), "waiting");
  assert.equal(statusOf({ blocks: [], agentBusy: true, agentNeedsInput: false, touched: true }), "active");
});
