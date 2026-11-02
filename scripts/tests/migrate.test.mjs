import { test } from "node:test";
import assert from "node:assert/strict";
import { migrateToSessions } from "../../src/sessions/migrate.ts";
import { mergeStoredChats, parseChatRows } from "../../src/orchestrator/chatState.ts";
import { SessionRegistry } from "../../src/orchestrator/sessionRegistry.ts";
import { fakeDeps, fakeHost, flush, lastSaved, row, LEGACY, PROJECT_KEYS } from "./fixtures/engineFakes.mjs";

const u = (c) => ({ role: "user", content: c });
const chat = (id, n, at, x = {}) => ({ id, title: id, updatedAt: at, messages: Array.from({ length: n }, (_, i) => u(`${id}${i}`)), actionState: {}, ...x });
const p = (id, cwd, parentId) => (parentId ? { id, name: id, cwd, worktree: { repoRoot: "/r", parentId } } : { id, name: id, cwd });
const id = () => "new-id";

/** Every tab id a chat owns, open or closed. */
const owned = (c) => [...(c.projects?.open ?? []).map((x) => x.id), ...(c.projects?.closed ?? []).flatMap((e) => [e.root.id, ...e.worktrees.map((w) => w.id)])];
const owners = (chats, tab) => chats.filter((c) => owned(c).includes(tab)).map((c) => c.id);

// ---------------------------------------------------------------- the pure move

test("today's tabs go to the newest chat; the others get none; no messages change", () => {
  const input = [chat("old", 3, 1), chat("new", 2, 9)];
  const { chats, changed } = migrateToSessions(input, [p("t1", "/a"), p("t2", "/b")], [], 10, id);
  const n = chats.find((c) => c.id === "new");
  assert.deepEqual(n.projects.open.map((x) => x.id), ["t1", "t2"]);
  assert.equal(n.activeTabId, "t1");
  const o = chats.find((c) => c.id === "old");
  assert.deepEqual(o.projects, { open: [], closed: [] });
  assert.equal(o.messages.length, 3);
  // The very same message arrays: nothing in them was copied or touched.
  assert.equal(o.messages, input[0].messages);
  assert.equal(n.messages, input[1].messages);
  assert.deepEqual(changed.sort(), ["new", "old"]);
});

test("no chats at all: one is made to hold the tabs", () => {
  const { chats, changed } = migrateToSessions([], [p("t1", "/a")], [], 10, () => "fresh");
  assert.equal(chats.length, 1);
  assert.equal(chats[0].id, "fresh");
  assert.equal(chats[0].projects.open.length, 1);
  assert.equal(chats[0].activeTabId, "t1");
  assert.equal(chats[0].updatedAt, 10);
  assert.deepEqual(chats[0].messages, []);
  assert.deepEqual(changed, ["fresh"]);
});

test("no chats and no tabs: nothing is made", () => assert.deepEqual(migrateToSessions([], [], [], 10, id), { chats: [], changed: [] }));

test("repeated folders collapse, first wins", () =>
  assert.deepEqual(migrateToSessions([chat("a", 1, 1)], [p("t1", "/a"), p("t2", "/a")], [], 1, id).chats[0].projects.open.map((x) => x.id), ["t1"]));

test("an empty newest chat that now owns tabs survives the empty-chat sweep", () => {
  const { chats } = migrateToSessions([chat("a", 2, 1), chat("b", 0, 9)], [p("t1", "/a")], [], 1, id);
  const { kept, dead } = mergeStoredChats(chats, []);
  assert.ok(kept.some((c) => c.id === "b"));
  assert.deepEqual(dead, []);
});

test("an empty chat that owns only closed projects survives the sweep too", () => {
  const b = chat("b", 0, 9, { projects: { open: [], closed: [{ root: p("c", "/c"), worktrees: [], closedAt: 1 }] } });
  assert.ok(mergeStoredChats([chat("a", 2, 1), b], []).kept.some((c) => c.id === "b"));
});

test("an empty chat with empty projects is still swept", () => {
  const b = chat("b", 0, 9, { projects: { open: [], closed: [] } });
  assert.deepEqual(mergeStoredChats([chat("a", 2, 1), b], []).dead, ["b"]);
});

test("running it again changes nothing", () => {
  const tabs = [p("t1", "/a"), p("t2", "/a")];
  const closed = [{ root: p("c", "/c"), worktrees: [], closedAt: 1 }];
  const once = migrateToSessions([chat("a", 1, 1), chat("b", 1, 2)], tabs, closed, 1, id).chats;
  const twice = migrateToSessions(once, tabs, closed, 2, id);
  assert.deepEqual(twice.changed, []);
  assert.deepEqual(twice.chats, once);
});

test("a crash after some saves loses no tab: each tab ends with exactly one chat (B1)", () => {
  const once = migrateToSessions([chat("a", 1, 1), chat("b", 1, 2)], [p("t1", "/a")], [], 1, id).chats;
  assert.deepEqual(owners(once, "t1"), ["b"]);
  // a's save landed, b's didn't: b comes back without its projects.
  const half = [once[0], chat("b", 1, 2)];
  const rerun = migrateToSessions(half, [p("t1", "/a")], [], 3, id);
  assert.deepEqual(owners(rerun.chats, "t1"), ["b"]);
  assert.deepEqual(rerun.changed, ["b"]);
  // b's save landed, a's didn't: t1 stays with b and a gets an empty list.
  const other = [chat("a", 1, 1), once[1]];
  const rerun2 = migrateToSessions(other, [p("t1", "/a")], [], 3, id);
  assert.deepEqual(owners(rerun2.chats, "t1"), ["b"]);
  assert.deepEqual(rerun2.changed, ["a"]);
  assert.deepEqual(rerun2.chats.find((c) => c.id === "a").projects, { open: [], closed: [] });
});

test("tabs no chat owns join the newest chat's own, deduped by folder", () => {
  const b = chat("b", 1, 9, { projects: { open: [p("t1", "/a")], closed: [] }, activeTabId: "t1" });
  const { chats, changed } = migrateToSessions([chat("a", 1, 1, { projects: { open: [], closed: [] } }), b], [p("t1", "/a"), p("t2", "/b"), p("t3", "/a")], [], 1, id);
  assert.deepEqual(chats.find((c) => c.id === "b").projects.open.map((x) => x.id), ["t1", "t2"]);
  assert.equal(chats.find((c) => c.id === "b").activeTabId, "t1");
  assert.deepEqual(changed, ["b"]);
});

test("the app-wide closed list goes to the newest chat", () => {
  const entry = { root: p("c", "/c"), worktrees: [p("cw", "/c/.octoshell/worktrees/x", "c")], closedAt: 1 };
  const { chats } = migrateToSessions([chat("a", 1, 1)], [], [entry], 1, id);
  assert.deepEqual(chats[0].projects.closed, [entry]);
  assert.deepEqual(chats[0].projects.open, []);
  assert.equal(chats[0].activeTabId, null);
});

test("a closed project another chat already holds is not attached twice", () => {
  const entry = { root: p("c", "/c"), worktrees: [], closedAt: 1 };
  const a = chat("a", 1, 1, { projects: { open: [], closed: [entry] } });
  const { chats, changed } = migrateToSessions([a, chat("b", 1, 2)], [], [entry], 1, id);
  assert.deepEqual(owners(chats, "c"), ["a"]);
  assert.deepEqual(changed, ["b"]);
});

test("corrupt projects on a row are repaired, keeping the good entries", () => {
  const junk = chat("a", 1, 1, { projects: { open: [p("t1", "/a"), null, { id: 3 }], closed: "nope" } });
  const { chats, changed } = migrateToSessions([junk, chat("b", 1, 2, { projects: "junk" })], [], [], 1, id);
  assert.deepEqual(chats.find((c) => c.id === "a").projects, { open: [p("t1", "/a")], closed: [] });
  assert.deepEqual(chats.find((c) => c.id === "b").projects, { open: [], closed: [] });
  assert.deepEqual(changed.sort(), ["a", "b"]);
});

test("junk in today's stored lists is dropped entry by entry", () => {
  const { chats } = migrateToSessions(
    [chat("a", 1, 1)],
    [p("t1", "/a"), null, { name: "x" }],
    [{ root: p("c", "/c") }, { root: null }, 7],
    1,
    id,
  );
  assert.deepEqual(chats[0].projects.open.map((x) => x.id), ["t1"]);
  assert.deepEqual(chats[0].projects.closed, [{ root: p("c", "/c"), worktrees: [], closedAt: 0 }]);
});

// ---------------------------------------------------------------- at launch

const TABS = [p("t1", "/a"), p("t2", "/b")];
const CLOSED = [{ root: p("c", "/c"), worktrees: [], closedAt: 5 }];
const local = (x = {}) => ({ [PROJECT_KEYS.open]: TABS, [PROJECT_KEYS.closed]: CLOSED, ...x });

test("launch moves the tabs into the newest chat, saves it, then marks the move done", async () => {
  const deps = fakeDeps({ rows: [row("a", 2, 100), row("b", 1, 200)], local: local() });
  const r = new SessionRegistry(deps);
  await r.start(fakeHost());
  await flush();
  const b = lastSaved(deps, "b");
  assert.deepEqual(b.projects.open.map((x) => x.id), ["t1", "t2"]);
  assert.deepEqual(b.projects.closed, CLOSED);
  assert.equal(b.activeTabId, "t1");
  assert.deepEqual(lastSaved(deps, "a").projects, { open: [], closed: [] });
  // Messages as stored.
  assert.deepEqual(lastSaved(deps, "a").messages.map((m) => m.content), ["a0", "a1"]);
  assert.deepEqual(b.messages.map((m) => m.content), ["b0"]);
  // The Chats list shows it.
  assert.deepEqual(deps.sessions.getSnapshot().rows.find((x) => x.id === "b").tabIds, ["t1", "t2"]);
  assert.deepEqual(deps.sessions.getSnapshot().rows.find((x) => x.id === "b").closed.map((x) => x.id), ["c"]);
  assert.equal(deps.storage.store.get(PROJECT_KEYS.migrated), true);
  // The open list stays for a rollback (risk 11). The move counts as the
  // reconcile too (Task 4.3 fix 1), so the closed list goes once it's saved.
  assert.deepEqual(deps.storage.store.get(PROJECT_KEYS.open), TABS);
  assert.equal(deps.storage.store.get(PROJECT_KEYS.reconciled), true);
  assert.equal(deps.storage.store.has(PROJECT_KEYS.closed), false);
});

test("a failed save leaves the move unmarked, and the next launch finishes it without losing a tab", async () => {
  const deps = fakeDeps({ rows: [row("a", 2, 100), row("b", 1, 200)], local: local() });
  const save = deps.saveChat;
  let failing = true;
  deps.saveChat = async (c) => (failing && c.id === "b" ? false : save(c));
  await new SessionRegistry(deps).start(fakeHost());
  await flush();
  assert.equal(deps.storage.store.has(PROJECT_KEYS.migrated), false);
  assert.deepEqual(deps.storage.store.get(PROJECT_KEYS.closed), CLOSED);
  // The database has a's new row and b's old one: nobody owns the tabs there.
  assert.deepEqual(owners([...deps.db.values()], "t1"), []);

  failing = false;
  deps.sessions = (await import("../../src/sessions/sessionStore.ts")).createSessionStore();
  await new SessionRegistry(deps).start(fakeHost());
  await flush();
  const stored = [...deps.db.values()];
  for (const t of ["t1", "t2", "c"]) assert.deepEqual(owners(stored, t), ["b"], t);
  assert.equal(deps.storage.store.get(PROJECT_KEYS.migrated), true);
  // Only the launch whose saves all landed drops the closed list.
  assert.equal(deps.storage.store.has(PROJECT_KEYS.closed), false);
});

test("once marked done, the move never runs again", async () => {
  // Task 4.3's one-time reconcile is marked done too, so nothing takes tabs in.
  const deps = fakeDeps({ rows: [row("a", 2, 100), row("b", 1, 200)], local: local({ [PROJECT_KEYS.migrated]: true, [PROJECT_KEYS.reconciled]: true }) });
  await new SessionRegistry(deps).start(fakeHost());
  await flush();
  for (const c of deps.saved) assert.equal(c.projects, undefined);
  assert.deepEqual(deps.storage.store.get(PROJECT_KEYS.closed), CLOSED);
  assert.equal(deps.storage.removes.includes(PROJECT_KEYS.closed), false);
});

test("a second launch after the move saves no projects change and keeps them", async () => {
  const deps = fakeDeps({ rows: [row("a", 2, 100), row("b", 1, 200)], local: local() });
  await new SessionRegistry(deps).start(fakeHost());
  await flush();
  const before = structuredClone([...deps.db.values()]);
  deps.sessions = (await import("../../src/sessions/sessionStore.ts")).createSessionStore();
  await new SessionRegistry(deps).start(fakeHost());
  await flush();
  for (const c of before) assert.deepEqual(deps.db.get(c.id).projects, c.projects);
});

test("an empty newest chat is swept as today and the tabs go to the newest chat with messages", async () => {
  const deps = fakeDeps({ rows: [row("a", 2, 100), row("e", 0, 900)], local: local() });
  await new SessionRegistry(deps).start(fakeHost());
  await flush();
  assert.deepEqual(deps.deleted, ["e"]);
  for (const t of ["t1", "t2", "c"]) assert.deepEqual(owners([...deps.db.values()], t), ["a"], t);
});

test("an empty chat that owns tabs is not swept at the next launch", async () => {
  const e = row("e", 0, 900, { projects: { open: [p("t1", "/a")], closed: [] } });
  const deps = fakeDeps({ rows: [row("a", 2, 100), e], local: { [PROJECT_KEYS.migrated]: true } });
  const r = new SessionRegistry(deps);
  await r.start(fakeHost());
  await flush();
  assert.deepEqual(deps.deleted, []);
  assert.deepEqual(r.getSnapshot().chats.map((c) => c.id), ["e", "a"]);
});

test("no chats yet: the first chat holds the tabs", async () => {
  const deps = fakeDeps({ rows: [], local: local() });
  const r = new SessionRegistry(deps);
  await r.start(fakeHost());
  await flush();
  const fg = r.getSnapshot().foregroundId;
  assert.deepEqual(lastSaved(deps, fg).projects.open.map((x) => x.id), ["t1", "t2"]);
  assert.equal(deps.storage.store.get(PROJECT_KEYS.migrated), true);
});

test("a chat already open from the old local copy takes the tabs into its own row", async () => {
  // The local copy's chat is the one in front before the database answers, so it has a session object.
  const deps = fakeDeps({ rows: [row("a", 1, 100)], local: local({ [LEGACY.sessions]: [row("l", 2, 500)] }) });
  const r = new SessionRegistry(deps);
  assert.ok(r.liveIds().includes("l"));
  await r.start(fakeHost());
  await flush();
  assert.deepEqual(r.row("l").projects.open.map((x) => x.id), ["t1", "t2"]);
  assert.deepEqual(lastSaved(deps, "l").projects.open.map((x) => x.id), ["t1", "t2"]);
  assert.deepEqual(lastSaved(deps, "l").messages.map((m) => m.content), ["l0", "l1"]);
  assert.equal(deps.storage.store.get(PROJECT_KEYS.migrated), true);
});

test("a corrupt row is skipped and kept, and the tabs go to the newest readable chat", async () => {
  const deps = fakeDeps({ rows: [row("a", 2, 100), row("b", 1, 200)], local: local() });
  const load = deps.loadChats;
  deps.loadChats = async () => [...(await load()), { id: "bad", data: "{not json" }];
  await new SessionRegistry(deps).start(fakeHost());
  await flush();
  assert.equal(deps.deleted.includes("bad"), false);
  for (const t of ["t1", "t2", "c"]) assert.deepEqual(owners([...deps.db.values()], t), ["b"], t);
  assert.equal(deps.storage.store.get(PROJECT_KEYS.migrated), true);
});

test("an unreadable database leaves the move for the next launch", async () => {
  const deps = fakeDeps({ rows: null, local: local() });
  await new SessionRegistry(deps).start(fakeHost());
  await flush();
  assert.equal(deps.storage.store.has(PROJECT_KEYS.migrated), false);
  assert.deepEqual(deps.storage.store.get(PROJECT_KEYS.closed), CLOSED);
});

test("an unreadable database still shows today's tabs in the chat in front, in memory only (Task 4.3)", async () => {
  const deps = fakeDeps({ rows: null, local: local() });
  const r = new SessionRegistry(deps);
  await r.start(fakeHost());
  await flush();
  const { projects } = r.projectsOf(r.foreground().id);
  assert.deepEqual(projects.open.map((t) => t.id), TABS.map((t) => t.id));
  assert.deepEqual(projects.closed.map((e) => e.root.id), ["c"]);
  assert.equal(deps.saved.length, 0);
  assert.equal(deps.storage.store.has(PROJECT_KEYS.migrated), false);
  // App reads this to leave the rollback copy alone (Task 4.3 fix 4).
  assert.equal(r.readFromDb(), false);
});

// ---------------------------------------------------------------- a row with no messages

const noMessages = { id: "m", title: "m", updatedAt: 999, cliSessionId: "cli-m" };
const junkMessages = { id: "j", title: "j", updatedAt: 998, messages: "junk", actionState: 7 };

test("a row with an id but no messages field goes through parse, merge and move without throwing; junk messages are skipped and kept", () => {
  const rows = [chat("a", 2, 100), chat("b", 1, 200), noMessages, junkMessages, { title: "no id" }].map((c, i) => ({ id: c.id ?? `x${i}`, data: JSON.stringify(c) }));
  const parsed = parseChatRows(rows);
  // "j" has messages that aren't a list: skipped like an unparseable row, so
  // nothing sweeps (deletes) it. "m" has none at all and reads as empty.
  assert.deepEqual(parsed.map((c) => c.id), ["a", "b", "m"]);
  const m = parsed.find((c) => c.id === "m");
  assert.deepEqual([m.messages, m.actionState, m.cliSessionId], [[], {}, "cli-m"]);
  const { kept, dead } = mergeStoredChats(parsed, []);
  assert.deepEqual(dead, ["m"]);
  assert.deepEqual(kept.map((c) => [c.id, c.messages.map((x) => x.content)]), [["b", ["b0"]], ["a", ["a0", "a1"]]]);
  const { chats } = migrateToSessions(kept, [p("t1", "/a")], [], 1, id);
  assert.deepEqual(owners(chats, "t1"), ["b"]);
  assert.deepEqual(chats.find((c) => c.id === "a").messages.map((x) => x.content), ["a0", "a1"]);
});

test("a row with no messages array does not stop a launch, and no other chat loses anything", async () => {
  const deps = fakeDeps({ rows: [row("a", 2, 100), row("b", 1, 200), noMessages], local: local() });
  const r = new SessionRegistry(deps);
  await r.start(fakeHost());
  await flush();
  assert.deepEqual(r.getSnapshot().chats.map((c) => c.id), ["b", "a"]);
  assert.deepEqual(deps.db.get("a").messages.map((x) => x.content), ["a0", "a1"]);
  assert.deepEqual(deps.db.get("b").messages.map((x) => x.content), ["b0"]);
  for (const t of ["t1", "t2", "c"]) assert.deepEqual(owners([...deps.db.values()], t), ["b"], t);
  assert.equal(deps.storage.store.get(PROJECT_KEYS.migrated), true);
});

test("a row whose messages aren't a list is skipped at launch and its row is not deleted", async () => {
  const deps = fakeDeps({ rows: [row("a", 2, 100), row("b", 1, 200), junkMessages], local: local() });
  await new SessionRegistry(deps).start(fakeHost());
  await flush();
  assert.equal(deps.deleted.includes("j"), false);
  assert.equal(deps.db.get("j").messages, "junk");
  for (const t of ["t1", "t2", "c"]) assert.deepEqual(owners([...deps.db.values()], t), ["b"], t);
});

// ---------------------------------------------------------------- fix round 1

test("a closed project whose root was a deduped open tab is still attached: every id has one owner", () => {
  const entry = { root: p("t2", "/a"), worktrees: [p("w", "/a/.octoshell/worktrees/x", "t2")], closedAt: 1 };
  const { chats } = migrateToSessions([chat("a", 1, 1), chat("b", 1, 2)], [p("t1", "/a"), p("t2", "/a")], [entry], 1, id);
  for (const t of ["t1", "t2", "w"]) assert.deepEqual(owners(chats, t), ["b"], t);
  assert.deepEqual(chats.find((c) => c.id === "b").projects.open.map((x) => x.id), ["t1"]);
});

test("a closed worktree another chat already owns is stripped, so no id is in two chats", () => {
  const held = { root: p("r", "/r"), worktrees: [p("w", "/r/.octoshell/worktrees/x", "r")], closedAt: 1 };
  const a = chat("a", 1, 1, { projects: { open: [p("o", "/o")], closed: [held] } });
  const incoming = [
    { root: p("s", "/s"), worktrees: [p("w", "/r/.octoshell/worktrees/x", "s"), p("o", "/o", "s"), p("w2", "/s/.octoshell/worktrees/y", "s")], closedAt: 2 },
    { root: p("q", "/q"), worktrees: [p("w2", "/s/.octoshell/worktrees/y", "q")], closedAt: 3 },
  ];
  const { chats } = migrateToSessions([a, chat("b", 1, 2)], [], incoming, 1, id);
  for (const t of ["r", "w", "o"]) assert.deepEqual(owners(chats, t), ["a"], t);
  for (const t of ["s", "w2", "q"]) assert.deepEqual(owners(chats, t), ["b"], t);
  const all = chats.flatMap(owned);
  assert.equal(all.length, new Set(all).size, "an id appears twice");
  const twice = migrateToSessions(chats, [], incoming, 2, id);
  assert.deepEqual(twice.changed, []);
});

test("the stored projects are not lost to an old local copy when a run fails part way (legacy + partial saves)", async () => {
  const deps = fakeDeps({ rows: [row("l", 2, 500), row("a", 1, 100), row("c", 1, 50)], local: { [PROJECT_KEYS.open]: [p("t1", "/a")], [LEGACY.sessions]: [row("l", 2, 500)] } });
  const save = deps.saveChat;
  let fail = "a";
  deps.saveChat = async (x) => (x.id === fail ? false : save(x));
  const { createSessionStore } = await import("../../src/sessions/sessionStore.ts");
  for (const f of ["a", "c", null]) {
    fail = f;
    deps.sessions = createSessionStore();
    await new SessionRegistry(deps).start(fakeHost());
    await flush();
  }
  assert.equal(deps.storage.store.get(PROJECT_KEYS.migrated), true);
  assert.deepEqual(owners([...deps.db.values()], "t1"), ["l"]);
  assert.deepEqual(deps.db.get("l").messages.map((x) => x.content), ["l0", "l1"]);
});

test("a longer local copy wins the merge but keeps the stored row's projects", () => {
  const db = chat("l", 1, 5, { projects: { open: [p("t1", "/a")], closed: [] }, activeTabId: "t1" });
  const { kept } = mergeStoredChats([db], [chat("l", 3, 5)]);
  assert.equal(kept[0].messages.length, 3);
  assert.deepEqual(kept[0].projects, db.projects);
  assert.equal(kept[0].activeTabId, "t1");
});

test("a chat already on screen keeps the stored projects when the stored copy is no longer than its own", async () => {
  const stored = row("l", 2, 500, { projects: { open: [p("t1", "/a")], closed: [] }, activeTabId: "t1" });
  const deps = fakeDeps({ rows: [stored], local: { [PROJECT_KEYS.migrated]: true, [LEGACY.sessions]: [row("l", 2, 500)] } });
  const r = new SessionRegistry(deps);
  await r.start(fakeHost());
  await flush();
  assert.deepEqual(r.row("l").projects, stored.projects);
  assert.equal(r.row("l").activeTabId, "t1");
  assert.deepEqual(deps.db.get("l").projects, stored.projects);
});
