// The orchestrator's action cards and QA, run by the chat's own session (Task 3.3).
import { test } from "node:test";
import assert from "node:assert/strict";
import { asst, fakeTab, flush, row, session, started, user } from "./fixtures/engineFakes.mjs";

const block = (list) => `Next step.\n\`\`\`octo-actions\n${JSON.stringify(list)}\n\`\`\``;
const dispatchBlock = (project, prompt, extra = {}) => block([{ action: "dispatch", project, prompt, ...extra }]);
const qaBlock = (items) => `QA time.\n\`\`\`octo-qa\n${JSON.stringify(items)}\n\`\`\``;
const texts = (s) => s.getSnapshot().messages.map((m) => m.content);

test("auto mode runs each proposed action once; confirm mode runs none", async () => {
  const auto = session({ autonomy: "auto", tabs: [fakeTab("1", "fe", "/r/fe")] });
  auto.s.update(() => [asst(dispatchBlock("fe", "go"))]);
  await flush();
  await flush();
  assert.equal(auto.tabs[0].runs.length, 1);
  assert.equal(auto.tabs[0].runs[0].prompt, "go");
  assert.deepEqual(auto.tabs[0].runs[0].opts, { orchestrated: true });
  assert.equal(auto.s.getSnapshot().actionState["0:0"], "done");
  // Later changes to the chat look again, and find nothing new to run.
  auto.tabs[0].set({ agentBusy: false });
  auto.s.update((m) => [...m, user("thanks")]);
  await flush();
  assert.equal(auto.tabs[0].runs.length, 1);

  const conf = session({ autonomy: "confirm", tabs: [fakeTab("1", "fe", "/r/fe")] });
  conf.s.update(() => [asst(dispatchBlock("fe", "go"))]);
  await flush();
  await flush();
  assert.equal(conf.tabs[0].runs.length, 0);
  assert.equal(conf.s.getSnapshot().actionState["0:0"], undefined);
});

test("two runs of one card in the same tick dispatch once", async () => {
  const { s, tabs } = session({ tabs: [fakeTab("1", "fe", "/r/fe")] });
  const a = { kind: "dispatch", project: "fe", prompt: "go" };
  await Promise.all([s.runAction("0:0", a), s.runAction("0:0", a)]);
  assert.equal(tabs[0].runs.length, 1);
  assert.equal(s.getSnapshot().actionState["0:0"], "done");
});

test("a branch dispatch creates the worktree, runs there and selects it", async () => {
  const { s, host, deps } = session({ tabs: [fakeTab("1", "fe", "/r/fe")], liveWatch: true });
  await s.runAction("0:0", { kind: "dispatch", project: "fe", branch: "feat/x", prompt: "go" });
  assert.deepEqual(host.created, [["1", "feat/x"]]);
  const wt = host.createdTabs[0];
  assert.equal(host.selected.at(-1), wt.id);
  assert.deepEqual(wt.runs.map((r) => r.prompt), ["go"]);
  assert.deepEqual(wt.modes, ["agent"]);
  assert.equal(s.getSnapshot().actionState["0:0"], "done");
  // Live watch follows it, and the dispatch is remembered with the worktree's path.
  assert.equal(s.isWatching(wt.id), true);
  assert.deepEqual(deps.remembered, [
    { kind: "dispatch", project: "fe", branch: "feat/x", cwd: "/r/fe/.octoshell/worktrees/feat-x", text: "Task dispatched to feat-x:\ngo" },
  ]);
});

test("a worktree that can't be made fails the card with git's reason", async () => {
  const { s } = session({ tabs: [fakeTab("1", "fe", "/r/fe")] });
  s.host.createWorktree = async () => ({ error: "already exists" });
  await s.runAction("0:0", { kind: "dispatch", project: "fe", branch: "feat/x", prompt: "go" });
  assert.equal(s.getSnapshot().actionState["0:0"], "error");
  assert.equal(s.getSnapshot().actionErr["0:0"], `couldn't create worktree "feat/x" in fe: already exists`);
});

test("a busy agent fails the card with today's reason", async () => {
  const { s, tabs } = session({ tabs: [fakeTab("1", "fe", "/r/fe", { agentBusy: true })] });
  await s.runAction("0:0", { kind: "dispatch", project: "fe", prompt: "go" });
  assert.equal(tabs[0].runs.length, 0);
  assert.equal(s.getSnapshot().actionState["0:0"], "error");
  assert.match(s.getSnapshot().actionErr["0:0"], /is still busy — stop it, then retry/);
  assert.equal(s.getSnapshot().actionErr["0:0"], `the agent in "fe" is still busy — stop it, then retry.`);
  // A card that fails is never saved as running.
  assert.equal(s.toRow().actionState["0:0"], "error");
});

test("cancel stops every tab on that worktree; review asks for a review", async () => {
  const base = fakeTab("1", "fe", "/r/fe");
  const w1 = fakeTab("2", "feat-x", "/r/fe/.octoshell/worktrees/feat-x", { agentBusy: true });
  const w2 = fakeTab("3", "feat-x", "/r/fe/.octoshell/worktrees/feat-x", { agentBusy: true });
  const { s, host } = session({ tabs: [base, w1, w2] });
  await s.runAction("0:0", { kind: "cancel", project: "fe", branch: "feat/x" });
  assert.equal(w1.cancels, 1);
  assert.equal(w2.cancels, 1);
  assert.equal(base.cancels, 0);
  assert.equal(s.getSnapshot().actionState["0:0"], "done");
  await s.runAction("0:1", { kind: "review", project: "fe" });
  assert.equal(base.reviews, 1);
  assert.equal(w1.reviews + w2.reviews, 0);
  assert.equal(host.selected.at(-1), "1");
  assert.equal(s.getSnapshot().actionState["0:1"], "done");
});

test("the duplicate check reads the agent's busy state live, at the moment the card runs", async () => {
  const fe = fakeTab("1", "fe", "/r/fe");
  const { s } = session({ tabs: [fe] });
  const a = { kind: "dispatch", project: "fe", prompt: "go" };
  await s.runAction("0:0", a);
  assert.equal(fe.runs.length, 1);
  // runAgent made the agent busy just now: the same brief is refused as running.
  await s.runAction("1:0", a);
  assert.match(s.getSnapshot().actionErr["1:0"], /^this exact task went to "fe" .* and is still running\. Send a different brief if more is needed\.$/);
  // It finished meanwhile: the next try reads that too.
  fe.set({ agentBusy: false });
  await s.runAction("2:0", a);
  assert.match(s.getSnapshot().actionErr["2:0"], /and has reported \(see its report\)\./);
  assert.equal(fe.runs.length, 1);
});

test("over the spend limit a dispatch is refused, and a cancel still goes through", async () => {
  const fe = fakeTab("1", "fe", "/r/fe", { agentBusy: true, agentTokens: { input: 1, output: 1, costUsd: 3 } });
  const { s } = session({ tabs: [fe], settings: { spendLimitUsd: 2 } });
  await s.runAction("0:0", { kind: "dispatch", project: "fe", prompt: "go" });
  assert.equal(s.getSnapshot().actionErr["0:0"], "session cost limit reached — raise it in Settings, then retry.");
  await s.runAction("0:1", { kind: "cancel", project: "fe" });
  assert.equal(fe.cancels, 1);
});

test("dismissing a card marks it dismissed, and Auto never runs it", async () => {
  const fe = fakeTab("1", "fe", "/r/fe");
  const { s } = session({ tabs: [fe] });
  s.update(() => [asst(dispatchBlock("fe", "go"))]);
  s.dismissAction("0:0");
  assert.equal(s.getSnapshot().actionState["0:0"], "dismissed");
  assert.equal(s.toRow().actionState["0:0"], "dismissed");
  await flush();
  assert.equal(fe.runs.length, 0);
});

test("switching to Auto runs the newest reply's open cards, as the toggle does today", async () => {
  const fe = fakeTab("1", "fe", "/r/fe");
  const { s, deps } = session({ tabs: [fe] });
  s.update(() => [asst(dispatchBlock("fe", "go"))]);
  await flush();
  assert.equal(fe.runs.length, 0);
  s.setAutonomy("auto");
  await flush();
  assert.equal(fe.runs.length, 1);
  assert.deepEqual(deps.flagWrites, [{ autonomy: "auto", liveWatch: false }]);
});

test("a reply that landed mid-turn above a queued message auto-runs too", async () => {
  const fe = fakeTab("1", "fe", "/r/fe");
  const { s, client } = session({ tabs: [fe], autonomy: "auto", live: true });
  s.send("a", false);
  await flush();
  s.send("b", false);
  await flush();
  s.onMidTurnReply(client.lastReq(), dispatchBlock("fe", "mid"));
  await flush();
  await flush();
  assert.deepEqual(fe.runs.map((r) => r.prompt), ["mid"]);
});

test("each chat auto-runs its own 0:0 card once, and a chat opened later doesn't re-run its history", async () => {
  const fe = fakeTab("1", "fe", "/r/fe");
  const be = fakeTab("2", "be", "/r/be");
  const ce = fakeTab("3", "ce", "/r/ce");
  const stored = [
    row("a", 1, 1000),
    row("b", 1, 990),
    // A reply from an earlier run, never confirmed.
    row("c", 0, 980, { messages: [user("c0"), asst(dispatchBlock("fe", "old"))] }),
  ];
  // Each chat dispatches to its own project (Task 4.4).
  const r = await started(["a", "b", "c"], { rows: stored, tabsBySession: { a: [fe], b: [be], c: [ce] }, autonomy: "auto" });
  const a = r.get("a");
  const b = r.get("b");
  a.update((m) => [...m, asst(dispatchBlock("fe", "for a"))]);
  b.update((m) => [...m, asst(dispatchBlock("be", "for b"))]);
  await flush();
  await flush();
  // Same key "1:0" in both chats: each ran its own card.
  assert.deepEqual(fe.runs.map((x) => x.prompt), ["for a"]);
  assert.deepEqual(be.runs.map((x) => x.prompt), ["for b"]);
  assert.equal(a.getSnapshot().actionState["1:0"], "done");
  assert.equal(b.getSnapshot().actionState["1:0"], "done");
  // Another change in either chat runs nothing again.
  fe.set({ agentBusy: false });
  be.set({ agentBusy: false });
  a.update((m) => [...m, user("next")]);
  b.dismissAction("9:9");
  await flush();
  assert.equal(fe.runs.length, 1);
  assert.equal(be.runs.length, 1);
  // Chat c is opened now: its old card stays unconfirmed.
  r.setForeground("c");
  await flush();
  await flush();
  assert.deepEqual(fe.runs.map((x) => x.prompt), ["for a"]);
  assert.equal(r.get("c").getSnapshot().actionState["1:0"], undefined);
  // A reply that lands in it from now on does run.
  r.get("c").update((m) => [...m, asst(dispatchBlock("ce", "for c"))]);
  await flush();
  await flush();
  assert.deepEqual(ce.runs.map((x) => x.prompt), ["for c"]);
  assert.deepEqual(be.runs.map((x) => x.prompt), ["for b"]);
});

test("the chat in front adopting a longer stored copy at launch runs none of its cards", async () => {
  const fe = fakeTab("1", "fe", "/r/fe");
  const local = { "octoshell.assistant.sessions": [row("a", 1, 1000)] };
  const stored = [row("a", 0, 1000, { messages: [user("a0"), asst(dispatchBlock("fe", "old"))] })];
  const r = await started([], { local, rows: stored, tabs: [fe], autonomy: "auto" });
  await flush();
  await flush();
  assert.equal(r.foreground().getSnapshot().messages.length, 2);
  assert.equal(fe.runs.length, 0);
});

test("QA blocks go into QA history as they arrive, once each", async () => {
  const { s, deps } = session();
  const item = { title: "Login", project: "fe", branch: "feat/x", whatToCheck: "it logs in" };
  const reply = qaBlock([item]);
  s.update(() => [user("q"), asst(reply)]);
  await flush();
  assert.equal(deps.qa.sessions.length, 1);
  assert.equal(deps.qa.sessions[0].key, `k:${reply}`);
  assert.equal(deps.qa.sessions[0].items[0].title, "Login");
  s.update((m) => [...m, user("more")]);
  await flush();
  assert.equal(deps.qa.sessions.length, 1);
});

test("a user message last is no reply: only the reply to a watch continuation can end the plan", async () => {
  const fe = fakeTab("1", "fe", "/r/fe");
  const { s, client } = session({ tabs: [fe], liveWatch: true });
  s.tabsChanged();
  await s.runAction("0:0", { kind: "dispatch", project: "fe", prompt: "go" });
  fe.set({
    agentBusy: false,
    blocks: [
      { id: "u", kind: "agentText", role: "user", text: "go", startedAt: 100 },
      { id: "r", kind: "agentText", role: "assistant", text: "done", startedAt: 101 },
    ],
  });
  await flush();
  assert.match(texts(s).at(-1), /^👁 \(live watch\)/);
  // The continuation and a message after it are user lines: nothing ends the plan.
  s.update((m) => [...m, user("again")]);
  await flush();
  assert.equal(s.isWatching("1"), true);
  assert.equal(s.getSnapshot().watchStep, 1);
  // Its reply, proposing nothing, with nothing running: the plan is complete.
  client.reply(0, { reply: "All done." });
  await flush();
  assert.equal(s.isWatching("1"), false);
  assert.equal(s.getSnapshot().watchStep, 0);
});

test("finishing QA groups the fixes per tab into one dispatch and posts the summary", async () => {
  const wt = fakeTab("1", "feat-x", "/r/fe/.octoshell/worktrees/feat-x");
  const { s, deps } = session({ tabs: [wt], liveWatch: true });
  const items = [
    { id: "i1", title: "Login", project: "fe", branch: "feat/x", whatToCheck: "it logs in" },
    { id: "i2", title: "Logout", project: "fe", branch: "feat/x", steps: ["click out", "see login"] },
  ];
  s.startQa(items);
  await flush();
  assert.equal(deps.qa.opened.length, 1);
  const qaId = deps.qa.sessions[0].id;
  const results = [
    { id: "i1", verdict: "decline", notes: "button dead" },
    { id: "i2", verdict: "decline", notes: "" },
  ];
  deps.qa.opened[0].handlers.onClosed(results);
  assert.equal(wt.runs.length, 1);
  assert.match(wt.runs[0].prompt, /^QA produced 2 fixes — do ALL of them:\n\n1\. The feature "Login" did NOT pass QA\. Problem: button dead\./);
  assert.match(wt.runs[0].prompt, /2\. The feature "Logout" did NOT pass QA\. Fix it completely\. What was being checked: 1\) click out 2\) see login$/);
  assert.deepEqual(deps.qa.get(qaId).results, results);
  const last = texts(s).at(-1);
  assert.ok(last.startsWith("🔍 _(automated system note"), last);
  assert.match(last, /- \*\*Login\*\* — ✗ decline · note: button dead/);
  assert.match(last, /🚀 Dispatched fixes: Login, Logout\./);
  assert.equal(s.isWatching("1"), true);
});

test("a clean approve removes its worktree through Remove when auto-clean is on", async () => {
  const wt = fakeTab("1", "feat-x", "/r/fe/.octoshell/worktrees/feat-x");
  const { s, deps, host } = session({ tabs: [wt], settings: { workspace: { orchestratorWorktrees: true, autoClean: "onApprove" } } });
  s.startQa([{ id: "i1", title: "Login", project: "fe", branch: "feat/x", whatToCheck: "x" }]);
  await flush();
  deps.qa.opened[0].handlers.onClosed([{ id: "i1", verdict: "approve" }]);
  assert.deepEqual(host.removed, ["1"]);
  assert.match(texts(s).at(-1), /🧹 Cleaned up worktrees: Login\./);
  assert.equal(wt.runs.length, 0);
});

test("QA starts the feature's server from its tab, prefers the pinned dev command, and stops it on close", async () => {
  const wt = fakeTab("1", "feat-x", "/r/fe/.octoshell/worktrees/feat-x");
  const { s, deps } = session({ tabs: [wt], projectDev: (cwd) => (cwd.includes("feat-x") ? "npm run dev:pinned" : undefined) });
  const item = { id: "i1", title: "Login", project: "fe", branch: "feat/x", startCommand: "npm run dev", whatToCheck: "x" };
  s.startQa([item]);
  await flush();
  const h = deps.qa.opened[0].handlers;
  const out = await h.onStartServer(item, "frontend");
  assert.deepEqual(deps.services.started, [{ name: "feat-x", cwd: wt.controller.getCwd(), command: "npm run dev:pinned", startedBy: "QA" }]);
  assert.equal(out.url, "http://localhost:5001");
  assert.equal(out.warning, undefined);
  await assert.rejects(h.onStartServer({ ...item, project: "zz", branch: "nope" }, "frontend"), {
    message: `No open project/worktree for "zz" (branch "nope"). Open it in OctoShell, then retry.`,
  });
  await assert.rejects(h.onStartServer(item, "backend"), { message: "This item has no backend configured." });
  h.onClosed([]);
  assert.deepEqual(deps.services.stopped, ["svc1"]);
  assert.match(texts(s).at(-1), /QA finished:\n- \(no results\)$/);
});
