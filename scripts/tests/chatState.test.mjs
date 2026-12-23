import { test } from "node:test";
import assert from "node:assert/strict";
import { chatTitle, unqueued, landing, settledActionState, parseChatRows, mergeStoredChats } from "../../src/orchestrator/chatState.ts";

const u = (c, x = {}) => ({ role: "user", content: c, ...x });
const chat = (id, n, at) => ({ id, title: id, updatedAt: at, messages: Array.from({ length: n }, (_, i) => u(`${id}${i}`)), actionState: {} });

test("a title skips live-watch pings and is cut at 40", () => {
  assert.equal(chatTitle([u("👁 ping"), u("x".repeat(50))]), "x".repeat(40));
  assert.equal(chatTitle([]), "New chat");
});
test("unqueued drops queued marks and keeps ids", () => assert.deepEqual(unqueued([u("a", { id: "1", queued: true })]), [u("a", { id: "1" })]));
test("landing keeps what was typed meanwhile in the same chat", () => {
  const sent = [u("a")]; const cur = [sent[0], u("b", { id: "1", queued: true })];
  assert.deepEqual(landing(cur, sent), [sent[0], u("b", { id: "1" })]);
});
test("landing returns what the turn sent once the chat on screen changed (H3, today)", () => {
  const sent = [u("a")]; assert.equal(landing([u("x"), u("y")], sent)[0], sent[0]);
});
test("settled action state has no running cards", () => assert.deepEqual(settledActionState({ "0:0": "running", "0:1": "done" }), { "0:1": "done" }));
test("corrupt rows are skipped", () => assert.deepEqual(parseChatRows([{ id: "a", data: "{" }, { id: "b", data: JSON.stringify(chat("b", 1, 1)) }]).map((c) => c.id), ["b"]));
test("merge keeps the longer copy, drops empty chats and skips a local placeholder", () => {
  const { kept, dead } = mergeStoredChats([chat("1", 3, 100), chat("2", 0, 300)], [chat("1", 5, 50), chat("3", 0, 400)]);
  assert.deepEqual(kept.map((c) => [c.id, c.messages.length]), [["1", 5]]); assert.deepEqual(dead, ["2"]);
});
test("if every chat is empty, all are kept", () => assert.equal(mergeStoredChats([chat("1", 0, 1), chat("2", 0, 2)], []).kept.length, 2));

test("an empty chat with a draft is kept (Review Focus 1)", () => {
  const { kept, dead } = mergeStoredChats([chat("1", 3, 100), chat("2", 0, 300)], [], (id) => id === "2");
  assert.deepEqual(kept.map((c) => c.id).sort(), ["1", "2"]);
  assert.deepEqual(dead, []);
});

test("an empty chat without a draft still goes", () =>
  assert.deepEqual(mergeStoredChats([chat("1", 3, 100), chat("2", 0, 300)], []).dead, ["2"]));
