// The orchestrator's turn engine, one per chat (Task 3.2: H1, H2, H4, H25).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { requestWorktreeQa, orchestratorControl, sendPlanToOrchestrator } from "../../src/strategy/orchestratorBridge.ts";
import { asst, fakeHost, fakeTab, flush, row, session, started, LEGACY } from "./fixtures/engineFakes.mjs";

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

// Smart dispatch's "moves itself": the switch, the mode and the account to go to.
const moverDeps = (x = {}) => ({
  haltKind: () => "limit",
  settings: { dispatchTiers: { enabled: true, moveSelfOnLimit: true, preference: "balanced" }, orchestrator: { provider: "claude", model: null, profileId: "p1" }, profiles: [{ id: "p1", name: "one", configDir: "/one" }] },
  ...x,
});

function parkedAuto(opts, target = null) {
  const seen = { moved: [], tried: [] };
  const r = session({
    autonomy: "auto",
    ...opts,
    nextOrchestratorAccount: async (_p, except) => {
      seen.tried.push([...except]);
      return target;
    },
    moveOrchestrator: (id) => {
      seen.moved.push(id);
      r.deps.setSettings({ orchestrator: { provider: "claude", model: null, profileId: id } });
    },
  });
  return { ...r, seen };
}

test("in auto mode with the setting on, the orchestrator moves itself and resends on the new account", async () => {
  const r = parkedAuto(moverDeps(), { id: "p2", name: "two" });
  r.s.send("a", false);
  await flush();
  r.client.fail(0, "limit");
  await flush();
  assert.deepEqual(r.seen.moved, ["p2"]);
  assert.deepEqual(r.seen.tried, [["/one"]]);
  assert.equal(r.client.calls.length, 2, "the parked turn went out again");
  assert.equal(r.client.calls[1].opts.resume ?? null, null, "in a fresh conversation");
  assert.equal(r.s.getSnapshot().parked, null);
});

test("it doesn't move itself in confirm mode, or with the setting off", async () => {
  for (const [mode, on] of [["confirm", true], ["auto", false]]) {
    const r = parkedAuto(moverDeps({ autonomy: mode, settings: { dispatchTiers: { enabled: true, moveSelfOnLimit: on, preference: "balanced" } } }), { id: "p2", name: "two" });
    r.s.send("a", false);
    await flush();
    r.client.fail(0, "limit");
    await flush();
    assert.deepEqual(r.seen.moved, [], `${mode} ${on}`);
    assert.equal(r.s.getSnapshot().parked.kind, "limit");
  }
});

test("with nowhere to go and no reset time it still has a timer, so it can't stay parked for good", async () => {
  const r = parkedAuto(moverDeps());
  r.s.send("a", false);
  await flush();
  r.client.fail(0, "limit");
  await flush();
  assert.ok(r.s.getSnapshot().parked.until, "a retry time");
  assert.equal(r.deps.timers.pending.length, 1);
});

test("it waits for the first reset on any account, and those it ran out on count again after", async () => {
  const seen = [];
  const r = session(moverDeps({ autonomy: "auto", now: () => 1_000_000, reset: 5000, orchestratorRoomAt: () => 2000, nextOrchestratorAccount: async (_p, except) => (seen.push([...except]), null) }));
  r.s.send("a", false);
  await flush();
  r.client.fail(0, "limit");
  await flush();
  assert.equal(r.s.getSnapshot().parked.until, 2000, "the other account's reset, not its own");
  r.deps.timers.pending[0].fn();
  await flush();
  r.client.fail(1, "limit");
  await flush();
  assert.deepEqual(seen, [["/one"], ["/one"]], "only the account of this try, not a growing list");
});

test("Stop during the account lookup neither parks nor moves", async () => {
  let release;
  const r = session(moverDeps({ autonomy: "auto", nextOrchestratorAccount: () => new Promise((f) => (release = f)), moveOrchestrator: () => assert.fail("moved after Stop") }));
  r.s.send("a", false);
  await flush();
  r.client.fail(0, "limit");
  await flush();
  r.s.stopTurn();
  release({ id: "p2", name: "two" });
  await flush();
  assert.equal(r.client.calls.length, 1, "nothing went out again");
  assert.equal(r.s.getSnapshot().parked, null, "and nothing waits to");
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

test("AiSidebar is a view: it starts no turn and holds no client", () => {
  const src = readFileSync(new URL("../../src/ai/AiSidebar.tsx", import.meta.url), "utf8");
  const hits = src.match(/chatSession\(|client\.(steer|sendNow|cancel)|registerOrchestrator|new AiClient/g);
  assert.equal(hits, null, `turn logic left in AiSidebar: ${hits}`);
});

// ---- Task 4.4 (H10, H19, H22): each chat sees only its own projects --------

const qaBlock = (items) => `QA time.\n\`\`\`octo-qa\n${JSON.stringify(items)}\n\`\`\``;
/** Chat a owns fe, chat b owns be; a is in front. */
const twoChats = (over = {}) => {
  const fe = fakeTab("1", "fe", "/r/fe");
  const be = fakeTab("2", "be", "/r/be");
  return { fe, be, run: () => started(["a", "b"], { tabsBySession: { a: [fe], b: [be] }, ...over }) };
};

test("a session's prompt lists only its own tabs", async () => {
  const { run } = twoChats();
  const r = await run();
  r.get("b").send("hi", false);
  await flush();
  assert.match(r.deps.systemInputs.at(-1).names, /^be$/);
  // H22: the MCP servers resolve from its own projects' folders only.
  assert.deepEqual(r.clientOf("b").calls.at(-1).opts.cwds, ["/r/be"]);
  r.foreground().send("hi", false);
  await flush();
  assert.match(r.deps.systemInputs.at(-1).names, /^fe$/);
  assert.deepEqual(r.clientOf("a").calls.at(-1).opts.cwds, ["/r/fe"]);
});

test("an action naming another chat's project fails as not open", async () => {
  const { run, fe } = twoChats();
  const r = await run();
  const b = r.get("b");
  await b.runAction("0:0", { kind: "dispatch", project: "fe", prompt: "go" });
  assert.match(b.getSnapshot().actionErr["0:0"], /^no open project matches "fe"/);
  assert.equal(fe.runs.length, 0);
  await b.runAction("0:1", { kind: "cancel", project: "fe" });
  assert.match(b.getSnapshot().actionErr["0:1"], /^no open project matches "fe"/);
  assert.equal(fe.cancels, 0);
});

test("a background chat's digest marks and recalls its own remembered tab, not the front chat's", async () => {
  const fe = fakeTab("1", "fe", "/r/fe");
  const be = fakeTab("2", "be", "/r/be");
  const be2 = fakeTab("3", "be-api", "/r/be-api");
  const projects = [];
  const r = await started(["a", "b"], {
    tabsBySession: { a: [fe], b: [be, be2] },
    settings: { memory: { enabled: true, topK: 6 } },
    recall: async (_q, project) => (projects.push(project), []),
  });
  // The front chat shows fe; chat b last showed be-api.
  r.host.activeId = () => "1";
  r.setActiveTab("b", "3");
  r.get("b").send("hi", false);
  await flush();
  await flush();
  assert.deepEqual(projects, ["be-api"]);
  assert.match(r.deps.systemInputs.at(-1).digests, /## be-api .*\(active\)/);
  assert.doesNotMatch(r.deps.systemInputs.at(-1).digests, /## fe /);
  // The chat in front still reads the tab on screen.
  r.foreground().send("hi", false);
  await flush();
  await flush();
  assert.deepEqual(projects, ["be-api", "fe"]);
});

test("a background chat's auto-clean opens no Remove dialog over another chat; it says so in its own chat", async () => {
  const wtA = fakeTab("1", "feat-x", "/r/fe/.octoshell/worktrees/feat-x");
  const wtB = fakeTab("2", "feat-y", "/r/fe/.octoshell/worktrees/feat-y");
  const settings = { workspace: { orchestratorWorktrees: true, autoClean: "onApprove" } };
  const r = await started(["a", "b"], { tabsBySession: { a: [wtA], b: [wtB] }, settings });
  const b = r.get("b");
  b.startQa([{ id: "i1", title: "Login", project: "fe", branch: "feat/y", whatToCheck: "x" }]);
  await flush();
  r.deps.qa.opened.at(-1).handlers.onClosed([{ id: "i1", verdict: "approve" }]);
  assert.deepEqual(r.host.removed, []);
  const last = b.getSnapshot().messages.at(-1).content;
  assert.doesNotMatch(last, /Cleaned up worktrees/);
  assert.match(last, /🧹 Not cleaned up \(this chat wasn't in front\): Login\. Remove them from the sidebar\./);
  // Another chat's tab is never this chat's to remove, in front or not.
  assert.equal(r.hostFor("a").requestRemove("2"), "notThisChat");
  assert.equal(r.hostFor("b").requestRemove("2"), "notInFront");
  assert.deepEqual(r.host.removed, []);
  // The chat in front removes its own, as before.
  const a = r.foreground();
  a.startQa([{ id: "i2", title: "Signup", project: "fe", branch: "feat/x", whatToCheck: "x" }]);
  await flush();
  r.deps.qa.opened.at(-1).handlers.onClosed([{ id: "i2", verdict: "approve" }]);
  assert.deepEqual(r.host.removed, ["1"]);
  assert.match(a.getSnapshot().messages.at(-1).content, /🧹 Cleaned up worktrees: Signup\./);
});

test("a worktree a background chat dispatches belongs to that chat, and only its own tab can be the source", async () => {
  const { run } = twoChats({ liveWatch: true });
  const r = await run();
  const b = r.get("b");
  await b.runAction("0:0", { kind: "dispatch", project: "be", branch: "feat/x", prompt: "go" });
  assert.deepEqual(r.host.created, [["2", "feat/x"]]);
  assert.deepEqual(r.host.createdIn, ["b"]);
  assert.equal(r.host.createdTabs[0].runs.length, 1);
  // Behind the front chat, it doesn't select.
  assert.deepEqual(r.host.selected, []);
  // Asked for a worktree off another chat's tab, the host refuses.
  assert.deepEqual(await r.hostFor("b").createWorktree("1", "feat/z"), { error: "that project isn't open in this chat" });
  assert.equal(r.host.created.length, 1);
});

test("hostFor is one object per chat, and a deleted chat's goes", async () => {
  const { run } = twoChats();
  const r = await run();
  assert.equal(r.hostFor("a"), r.hostFor("a"));
  assert.notEqual(r.hostFor("a"), r.hostFor("b"));
  const before = r.hostFor("b");
  r.deleteSession("b");
  assert.deepEqual(before.tabs(), []);
});

test("selecting stays with the chat in front, and only its own tabs", async () => {
  const { run } = twoChats();
  const r = await run();
  r.hostFor("a").select("2");
  r.hostFor("b").select("2");
  assert.deepEqual(r.host.selected, []);
  r.hostFor("a").select("1");
  assert.deepEqual(r.host.selected, ["1"]);
});

test("the spend brake stays one for the app: a chat whose own tabs are under it still can't dispatch (S18)", async () => {
  const fe = fakeTab("1", "fe", "/r/fe", { agentTokens: { costUsd: 3 } });
  const be = fakeTab("2", "be", "/r/be");
  const r = await started(["a", "b"], { tabsBySession: { a: [fe], b: [be] }, settings: { spendLimitUsd: 2 } });
  const b = r.get("b");
  await b.runAction("0:0", { kind: "dispatch", project: "be", prompt: "go" });
  assert.equal(b.getSnapshot().actionErr["0:0"], "session cost limit reached — raise it in Settings, then retry.");
  assert.equal(be.runs.length, 0);
});

test("a branch dispatch finds its worktree under a sibling root set in Settings (H19)", async () => {
  const fe = fakeTab("1", "fe", "/r/fe");
  const wt = fakeTab("2", "feat-x", "/r/fe--wt/feat-x");
  wt.worktree = { repoRoot: "/r/fe", parentId: "1" };
  const r = await started(["a"], { tabs: [fe, wt], settings: { workspace: { orchestratorWorktrees: true, autoClean: "off", worktreeRoot: "../{repo}--wt" } } });
  await r.foreground().runAction("0:0", { kind: "dispatch", project: "fe", branch: "feat/x", prompt: "go" });
  assert.deepEqual(r.host.created, []);
  assert.equal(wt.runs.length, 1);
});

test("QA warns about a base checkout, not about a worktree under the configured root (H19)", async () => {
  const fe = fakeTab("1", "fe", "/r/fe");
  const wt = fakeTab("2", "feat-x", "/r/fe--wt/feat-x");
  const settings = { workspace: { orchestratorWorktrees: true, autoClean: "off", worktreeRoot: "../{repo}--wt" } };
  const r = await started(["a"], { tabs: [fe, wt], settings });
  const a = r.foreground();
  const item = { id: "i1", title: "Login", project: "fe", branch: "feat/x", startCommand: "npm run dev", whatToCheck: "x" };
  a.startQa([item]);
  await flush();
  const out = await r.deps.qa.opened.at(-1).handlers.onStartServer(item, "frontend");
  assert.equal(r.deps.services.started.at(-1).cwd, "/r/fe--wt/feat-x");
  assert.equal(out.warning, undefined);
});

// ---- Task 4.4 fix round 1 ---------------------------------------------------

test("a refused clean-up says why: another chat's tab is named as such, not as a chat behind (fix 6)", async () => {
  const wt = fakeTab("1", "feat-x", "/r/fe/.octoshell/worktrees/feat-x");
  const tabs = [wt];
  const { s, deps } = session({ tabs, host: fakeHost({ list: tabs, requestRemove: () => "notThisChat" }), settings: { workspace: { orchestratorWorktrees: true, autoClean: "onApprove" } } });
  s.startQa([{ id: "i1", title: "Login", project: "fe", branch: "feat/x", whatToCheck: "x" }]);
  await flush();
  deps.qa.opened[0].handlers.onClosed([{ id: "i1", verdict: "approve" }]);
  const last = s.getSnapshot().messages.at(-1).content;
  assert.match(last, /🧹 Not cleaned up \(another chat has the worktree open\): Login\. Remove it from that chat\./);
  assert.doesNotMatch(last, /wasn't in front|Cleaned up worktrees/);
  assert.doesNotMatch(last.split("\n").find((l) => l.includes("Not cleaned up")), /[—–]/);
});

test("the duplicate guard is per chat: another chat sending the same brief doesn't let this chat's repeat through (fix 5)", async () => {
  const feA = fakeTab("1", "fe", "/r/a/fe");
  const feB = fakeTab("2", "fe", "/r/b/fe");
  const r = await started(["a", "b"], { tabsBySession: { a: [feA], b: [feB] } });
  const a = r.foreground();
  const b = r.get("b");
  const brief = { kind: "dispatch", project: "fe", prompt: "same brief" };
  await a.runAction("0:0", brief);
  feA.set({ agentBusy: false });
  await b.runAction("0:0", brief);
  assert.equal(feB.runs.length, 1);
  await a.runAction("0:1", brief);
  assert.equal(feA.runs.length, 1);
  assert.match(a.getSnapshot().actionErr["0:1"], /^this exact task went to "fe" .* and has reported/);
  // A deleted chat's briefs go with it.
  r.deleteSession("b");
  assert.equal([...r.deps.sentBriefs.keys()].filter((k) => k.startsWith("b\n")).length, 0);
  assert.equal([...r.deps.sentBriefs.keys()].filter((k) => k.startsWith("a\n")).length, 1);
});

// ---- Task 4.3b (B4): a tab is built when it is first shown, or when an action needs it ----

const saved = (t) => ({ id: t.id, name: t.name, cwd: t.controller.getCwd() });
/** Chat a: fe built, api not built yet. Chat b: be built, ops not built yet. a is in front. */
const lazyChats = async (over = {}) => {
  const fe = fakeTab("1", "fe", "/r/fe");
  const be = fakeTab("2", "be", "/r/be");
  const api = fakeTab("3", "api", "/r/api");
  const ops = fakeTab("4", "ops", "/r/ops");
  const rows = [
    row("a", 1, 1000, { projects: { open: [saved(fe), saved(api)], closed: [] } }),
    row("b", 1, 990, { projects: { open: [saved(be), saved(ops)], closed: [] } }),
  ];
  const r = await started(["a", "b"], { rows, tabsBySession: { a: [fe], b: [be] }, lazyBySession: { a: [api], b: [ops] }, ...over });
  return { r, fe, be, api, ops };
};

test("4.3b: a chat's prompt lists its unbuilt tabs by name, with no live digest and no listener on them", async () => {
  const { r, api } = await lazyChats();
  assert.deepEqual(r.hostFor("a").unbuilt().map((t) => t.name), ["api"]);
  r.foreground().send("hi", false);
  await flush();
  const sys = r.deps.systemInputs.at(-1);
  assert.equal(sys.names, "fe, api");
  assert.doesNotMatch(sys.digests, /## api/);
  // Its folder still counts for the MCP servers, as when every tab was built.
  assert.deepEqual(r.clientOf("a").calls.at(-1).opts.cwds, ["/r/fe", "/r/api"]);
  assert.equal(api.subCount(), 0, "nothing listens to a tab that isn't built");
  assert.deepEqual(r.host.built, []);
});

test("4.3b: an action naming an unbuilt tab asks the host to build it, then runs against the built tab", async () => {
  const { r, api } = await lazyChats();
  const a = r.foreground();
  await a.runAction("0:0", { kind: "dispatch", project: "api", prompt: "go" });
  assert.deepEqual(r.host.built, ["3"]);
  assert.deepEqual(api.runs.map((x) => x.prompt), ["go"]);
  assert.equal(a.getSnapshot().actionState["0:0"], "done");
  assert.deepEqual(r.host.selected, ["3"]);
  // Built once: a second action finds it built (the app re-lists it on its next render).
  r.tabsChanged();
  await a.runAction("0:1", { kind: "review", project: "api" });
  assert.deepEqual(r.host.built, ["3"]);
  assert.equal(api.reviews, 1);
});

test("4.3b: an unbuilt tab that won't start fails the action and runs nothing", async () => {
  const { r, api } = await lazyChats();
  r.host.build = async (id) => (r.host.built.push(id), null);
  const a = r.foreground();
  await a.runAction("0:0", { kind: "dispatch", project: "api", prompt: "go" });
  assert.match(a.getSnapshot().actionErr["0:0"], /couldn't start "api"/);
  assert.equal(api.runs.length, 0);
});

test("4.3b: an unbuilt tab of another chat still fails as no open project matches, and is never built", async () => {
  const { r, ops } = await lazyChats();
  const a = r.foreground();
  await a.runAction("0:0", { kind: "dispatch", project: "ops", prompt: "go" });
  assert.match(a.getSnapshot().actionErr["0:0"], /^no open project matches "ops"/);
  assert.equal(await r.hostFor("a").build("4"), null);
  assert.deepEqual(r.host.built, []);
  assert.equal(ops.runs.length, 0);
  // Its own chat can.
  assert.equal((await r.hostFor("b").build("4"))?.id, "4");
  assert.deepEqual(r.host.built, ["4"]);
});

test("4.3b: a branch dispatch off an unbuilt repo tab makes its worktree without building the repo tab", async () => {
  const { r } = await lazyChats();
  await r.foreground().runAction("0:0", { kind: "dispatch", project: "api", branch: "feat/x", prompt: "go" });
  assert.deepEqual(r.host.created, [["3", "feat/x"]]);
  assert.deepEqual(r.host.built, []);
  assert.equal(r.host.createdTabs[0].runs.length, 1);
});

test("4.3b fix 5: the prompt's project list follows the chat's row order, built or not, so building a tab doesn't reorder it", async () => {
  const fe = fakeTab("1", "fe", "/r/fe");
  const api = fakeTab("3", "api", "/r/api");
  // The row puts api first; only fe is built.
  const rows = [row("a", 1, 1000, { projects: { open: [saved(api), saved(fe)], closed: [] } })];
  const r = await started(["a"], { rows, tabsBySession: { a: [fe] }, lazyBySession: { a: [api] } });
  r.foreground().send("one", false);
  await flush();
  assert.equal(r.deps.systemInputs.at(-1).names, "api, fe");
  // api gets built (an action, a click): same order.
  await r.hostFor("a").build("3");
  r.tabsChanged();
  r.clientOf("a").reply(0, { reply: "ok" });
  await flush();
  r.foreground().send("two", false);
  await flush();
  assert.equal(r.deps.systemInputs.at(-1).names, "api, fe");
});

test("a chat's own model and effort go out with its next turn and are saved with it", async () => {
  const { s, client } = session();
  s.setRun({ model: "opus", effort: "high" });
  s.send("a", false);
  await flush();
  assert.equal(client.calls[0].opts.model, "opus");
  assert.equal(client.calls[0].opts.effort, "high");
  assert.deepEqual(s.toRow().run, { model: "opus", effort: "high" });
  assert.deepEqual(s.getSnapshot().run, { model: "opus", effort: "high" });
});

test("without a pick a chat follows Settings, and sends no effort", async () => {
  const { s, client } = session();
  s.send("a", false);
  await flush();
  assert.equal(client.calls[0].opts.configDir, "/cfg/work");
  assert.equal(client.calls[0].opts.effort, null);
});

test("a new model keeps the conversation, a new account starts a fresh one", async () => {
  const { s, client, deps } = session();
  deps.setSettings({ profiles: [{ id: "p1", name: "work", configDir: "/cfg/work" }, { id: "p2", name: "two", configDir: "/cfg/two" }] });
  s.send("a", false);
  client.reply(0, { reply: "b", sessionId: "c1" });
  await flush();
  s.setRun({ model: "opus" });
  assert.equal(s.toRow().cliSessionId, "c1");
  s.setRun({ profileId: "p2" });
  assert.equal(s.toRow().cliSessionId, null);
  s.send("c", false);
  await flush();
  assert.equal(client.calls[1].opts.configDir, "/cfg/two");
  assert.equal(client.calls[1].opts.resume ?? null, null);
});

test("an account picked mid-turn doesn't keep the old account's conversation", async () => {
  const { s, client, deps } = session();
  deps.setSettings({ profiles: [{ id: "p1", name: "work", configDir: "/cfg/work" }, { id: "p2", name: "two", configDir: "/cfg/two" }] });
  s.send("a", false);
  await flush();
  s.setRun({ profileId: "p2" });
  client.reply(0, { reply: "b", sessionId: "old-account" });
  await flush();
  assert.equal(s.toRow().cliSessionId, null);
});

test("a turn parked on a limit goes out again when this chat picks another account", async () => {
  const { s, client, deps } = session({ haltKind: () => "limit", reset: 1000, now: () => 500_000 });
  deps.setSettings({ profiles: [{ id: "p1", name: "work", configDir: "/cfg/work" }, { id: "p2", name: "two", configDir: "/cfg/two" }] });
  s.send("a", false);
  await flush();
  client.fail(0, "limit");
  await flush();
  assert.equal(s.getSnapshot().parked.kind, "limit");
  s.setRun({ profileId: "p2" });
  await flush();
  assert.equal(client.calls.length, 2);
  assert.equal(client.calls[1].opts.configDir, "/cfg/two");
});

test("on its own account a chat moves alone at a limit; Settings doesn't change", async () => {
  const r = parkedAuto(moverDeps({ settings: { dispatchTiers: { enabled: true, moveSelfOnLimit: true, preference: "balanced" }, orchestrator: { provider: "claude", model: null, profileId: null }, profiles: [{ id: "p1", name: "one", configDir: "/one" }, { id: "p2", name: "two", configDir: "/two" }] } }), { id: "p2", name: "two" });
  r.s.setRun({ profileId: "p1" });
  r.s.send("a", false);
  await flush();
  r.client.fail(0, "limit");
  await flush();
  assert.deepEqual(r.seen.moved, [], "Settings stays as it was");
  assert.equal(r.s.toRow().run.profileId, "p2");
  assert.equal(r.client.calls[1].opts.configDir, "/two");
});
