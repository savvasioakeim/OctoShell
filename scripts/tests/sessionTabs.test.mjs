// Which chat owns a tab, what another chat still holds, and where focus goes
// when a chat comes to the front or a tab closes (Task 4.3).
import test from "node:test";
import assert from "node:assert/strict";
import { activeAfterClose, activeAfterSwitch, cwdsInOpenSessions, ownerOf, worktreeInUseElsewhere } from "../../src/sessions/sessionTabs.ts";

const p = (id, cwd, parentId) => ({ id, name: id, cwd, ...(parentId ? { worktree: { repoRoot: "/r/fe", parentId } } : {}) });

const rows = [{ id: "A", projects: { open: [p("a1", "/r/fe"), p("w", "/r/fe/.octoshell/worktrees/x", "a1")], closed: [] } },
              { id: "B", projects: { open: [p("b1", "/r/fe")], closed: [{ root: p("bw", "/R/FE/.octoshell/worktrees/x/", "b1"), worktrees: [], closedAt: 1 }] } }];
test("a worktree another chat holds is not swept, even closed there (Review Focus 4)", () => {
  assert.equal(worktreeInUseElsewhere(rows, "w", "/r/fe/.octoshell/worktrees/x"), true);
  assert.equal(worktreeInUseElsewhere([rows[0]], "w", "/r/fe/.octoshell/worktrees/x"), false);
});
test("services stay up for folders open in any chat", () => assert.deepEqual(cwdsInOpenSessions(rows, "a1").sort(), ["/r/fe", "/r/fe/.octoshell/worktrees/x"]));
test("each tab has one owner", () => { assert.equal(ownerOf(rows, "bw"), "B"); assert.equal(ownerOf(rows, "zz"), null); });
test("switching lands on the chat's remembered tab, else its first, else none", () => {
  assert.equal(activeAfterSwitch({ tabIds: ["x", "y"], activeTabId: "y" }), "y"); assert.equal(activeAfterSwitch({ tabIds: ["x"], activeTabId: "gone" }), "x"); assert.equal(activeAfterSwitch({ tabIds: [], activeTabId: null }), null);
});

test("a closed worktree inside another chat's closed entry still counts as held", () => {
  const held = [{ id: "C", projects: { open: [], closed: [{ root: p("c1", "/r/fe"), worktrees: [p("cw", "/r/fe/.octoshell/worktrees/x", "c1")], closedAt: 2 }] } }];
  assert.equal(worktreeInUseElsewhere([rows[0], ...held], "w", "/r/fe/.octoshell/worktrees/x"), true);
  assert.equal(ownerOf(held, "cw"), "C");
});
test("a chat whose projects field is missing owns nothing and holds nothing", () => {
  const bare = [{ id: "D", projects: undefined }];
  assert.equal(ownerOf(bare, "a1"), null);
  assert.deepEqual(cwdsInOpenSessions(bare, ""), []);
  assert.equal(worktreeInUseElsewhere(bare, "w", "/r/fe"), false);
});
test("closed tabs keep no service up, and the same folder open twice is listed once", () => {
  const twice = [{ id: "A", projects: { open: [p("a1", "/r/fe"), p("a2", "/r/be")], closed: [{ root: p("c", "/r/qa"), worktrees: [], closedAt: 1 }] } }, { id: "B", projects: { open: [p("b1", "/r/fe")], closed: [] } }];
  assert.deepEqual(cwdsInOpenSessions(twice, "a2").sort(), ["/r/fe"]);
});
test("closing a chat's last tab leaves it with none; closing the one in front moves to the last remaining", () => {
  assert.equal(activeAfterClose(["a"], "a", "a"), null);
  assert.equal(activeAfterClose(["a", "b", "c"], "b", "b"), "c");
  assert.equal(activeAfterClose(["a", "b", "c"], "a", "b"), "b");
  // The tab in front was gone already: the chat lands on its first tab.
  assert.equal(activeAfterClose(["a", "b"], "a", null), "b");
});

// ------------------------------------------------- the registry's side (4.3)

import { migrateToSessions } from "../../src/sessions/migrate.ts";
import { SessionRegistry } from "../../src/orchestrator/sessionRegistry.ts";
import { fakeDeps, fakeHost, fakeTab, flush, lastSaved, row, started, PROJECT_KEYS } from "./fixtures/engineFakes.mjs";

const rowOf = (r, id) => r.deps.sessions.getSnapshot().rows.find((x) => x.id === id);

test("updateProjects saves the row at once, live chat or not, and the Chats list shows the projects", async () => {
  const r = await started(["a", "b"]);
  const before = r.deps.saved.length;
  assert.equal(await r.updateProjects("b", { open: [p("t1", "/x")], closed: [] }), true);
  assert.deepEqual(lastSaved(r.deps, "b").projects, { open: [p("t1", "/x")], closed: [] });
  assert.deepEqual(rowOf(r, "b").tabIds, ["t1"]);
  assert.equal(r.liveIds().includes("b"), false, "a projects edit builds no engine");
  // The chat in front has an engine: its save goes through it.
  assert.equal(await r.updateProjects("a", { open: [p("t2", "/y")], closed: [{ root: p("c", "/c"), worktrees: [], closedAt: 3 }] }), true);
  assert.deepEqual(lastSaved(r.deps, "a").projects.open.map((x) => x.id), ["t2"]);
  assert.deepEqual(rowOf(r, "a").closed.map((x) => x.id), ["c"]);
  assert.equal(r.deps.saved.length, before + 2);
  // Its next message save keeps them.
  r.get("a").update((m) => [...m, { role: "user", content: "more" }]);
  await flush();
  assert.deepEqual(lastSaved(r.deps, "a").projects.open.map((x) => x.id), ["t2"]);
});

test("emptying a chat's projects stores empty lists, never undefined", async () => {
  const projects = { open: [p("t1", "/x")], closed: [] };
  const r = await started(["a"], { rows: [row("a", 1, 1000, { projects })] });
  await r.updateProjects("a", { open: [], closed: [] });
  assert.deepEqual(lastSaved(r.deps, "a").projects, { open: [], closed: [] });
  assert.deepEqual(r.projectsOf("a").projects, { open: [], closed: [] });
});

test("no projects edit lands before the stored chats are read", async () => {
  const deps = fakeDeps({ rows: [row("a", 1, 1000)] });
  const r = new SessionRegistry(deps);
  assert.equal(await r.updateProjects(r.foreground().id, { open: [p("t1", "/x")], closed: [] }), false);
  r.setActiveTab(r.foreground().id, "t1");
  assert.equal(deps.saved.length, 0);
  assert.equal(r.projectsOf(r.foreground().id).activeTabId, null);
});

test("the tab a chat shows is kept without a write, and saved when the chat leaves the front", async () => {
  const projects = { open: [p("t1", "/x"), p("t2", "/y")], closed: [] };
  const r = await started(["a", "b"], { rows: [row("a", 1, 1000, { projects }), row("b", 1, 990)] });
  await flush();
  const n = r.deps.saved.length;
  r.setActiveTab("a", "t2");
  await flush();
  assert.equal(r.deps.saved.length, n, "a tab click writes nothing");
  assert.equal(rowOf(r, "a").activeTabId, "t2");
  assert.equal(r.projectsOf("a").activeTabId, "t2");
  r.setForeground("b");
  await flush();
  assert.equal(lastSaved(r.deps, "a").activeTabId, "t2");
  // A chat with no engine keeps it in its row too.
  r.setActiveTab("a", "t1");
  assert.equal(r.projectsOf("a").activeTabId, "t1");
});

test("saveDirty writes a chat's picked tab at quit, and only once", async () => {
  const projects = { open: [p("t1", "/x"), p("t2", "/y")], closed: [] };
  const r = await started(["a", "b"], { rows: [row("a", 1, 1000, { projects }), row("b", 1, 990)] });
  await flush();
  r.setActiveTab("a", "t2");
  const n = r.deps.saved.length;
  assert.deepEqual(await r.saveDirty(), [true]);
  assert.equal(r.deps.saved.length, n + 1);
  assert.equal(lastSaved(r.deps, "a").activeTabId, "t2");
  assert.deepEqual(await r.saveDirty(), [], "nothing changed since");
});

test("deleting a chat hands App the projects it owned, and the chat in front follows", async () => {
  const projects = { open: [p("t1", "/x")], closed: [{ root: p("c", "/c"), worktrees: [p("cw", "/c/w", "c")], closedAt: 3 }] };
  const r = await started(["a", "b"], { rows: [row("a", 1, 1000), row("b", 1, 990, { projects })] });
  const got = [];
  const off = r.onDelete((id, owned) => got.push([id, owned]));
  r.deleteSession("b");
  assert.deepEqual(got, [["b", projects]]);
  r.deleteSession("a");
  // The last chat goes: a fresh empty one takes its place and owns nothing.
  assert.deepEqual(got[1], ["a", { open: [], closed: [] }]);
  assert.deepEqual(r.projectsOf(r.foreground().id).projects, { open: [], closed: [] });
  off();
});

test("every chat with its projects, a row older than the move reading as none", async () => {
  const projects = { open: [p("t1", "/x")], closed: [] };
  const r = await started(["a", "b"], { rows: [row("a", 1, 1000, { projects }), row("b", 1, 990)] });
  assert.deepEqual(r.owned(), [{ id: "a", projects }, { id: "b", projects: { open: [], closed: [] } }]);
  assert.equal(ownerOf(r.owned(), "t1"), "a");
  assert.equal(r.projectsOf("zz"), null);
});

test("the move can be pointed at a chat: the tabs go there, not to the newest", () => {
  const chats = [row("a", 1, 1000), row("b", 1, 900)];
  const { chats: out, changed } = migrateToSessions(chats, [p("t1", "/x")], [], 1, () => "n", "b");
  assert.deepEqual(changed.sort(), ["a", "b"]);
  assert.deepEqual(out.find((c) => c.id === "b").projects.open.map((x) => x.id), ["t1"]);
  assert.deepEqual(out.find((c) => c.id === "a").projects.open, []);
  // An unknown target falls back to the newest.
  const back = migrateToSessions(chats, [p("t1", "/x")], [], 1, () => "n", "zz");
  assert.deepEqual(back.chats.find((c) => c.id === "a").projects.open.map((x) => x.id), ["t1"]);
});

test("tabs a 4.2-only build left in today's lists join the chat in front once; then the old closed list goes", async () => {
  const projects = { open: [p("t1", "/a")], closed: [] };
  const local = {
    [PROJECT_KEYS.migrated]: true,
    [PROJECT_KEYS.open]: [p("t1", "/a"), p("t9", "/new")],
    [PROJECT_KEYS.closed]: [{ root: p("c9", "/gone"), worktrees: [], closedAt: 4 }],
  };
  const deps = fakeDeps({ rows: [row("a", 1, 1000, { projects }), row("b", 1, 990)], local });
  const r = new SessionRegistry(deps);
  await r.start(fakeHost());
  await flush();
  const front = r.foreground().id;
  assert.equal(front, "a");
  assert.deepEqual(lastSaved(deps, "a").projects.open.map((x) => x.id), ["t1", "t9"]);
  assert.deepEqual(lastSaved(deps, "a").projects.closed.map((e) => e.root.id), ["c9"]);
  assert.equal(deps.storage.store.get(PROJECT_KEYS.reconciled), true);
  assert.equal(deps.storage.store.has(PROJECT_KEYS.closed), false);
  // The open list stays for a rollback.
  assert.ok(deps.storage.store.has(PROJECT_KEYS.open));
  // The next launch takes nothing in, even when the old list has a stranger again.
  deps.storage.store.set(PROJECT_KEYS.open, [p("t1", "/a"), p("t8", "/later")]);
  const again = new SessionRegistry(deps);
  await again.start(fakeHost());
  await flush();
  assert.deepEqual(again.projectsOf("a").projects.open.map((x) => x.id), ["t1", "t9"]);
});

test("a failed save leaves the reconcile unmarked, and the old closed list stays", async () => {
  const local = { [PROJECT_KEYS.migrated]: true, [PROJECT_KEYS.open]: [p("t9", "/new")], [PROJECT_KEYS.closed]: [] };
  const deps = fakeDeps({ rows: [row("a", 1, 1000)], local });
  deps.saveChat = async () => false;
  await new SessionRegistry(deps).start(fakeHost());
  await flush();
  assert.equal(deps.storage.store.has(PROJECT_KEYS.reconciled), false);
  assert.ok(deps.storage.store.has(PROJECT_KEYS.closed));
});

test("a chat's status counts only the agents of its own tabs", async () => {
  const fe = fakeTab("1", "fe", "/r/fe");
  const be = fakeTab("2", "be", "/r/be");
  const r = await started(["a", "b"], {
    tabs: [fe, be],
    rows: [row("a", 1, 1000, { projects: { open: [p("1", "/r/fe")], closed: [] } }), row("b", 1, 990, { projects: { open: [p("2", "/r/be"), p("3", "/r/qa")], closed: [] } })],
  });
  be.set({ agentBusy: true });
  await flush();
  assert.equal(rowOf(r, "a").status, "idle");
  assert.equal(rowOf(r, "b").status, "thinking");
  // Tab 3 isn't built yet: it still counts as one of b's tabs.
  assert.deepEqual(rowOf(r, "b").counts, { agentsRunning: 1, agentsWaiting: 0, tabs: 2 });
});

test("fix 1: a move that runs this launch counts as reconciled, so a closed entry removed since never comes back", async () => {
  // A pre-4.2 store: today's lists, no marks.
  const local = {
    [PROJECT_KEYS.open]: [p("t1", "/a")],
    [PROJECT_KEYS.closed]: [{ root: p("c", "/c"), worktrees: [], closedAt: 4 }],
  };
  const deps = fakeDeps({ rows: [row("a", 1, 1000)], local });
  const r1 = new SessionRegistry(deps);
  await r1.start(fakeHost());
  await flush();
  assert.deepEqual(r1.projectsOf("a").projects.closed.map((e) => e.root.id), ["c"]);
  assert.equal(deps.storage.store.get(PROJECT_KEYS.migrated), true);
  assert.equal(deps.storage.store.get(PROJECT_KEYS.reconciled), true);
  assert.equal(deps.storage.store.has(PROJECT_KEYS.closed), false);
  // The user removes c from the Closed list.
  await r1.updateProjects("a", { open: [p("t1", "/a")], closed: [] });
  // Launch 2: c stays gone.
  const r2 = new SessionRegistry(deps);
  await r2.start(fakeHost());
  await flush();
  assert.deepEqual(r2.projectsOf("a").projects.closed, []);
  assert.equal(r2.readFromDb(), true);
});

// ------------------------------------------- lazy tabs (Task 4.3b, ruling B4)

import { openToSave, tabsFromRow, tabToBuild } from "../../src/sessions/sessionTabs.ts";

test("4.3b: a chat coming to the front builds only the tab it shows: the remembered one, else its first, else none", () => {
  const none = new Set();
  const built = (s) => (id) => s.has(id);
  assert.equal(tabToBuild({ tabIds: ["x", "y", "z"], activeTabId: "y" }, built(none)), "y");
  // The remembered tab is gone (closed since): the first one.
  assert.equal(tabToBuild({ tabIds: ["x", "y"], activeTabId: "gone" }, built(none)), "x");
  assert.equal(tabToBuild({ tabIds: ["x", "y"], activeTabId: null }, built(none)), "x");
  // An empty chat builds nothing.
  assert.equal(tabToBuild({ tabIds: [], activeTabId: null }, built(none)), null);
  assert.equal(tabToBuild({ tabIds: [], activeTabId: "gone" }, built(none)), null);
  // The tab it shows is built already (switching back): nothing more.
  assert.equal(tabToBuild({ tabIds: ["x", "y"], activeTabId: "y" }, built(new Set(["y"]))), null);
});

test("4.3b: a chat's tabs come back from its row with no controller, each folder once, skipping ids already held", () => {
  const open = [p("a", "/r/a"), p("w", "/r/a/.octoshell/worktrees/x", "a"), p("dup", "/r/a"), p("b", "/r/b"), p("held", "/r/c")];
  const got = tabsFromRow(open, "S", (id) => id === "held");
  assert.deepEqual(got.map((t) => t.id), ["a", "w", "b"]);
  assert.ok(got.every((t) => t.session === "S" && !("controller" in t)));
  assert.deepEqual(got[1].worktree, { repoRoot: "/r/fe", parentId: "a" });
  assert.equal("worktree" in got[0], false);
});

test("4.3b: saving a chat whose tabs are partly unbuilt stores all of them in their original order", () => {
  const ctl = { getSnapshot: () => ({}) };
  const tabs = [
    { id: "home", name: "home", cwd: "", session: "", controller: ctl },
    { ...p("a", "/r/a"), session: "S" },
    { ...p("b", "/r/b"), session: "S", controller: ctl },
    { ...p("o", "/r/o"), session: "T", controller: ctl },
    { ...p("w", "/r/a/.octoshell/worktrees/x", "a"), session: "S" },
    { ...p("c", "/r/c"), session: "S" },
  ];
  const saved = openToSave(tabs, "S", "home");
  assert.deepEqual(saved.map((t) => t.id), ["a", "b", "w", "c"]);
  // Exactly the stored fields: no controller, built or not.
  assert.deepEqual(JSON.parse(JSON.stringify(saved)), [p("a", "/r/a"), p("b", "/r/b"), p("w", "/r/a/.octoshell/worktrees/x", "a"), p("c", "/r/c")]);
  // A row loaded and saved unchanged is the same list, so nothing is written.
  const row = [p("a", "/r/a"), p("b", "/r/b"), p("c", "/r/c")];
  assert.equal(JSON.stringify(openToSave(tabsFromRow(row, "S", () => false), "S", "home")), JSON.stringify(row));
});

import { forgetAfterLateBuild } from "../../src/sessions/sessionTabs.ts";

test("4.3b fix 1: a late build forgets a tab only when Remove or a chat delete forgot it, never one a reopen is bringing back", () => {
  const forgotten = new Set(["removed"]);
  // Closed, then reopened before the first build finished: in no list for the
  // length of the revive. Its history and keys must stay for the reopen.
  assert.equal(forgetAfterLateBuild("reopening", false, forgotten), false);
  // Closed and still in the Closed list: kept.
  assert.equal(forgetAfterLateBuild("closed", false, forgotten), false);
  // Removed (or its chat deleted) while it started: forgotten again.
  assert.equal(forgetAfterLateBuild("removed", false, forgotten), true);
  // Held again (built by the reopen): never.
  assert.equal(forgetAfterLateBuild("removed", true, forgotten), false);
});
