import { test } from "node:test";
import assert from "node:assert/strict";
import { SessionRegistry } from "../../src/orchestrator/sessionRegistry.ts";
import { orchestratorControl } from "../../src/strategy/orchestratorBridge.ts";
import { fakeDeps, fakeHost, fakeTab, flush, lastSaved, row, started, user, asst, LEGACY } from "./fixtures/engineFakes.mjs";

const texts = (s) => s.getSnapshot().messages.map((m) => m.content);

test("start merges stored chats as today and puts the newest in front", async () => {
  const deps = fakeDeps({ rows: [row("a", 3, 100), row("b", 2, 200), row("c", 0, 300)] });
  const r = new SessionRegistry(deps);
  await r.start(fakeHost());
  assert.equal(r.getSnapshot().foregroundId, "b");
  assert.deepEqual(r.getSnapshot().chats.map((c) => c.id), ["b", "a"]);
  // The empty chat is dropped and its row deleted, as the merge did in AiSidebar.
  assert.deepEqual(deps.deleted, ["c"]);
});

test("a new session starts empty, goes in front and is saved", async () => {
  const deps = fakeDeps({ rows: [row("a", 1, 1)] });
  const r = new SessionRegistry(deps);
  await r.start(fakeHost());
  const s = r.newSession();
  assert.equal(r.getSnapshot().foregroundId, s.id);
  assert.equal(s.getSnapshot().messages.length, 0);
  assert.ok(deps.saved.some((c) => c.id === s.id));
  assert.deepEqual(r.getSnapshot().chats.map((c) => c.id), [s.id, "a"]);
});

test("writing into a chat that is no longer in front leaves the chat on screen alone (H3)", async () => {
  const r = await started(["a", "b"]);
  const a = r.foreground();
  assert.equal(a.id, "a");
  r.setForeground("b");
  a.update((m) => [...m, asst("late")]);
  assert.notEqual(r.foreground().getSnapshot().messages.at(-1)?.content, "late");
  assert.equal(a.getSnapshot().messages.at(-1).content, "late");
});

test("each chat's stored row keeps its own messages after a mid-turn switch (H3 overwrite)", async () => {
  const r = await started(["a", "b"]);
  const a = r.foreground();
  a.update((m) => [...m, user("ask")]);
  r.setForeground("b");
  r.foreground().update((m) => [...m, asst("b-reply")]);
  a.update((m) => [...m, asst("a-reply")]);
  await flush();
  assert.deepEqual(lastSaved(r.deps, "a").messages.map((m) => m.content), ["a0", "ask", "a-reply"]);
  assert.deepEqual(lastSaved(r.deps, "b").messages.map((m) => m.content), ["b0", "b-reply"]);
  // No save of either row ever held the other chat's messages.
  for (const c of r.deps.saved) {
    const other = c.id === "a" ? "b" : "a";
    assert.ok(!c.messages.some((m) => m.content.startsWith(other)), `${c.id} saved with ${other}'s messages`);
  }
  // The rows read back as written.
  assert.deepEqual(r.row("a").messages.map((m) => m.content), ["a0", "ask", "a-reply"]);
  assert.deepEqual(r.row("b").messages.map((m) => m.content), ["b0", "b-reply"]);
});

test("deleting the chat in front falls back to the newest; deleting the last leaves one empty chat", async () => {
  const r = await started(["a", "b"]);
  r.deleteSession("a");
  assert.equal(r.getSnapshot().foregroundId, "b");
  assert.deepEqual(r.getSnapshot().chats.map((c) => c.id), ["b"]);
  r.deleteSession("b");
  assert.equal(r.getSnapshot().chats.length, 1);
  assert.notEqual(r.getSnapshot().foregroundId, "b");
  assert.equal(r.foreground().getSnapshot().messages.length, 0);
  assert.deepEqual(r.deps.deleted, ["a", "b"]);
  assert.ok(r.deps.saved.some((c) => c.id === r.getSnapshot().foregroundId));
});

test("a deleted chat's late reply is not written back", async () => {
  const r = await started(["a", "b"]);
  const a = r.foreground();
  r.deleteSession("a");
  const before = r.deps.saved.length;
  a.update((m) => [...m, asst("late")]);
  await flush();
  assert.equal(r.deps.saved.slice(before).filter((c) => c.id === "a").length, 0);
  assert.equal(r.row("a"), undefined);
});

test("only a chat that came to the front has an engine (S2)", async () => {
  const r = await started(["a", "b", "c"]);
  assert.deepEqual(r.liveIds(), ["a"]);
  assert.equal(r.row("c").messages[0].content, "c0");
  r.setForeground("b");
  assert.deepEqual(r.liveIds().sort(), ["a", "b"]);
});

test("switching saves the chat brought to the front with a fresh time, so a restart lands on it", async () => {
  const r = await started(["a", "b"]);
  const before = r.row("b").updatedAt;
  r.setForeground("b");
  await flush();
  assert.ok(lastSaved(r.deps, "b").updatedAt > before);
  assert.equal(r.setForeground("zz"), false);
});

test("nothing is written before the stored chats are read", async () => {
  let release;
  const gate = new Promise((res) => (release = res));
  const deps = fakeDeps({ rows: [row("a", 2, 100)] });
  const load = deps.loadChats;
  deps.loadChats = async () => { await gate; return load(); };
  const r = new SessionRegistry(deps);
  const done = r.start(fakeHost());
  r.foreground().update((m) => [...m, user("typed early")]);
  await flush();
  assert.equal(deps.saved.length, 0);
  release();
  await done;
  await flush();
  // The placeholder that was typed into is kept, stays in front and is saved.
  const id = r.getSnapshot().foregroundId;
  assert.notEqual(id, "a");
  assert.deepEqual(r.getSnapshot().chats.map((c) => c.id).sort(), [id, "a"].sort());
  assert.deepEqual(lastSaved(deps, id).messages.map((m) => m.content), ["typed early"]);
  assert.ok(lastSaved(deps, "a"));
});

test("the chat in front takes a longer stored copy at launch while other chats wait in the list", async () => {
  // The legacy key holds a shorter copy of the front chat (it's rewritten every turn).
  const deps = fakeDeps({ rows: [row("a", 3, 300), row("b", 1, 200)], local: { [LEGACY.sessions]: [row("a", 1, 300), row("b", 1, 200)] } });
  const r = new SessionRegistry(deps);
  await r.start(fakeHost());
  assert.equal(r.getSnapshot().foregroundId, "a");
  assert.deepEqual(r.getSnapshot().chats.map((c) => c.id), ["a", "b"]);
  assert.equal(r.foreground().getSnapshot().messages.length, 3);
  r.foreground().update((m) => [...m, user("after")]);
  await flush();
  assert.equal(lastSaved(deps, "a").messages.length, 4);
  assert.equal(deps.storage.store.has(LEGACY.sessions), false);
});

test("an unavailable database leaves the local chats as they are", async () => {
  const deps = fakeDeps({ rows: null, local: { [LEGACY.sessions]: [row("x", 2, 5)] } });
  const r = new SessionRegistry(deps);
  await r.start(fakeHost());
  assert.equal(r.getSnapshot().foregroundId, "x");
  assert.equal(deps.saved.length, 0);
  // It writes once a change comes in.
  r.foreground().update((m) => [...m, asst("hi")]);
  await flush();
  assert.equal(lastSaved(deps, "x").messages.length, 3);
});

test("the localStorage chats move into the database, keeping the longer copy, then the keys go", async () => {
  const deps = fakeDeps({
    rows: [row("a", 1, 100)],
    local: { [LEGACY.sessions]: [row("a", 4, 50), row("l", 1, 60)], [LEGACY.single]: [user("old")] },
  });
  const r = new SessionRegistry(deps);
  await r.start(fakeHost());
  await flush();
  assert.equal(r.row("a").messages.length, 4);
  assert.deepEqual(r.getSnapshot().chats.map((c) => c.id).sort(), ["a", "l"]);
  assert.ok(lastSaved(deps, "a") && lastSaved(deps, "l"));
  assert.equal(deps.storage.store.has(LEGACY.sessions), false);
  assert.equal(deps.storage.store.has(LEGACY.single), false);
});

test("a first run on an empty database writes the legacy single chat and drops the sessions key", async () => {
  const deps = fakeDeps({ rows: [], local: { [LEGACY.single]: [user("old q"), asst("old a")], [LEGACY.actions]: { "1:0": "done" } } });
  const r = new SessionRegistry(deps);
  await r.start(fakeHost());
  const fg = r.foreground().getSnapshot();
  assert.deepEqual(fg.messages.map((m) => m.content), ["old q", "old a"]);
  assert.deepEqual(fg.actionState, { "1:0": "done" });
  assert.equal(fg.title, "old q");
  assert.ok(lastSaved(deps, fg.id));
});

test("rows read back without in-flight action marks or queued marks", async () => {
  const deps = fakeDeps({ rows: [row("a", 1, 100, { messages: [user("q", { id: "u", queued: true })], actionState: { "0:0": "done" } })] });
  const r = new SessionRegistry(deps);
  await r.start(fakeHost());
  const a = r.foreground();
  assert.equal(a.getSnapshot().messages[0].queued, undefined);
  a.updateActions((s) => ({ ...s, "0:1": "running" }));
  assert.equal(a.getSnapshot().actionState["0:1"], "running");
  assert.deepEqual(a.toRow().actionState, { "0:0": "done" });
});

test("an update that changes nothing does not save", async () => {
  const r = await started(["a"]);
  await flush();
  const n = r.deps.saved.length;
  r.foreground().update((m) => m);
  await flush();
  assert.equal(r.deps.saved.length, n);
});

test("the phone sees which chat is in front, switches by id and starts new chats", async () => {
  const fe = fakeTab("1", "fe", "/r/fe");
  const r = await started(["a", "b"], { tabsBySession: { b: [fe] }, liveWatch: true });
  const c = orchestratorControl();
  assert.equal(c.view().chats.find((x) => x.active).id, r.getSnapshot().foregroundId);
  assert.deepEqual(c.view().messages.map((m) => m.content), ["a0"]);
  assert.equal(c.switchChat("zz"), false);
  assert.equal(c.switchChat("b"), true);
  assert.equal(r.getSnapshot().foregroundId, "b");
  const b = r.get("b");
  await b.runAction("0:0", { kind: "dispatch", project: "fe", prompt: "go" });
  assert.equal(b.isWatching("1"), true);
  c.newChat();
  assert.equal(r.getSnapshot().chats.length, 3);
  assert.equal(r.getSnapshot().foregroundId, c.view().chats.find((x) => x.active).id);
  // The chat the new one replaced in front keeps following its agents (Task 4.4).
  assert.equal(b.isWatching("1"), true);
});

test("a request naming a chat goes to it, otherwise to the chat in front", async () => {
  const r = await started(["a", "b"]);
  assert.equal(r.route("b").id, "b");
  assert.equal(r.route("zz").id, "a");
  assert.equal(r.route(undefined).id, "a");
});

test("the chat list updates its title when the first message comes in", async () => {
  const r = await started(["a"]);
  const s = r.newSession();
  let calls = 0;
  r.subscribe(() => calls++);
  s.update(() => [user("hello there")]);
  assert.ok(calls > 0);
  assert.equal(r.getSnapshot().chats.find((c) => c.id === s.id).title, "hello there");
});

// M5: only a card the user can still answer reads as waiting.
const CARD = "Do it.\n```octo-actions\n" + '[{"action":"dispatch","project":"a","prompt":"p"}]' + "\n```";
const statusOfRow = (deps, id) => deps.sessions.getSnapshot().rows.find((x) => x.id === id).status;

test("an old unconfirmed card before a newer user message is not waiting", async () => {
  const deps = fakeDeps({ rows: [row("a", 0, 100, { messages: [user("q"), asst(CARD), user("moved on"), asst("fine")] })] });
  const r = new SessionRegistry(deps);
  await r.start(fakeHost());
  assert.notEqual(statusOfRow(deps, "a"), "waiting");
});

test("a fresh unconfirmed card after the last user message is waiting", async () => {
  const deps = fakeDeps({ rows: [row("a", 0, 100, { messages: [user("q"), asst(CARD)] })] });
  const r = new SessionRegistry(deps);
  await r.start(fakeHost());
  assert.equal(statusOfRow(deps, "a"), "waiting");
});
