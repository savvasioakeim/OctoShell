// The orchestrator's turn engine, one per chat (Task 3.2: H1, H2, H4, H25).
import { test } from "node:test";
import assert from "node:assert/strict";
import { requestWorktreeQa, orchestratorControl, sendPlanToOrchestrator } from "../../src/strategy/orchestratorBridge.ts";
import { flush, session, started, LEGACY } from "./fixtures/engineFakes.mjs";

const texts = (s) => s.getSnapshot().messages.map((m) => m.content);

test("Enter while idle asks once and the reply lands", async () => {
  const { s, client } = session();
  s.send("hi", false);
  client.reply(0, { reply: "hello", sessionId: "c1" });
  await flush();
  assert.equal(client.calls.length, 1);
  assert.deepEqual(texts(s), ["hi", "hello"]);
  assert.equal(s.toRow().cliSessionId, "c1");
  assert.equal(s.getSnapshot().thinking, false);
});

test("on the claude transport a mid-turn message is queued, marked read when delivered, and its reply goes above a still-queued one", async () => {
  const { s, client } = session({ live: true });
  s.send("a", false);
  await flush();
  s.send("b", false);
  s.send("c", false);
  await flush();
  assert.deepEqual(client.steers.map((x) => x.prompt), ["b", "c"]);
  assert.ok(client.steers.every((x) => x.reqId === client.lastReq()));
  s.onDelivered(client.lastReq(), client.steers[0].uuid);
  s.onMidTurnReply(client.lastReq(), "re-b");
  assert.deepEqual(
    s.getSnapshot().messages.map((m) => [m.content, !!m.queued]),
    [["a", false], ["b", false], ["re-b", false], ["c", true]],
  );
  // An event for another request is not this turn's.
  s.onMidTurnReply("someone-else", "stray");
  assert.ok(!texts(s).includes("stray"));
});

test("before the transport is known a message waits for the next turn; on a stateless one it restarts the turn", async () => {
  const a = session({ liveNever: true });
  a.s.send("x", false);
  a.s.send("y", false);
  assert.deepEqual(a.s.getSnapshot().nextTurn, ["y"]);
  // The turn lands: the waiting message goes out as the next turn.
  a.client.reply(0, { reply: "rx" });
  await flush();
  assert.equal(a.client.calls.length, 2);
  assert.equal(a.client.calls[1].msgs.at(-1).content, "y");
  assert.deepEqual(a.s.getSnapshot().nextTurn, []);

  const b = session({ provider: "gemini" });
  b.s.send("x", false);
  await flush();
  b.s.send("y", false);
  assert.equal(b.client.cancels.length, 1);
  assert.equal(b.client.calls.length, 2);
  assert.deepEqual(b.client.calls[1].msgs.map((m) => m.content), ["x", "y"]);
});

test("a steered message the turn missed goes out as the next turn, in the turn's own chat", async () => {
  const { s, client } = session({ live: true, steerJoins: false });
  s.send("a", false);
  await flush();
  s.send("b", false);
  await flush();
  // The CLI said no turn was open: the queued copy goes, and "b" waits.
  assert.ok(!s.getSnapshot().messages.some((m) => m.queued));
  assert.deepEqual(s.getSnapshot().nextTurn, ["b"]);
  client.reply(0, { reply: "ra" });
  await flush();
  assert.equal(client.calls.length, 2);
  assert.equal(client.calls[1].msgs.at(-1).content, "b");
});

test("Send now pokes the current request; idle it does nothing", async () => {
  const { s, client } = session({ live: true });
  s.sendNow();
  assert.equal(client.sendNows.length, 0);
  s.send("a", false);
  await flush();
  s.sendNow();
  assert.deepEqual(client.sendNows, [client.lastReq()]);
});

test("Stop cancels, empties the queue, and a late reply is thrown away", async () => {
  const { s, client } = session({ liveNever: true });
  s.send("a", false);
  s.send("b", false);
  assert.deepEqual(s.getSnapshot().nextTurn, ["b"]);
  const req = client.lastReq();
  s.stopTurn();
  client.reply(0, { reply: "late" });
  await flush();
  assert.deepEqual(client.cancels, [req]);
  assert.equal(s.getSnapshot().thinking, false);
  assert.deepEqual(s.getSnapshot().nextTurn, []);
  assert.ok(!s.getSnapshot().messages.some((m) => m.content === "late"));
  assert.equal(client.calls.length, 1);
});

test("a usage limit parks the turn, paints the dot red and resends once at reset plus a minute", async () => {
  const { s, client, deps } = session({ haltKind: () => "limit", reset: 1000, now: () => 500_000 });
  s.send("a", false);
  client.fail(0, "limit");
  await flush();
  assert.equal(s.getSnapshot().parked.kind, "limit");
  assert.equal(s.getSnapshot().parked.until, 1000);
  assert.equal(deps.notified.at(-1).opts.dot, "error");
  assert.equal(s.getSnapshot().thinking, false);
  // One timer: the reset (1000 s = 1_000_000 ms) minus now, plus a minute.
  assert.deepEqual(deps.timers.pending.map((t) => t.ms), [1_000_000 - 500_000 + 60_000]);
  deps.timers.fireAll();
  await flush();
  assert.equal(client.calls.length, 2);
  assert.equal(client.calls[1].msgs.at(-1).content, "a");
  // Resent as is: the user message is not added twice.
  assert.deepEqual(texts(s), ["a"]);
  assert.equal(s.getSnapshot().parked, null);
  assert.equal(deps.timers.pending.length, 0);
});

test("a parked turn resends when the orchestrator account changes", async () => {
  const { s, client, deps } = session({ haltKind: () => "login" });
  s.send("a", false);
  client.fail(0, "not logged in");
  await flush();
  assert.equal(s.getSnapshot().parked.kind, "login");
  assert.equal(deps.timers.pending.length, 0, "a lost login has no reset time");
  // A settings change that keeps the account does nothing.
  deps.setSettings({ globalRules: "x" });
  s.settingsChanged();
  await flush();
  assert.equal(client.calls.length, 1);
  deps.setSettings({ orchestrator: { provider: "claude", model: null, profileId: "p2" } });
  s.settingsChanged();
  await flush();
  assert.equal(client.calls.length, 2);
  assert.equal(client.calls[1].msgs.at(-1).content, "a");
  assert.equal(s.getSnapshot().parked, null);
});

test("a lost CLI session falls back to one fresh full turn", async () => {
  const { s, client } = session();
  s.send("a", false);
  client.reply(0, { reply: "ra", sessionId: "c1" });
  await flush();
  s.send("b", false);
  await flush();
  assert.equal(client.calls[1].opts.resume, "c1");
  assert.deepEqual(client.calls[1].msgs.map((m) => m.content), ["b"]);
  client.fail(1, "Error: No conversation found with session ID: c1");
  await flush();
  assert.equal(client.calls.length, 3);
  assert.equal(client.calls[2].opts.resume, null);
  assert.deepEqual(client.calls[2].msgs.map((m) => m.content), ["a", "ra", "b"]);
  client.reply(2, { reply: "rb", sessionId: "c2" });
  await flush();
  assert.equal(s.toRow().cliSessionId, "c2");
  assert.deepEqual(texts(s), ["a", "ra", "b", "rb"]);
});

test("a second ask during a turn takes it over, and the first turn's reply still lands (H4)", async () => {
  const { s, client } = session();
  void s.ask("one");
  void s.ask("two");
  await flush();
  assert.equal(client.calls.length, 2);
  assert.notEqual(client.calls[0].opts.requestId, client.calls[1].opts.requestId);
  assert.ok(s.ownsRequest(client.calls[1].opts.requestId));
  assert.ok(!s.ownsRequest(client.calls[0].opts.requestId));
  client.reply(0, { reply: "r1" });
  await flush();
  assert.deepEqual(texts(s), ["one", "two", "r1"]);
  assert.equal(s.getSnapshot().thinking, true, "the second turn still runs");
  client.reply(1, { reply: "r2" });
  await flush();
  assert.deepEqual(texts(s), ["one", "two", "r1", "r2"]);
  assert.equal(s.getSnapshot().thinking, false);
});

test("a failed turn says why and is marked failed until the next one lands", async () => {
  const { s, client, deps } = session();
  s.send("a", false);
  client.fail(0, "boom");
  await flush();
  assert.equal(texts(s).at(-1), "⚠️ Error: boom");
  assert.equal(s.getSnapshot().lastTurnFailed, true);
  assert.equal(deps.notified.at(-1).id, "orchestratorFailed");
  s.send("b", false);
  client.reply(1, { reply: "ok" });
  await flush();
  assert.equal(s.getSnapshot().lastTurnFailed, false);
  assert.equal(deps.notified.at(-1).opts.dot, "done");
});

test("a reply lands in the chat that asked after switching away (Review Focus 1)", async () => {
  const r = await started(["a", "b"]);
  const a = r.foreground();
  a.send("q", false);
  r.setForeground("b");
  r.clientOf("a").reply(0, { reply: "for a" });
  await flush();
  assert.equal(a.getSnapshot().messages.at(-1).content, "for a");
  assert.ok(!r.get("b").getSnapshot().messages.some((m) => m.content === "for a"));
  assert.equal(r.clientOf("b").calls.length, 0);
});

test("CLI state goes into the asking chat's row only, never the legacy key (H25)", async () => {
  const r = await started(["a", "b"]);
  const a = r.foreground();
  a.send("q", false);
  r.setForeground("b");
  r.clientOf("a").reply(0, { reply: "ra", sessionId: "c1", contextTokens: 1234 });
  await flush();
  assert.equal(r.row("a").cliSessionId, "c1");
  assert.equal(r.row("a").cliContext, 1234);
  assert.equal(r.row("b").cliSessionId, undefined);
  assert.equal(r.deps.storage.store.has(LEGACY.sessions), false);
});

test("an ai:// event goes to the session that owns its request", async () => {
  const r = await started(["a", "b"], { live: true });
  const a = r.foreground();
  a.send("q", false);
  await flush();
  a.send("more", false);
  await flush();
  r.setForeground("b");
  const req = r.clientOf("a").lastReq();
  r.deps.emit("ai://delivered", { requestId: req, uuid: r.clientOf("a").steers[0].uuid });
  r.deps.emit("ai://reply", { requestId: req, reply: "mid" });
  r.deps.emit("ai://reply", { requestId: "unknown", reply: "stray" });
  assert.deepEqual(a.getSnapshot().messages.map((m) => [m.content, !!m.queued]), [["a0", false], ["q", false], ["more", false], ["mid", false]]);
  assert.deepEqual(texts(r.get("b")), ["b0"]);
});

test("a plan with newChat starts a fresh session and asks there", async () => {
  const r = await started(["a"]);
  sendPlanToOrchestrator({ text: "p", newChat: true });
  await flush();
  const fg = r.foreground();
  assert.notEqual(fg.id, "a");
  assert.deepEqual(texts(fg), ["p"]);
  assert.equal(r.clientOf(fg.id).calls.length, 1);
  assert.equal(r.clientOf(fg.id).calls[0].msgs.at(-1).content, "p");
  assert.equal(r.clientOf("a").calls.length, 0);
});

test("a plan or a QA request naming a chat asks it in the background; the chat in front stays", async () => {
  const r = await started(["a", "b"]);
  sendPlanToOrchestrator({ text: "plan for b", newChat: false, sessionId: "b" });
  await flush();
  assert.equal(r.getSnapshot().foregroundId, "a");
  assert.equal(r.clientOf("b").calls.length, 1);
  assert.equal(r.clientOf("b").calls[0].msgs.at(-1).content, "plan for b");
  assert.equal(r.clientOf("a").calls.length, 0);
  r.clientOf("b").reply(0, { reply: "ok" });
  await flush();
  requestWorktreeQa({ project: "fe", branch: "feat/x", cwd: "/r/fe", journal: "", sessionId: "b" });
  await flush();
  assert.equal(r.getSnapshot().foregroundId, "a");
  assert.equal(r.clientOf("b").calls.length, 2);
  assert.match(r.clientOf("b").calls[1].msgs.at(-1).content, /^🔍 QA request for ONE worktree "fe" \(branch "feat\/x"\)/);
  // No chat named: the chat in front.
  sendPlanToOrchestrator({ text: "plan", newChat: false });
  await flush();
  assert.equal(r.clientOf("a").calls.length, 1);
});

test("a plan resets the live-watch steps and a new chat clears the watch", async () => {
  const r = await started(["a"]);
  const seen = [];
  r.bindWatch({ clear: () => seen.push("clear"), resetSteps: () => seen.push("reset") });
  sendPlanToOrchestrator({ text: "p", newChat: false });
  sendPlanToOrchestrator({ text: "p2", newChat: true });
  assert.deepEqual(seen, ["reset", "clear", "reset"]);
});

test("the phone's thinking, queue and stop cover the chat in front", async () => {
  const r = await started(["a", "b"], { live: true });
  const c = orchestratorControl();
  assert.equal(c.view().thinking, false);
  const a = r.foreground();
  a.send("q", false);
  await flush();
  a.send("queued one", false);
  await flush();
  assert.equal(c.view().thinking, true);
  assert.deepEqual(c.view().queue, ["queued one"]);
  const req = r.clientOf("a").lastReq();
  c.stop();
  assert.equal(a.getSnapshot().thinking, false);
  assert.deepEqual(r.clientOf("a").cancels, [req]);
  assert.equal(c.view().thinking, false);
});

test("the phone sees thinking while any chat thinks, and its Stop stops every chat's turn", async () => {
  const r = await started(["a", "b"]);
  const c = orchestratorControl();
  const b = r.get("b");
  b.send("in the background", false);
  // The chat in front is idle; the one behind it is not.
  assert.equal(r.foreground().id, "a");
  assert.equal(r.foreground().getSnapshot().thinking, false);
  assert.equal(c.view().thinking, true);
  const a = r.foreground();
  a.send("in front", false);
  const reqA = r.clientOf("a").lastReq();
  const reqB = r.clientOf("b").lastReq();
  c.stop();
  assert.deepEqual(r.clientOf("a").cancels, [reqA]);
  assert.deepEqual(r.clientOf("b").cancels, [reqB]);
  assert.equal(a.getSnapshot().thinking, false);
  assert.equal(b.getSnapshot().thinking, false);
  assert.equal(c.view().thinking, false);
});

test("deleting a chat mid-turn cancels its turn, and nothing it queued reaches the chat in front", async () => {
  const r = await started(["a", "b"], { live: true, steerJoins: "manual" });
  const a = r.foreground();
  a.send("q", false);
  await flush();
  a.send("typed mid-turn", false);
  await flush();
  const ca = r.clientOf("a");
  const req = ca.lastReq();
  r.deleteSession("a");
  assert.deepEqual(ca.cancels, [req]);
  // The CLI answers late that no turn was open: the message must not move.
  ca.steers[0].join(false);
  ca.reply(0, { reply: "late" });
  await flush();
  const b = r.foreground();
  assert.equal(b.id, "b");
  assert.deepEqual(texts(b), ["b0"]);
  assert.deepEqual(b.getSnapshot().nextTurn, []);
  assert.equal(r.clientOf("b").calls.length, 0);
  assert.equal(r.anyThinking(), false);
});

test("a settings change reaches every live session: a parked one in the background resends", async () => {
  const r = await started(["a", "b"], { haltKind: () => "login" });
  const a = r.foreground();
  a.send("q", false);
  r.clientOf("a").fail(0, "not logged in");
  await flush();
  r.setForeground("b");
  assert.equal(a.getSnapshot().parked.kind, "login");
  r.deps.setSettings({ orchestrator: { provider: "claude", model: null, profileId: "p2" } });
  await flush();
  assert.equal(r.clientOf("a").calls.length, 2);
  assert.equal(r.clientOf("b").calls.length, 0);
});

test("the registry knows when any chat thinks, and counts every stop", async () => {
  const r = await started(["a", "b"]);
  const a = r.foreground();
  a.send("q", false);
  r.setForeground("b");
  assert.equal(r.anyThinking(), true);
  const stops = r.stopCount();
  r.deleteSession("a");
  assert.equal(r.anyThinking(), false);
  assert.ok(r.stopCount() > stops, "a turn cancelled by delete counts as a stop");
});
