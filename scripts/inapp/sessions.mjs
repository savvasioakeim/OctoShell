// In-app checks of chats (sessions in code) as lane 4 makes them: each chat owns its
// projects and tabs, a launch moves today's tabs into the newest chat once, each chat's
// orchestrator sees only its own tabs, and deleting a chat forgets what it owned.
//
//   node scripts/inapp/sessions.mjs [--only S1,S3,…]
//
// S8 checks the `session` arg of close_project and remove_project on a chat that hasn't
// been in front since launch.
//
// S1 and S2 run on a today-format store (3 chats × 4 tabs × 20 blocks, written with
// scripts/perf/writeStore.mjs while the app is quit). S3 and S5 start from that store
// too. S4 and S5 use the scripted orchestrator (../test-bridge/claude-stub.mjs). Idle and
// pressure gates: see lib.mjs.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { quit } from "../test-bridge/client.mjs";
import { makeStore } from "../perf/synth.mjs";
import { DB_DIR, writeStore } from "../perf/writeStore.mjs";
import {
  SANDBOX, agentTab, b, check, evidence, folder, installStub, main, pause, shellTab, slim, start, state,
  stubPrompts, until,
} from "./lib.mjs";

const DB = path.join(DB_DIR, "octoshell.db");
const BOX = "Message the orchestrator";
const typeBox = (text) => b("type", { name: BOX, text, submit: true });
const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);

// ───────────────────────────── the today store ─────────────────────────────

const STORE = { chats: 3, tabs: 4, blocks: 20, messages: 6, seed: 1, format: "today", git: false };
const ROOT = path.join(SANDBOX, "sessions-store");

/** What the generator wrote: each chat's id, title and messages, and its tabs' ids. */
function generated() {
  const g = makeStore({ ...STORE, root: ROOT });
  const tabIds = [...g.blockRows.keys()];
  return g.chats.map((c, i) => {
    const row = JSON.parse(c.data);
    return { id: c.id, title: row.title, messages: row.messages, tabIds: tabIds.slice(i * STORE.tabs, (i + 1) * STORE.tabs) };
  });
}

/** A fresh profile with the today store in it, then a launch on it, once the move into
 *  the newest chat shows. Answers the generator's chats, newest first. */
async function seedToday() {
  await start();
  await quit();
  writeStore(STORE, { root: ROOT });
  await start({ fresh: false });
  const g = generated();
  await until("the newest chat to show its 4 tabs", (s) => s.foreground === g[0].id && s.tabs.length === STORE.tabs && s.sessions?.length === STORE.chats, 60000);
  return g;
}

/** What a relaunch must give back of `sessions`: the fields the store decides. */
const lasting = (r) => ({
  foreground: r.foreground,
  rows: r.sessions.map((x) => ({ id: x.id, title: x.title, tabIds: x.tabIds, activeTabId: x.activeTabId, closed: x.closed.map((c) => c.id), messageCount: x.messageCount })),
});

const rowOf = (r, id) => r.sessions.find((x) => x.id === id);

/** Tab ids that show up in more than one chat's row, open or closed. */
function sharedTabIds(r) {
  const seen = new Map();
  for (const row of r.sessions) for (const id of new Set([...row.tabIds, ...row.closed.map((c) => c.id)])) seen.set(id, (seen.get(id) ?? 0) + 1);
  return [...seen].filter(([, n]) => n > 1).map(([id]) => id);
}

/** The move marks a launch sets once today's tabs are in the chats (synth.mjs MOVE_MARKS). */
const MARKS = ["octoshell.sessions.reconciled", "octoshell.sessions.v1"];

// ───────────────────────────── the database ─────────────────────────────

/** Rows of the test build's database, read with `sqlite3 -readonly -json`. The database
 *  runs in WAL mode, and a read-only open needs its -shm file, which a clean quit deletes;
 *  with no -wal left the file is complete, so it is then opened immutable (no locks, no
 *  -shm). While the app runs, the plain read-only open sees its WAL. */
function query(sql) {
  const quitClean = !fs.existsSync(DB + "-wal");
  const target = quitClean ? `file:${encodeURI(DB)}?immutable=1` : DB;
  const out = execFileSync("sqlite3", ["-readonly", "-json", target, sql], { timeout: 10000 }).toString().trim();
  return out ? JSON.parse(out) : [];
}

/** Every block row: tab id to how many blocks it holds. */
const blockRows = () => new Map(query("SELECT session_id AS id, json_array_length(data) AS n FROM blocks").map((r) => [r.id, r.n]));

/** Every stored chat's messages, by id. */
const storedChats = () => new Map(query("SELECT id, data FROM chats").map((r) => [r.id, JSON.parse(r.data).messages]));

// ───────────────────────────── the Chats popover ─────────────────────────────

/** Open the Chats popover unless it's already open (its backdrop covers the button). */
async function openChats() {
  if ((await b("find", { role: "button", name: "New chat", exact: true })).matches.length) return;
  await b("click", { role: "button", name: "Chats — new chat", exact: false });
}

/** The id of the Delete button on the row of the chat in front titled `title`: the row
 *  reads "● <title>", and its Delete button is the next button in the snapshot. Two chats
 *  can share a title ("New chat"), so the name alone can't tell them apart. */
async function frontDeleteButton(title) {
  const { tree } = await b("snapshot", { max_chars: 500000 });
  const lines = (tree || "").split("\n");
  const row = lines.findIndex((l) => l.trim().startsWith(`- button "● ${title}" [`));
  if (row < 0) return null;
  for (const l of lines.slice(row + 1, row + 4)) {
    const m = l.match(/- button "Delete \\"(?:[^"\\]|\\.)*\\"" \[(e\d+)\]/);
    if (m) return m[1];
  }
  return null;
}

// ───────────────────────────── scenarios ─────────────────────────────

async function s1s2() {
  const g = await seedToday();
  const [newest, ...older] = g;
  const first = await b("sessions", {});
  const s = await state();
  check("S1 migration: the newest chat owns its 4 tabs, in order, and is in front; the other chats own none",
    first.foreground === newest.id && same(rowOf(first, newest.id)?.tabIds, newest.tabIds) && older.every((c) => same(rowOf(first, c.id)?.tabIds, [])),
    JSON.stringify({ foreground: first.foreground, want: g.map((c) => ({ id: c.id, tabIds: c.tabIds.length })), got: first.sessions.map((r) => ({ id: r.id, title: r.title, tabIds: r.tabIds.length })) }));
  check("S1 every chat's message count matches the generator, and no other chat is listed",
    first.sessions.length === g.length && g.every((c) => rowOf(first, c.id)?.messageCount === c.messages.length),
    JSON.stringify(first.sessions.map((r) => ({ title: r.title, messageCount: r.messageCount }))));
  const built = s.tabs.filter((t) => t.built).map((t) => t.id);
  check("S1 after the move only the tab in front is built, the newest chat's first", s.activeTab === newest.tabIds[0] && same(built, [newest.tabIds[0]]),
    JSON.stringify({ activeTab: s.activeTab, built }));

  // Each tab built, with the history it was written with; then the first is in front again.
  const counts = {};
  for (const id of newest.tabIds) counts[id] = (await b("select_tab", { tab: id })).tab.blockCount;
  await b("select_tab", { tab: newest.tabIds[0] });
  check(`S1 every tab's block count matches the generator (${STORE.blocks})`, newest.tabIds.every((id) => counts[id] === STORE.blocks), JSON.stringify(counts));
  await quit();

  const rows = blockRows();
  const all = g.flatMap((c) => c.tabIds);
  const kept = Object.fromEntries(all.map((id) => [id, rows.get(id) ?? null]));
  check(`S1 all ${all.length} block rows are still in the database, ${STORE.blocks} blocks each (sqlite3 -readonly)`,
    all.every((id) => kept[id] === STORE.blocks), JSON.stringify(kept));

  await start({ fresh: false });
  await until("the newest chat's tabs after the relaunch", (x) => x.tabs.length === STORE.tabs && x.sessions?.length === STORE.chats, 60000);
  const again = await b("sessions", {});
  check("S2 a relaunch gives the same sessions answer (foreground, ids, titles, tabs, the tab in front, closed, message counts)",
    same(lasting(again), lasting(first)), JSON.stringify({ first: lasting(first), again: lasting(again) }));
  const marks = (await b("storage_keys", { match: "octoshell.sessions." })).keys;
  const shared = sharedTabIds(again);
  check("S2 the move is marked done (both marks stored) and no tab id is in two chats' rows",
    MARKS.every((k) => marks.includes(k)) && shared.length === 0, JSON.stringify({ marks, shared }));
  evidence("S1-S2", { marks, shared, generated: g.map(({ messages, ...c }) => ({ ...c, messages: messages.length })), first, again, blockCounts: counts, blockRows: kept, state: slim(s) });
}

async function s3s4() {
  const g = await seedToday();
  const a = g[0];
  // A tab other than the first in front, so "the previous active tab" means something.
  await b("select_tab", { tab: a.tabIds[2] });
  installStub([{ match: "S4-GO", reply: "S4-REPLY" }]);

  const made = await b("new_session", {});
  const empty = await state();
  check("S3 new_session empties state.tabs and puts the new chat in front",
    empty.tabs.length === 0 && empty.foreground === made.session && empty.foreground !== a.id,
    JSON.stringify({ session: made.session, foreground: empty.foreground, tabs: empty.tabs.map((t) => t.name) }));
  const x = await shellTab("s3-x");

  // S4: the new chat's orchestrator is told only about its own project.
  const n0 = (await state()).orchestrator?.messageCount ?? 0;
  await typeBox("S4-GO");
  await until("the S4 turn to land", (s) => s.orchestrator && !s.orchestrator.thinking && s.orchestrator.messageCount >= n0 + 2, 60000);
  const sent = stubPrompts().find((p) => p.text.includes("S4-GO"));
  const listed = sent?.text.match(/Available projects: ([^\n]*)\.$/m)?.[1] ?? null;
  check("S4 a turn in the new chat gets a prompt whose Available projects: is X alone", listed === "s3-x",
    `Available projects: ${JSON.stringify(listed)}${sent ? "" : " (no prompt with S4-GO reached the stub)"}`);

  const sw = await b("switch_session", { session: a.id });
  const back = await state();
  check("S3 switching back shows the 4 tabs, with the previous active tab active",
    same(back.tabs.map((t) => t.id), a.tabIds) && back.activeTab === a.tabIds[2] && sw.activeTab === a.tabIds[2],
    JSON.stringify({ want: { tabIds: a.tabIds, active: a.tabIds[2] }, got: { tabIds: back.tabs.map((t) => t.id), active: back.activeTab, switchAnswer: sw } }));
  check("S3 X stays in the new chat only", !back.tabs.some((t) => t.id === x.id) && same(rowOf(back, made.session)?.tabIds, [x.id]),
    JSON.stringify({ x: x.id, newChat: rowOf(back, made.session)?.tabIds }));
  evidence("S3-S4", { made, x, switched: sw, prompt: sent?.text.slice(0, 4000) ?? null, empty: slim(empty), back: slim(back), sessions: back.sessions });
}

async function s5() {
  const g = await seedToday();
  const [a, other] = g;
  installStub([{ match: "S5-SLOW", reply: "S5-REPLY", delayMs: 6000 }]);
  await typeBox("S5-SLOW");
  await until("the stub to have the slow turn", (s) => s.orchestrator?.thinking && stubPrompts().some((p) => p.text.includes("S5-SLOW")), 20000, 100);
  const sw = await b("switch_session", { session: other.id });
  const onB = await state();
  const shownB = onB.orchestrator?.messages.map((m) => m.text) ?? [];
  const landed = await until("A's reply to land while B is in front", (s) => (rowOf(s, a.id)?.messageCount ?? 0) >= a.messages.length + 2, 20000, 200).then((r) => r, () => null);
  await pause(1000);
  const after = await state();
  const shownAfter = after.orchestrator?.messages.map((m) => m.text) ?? [];
  check("S5 A gains the reply of the turn it started, while B is in front",
    !!landed && after.foreground === other.id && rowOf(after, a.id)?.messageCount === a.messages.length + 2,
    JSON.stringify({ foreground: after.foreground, aMessages: rowOf(after, a.id)?.messageCount, want: a.messages.length + 2, landedMs: landed?.ms ?? null }));
  check("S5 B's messages are unchanged, on screen and in its count",
    rowOf(after, other.id)?.messageCount === other.messages.length && same(shownAfter, shownB) && shownB.length === other.messages.length,
    JSON.stringify({ count: rowOf(after, other.id)?.messageCount, before: shownB.length, after: shownAfter.length }));

  // As stored: what a restart would read.
  let stored = storedChats();
  for (let t0 = Date.now(); stored.get(a.id)?.at(-1)?.content !== "S5-REPLY" && Date.now() - t0 < 5000; stored = storedChats()) await pause(300);
  const aStored = (stored.get(a.id) ?? []).map((m) => m.content);
  const bStored = (stored.get(other.id) ?? []).map((m) => ({ role: m.role, content: m.content }));
  check("S5 the database holds A's row with the question and the reply last, and B's row as generated",
    same(aStored.slice(-2), ["S5-SLOW", "S5-REPLY"]) && same(bStored, other.messages.map((m) => ({ role: m.role, content: m.content }))),
    JSON.stringify({ aLast: aStored.slice(-2), aCount: aStored.length, bCount: bStored.length, bSame: same(bStored, other.messages.map((m) => ({ role: m.role, content: m.content }))) }));

  await b("switch_session", { session: a.id });
  const onA = await state();
  check("S5 switching back to A shows the reply last", onA.orchestrator?.messages.at(-1)?.text === "S5-REPLY", JSON.stringify(onA.orchestrator?.messages.slice(-2)));
  evidence("S5", { switched: sw, landedMs: landed?.ms ?? null, onB: slim(onB).orchestrator, after: slim(after).orchestrator, onA: slim(onA).orchestrator, aStored: aStored.slice(-3), prompts: stubPrompts().map((p) => p.text.slice(-200)) });
}

async function s6() {
  await start();
  const dir = folder("s6-same");
  const inA = await shellTab("s6-same", dir);
  const aId = (await state()).foreground;
  const made = await b("new_session", {});
  const inB = await shellTab("s6-same", dir);
  const r = await b("sessions", {});
  check("S6 the same folder opened in B gets a different tab id from A's, and each chat lists only its own",
    inA.id !== inB.id && same(rowOf(r, aId)?.tabIds, [inA.id]) && same(rowOf(r, made.session)?.tabIds, [inB.id]),
    JSON.stringify({ a: { chat: aId, tab: inA.id, tabIds: rowOf(r, aId)?.tabIds }, b: { chat: made.session, tab: inB.id, tabIds: rowOf(r, made.session)?.tabIds } }));
  evidence("S6", { inA, inB, sessions: r });
}

async function s7() {
  await start();
  // A owns a project too, so it's never the empty chat a launch clears away.
  await shellTab("s7-keep");
  const aId = (await state()).foreground;
  const made = await b("new_session", {});
  const x = await agentTab("s7-x");
  const keysBefore = (await b("storage_keys", { match: x.id })).keys;

  await openChats();
  const del = await frontDeleteButton("New chat");
  if (!del) throw new Error('no Delete button on the "● New chat" row of the Chats popover');
  await b("click", { id: del });
  const armed = (await b("find", { text: "Delete with 1 project?", exact: true, match_case: true })).matches;
  check('S7 the first click arms the row as "Delete with 1 project?"', armed.length === 1, JSON.stringify(armed));
  if (!armed.length) throw new Error('the Delete button never read "Delete with 1 project?"');
  await b("click", { text: "Delete with 1 project?", exact: true, match_case: true });
  const gone = await until("B to leave sessions", (s) => !rowOf(s, made.session), 5000).then((r) => r.s, () => null);
  const after = gone ?? (await state());
  const keysAfter = (await b("storage_keys", { match: x.id })).keys;
  check("S7 the second click deletes B: it's gone from sessions and A is in front", !!gone && after.foreground === aId,
    JSON.stringify({ deleted: made.session, foreground: after.foreground, a: aId, sessions: after.sessions.map((r) => r.id) }));
  check("S7 storage_keys for X's id comes back [] (it had keys before the delete)", keysBefore.length > 0 && keysAfter.length === 0,
    JSON.stringify({ before: keysBefore, after: keysAfter }));
  await b("key", { name: "Search chats", key: "Escape" }).catch(() => {});
  evidence("S7", { made, x, keysBefore, keysAfter, sessions: after.sessions });
}

/** The `session` arg on a chat that hasn't been in front since launch: its tabs exist only
 *  in its row until the op loads them (fix round 1: the op used to look them up before
 *  React rendered them, and said "no tab"). */
async function s8() {
  await start();
  await shellTab("s8-a1");
  await shellTab("s8-a2");
  const a = (await state()).foreground;
  await b("new_session", {});
  await shellTab("s8-b");
  await quit();
  await start({ fresh: false });
  const s0 = (await until("both chats after the relaunch", (x) => x.sessions?.length === 2 && x.tabs.length >= 1, 60000)).s;
  const behind = s0.sessions.find((r) => r.id !== s0.foreground);
  const ids = behind?.tabIds ?? [];
  check("S8 after a relaunch the chat behind has its two tabs in its row and none on screen",
    !!behind && ids.length === 2 && !s0.tabs.some((t) => ids.includes(t.id)),
    JSON.stringify({ a, foreground: s0.foreground, behind: behind?.id, ids, onScreen: s0.tabs.map((t) => t.name) }));
  if (!behind || ids.length !== 2) throw new Error("no chat behind with two tabs to act on");
  // The bridge finds the tab in the tabs App holds (liveRef). If App's close then reads
  // the rendered list instead (tabsRef, set only on a render), it finds nothing to close
  // and the tab stays open: name that cause.
  const lag = (op) => (e) => {
    const why = /still open|still listed/.test(e.message) ? "tabsRef lags liveRef: App acted on the rendered list, which didn't have the chat's tabs yet. " : "";
    check(`S8 ${op} with session on a chat never in front answers`, false, `${why}${e.message}`);
    throw e;
  };
  const closed = await b("close_project", { session: behind.id, tab: "s8-a1" }).catch(lag("close_project"));
  const removed = await b("remove_project", { session: behind.id, tab: "s8-a2" }).catch(lag("remove_project"));
  const r = await b("sessions", {});
  const row = rowOf(r, behind.id);
  check("S8 close_project and remove_project with session work on a chat never in front: s8-a1 is in its Closed list, s8-a2 is gone, the chat in front is untouched",
    closed.closed?.name === "s8-a1" && same(removed.removed, [ids[1]]) && same(row?.tabIds, []) && same(row?.closed.map((c) => c.id), [ids[0]]) && r.foreground === s0.foreground,
    JSON.stringify({ closed: closed.closed, removed: removed.removed, row: { tabIds: row?.tabIds, closed: row?.closed.map((c) => c.id) }, foreground: r.foreground }));
  evidence("S8", { before: s0.sessions, closed, removed, after: r.sessions });
}

await main("sessions", [
  ["S1-S2", s1s2, ["S1", "S2"]],
  ["S3-S4", s3s4, ["S3", "S4"]],
  ["S5", s5],
  ["S6", s6],
  ["S7", s7],
  ["S8", s8],
]);
