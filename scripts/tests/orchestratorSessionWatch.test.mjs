// Live watch, the flags, the tab hooks and the app-wide checks, run by the
// sessions and the registry (Task 3.4). Autonomy and live watch are per chat
// (Task 4.3, S4); each chat keeps its own watch set, in memory only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { asst, fakeTab, flush, session, started, user } from "./fixtures/engineFakes.mjs";

const dispatch = (project, prompt, extra = {}) => ({ kind: "dispatch", project, prompt, ...extra });
const actionsBlock = (list) => `Next step.\n\`\`\`octo-actions\n${JSON.stringify(list)}\n\`\`\``;
const qaBlock = (items) => `QA time.\n\`\`\`octo-qa\n${JSON.stringify(items)}\n\`\`\``;
const lastSent = (client) => client.calls.at(-1)?.msgs.at(-1).content;
const WATCH_PING = /^👁 \(live watch\) The agent in "fe" finished a turn\. Read its latest report/;

/** The agent's turn ends: it is idle, and its last reply (`text`) is newer than its prompt. */
function finish(t, text, at = 100) {
  t.set({
    agentBusy: false,
    blocks: [
      { id: `u${at}`, kind: "agentText", role: "user", text: "the task", startedAt: at },
      { id: `r${at}`, kind: "agentText", role: "assistant", text, startedAt: at + 1 },
    ],
  });
}

/** Today's review rollup, over the fake review snapshots. */
function aggregateReviews(snaps) {
  const active = snaps.filter((s) => s.active);
  const blocking = active.filter((s) => s.verdict?.blocking).map((s) => s.verdict.summary);
  const pending = active.filter((s) => s.busy || !s.verdict).length;
  return { anyActive: active.length > 0, pending, blocking, readyForQa: active.length > 0 && pending === 0 && blocking.length === 0 };
}

test("a watched agent's turn ending asks the session that dispatched it, even in the background", async () => {
  const fe = fakeTab("1", "fe", "/r/fe");
  const r = await started(["a", "b"], { tabs: [fe] });
  const a = r.foreground();
  a.setLiveWatch(true);
  a.setAutonomy("auto");
  await a.runAction("0:0", dispatch("fe", "go"));
  assert.equal(fe.runs.length, 1);
  assert.equal(a.isWatching("1"), true);
  assert.equal(a.getSnapshot().watchingNow, 1);
  r.setForeground("b");
  await flush();
  finish(fe, "ok");
  await flush();
  assert.match(lastSent(r.clientOf("a")), WATCH_PING);
  assert.equal(r.clientOf("a").calls.length, 1);
  assert.equal(r.clientOf("b").calls.length, 0);
  assert.equal(a.getSnapshot().watchStep, 1);
  assert.equal(a.getSnapshot().watchingNow, 0);
  // The same report never pings twice.
  fe.set({});
  await flush();
  assert.equal(r.clientOf("a").calls.length, 1);
});

test("autonomy is per chat; a new chat starts with the last one set", async () => {
  const r = await started(["a"]);
  r.foreground().setAutonomy("auto");
  const b = r.newSession();
  assert.equal(b.getSnapshot().autonomy, "auto");
  b.setAutonomy("confirm");
  assert.equal(r.get("a").getSnapshot().autonomy, "auto");
});

test("setting a flag writes the chat's own key and the global one; a chat loads its own, then the global, then the defaults (S4)", async () => {
  const fe = fakeTab("1", "fe", "/r/fe");
  const local = { "octoshell.orchestrator": { autonomy: "auto", liveWatch: false }, "octoshell.orchestrator.b": { autonomy: "confirm", liveWatch: true } };
  const r = await started(["a", "b"], { tabs: [fe], local });
  const a = r.foreground();
  const b = r.get("b");
  // a has no key of its own: it reads the global pair. b reads its own.
  assert.deepEqual([a.getSnapshot().autonomy, a.getSnapshot().liveWatch], ["auto", false]);
  assert.deepEqual([b.getSnapshot().autonomy, b.getSnapshot().liveWatch], ["confirm", true]);
  a.setLiveWatch(true);
  const st = r.deps.storage.store;
  assert.deepEqual(st.get("octoshell.orchestrator.a"), { autonomy: "auto", liveWatch: true });
  assert.deepEqual(st.get("octoshell.orchestrator"), { autonomy: "auto", liveWatch: true });
  // The other chat keeps its own pair, in memory and in storage.
  assert.deepEqual([b.getSnapshot().autonomy, b.getSnapshot().liveWatch], ["confirm", true]);
  assert.deepEqual(st.get("octoshell.orchestrator.b"), { autonomy: "confirm", liveWatch: true });
  // Watch off in one chat no longer stops another chat's watch.
  r.setForeground("a");
  await a.runAction("0:0", dispatch("fe", "go"));
  assert.equal(a.isWatching("1"), true);
  b.setLiveWatch(false);
  assert.equal(a.isWatching("1"), true);
  assert.equal(a.getSnapshot().liveWatch, true);
  // Nothing stored at all: the defaults (confirm, watch off).
  const fresh = await started(["x"]);
  assert.deepEqual([fresh.foreground().getSnapshot().autonomy, fresh.foreground().getSnapshot().liveWatch], ["confirm", false]);
  // The old boolean still reads as Auto.
  const old = await started(["y"], { local: { "octoshell.orchestrator": { autoRun: true } } });
  assert.equal(old.foreground().getSnapshot().autonomy, "auto");
});

test("an auto-run reads the chat's own autonomy, not another chat's", async () => {
  const fe = fakeTab("1", "fe", "/r/fe");
  const r = await started(["a", "b"], { tabs: [fe] });
  r.get("b").setAutonomy("auto");
  const a = r.get("a");
  a.update((m) => [...m, asst(`Go.\n\`\`\`octo-actions\n${JSON.stringify([dispatch("fe", "go")])}\n\`\`\``)]);
  await flush();
  await flush();
  assert.equal(fe.runs.length, 0);
  assert.equal(a.getSnapshot().autonomy, "confirm");
});

test("deleting a chat removes its own flags key and leaves the global one", async () => {
  const r = await started(["a", "b"]);
  r.get("b").setAutonomy("auto");
  assert.ok(r.deps.storage.store.has("octoshell.orchestrator.b"));
  r.deleteSession("b");
  assert.equal(r.deps.storage.store.has("octoshell.orchestrator.b"), false);
  assert.deepEqual(r.deps.storage.store.get("octoshell.orchestrator"), { autonomy: "auto", liveWatch: false });
});

test("the watch set lives in memory only: no chat stores it, and a background chat keeps its own", async () => {
  const fe = fakeTab("1", "fe", "/r/fe");
  const be = fakeTab("2", "be", "/r/be");
  const r = await started(["a", "b"], { tabs: [fe, be] });
  const a = r.foreground();
  a.setLiveWatch(true);
  await a.runAction("0:0", dispatch("fe", "go"));
  r.setForeground("b");
  await a.runAction("0:1", dispatch("be", "go too"));
  assert.equal(a.isWatching("1"), true);
  assert.equal(a.isWatching("2"), true);
  assert.equal(r.get("b").isWatching("1"), false);
  r.setForeground("a");
  a.resetWatchSteps();
  a.userStopped("2");
  r.stopAll();
  // Nothing reads a stored watch set back (no launch resume), so nothing writes one.
  assert.equal(r.deps.storage.store.has("octoshell.watch"), false);
  assert.equal(r.deps.storage.writes.filter((k) => k === "octoshell.watch").length, 0);
});

test("launch removes the watch set an older build stored, once", async () => {
  const r = await started(["a"], { local: { "octoshell.watch": { ids: ["1"], steps: 3 } } });
  assert.equal(r.deps.storage.store.has("octoshell.watch"), false);
  assert.deepEqual(r.deps.storage.removes.filter((k) => k === "octoshell.watch"), ["octoshell.watch"]);
  await r.start(r.host);
  r.tabsChanged();
  assert.equal(r.deps.storage.removes.filter((k) => k === "octoshell.watch").length, 1);
});

test("only the chat in front selects a tab; a background chat's dispatch runs without taking focus", async () => {
  const fe = fakeTab("1", "fe", "/r/fe");
  const be = fakeTab("2", "be", "/r/be");
  // Each chat works on its own project (Task 4.4).
  const r = await started(["a", "b"], { tabsBySession: { a: [fe], b: [be] }, autonomy: "auto" });
  const b = r.get("b");
  await b.runAction("0:0", dispatch("be", "bg"));
  assert.deepEqual(be.runs.map((x) => x.prompt), ["bg"]);
  be.set({ agentBusy: false });
  await b.runAction("0:1", dispatch("be", "bg wt", { branch: "feat/x" }));
  assert.equal(r.host.createdTabs[0].runs.length, 1);
  // Auto-run in a background chat: a reply landing there runs its card, quietly.
  b.update((m) => [...m, asst(actionsBlock([{ action: "review", project: "be" }]))]);
  await flush();
  await flush();
  assert.equal(be.reviews, 1);
  assert.deepEqual(r.host.selected, []);
  await r.foreground().runAction("0:0", dispatch("fe", "front"));
  assert.deepEqual(r.host.selected, ["1"]);
});

test("Ask AI on a tab asks that tab's chat; Stop on a tab drops it from its chat's watch", async () => {
  const fe = fakeTab("1", "fe", "/r/fe");
  const be = fakeTab("2", "be", "/r/be");
  const r = await started(["a", "b"], { tabsBySession: { a: [fe], b: [be] } });
  const a = r.foreground();
  const b = r.get("b");
  // Live watch is per chat (Task 4.3): both chats turn it on.
  a.setLiveWatch(true);
  b.setLiveWatch(true);
  await a.runAction("0:0", dispatch("fe", "go"));
  await b.runAction("0:0", dispatch("be", "go too"));
  assert.equal(a.isWatching("1"), true);
  assert.equal(b.isWatching("2"), true);
  // A chat never follows another chat's agent (Task 4.4).
  assert.equal(b.isWatching("1"), false);
  await flush();
  assert.equal(a.getSnapshot().watchingNow, 1);
  assert.equal(b.getSnapshot().watchingNow, 1);
  fe.controller.onUserStopped();
  fe.controller.cancelAgent();
  await flush();
  assert.equal(a.isWatching("1"), false);
  assert.equal(a.getSnapshot().watchingNow, 0);
  assert.equal(b.isWatching("2"), true);
  assert.equal(r.clientOf("a").calls.length + r.clientOf("b").calls.length, 0);

  r.host.selected.length = 0;
  fe.controller.onAskAi({ status: "error", exitCode: 2, command: "npm test", outputText: "boom" });
  assert.match(lastSent(r.clientOf("a")), /^In project "fe" this command failed \(exit 2\)\. What went wrong and how do I fix it\?\n\n\$ npm test\nboom$/);
  assert.deepEqual(r.host.selected, ["1"]);
  r.setForeground("b");
  be.controller.onAskAi({ status: "done", exitCode: 0, command: "ls", outputText: "a b" });
  assert.match(lastSent(r.clientOf("b")), /^In project "be", explain this output:\n\n\$ ls\na b$/);
  assert.equal(r.clientOf("a").calls.length, 1);
  assert.deepEqual(r.host.selected, ["1", "2"]);
});

test("the memory recorder stores each finished turn once, however many chats are open", async () => {
  const fe = fakeTab("1", "fe", "/r/fe");
  const r = await started(["a", "b"], { tabs: [fe] });
  r.get("b");
  assert.deepEqual(r.liveIds().sort(), ["a", "b"]);
  const { startTurnRecorder } = await import("../../src/memory/turnRecorder.ts");
  const rec = startTurnRecorder(() => [fe], { on: () => true, remember: (m) => r.deps.remember(m) });
  rec.tabsChanged();
  fe.set({ agentBusy: true });
  await flush();
  finish(fe, "did it");
  await flush();
  assert.equal(r.deps.remembered.length, 1);
  assert.deepEqual(r.deps.remembered[0], { kind: "report", project: "fe", branch: null, cwd: "/r/fe", text: "did it", createdAt: 101 });
  // Another busy to idle edge with the same report stores nothing new.
  fe.set({ agentBusy: true });
  await flush();
  fe.set({ agentBusy: false });
  await flush();
  assert.equal(r.deps.remembered.length, 1);
  // A review verdict is stored once too.
  fe.setReview({ active: true, busy: false, verdict: { blocking: false, summary: "looks fine" } });
  fe.setReview({});
  await flush();
  assert.equal(r.deps.remembered.length, 2);
  assert.deepEqual(r.deps.remembered[1], { kind: "review", project: "fe", branch: null, cwd: "/r/fe", text: "Review PASSED: looks fine", meta: { blocking: false } });
  // Stopped: nothing more, and its listeners are gone.
  rec.stop();
  fe.set({ agentBusy: true });
  await flush();
  finish(fe, "after stop", 200);
  await flush();
  assert.equal(r.deps.remembered.length, 2);
});

test("all reviews passing pings the chat that owns the tabs once to offer QA", async () => {
  const fe = fakeTab("1", "fe", "/r/fe");
  const r = await started(["a", "b"], { tabs: [fe], settings: { reviewAgent: { enabled: true } }, aggregateReviews });
  r.get("b");
  fe.setReview({ active: true, busy: true, verdict: null });
  await flush();
  assert.equal(r.clientOf("a").calls.length, 0);
  fe.setReview({ busy: false, verdict: { blocking: false, summary: "fine" } });
  await flush();
  fe.setReview({});
  await flush();
  assert.equal(r.clientOf("a").calls.length, 1);
  assert.match(lastSent(r.clientOf("a")), /^👁 \(review agents\) All automated code reviews finished with NO blocking issues\./);
  assert.equal(r.clientOf("b").calls.length, 0);
  // A blocking verdict re-arms the gate and is announced once.
  fe.setReview({ verdict: { blocking: true, summary: "fe: SQL injection" } });
  fe.setReview({});
  await flush();
  assert.deepEqual(
    r.deps.notified.filter((n) => n.id === "reviewBlocking").map((n) => n.body),
    ["fe: SQL injection"],
  );
});

test("over the spend limit every busy agent is stopped once, and one message goes to the chat in front", async () => {
  const fe = fakeTab("1", "fe", "/r/fe", { agentBusy: true, agentTokens: { costUsd: 0.4 } });
  const be = fakeTab("2", "be", "/r/be", { agentBusy: true, agentTokens: { costUsd: 0.4 } });
  const idle = fakeTab("3", "docs", "/r/docs", { agentTokens: { costUsd: 0.1 } });
  const r = await started(["a", "b"], { tabs: [fe, be, idle], settings: { spendLimitUsd: 1 } });
  const b = r.get("b");
  assert.equal(r.liveIds().length, 2);
  await flush();
  assert.equal(fe.cancels + be.cancels, 0);
  fe.set({ agentTokens: { costUsd: 0.6 } });
  await flush();
  fe.set({});
  be.set({});
  await flush();
  assert.equal(fe.cancels, 1);
  assert.equal(be.cancels, 1);
  assert.equal(idle.cancels, 0);
  const brake = (s) => s.getSnapshot().messages.filter((m) => m.content.startsWith("🛑 You hit the session cost limit"));
  assert.deepEqual(brake(r.foreground()).map((m) => m.content), [
    "🛑 You hit the session cost limit ($1.00 / session, current $1.10). Stopped the orchestrator + agents. Raise or remove the limit in Settings to continue.",
  ]);
  assert.equal(brake(b).length, 0);
  // Raising the limit re-arms it.
  r.deps.setSettings({ spendLimitUsd: 5 });
  await flush();
  r.deps.setSettings({ spendLimitUsd: 1 });
  await flush();
  assert.equal(brake(r.foreground()).length, 2);
});

test("a continuation's reply ends the plan only in the chat that asked it", async () => {
  const fe = fakeTab("1", "fe", "/r/fe");
  const be = fakeTab("2", "be", "/r/be");
  const r = await started(["a", "b"], { tabs: [fe, be] });
  const a = r.foreground();
  const b = r.get("b");
  a.setLiveWatch(true);
  await a.runAction("0:0", dispatch("fe", "go"));
  await a.runAction("0:1", dispatch("be", "go too"));
  finish(fe, "fe done");
  await flush();
  assert.match(lastSent(r.clientOf("a")), WATCH_PING);
  // Another chat's reply with no actions doesn't end a's plan.
  b.update((m) => [...m, user("hi"), asst("All done, nothing to dispatch.")]);
  await flush();
  assert.equal(a.isWatching("1"), true);
  assert.equal(a.getSnapshot().watchStep, 1);
  // a's own reply with no actions, while be still runs: the watch stays.
  r.clientOf("a").reply(0, { reply: "Waiting on be." });
  await flush();
  assert.equal(a.isWatching("2"), true);
  assert.equal(a.getSnapshot().watchStep, 1);
  // be finishes: the next continuation's no-action reply ends the plan.
  finish(be, "be done");
  await flush();
  assert.equal(r.clientOf("a").calls.length, 2);
  r.clientOf("a").reply(1, { reply: "Everything is done." });
  await flush();
  assert.equal(a.isWatching("1"), false);
  assert.equal(a.isWatching("2"), false);
  assert.equal(a.getSnapshot().watchStep, 0);
  assert.equal(r.clientOf("b").calls.length, 0);
});

test("QA blocks still enter history once while live watch keeps the chat changing", async () => {
  const fe = fakeTab("1", "fe", "/r/fe");
  const r = await started(["a"], { tabs: [fe] });
  const a = r.foreground();
  const qa = r.deps.qa;
  const ids = [];
  const add = qa.add;
  qa.add = (p) => {
    const id = add(p);
    ids.push(id);
    return id;
  };
  a.setLiveWatch(true);
  a.update((m) => [...m, asst(qaBlock([{ title: "Login", project: "fe", whatToCheck: "it logs in" }]))]);
  await a.runAction("1:0", dispatch("fe", "go"));
  finish(fe, "one");
  await flush();
  r.clientOf("a").reply(0, { reply: actionsBlock([{ action: "dispatch", project: "fe", prompt: "more" }]) });
  await flush();
  await a.runAction("3:0", dispatch("fe", "more"));
  finish(fe, "two", 300);
  await flush();
  r.clientOf("a").reply(1, { reply: "done" });
  await flush();
  assert.equal(r.clientOf("a").calls.length, 2);
  assert.ok(ids.length > 3, `add ran ${ids.length} times`);
  assert.equal(new Set(ids).size, 1);
  assert.equal(qa.sessions.length, 1);
});

test("nothing starts at launch from a stored watch set, even with its agents idle and live watch on", async () => {
  const fe = fakeTab("1", "fe", "/r/fe");
  finish(fe, "finished while away");
  const r = await started(["a", "b"], { liveWatch: true, autonomy: "auto", local: { "octoshell.watch": { ids: ["1"], steps: 3 } } });
  r.get("b");
  const calls = () => [...r.deps.clients.values()].reduce((n, c) => n + c.calls.length, 0);
  r.host.list = [fe];
  r.tabsChanged();
  await flush();
  r.tabsChanged();
  fe.set({});
  await flush();
  assert.equal(calls(), 0);
  assert.equal(r.foreground().isWatching("1"), false);
  assert.equal(r.foreground().getSnapshot().watchStep, 0);
  assert.equal(fe.runs.length, 0);
});

test("launch offers no QA: review stores start empty, and only a review that finishes in this run asks", async () => {
  // A tab's review store is in memory only (ReviewAgentController starts
  // inactive and restores nothing), so at launch every tab reads as no review.
  const fe = fakeTab("1", "fe", "/r/fe");
  const be = fakeTab("2", "be", "/r/be");
  const r = await started(["a", "b"], { tabs: [fe, be], settings: { reviewAgent: { enabled: true } }, aggregateReviews });
  r.get("b");
  r.tabsChanged();
  fe.set({});
  await flush();
  const calls = () => [...r.deps.clients.values()].reduce((n, c) => n + c.calls.length, 0);
  assert.equal(calls(), 0);
  // A review that runs and passes now is what offers QA, once, in the chat in front.
  fe.setReview({ active: true, busy: true });
  await flush();
  assert.equal(calls(), 0);
  fe.setReview({ busy: false, verdict: { blocking: false, summary: "fine" } });
  await flush();
  assert.equal(calls(), 1);
  assert.match(lastSent(r.clientOf("a")), /^👁 \(review agents\)/);
});

test("the review handoff waits while the chat in front thinks, then asks once it stops", async () => {
  const fe = fakeTab("1", "fe", "/r/fe");
  const r = await started(["a"], { tabs: [fe], settings: { reviewAgent: { enabled: true } }, aggregateReviews });
  const a = r.foreground();
  const client = r.clientOf("a");
  a.send("busy", false);
  await flush();
  assert.equal(a.getSnapshot().thinking, true);
  fe.setReview({ active: true, busy: false, verdict: { blocking: false, summary: "fine" } });
  await flush();
  assert.equal(client.calls.length, 1);
  client.reply(0, { reply: "ok" });
  await flush();
  await flush();
  assert.equal(client.calls.length, 2);
  assert.match(lastSent(client), /^👁 \(review agents\) All automated code reviews finished with NO blocking issues\./);
  fe.setReview({});
  await flush();
  assert.equal(client.calls.length, 2);
});

test("Stop everything stops each chat's turn and watch, and each busy agent once", async () => {
  const fe = fakeTab("1", "fe", "/r/fe");
  const be = fakeTab("2", "be", "/r/be", { agentBusy: true });
  const r = await started(["a", "b"], { tabs: [fe, be] });
  const a = r.foreground();
  const b = r.get("b");
  a.setLiveWatch(true);
  await a.runAction("0:0", dispatch("fe", "go"));
  b.send("q", false);
  await flush();
  assert.equal(b.getSnapshot().thinking, true);
  r.stopAll();
  assert.equal(b.getSnapshot().thinking, false);
  assert.equal(a.isWatching("1"), false);
  assert.equal(fe.cancels, 1);
  assert.equal(be.cancels, 1);
  assert.equal(r.deps.storage.store.has("octoshell.watch"), false);
});

test("a plan resets the steps of the chat it goes to, and a new chat leaves the watch of the one it replaces running", async () => {
  const fe = fakeTab("1", "fe", "/r/fe");
  const r = await started(["a"], { tabs: [fe] });
  const a = r.foreground();
  a.setLiveWatch(true);
  await a.runAction("0:0", dispatch("fe", "go"));
  finish(fe, "done");
  await flush();
  assert.equal(a.getSnapshot().watchStep, 1);
  const { sendPlanToOrchestrator } = await import("../../src/strategy/orchestratorBridge.ts");
  sendPlanToOrchestrator({ text: "p", newChat: false });
  assert.equal(a.getSnapshot().watchStep, 0);
  assert.equal(a.isWatching("1"), true);
  sendPlanToOrchestrator({ text: "p2", newChat: true });
  // The chat behind keeps running (Task 4.4 ruling): its agent still pings it.
  assert.equal(a.isWatching("1"), true);
  assert.notEqual(r.foreground().id, "a");
});

test("only chats with an engine listen, each to its own tabs only, and a deleted chat stops listening", async () => {
  const fe = fakeTab("1", "fe", "/r/fe");
  const be = fakeTab("2", "be", "/r/be");
  const r = await started(["a", "b", "c"], { tabsBySession: { a: [fe], b: [be] } });
  // The registry's app-wide checks (controller + review), plus chat a's engine on its own tab.
  assert.equal(fe.subCount(), 3);
  assert.equal(be.subCount(), 2);
  r.get("b");
  // Chat b listens to its own tab, never to chat a's (Task 4.4).
  assert.equal(be.subCount(), 3);
  assert.equal(fe.subCount(), 3);
  r.deleteSession("b");
  assert.equal(be.subCount(), 2);
  // A closed tab is let go of.
  r.host.list = [];
  r.tabsChanged();
  assert.equal(fe.subCount(), 0);
  assert.equal(be.subCount(), 0);
});

test("a session on its own keeps today's single-panel behaviour", async () => {
  const fe = fakeTab("1", "fe", "/r/fe");
  const { s } = session({ tabs: [fe], liveWatch: true });
  s.tabsChanged();
  await s.runAction("0:0", dispatch("fe", "go"));
  assert.deepEqual(s.host.selected, ["1"]);
  assert.equal(s.isWatching("1"), true);
  s.dispose();
  assert.equal(fe.subCount(), 0);
});

// ---- Task 4.4 fix round 1: the QA offer goes to the chat that owns the tabs ----

test("a background chat's clean reviews offer QA to it, not to the chat in front; a block in one chat holds only its own offer", async () => {
  const fe = fakeTab("1", "fe", "/r/fe");
  const be = fakeTab("2", "be", "/r/be");
  const r = await started(["a", "b"], { tabsBySession: { a: [fe], b: [be] }, settings: { reviewAgent: { enabled: true } }, aggregateReviews });
  assert.equal(r.foreground().id, "a");
  r.get("b");
  // Chat a's review blocks; chat b's runs, then passes.
  fe.setReview({ active: true, busy: false, verdict: { blocking: true, summary: "fe: SQL injection" } });
  be.setReview({ active: true, busy: true, verdict: null });
  await flush();
  be.setReview({ busy: false, verdict: { blocking: false, summary: "fine" } });
  await flush();
  assert.equal(r.clientOf("a").calls.length, 0);
  assert.equal(r.clientOf("b").calls.length, 1);
  assert.match(lastSent(r.clientOf("b")), /^👁 \(review agents\) All automated code reviews finished with NO blocking issues\./);
  // Once per chat: another change asks nothing new.
  be.setReview({});
  await flush();
  assert.equal(r.clientOf("b").calls.length, 1);
  // The blocking notice is app-wide, once.
  assert.deepEqual(r.deps.notified.filter((n) => n.id === "reviewBlocking").map((n) => n.body), ["fe: SQL injection"]);
  // Chat a's offer comes once its own review is fixed.
  fe.setReview({ verdict: { blocking: false, summary: "fixed" } });
  await flush();
  assert.equal(r.clientOf("a").calls.length, 1);
  assert.equal(r.clientOf("b").calls.length, 1);
});

test("a chat's offer waits for its own turn to stop; another chat's emits run no checks for it", async () => {
  const be = fakeTab("2", "be", "/r/be");
  const r = await started(["a", "b"], { tabsBySession: { b: [be] }, settings: { reviewAgent: { enabled: true } }, aggregateReviews });
  const b = r.get("b");
  b.send("busy", false);
  await flush();
  be.setReview({ active: true, busy: false, verdict: { blocking: false, summary: "fine" } });
  await flush();
  assert.equal(r.clientOf("b").calls.length, 1);
  r.clientOf("b").reply(0, { reply: "ok" });
  await flush();
  await flush();
  assert.equal(r.clientOf("b").calls.length, 2);
  assert.match(lastSent(r.clientOf("b")), /^👁 \(review agents\)/);
  assert.equal(r.clientOf("a").calls.length, 0);
});

test("the memory recorder names a worktree's branch under the root Settings sets (fix 2)", async () => {
  const wt = fakeTab("1", "feat-x", "/r/fe--wt/feat-x");
  wt.worktree = { repoRoot: "/r/fe", parentId: "0" };
  // A worktree opened as a plain folder counts too; a plain repo doesn't.
  const plain = fakeTab("2", "feat-y", "/r/fe--wt/feat-y");
  const docs = fakeTab("3", "docs", "/r/docs");
  const remembered = [];
  const { startTurnRecorder } = await import("../../src/memory/turnRecorder.ts");
  const rec = startTurnRecorder(() => [wt, plain, docs], { on: () => true, remember: (m) => remembered.push(m), worktreeRoot: () => "../{repo}--wt" });
  rec.tabsChanged();
  wt.set({ agentBusy: true });
  plain.setReview({ active: true, busy: false, verdict: { blocking: false, summary: "ok" } });
  docs.setReview({ active: true, busy: false, verdict: { blocking: false, summary: "ok" } });
  await flush();
  finish(wt, "done");
  await flush();
  assert.deepEqual(remembered.map((m) => [m.kind, m.project, m.branch]), [["review", "feat-y", "feat-y"], ["review", "docs", null], ["report", "feat-x", "feat-x"]]);
  rec.stop();
});
