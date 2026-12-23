// Run with `node --test "scripts/tests/*.test.mjs"`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { makeStore, encodeLocalStorageValue, MOVE_MARKS } from "../perf/synth.mjs";
import { KEY } from "../../src/util/persist.ts";
import { SessionRegistry } from "../../src/orchestrator/sessionRegistry.ts";
import { fakeDeps, fakeHost, flush } from "./fixtures/engineFakes.mjs";
import { BUDGETS, checkBudgets, laneVerdict, summarizeProcs, median, p90, parsePsOutput } from "../perf/budgets.mjs";

const opts = { chats: 10, tabs: 30, blocks: 200, messages: 40, seed: 1, root: "/sb", format: "today" };
test("the store is chats × tabs × blocks and the same for a seed", () => {
  const a = makeStore(opts), b = makeStore(opts);
  assert.equal(a.chats.length, 10); assert.equal(a.blockRows.size, 300);
  assert.ok([...a.blockRows.values()].every((r) => JSON.parse(r).length === 200));
  assert.deepEqual(a.chats, b.chats);
});
test("today's format opens only the newest chat's tabs", () => {
  const s = makeStore({ ...opts, chats: 3, tabs: 4, blocks: 5, messages: 6 });
  const open = s.localStorage["octoshell.projects"];
  assert.equal(open.length, 4); assert.equal(new Set(open.map((p) => p.cwd)).size, 4);
  assert.ok(JSON.parse(s.chats[0].data).updatedAt > JSON.parse(s.chats[1].data).updatedAt);
});
test("no synthetic reply can auto-run", () => {
  for (const c of makeStore(opts).chats) assert.doesNotMatch(c.data, /octo-actions/);
});
test("blocks have ids, rising startedAt and only finished states", () => {
  const blocks = JSON.parse([...makeStore(opts).blockRows.values()][0]);
  assert.ok(blocks.every((b, i) => b.id && (i === 0 || b.startedAt > blocks[i - 1].startedAt)));
  assert.ok(blocks.every((b) => !("status" in b) || b.status === "success"));
});
test("localStorage values are UTF-16LE", () => assert.ok(encodeLocalStorageValue("null").equals(Buffer.from("null", "utf16le"))));
test("core plus WebKit leaves shells and agents out", () => {
  assert.deepEqual(summarizeProcs([{ comm: "octoshell", rssMB: 100 }, { comm: "com.apple.WebKit.WebContent", rssMB: 40 }, { comm: "com.apple.WebKit.Networking", rssMB: 10 }, { comm: "zsh", rssMB: 3 }]).coreWebkitMB, 150);
});
test("each number over budget is named", () => {
  assert.deepEqual(checkBudgets({ idle: { coreWebkitMB: 360, cpuPct: 1 }, switchMs: { median: 120 }, launchMs: 5000, storage: { linear: true } }), ["idle RSS 360 MB > 350 MB"]);
  assert.equal(checkBudgets({ idle: { coreWebkitMB: 200, cpuPct: 2.5 }, switchMs: { median: 310 }, launchMs: 6100, storage: { linear: false } }).length, 4);
});
test("a lane fails on a new breach or a breach made 10% worse", () => {
  const base = { idle: { coreWebkitMB: 400, cpuPct: 1 }, switchMs: { median: 100 }, launchMs: 5000, storage: { linear: true } };
  assert.equal(laneVerdict({ ...base, idle: { coreWebkitMB: 430, cpuPct: 1 } }, base).pass, true);
  assert.equal(laneVerdict({ ...base, idle: { coreWebkitMB: 450, cpuPct: 1 } }, base).pass, false);
  assert.equal(laneVerdict({ ...base, launchMs: 6100 }, base).pass, false);
});
test("the switch budget reads the median interactive time when there is one", () => {
  const r = { idle: { coreWebkitMB: 200, cpuPct: 1 }, launchMs: 5000, storage: { linear: true } };
  assert.deepEqual(checkBudgets({ ...r, switchMs: { median: 100, interactiveMs: [350, 320, 900] } }), ["switch 350 ms > 300 ms"]);
  assert.deepEqual(checkBudgets({ ...r, switchMs: { median: 400, interactiveMs: [100, 120, 90] } }), []);
  assert.deepEqual(checkBudgets({ ...r, switchMs: { median: 400, interactiveMs: [] } }), ["switch 400 ms > 300 ms"]);
});
test("summarizeProcs groups by kind and the budgets are the design's", () => {
  const s = summarizeProcs([{ comm: "/x/OctoShell Test.app/Contents/MacOS/octoshell", rssMB: 90 }, { comm: "com.apple.WebKit.WebContent", rssMB: 40 }, { comm: "claude", rssMB: 200 }, { comm: "node", rssMB: 50 }, { comm: "zsh", rssMB: 3 }]);
  assert.deepEqual(s.byKind, { octoshell: 90, webview: 40, agents: 250, zsh: 3 });
  assert.equal(s.allMB, 383);
  assert.equal(BUDGETS.idleRssMB, 350);
});
test("median and p90 of switch times", () => {
  assert.equal(median([5, 1, 3]), 3); assert.equal(median([1, 2, 3, 4]), 2.5);
  assert.equal(p90([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]), 9); assert.equal(p90([7]), 7);
});
test("ps output parsing keeps live rows when others died, and skips junk", () => {
  const out = "  101 20480 0:01.50 /x/octoshell\n  202 10240 1:02:03.5 /y/com.apple.WebKit.WebContent\nps: no such pid\n\n";
  const rows = parsePsOutput(out);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], { pid: 101, rssMB: 20, cpuS: 1.5, comm: "octoshell" });
  assert.equal(rows[1].cpuS, 3723.5);
  assert.deepEqual(parsePsOutput(""), []); assert.deepEqual(parsePsOutput(undefined), []);
});

// ── store formats (Task 4.5) ──
const small = { chats: 3, tabs: 4, blocks: 5, messages: 6, seed: 1, root: "/sb" };
const rowsOf = (s) => s.chats.map((c) => JSON.parse(c.data));
test("the sessions format gives every chat row its own tabs and marks the move done", () => {
  const s = makeStore({ ...small, format: "sessions" });
  const ids = [...s.blockRows.keys()];
  rowsOf(s).forEach((r, i) => {
    assert.deepEqual(r.projects.open.map((t) => t.id), ids.slice(i * 4, i * 4 + 4));
    assert.deepEqual(r.projects.open.map((t) => t.cwd), s.folders.slice(i * 4, i * 4 + 4));
    assert.deepEqual(r.projects.closed, []);
    assert.equal(r.activeTabId, r.projects.open[0].id);
  });
  for (const k of MOVE_MARKS) assert.equal(s.localStorage[k], true);
  assert.deepEqual(s.localStorage["octoshell.projects"], rowsOf(s)[0].projects.open);
  assert.deepEqual(s.removeKeys, []);
});
test("the sessions format is today's store with the tabs moved into the rows", () => {
  const t = makeStore({ ...small, format: "today" }), s = makeStore({ ...small, format: "sessions" });
  assert.deepEqual(s.blockRows, t.blockRows);
  assert.deepEqual(s.folders, t.folders);
  rowsOf(s).forEach((r, i) => {
    const { projects: _p, activeTabId: _a, ...rest } = r;
    assert.deepEqual(rest, rowsOf(t)[i]);
    assert.equal(s.chats[i].id, t.chats[i].id);
    assert.equal(s.chats[i].updated_at, t.chats[i].updated_at);
  });
});
test("today's format stores no projects in the rows and clears the move marks", () => {
  const t = makeStore({ ...small, format: "today" });
  for (const r of rowsOf(t)) assert.equal("projects" in r, false);
  assert.deepEqual([...t.removeKeys].sort(), [...MOVE_MARKS].sort());
  for (const k of MOVE_MARKS) assert.equal(k in t.localStorage, false);
});
test("the move marks are the app's own keys", () => {
  assert.deepEqual([...MOVE_MARKS].sort(), [KEY.sessionsMigrated, KEY.sessionsReconciled].sort());
});
test("an unknown store format throws", () => {
  assert.throws(() => makeStore({ ...small, format: "chats" }), /unknown store format: chats/);
});

/** What a launch's registry makes of a written store: localStorage as written, today's marks removed. */
async function launchOn(s) {
  const local = { ...s.localStorage };
  for (const k of s.removeKeys) delete local[k];
  const deps = fakeDeps({ rows: rowsOf(s), local });
  const r = new SessionRegistry(deps);
  await r.start(fakeHost());
  await flush();
  return { r, deps };
}
test("a launch on a sessions store moves nothing and saves no projects change", async () => {
  const s = makeStore({ ...small, format: "sessions" });
  const { r, deps } = await launchOn(s);
  rowsOf(s).forEach((want) => {
    assert.deepEqual(r.projectsOf(want.id), { projects: want.projects, activeTabId: want.activeTabId });
  });
  for (const c of deps.saved) assert.deepEqual(c.projects, rowsOf(s).find((x) => x.id === c.id).projects);
  for (const k of MOVE_MARKS) assert.equal(deps.storage.store.get(k), true);
  assert.equal(deps.sessions.getSnapshot().foregroundId, s.chats[0].id);
});
test("a launch on today's store moves its open tabs into the newest chat", async () => {
  const s = makeStore({ ...small, format: "today" });
  const { r, deps } = await launchOn(s);
  const [newest, ...rest] = s.chats.map((c) => c.id);
  assert.deepEqual(r.projectsOf(newest).projects.open.map((t) => t.id), [...s.blockRows.keys()].slice(0, 4));
  for (const id of rest) assert.deepEqual(r.projectsOf(id).projects.open, []);
  assert.equal(deps.storage.store.get(MOVE_MARKS[0]), true);
});
