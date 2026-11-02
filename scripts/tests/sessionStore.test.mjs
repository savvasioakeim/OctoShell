// The per-chat session store: each chat's status and counts for the UI (Task 4.1).
import { test } from "node:test";
import assert from "node:assert/strict";
import { deriveStatus } from "../../src/sessions/sessionStatus.ts";
import { createSessionStore, sessionStore } from "../../src/sessions/sessionStore.ts";
import { asst, fakeTab, flush, row as chatRow, started } from "./fixtures/engineFakes.mjs";

const ag = (o = {}) => ({ busy: false, needsInput: false, waiting: false, blocked: false, ...o });
const row = (id, x = {}) => ({
  id,
  title: id,
  updatedAt: 1,
  status: "idle",
  counts: { agentsRunning: 0, agentsWaiting: 0, tabs: 0 },
  projects: [],
  tabIds: [],
  closed: [],
  activeTabId: null,
  live: false,
  ...x,
});
const block = (list) => `Next step.\n\`\`\`octo-actions\n${JSON.stringify(list)}\n\`\`\``;
const rowsOf = (r) => r.deps.sessions.getSnapshot().rows;
const rowOf = (r, id) => rowsOf(r).find((x) => x.id === id);

test("waiting beats thinking beats error beats idle", () => {
  assert.equal(deriveStatus({ thinking: true, lastTurnFailed: true, parked: false, pendingConfirms: 1, agents: [] }).status, "waiting");
  assert.equal(deriveStatus({ thinking: false, lastTurnFailed: true, parked: false, pendingConfirms: 0, agents: [ag({ busy: true })] }).status, "thinking");
  assert.equal(deriveStatus({ thinking: false, lastTurnFailed: true, parked: false, pendingConfirms: 0, agents: [] }).status, "error");
  assert.equal(deriveStatus({ thinking: false, lastTurnFailed: false, parked: false, pendingConfirms: 0, agents: [ag()] }).status, "idle");
});

test("counts", () =>
  assert.deepEqual(
    deriveStatus({ thinking: false, lastTurnFailed: false, parked: false, pendingConfirms: 0, agents: [ag({ busy: true }), ag({ needsInput: true }), ag()] }).counts,
    { agentsRunning: 1, agentsWaiting: 1, tabs: 3 },
  ));

test("a parked turn, a waiting or blocked agent, and an agent asking mid-turn all read as waiting", () => {
  const base = { thinking: false, lastTurnFailed: false, parked: false, pendingConfirms: 0, agents: [] };
  assert.equal(deriveStatus({ ...base, parked: true }).status, "waiting");
  assert.equal(deriveStatus({ ...base, agents: [ag({ waiting: true })] }).status, "waiting");
  assert.equal(deriveStatus({ ...base, agents: [ag({ blocked: true })] }).status, "waiting");
  // A busy agent with an approval open counts once, as waiting on you.
  assert.deepEqual(deriveStatus({ ...base, agents: [ag({ busy: true, needsInput: true })] }), {
    status: "waiting",
    counts: { agentsRunning: 0, agentsWaiting: 1, tabs: 1 },
  });
});

test("an unchanged row keeps the snapshot identity; a change makes a new one", () => {
  sessionStore.publish(row("a"));
  const s1 = sessionStore.getSnapshot();
  sessionStore.publish(row("a"));
  assert.equal(sessionStore.getSnapshot(), s1);
  sessionStore.publish({ ...row("a"), status: "thinking" });
  assert.notEqual(sessionStore.getSnapshot(), s1);
});

test("rows are newest first and the foreground is tracked", () => {
  sessionStore.publish({ ...row("b"), updatedAt: 9 });
  sessionStore.setForeground("b");
  assert.deepEqual([sessionStore.getSnapshot().rows[0].id, sessionStore.getSnapshot().foregroundId], ["b", "b"]);
});

test("counts compare field by field, lists by their ids", () => {
  const st = createSessionStore();
  const p = (id) => ({ id, name: id, cwd: `/r/${id}` });
  st.publish(row("a", { projects: [p("t1")], tabIds: ["t1"] }));
  const s1 = st.getSnapshot();
  st.publish(row("a", { projects: [p("t1")], tabIds: ["t1"], counts: { agentsRunning: 0, agentsWaiting: 0, tabs: 0 } }));
  assert.equal(st.getSnapshot(), s1);
  st.publish(row("a", { projects: [p("t1"), p("t2")], tabIds: ["t1", "t2"] }));
  assert.notEqual(st.getSnapshot(), s1);
  const s2 = st.getSnapshot();
  st.publish(row("a", { projects: [p("t1"), p("t2")], tabIds: ["t1", "t2"], counts: { agentsRunning: 1, agentsWaiting: 0, tabs: 2 } }));
  assert.notEqual(st.getSnapshot(), s2);
});

test("a row nobody changed keeps its object when another row changes; remove and foreground notify once", () => {
  const st = createSessionStore();
  let calls = 0;
  st.subscribe(() => calls++);
  st.publish(row("a", { updatedAt: 2 }));
  st.publish(row("b", { updatedAt: 1 }));
  const a = st.getSnapshot().rows[0];
  st.publish(row("b", { updatedAt: 1, title: "renamed" }));
  assert.equal(st.getSnapshot().rows[0], a);
  st.setForeground("a");
  st.setForeground("a");
  st.remove("zz");
  st.remove("b");
  assert.deepEqual(st.getSnapshot().rows.map((r) => r.id), ["a"]);
  assert.equal(calls, 5);
});

// ---- the registry publishes into the store (C10)

test("the registry publishes every chat's row, newest first, with the chat in front", async () => {
  const r = await started(["a", "b"]);
  const snap = r.deps.sessions.getSnapshot();
  assert.equal(snap.foregroundId, "a");
  assert.deepEqual(snap.rows.map((x) => [x.id, x.live, x.status]), [["a", true, "idle"], ["b", false, "idle"]]);
  assert.deepEqual(rowOf(r, "b").tabIds, []);
  // The registry's own list is read from the store.
  assert.deepEqual(r.getSnapshot().chats.map((c) => c.id), ["a", "b"]);
});

test("a background chat's message update with no list-level change publishes nothing", async () => {
  // A clock that stands still, so a message leaves updatedAt where it was.
  const rows = [chatRow("a", 1, 5, { title: "a0" }), chatRow("b", 1, 5, { title: "b0" })];
  const r = await started(["a", "b"], { rows, now: () => 5 });
  const b = r.get("b");
  await flush();
  const before = r.deps.sessions.getSnapshot();
  const list = r.getSnapshot();
  let calls = 0;
  r.deps.sessions.subscribe(() => calls++);
  let thinkingCalls = 0;
  r.subscribeThinking(() => thinkingCalls++);
  b.update((m) => [...m, asst("a reply with no card")]);
  b.updateActions((s) => ({ ...s, "7:0": "done" }));
  await flush();
  assert.equal(calls, 0);
  assert.equal(thinkingCalls, 0);
  assert.equal(r.deps.sessions.getSnapshot(), before);
  assert.equal(r.getSnapshot(), list);
});

test("with the clock moving, a background chat's message moves its row to the top", async () => {
  const r = await started(["a", "b"]);
  r.get("b").update((m) => [...m, asst("news")]);
  assert.deepEqual(rowsOf(r).map((x) => x.id), ["b", "a"]);
  assert.equal(r.deps.sessions.getSnapshot().foregroundId, "a");
});

test("an agent change in a tab updates its own chat's counts and status only; a tab emit that changes nothing publishes nothing", async () => {
  const fe = fakeTab("1", "fe", "/r/fe");
  // Chat a owns tab 1 (Task 4.3 scopes the counts); b owns nothing.
  const projects = { open: [{ id: "1", name: "fe", cwd: "/r/fe" }], closed: [] };
  const r = await started(["a", "b"], { tabs: [fe], rows: [chatRow("a", 1, 1000, { projects }), chatRow("b", 1, 990)] });
  await flush();
  assert.deepEqual(rowOf(r, "a").counts, { agentsRunning: 0, agentsWaiting: 0, tabs: 1 });
  assert.deepEqual(rowOf(r, "b").counts, { agentsRunning: 0, agentsWaiting: 0, tabs: 0 });
  const b0 = rowOf(r, "b");
  fe.set({ agentBusy: true });
  await flush();
  assert.equal(rowOf(r, "a").status, "thinking");
  assert.deepEqual(rowOf(r, "a").counts, { agentsRunning: 1, agentsWaiting: 0, tabs: 1 });
  // The other chat's row is untouched: same object, still idle.
  assert.equal(rowOf(r, "b"), b0);
  assert.equal(rowOf(r, "b").status, "idle");
  const s1 = r.deps.sessions.getSnapshot();
  fe.set({ agentActivity: "Reading a file" });
  await flush();
  assert.equal(r.deps.sessions.getSnapshot(), s1);
  fe.set({ agentBusy: false, agentNeedsInput: true });
  await flush();
  assert.deepEqual(rowsOf(r).map((x) => [x.id, x.status, x.counts.agentsWaiting]), [["a", "waiting", 1], ["b", "idle", 0]]);
});

test("an unconfirmed card makes its chat waiting; dismissing it settles the chat", async () => {
  const r = await started(["a", "b"]);
  const a = r.foreground();
  a.update((m) => [...m, asst(block([{ action: "dispatch", project: "fe", prompt: "go" }]))]);
  assert.equal(rowOf(r, "a").status, "waiting");
  assert.equal(rowOf(r, "b").status, "idle");
  a.dismissAction("1:0");
  assert.equal(rowOf(r, "a").status, "idle");
});

test("a stored chat with an open card reads as waiting before it has an engine", async () => {
  const card = asst(block([{ action: "dispatch", project: "fe", prompt: "go" }]));
  const rows = [chatRow("a", 1, 100), chatRow("b", 1, 50, { messages: [card] })];
  const r = await started(["a", "b"], { rows });
  assert.equal(rowOf(r, "b").live, false);
  assert.equal(rowOf(r, "b").status, "waiting");
});

test("a turn in a background chat reads as thinking, and a failed one as error", async () => {
  const r = await started(["a", "b"]);
  const b = r.get("b");
  let thinkingCalls = 0;
  r.subscribeThinking(() => thinkingCalls++);
  b.send("q", false);
  assert.equal(rowOf(r, "b").status, "thinking");
  assert.equal(r.anyThinking(), true);
  r.clientOf("b").fail(0, "boom");
  await flush();
  assert.equal(rowOf(r, "b").status, "error");
  assert.equal(r.anyThinking(), false);
  assert.equal(thinkingCalls, 2);
});

test("deleting a chat drops its row and the chat in front follows", async () => {
  const r = await started(["a", "b"]);
  r.deleteSession("a");
  const snap = r.deps.sessions.getSnapshot();
  assert.deepEqual(snap.rows.map((x) => x.id), ["b"]);
  assert.equal(snap.foregroundId, "b");
  const s = r.newSession();
  assert.deepEqual(r.deps.sessions.getSnapshot().rows.map((x) => x.id), [s.id, "b"]);
  assert.equal(r.deps.sessions.getSnapshot().foregroundId, s.id);
});

// ---- fix round 1

test("switching to an older chat leaves the list order alone; the stored row still gets the switch stamp", async () => {
  const r = await started(["a", "b"]);
  const before = r.row("b").updatedAt;
  r.setForeground("b");
  await flush();
  assert.deepEqual(rowsOf(r).map((x) => x.id), ["a", "b"]);
  assert.equal(r.deps.sessions.getSnapshot().foregroundId, "b");
  assert.ok(r.row("b").updatedAt > before);
  // Coming back to a doesn't move anything either.
  r.setForeground("a");
  assert.deepEqual(rowsOf(r).map((x) => x.id), ["a", "b"]);
});

test("deleting the chat in front brings forward the newest chat by activity, not launch order", async () => {
  const r = await started(["a", "b", "c"]);
  r.get("c").update((m) => [...m, asst("c is busy")]);
  assert.deepEqual(rowsOf(r).map((x) => x.id), ["c", "a", "b"]);
  r.deleteSession("a");
  assert.equal(r.foreground().id, "c");
  assert.equal(r.deps.sessions.getSnapshot().foregroundId, "c");
});

test("a new row that ties on time goes after the rows already there", () => {
  const st = createSessionStore();
  st.publish(row("x", { updatedAt: 1 }));
  st.publish(row("y", { updatedAt: 1 }));
  assert.deepEqual(st.getSnapshot().rows.map((r) => r.id), ["x", "y"]);
});

test("the registry imports no module that reaches persist.ts", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../../src/orchestrator/sessionRegistry.ts", import.meta.url), "utf8");
  assert.doesNotMatch(src, /^import \{[^}]*\} from "\.\.\/projects\/closedProjects/m);
});
