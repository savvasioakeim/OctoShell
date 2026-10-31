import { test } from "node:test";
import assert from "node:assert/strict";
import {
  steerRoute, markDelivered, insertMidTurnReply, chooseSend, appendReply, endOfTurnNotice, resendDecision, looksLikeLostSession,
} from "../../src/orchestrator/turn.ts";

const u = (content, extra = {}) => ({ role: "user", content, ...extra });

test("steering: unknown transport waits, stateless restarts, claude steers, a stale flag counts as unknown", () => {
  assert.equal(steerRoute("r1", null), "next"); assert.equal(steerRoute(null, null), "next");
  assert.equal(steerRoute("r1", { reqId: "r1", live: false }), "restart");
  assert.equal(steerRoute("r1", { reqId: "r1", live: true }), "steer");
  assert.equal(steerRoute("r2", { reqId: "r1", live: true }), "next");
});
test("delivered unmarks that uuid only; a mid-turn reply goes above the first queued message", () => {
  const m = [u("a"), u("b", { id: "1", queued: true }), u("c", { id: "2", queued: true })];
  assert.deepEqual(markDelivered(m, "1").map((x) => !!x.queued), [false, false, true]);
  assert.equal(insertMidTurnReply(m, { role: "assistant", content: "r", id: "9" })[1].content, "r");
});
test("which send: fresh full, delta on same modes, full resume on changed modes, hand-off past 250k", () => {
  assert.deepEqual(chooseSend({ resumable: true, modes: "m", chatLength: 1 }), { kind: "full", resume: null, handoff: false, tooBig: false });
  assert.deepEqual(chooseSend({ resumable: true, session: { cliSessionId: "s", sentModes: "m" }, modes: "m", chatLength: 3 }), { kind: "delta", resume: "s" });
  assert.equal(chooseSend({ resumable: true, session: { cliSessionId: "s", sentModes: "x" }, modes: "m", chatLength: 3 }).resume, "s");
  assert.deepEqual(chooseSend({ resumable: true, session: { cliSessionId: "s", sentModes: "m", cliContext: 260_000 }, modes: "m", chatLength: 20 }), { kind: "full", resume: null, handoff: true, tooBig: true });
  assert.equal(chooseSend({ resumable: false, modes: "m", chatLength: 20 }).handoff, false);
});
test("only 'no conversation found' is a lost session", () => {
  assert.ok(looksLikeLostSession("Error: No conversation found with session ID x")); assert.ok(!looksLikeLostSession("session limit reached"));
});
test("a reply already shown mid-turn isn't added twice", () => {
  const sent = [u("q")]; const cur = [sent[0], { role: "assistant", content: " ans " }];
  assert.equal(appendReply(cur, sent, "ans", []).length, 2);
});
test("the end-of-turn notice: a question asks, a dispatching turn announces nothing", () => {
  assert.equal(endOfTurnNotice("Should I go on?", 0).event, "orchestratorQuestion");
  assert.deepEqual([endOfTurnNotice("done", 2).event, endOfTurnNotice("done", 2).announce], ["orchestratorDone", false]);
});
test("a parked turn resends once and is dropped if something newer went out", () => {
  assert.equal(resendDecision(u("t"), "t", true), "resendAsIs"); assert.equal(resendDecision(u("other"), "t", true), "drop"); assert.equal(resendDecision(u("x"), "t", false), "send");
});
