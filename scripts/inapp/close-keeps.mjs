// In-app checks that Close keeps a project and Remove frees it, through the test
// bridge's close_project, reopen_project, remove_project and storage_keys (Task 2.5).
//
//   node scripts/inapp/close-keeps.mjs [--only CK1,CK3,CK5,CK6]
//
// CK1, CK2 and CK4 share one launch and one real haiku tab (ck-a): close it, reopen it,
// then remove it. CK6 writes a synthetic store into the quit test build. Idle and
// pressure gates: see lib.mjs.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { quit } from "../test-bridge/client.mjs";
import { writeStore, DB_DIR } from "../perf/writeStore.mjs";
import {
  agentTab, b, check, evidence, folder, main, pause, shellTab, slim, start, state, tabNamed, until,
} from "./lib.mjs";

const DB = path.join(DB_DIR, "octoshell.db");
const PROMPT = "Reply with just OK.";
const WT_BUTTON = "Create an isolated git worktree";
/** Keys Remove leaves behind on purpose until the lane 9 sweep (plan risk 7). */
const RISK7 = /^octoshell\.(effort|pr|peers|declseen)\./;

/** One value from the test build's database, read with `sqlite3 -readonly`. */
function sql(query) {
  return execFileSync("sqlite3", ["-readonly", DB, query], { timeout: 10000 }).toString().trim();
}
const rowCount = (id) => Number(sql(`SELECT count(*) FROM blocks WHERE session_id = '${id.replace(/'/g, "''")}'`));

/** The pids of processes whose command line holds any of `texts` (pgrep -f), minus this
 *  one. Pids only: an agent CLI's command line carries MCP tokens. A tab's CLI holds the
 *  tab id (OCTO_SESSION in --mcp-config) and, once resumed, its session id. */
function pgrep(...texts) {
  const out = new Set();
  for (const t of texts) {
    try {
      for (const pid of execFileSync("pgrep", ["-f", t]).toString().trim().split("\n")) if (pid && Number(pid) !== process.pid) out.add(Number(pid));
    } catch {}
  }
  return [...out];
}

const du = (dir) => Number(execFileSync("du", ["-sk", dir]).toString().split(/\s/)[0]) * 1024;

/** A tab's agent turn is over: not busy, a session, and at least `blocks` blocks. */
const turnOver = (id, blocks) => (s) => {
  const t = s.tabs.find((x) => x.id === id);
  return t && !t.agent.busy && t.agent.status !== "active" && t.agent.sessionId && t.blockCount >= blocks && t.blocks.some((x) => x.kind === "agentText" && x.role === "assistant") ? t : null;
};

/** The last stream_tail seq of a tab, 0 when it printed nothing yet. */
async function streamSeq(id) {
  const t = await b("stream_tail", { tab: id, lines: 1 });
  return t.lines.at(-1)?.seq ?? 0;
}

/** CK1, CK2, CK4: one haiku tab closed, reopened, then removed. */
async function ckAgent() {
  await start();
  await shellTab("ck-keep");
  const a = await agentTab("ck-a");
  await b("select_tab", { tab: a.id });
  await b("type", { tab: a.id, text: PROMPT, submit: true });
  const first = (await until("ck-a's first turn", turnOver(a.id, 2), 180000, 500)).v;
  const S = first.agent.sessionId;
  const B = first.blockCount;

  // CK1: Close drops the tab, lists it as closed, and stops its CLI.
  const procsBefore = pgrep(S, a.id);
  const r = await b("close_project", { tab: a.id });
  const s1 = await state();
  const procs = await until("no process holding the tab or session id", () => pgrep(S, a.id).length === 0, 10000, 500).then(() => [], () => pgrep(S, a.id));
  check(
    "CK1 close_project drops ck-a from tabs, puts it in closed, and leaves no process holding its tab or session id",
    r.closed?.id === a.id && !s1.tabs.some((t) => t.id === a.id) && s1.closed.some((c) => c.id === a.id) && procs.length === 0,
    { closed: r.closed, inTabs: s1.tabs.some((t) => t.id === a.id), inClosed: s1.closed.some((c) => c.id === a.id), processesBefore: procsBefore.length, processes: procs },
  );
  evidence("CK1", { sessionId: S, blocks: B, closed: r.closed, stateClosed: s1.closed, processesBefore: procsBefore, processes: procs, state: slim(s1) });

  // CK2: Reopen gives the same tab back, and the next turn resumes the same session.
  const re = await b("reopen_project", { id: a.id });
  const back = re.tab;
  check(
    "CK2 reopen_project gives the same id, the same blocks, the same session and agent mode",
    back.id === a.id && back.blockCount === B && back.agent.sessionId === S && back.mode === "agent" && !(await state()).closed.some((c) => c.id === a.id),
    { id: back.id, blocks: `${back.blockCount} (was ${B})`, sessionId: back.agent.sessionId, mode: back.mode },
  );
  const since = await streamSeq(a.id);
  await b("type", { tab: a.id, text: PROMPT, submit: true });
  const second = (await until("ck-a's second turn", turnOver(a.id, B + 2), 180000, 500)).v;
  const tail = await b("stream_tail", { tab: a.id, lines: 500, since_seq: since });
  const said = tail.lines.filter((l) => l.line.includes(`"session_id":"${S}"`)).length;
  const other = [...new Set(tail.lines.flatMap((l) => [...l.line.matchAll(/"session_id":"([^"]+)"/g)].map((m) => m[1])).filter((x) => x !== S))];
  check(
    "CK2 the next turn keeps the session id, and the stream says so",
    second.agent.sessionId === S && said > 0 && other.length === 0,
    { sessionId: second.agent.sessionId, linesWithS: said, otherIds: other, blocks: second.blockCount },
  );
  evidence("CK2", { reopened: back, second: { sessionId: second.agent.sessionId, blocks: second.blockCount }, streamLines: tail.lines.length, linesWithS: said, otherIds: other });

  // CK4: Remove forgets every key and the history row, and they stay gone. The plan keeps
  // today's key list (risk 7): effort, pr, peers and declseen stay until the lane 9 sweep,
  // so they are listed as left behind, not failed.
  const keysBefore = (await b("storage_keys", { match: a.id })).keys;
  const rowBefore = rowCount(a.id);
  const procsBeforeRemove = pgrep(S, a.id);
  const rm = await b("remove_project", { tab: a.id });
  const t0 = Date.now();
  const look = async () => {
    const all = (await b("storage_keys", { match: a.id })).keys;
    return { keys: all.filter((k) => !RISK7.test(k)), leftBehind: all.filter((k) => RISK7.test(k)), row: rowCount(a.id), ms: Date.now() - t0 };
  };
  let at2 = await look();
  while ((at2.keys.length || at2.row) && Date.now() - t0 < 2000) { await pause(200); at2 = await look(); }
  await pause(2000);
  const later = await look();
  const procsAfter = await until("no process holding the tab or session id", () => pgrep(S, a.id).length === 0, 10000, 500).then(() => [], () => pgrep(S, a.id));
  const s4 = await state();
  check(
    "CK4 remove_project leaves no key (but risk 7's) and no blocks row for ck-a within 2 s, and 2 s later, and no process holding its tab or session id",
    rm.removed?.includes(a.id) && keysBefore.length > 0 && rowBefore === 1 && at2.ms <= 2000 && !at2.keys.length && !at2.row && !later.keys.length && !later.row && !procsAfter.length && !s4.tabs.some((t) => t.id === a.id) && !s4.closed.some((c) => c.id === a.id),
    { removed: rm.removed, before: { keys: keysBefore.length, row: rowBefore, processes: procsBeforeRemove.length }, within2s: at2, twoSecondsLater: later, processes: procsAfter },
    later.leftBehind.length ? { knownLeftover: `risk 7: ${later.leftBehind.join(", ")}` } : {},
  );
  evidence("CK4", { removed: rm.removed, before: { keys: keysBefore, row: rowBefore, processes: procsBeforeRemove }, within2s: at2, twoSecondsLater: later, processes: procsAfter, state: slim(s4) });
}

/** CK3: a block that just finished survives a Close straight after it. */
async function ck3() {
  await start();
  await shellTab("ck3-keep");
  const t = await shellTab("ck-c");
  await b("select_tab", { tab: t.id });
  await b("type", { tab: t.id, text: "echo closing-fast", submit: true });
  await until("the echo block to succeed", (s) => tabNamed(s, "ck-c")?.blocks.some((x) => x.kind === "command" && x.command === "echo closing-fast" && x.status === "success"), 30000, 100);
  const closed = await b("close_project", { tab: t.id });
  const re = await b("reopen_project", { id: t.id });
  const s = await b("state", { tab: t.id, blocks: 50 });
  const last = s.tabs[0].blocks.filter((x) => x.kind === "command").at(-1);
  check("CK3 closing at once after a command keeps its block: the last block after reopen is echo closing-fast", re.tab.id === t.id && last?.command === "echo closing-fast", { closed: closed.closed, last });
  evidence("CK3", { closed: closed.closed, reopened: re.tab, last, blocks: s.tabs[0].blocks });
}

/** CK5: opening a closed folder, or a closed worktree, brings back the same tab. */
async function ck5() {
  await start();
  await shellTab("ck5-keep");
  const cwd = folder("ck-b");
  const t = await shellTab("ck-b", cwd);
  await b("type", { tab: t.id, text: "echo ck-b-history", submit: true });
  const ran = await until("ck-b's echo", (s) => tabNamed(s, "ck-b")?.blocks.some((x) => x.command === "echo ck-b-history" && x.status === "success"), 30000);
  const blocks = tabNamed(ran.s, "ck-b").blockCount;
  await b("close_project", { tab: t.id });
  const o = await b("open_tab", { cwd, name: "ck-b" });
  const back = (await until("ck-b to come back", (s) => tabNamed(s, "ck-b"), 10000)).v;
  check("CK5 open_tab on a closed folder gives the same id and history", o.tab.id === t.id && back.id === t.id && back.blockCount === blocks && back.blocks.some((x) => x.command === "echo ck-b-history"), `${back.id} (was ${t.id}), ${back.blockCount} blocks (was ${blocks})`);

  // A closed worktree isn't an unopened row any more (H15: it is in Closed). The path an
  // unopened row took, adoptWorktree, is also what New worktree on the same branch takes.
  const repo = folder("ck-repo5", { commit: true });
  const root = await shellTab("ck-repo5", repo);
  await b("select_tab", { tab: root.id });
  const make = async () => {
    await b("click", { role: "button", name: WT_BUTTON });
    await b("type", { role: "textbox", name: "branch name", text: "feat/ck5", submit: true });
    return (await until("the feat-ck5 tab", (s) => tabNamed(s, "feat-ck5"), 60000)).v;
  };
  const wt = await make();
  await b("type", { tab: wt.id, text: "echo ck5-worktree", submit: true });
  const wtRan = await until("the worktree's echo", (s) => tabNamed(s, "feat-ck5")?.blocks.some((x) => x.command === "echo ck5-worktree" && x.status === "success"), 30000);
  const wtBlocks = tabNamed(wtRan.s, "feat-ck5").blockCount;
  await b("close_project", { tab: wt.id });
  const closedNow = (await state()).closed;
  await b("select_tab", { tab: root.id });
  const wtBack = await make();
  check(
    "CK5 a closed worktree adopted again (New worktree on its branch) gives the same id and history",
    closedNow.some((c) => c.id === wt.id) && wtBack.id === wt.id && wtBack.cwd === wt.cwd && wtBack.blockCount === wtBlocks && !(await state()).closed.some((c) => c.id === wt.id),
    `${wtBack.id} (was ${wt.id}), ${wtBack.blockCount} blocks (was ${wtBlocks})`,
  );
  evidence("CK5", { folder: { before: t.id, reopened: o.tab }, worktree: { before: wt, closed: closedNow, reopened: wtBack }, state: slim(await state()) });
}

/** CK6: Remove gives the space back. Five synthetic tabs of 200 blocks, all removed. */
async function ck6() {
  await start();
  await quit();
  const written = writeStore({ chats: 1, tabs: 5, messages: 0 });
  await start({ fresh: false });
  const ids = (await until("the 5 synthetic tabs", (s) => s.tabs.length === 5 && s.tabs, 60000)).v.map((t) => t.id);
  // Rows shrink to 80 blocks on their first save (H16): measure once the sizes hold still.
  const files = () => ["octoshell.db", "octoshell.db-wal"].map((f) => { try { return fs.statSync(path.join(DB_DIR, f)).size; } catch { return 0; } }).join("/");
  await pause(5000);
  let prev = files();
  for (let i = 0; i < 20; i++) { await pause(1500); const now = files(); if (now === prev) break; prev = now; }
  const list = ids.map((id) => `'${id}'`).join(",");
  const rows = Number(sql(`SELECT count(*) FROM blocks WHERE session_id IN (${list})`));
  const rowBytes = Number(sql(`SELECT coalesce(sum(length(CAST(data AS BLOB))), 0) FROM blocks WHERE session_id IN (${list})`));
  const before = du(DB_DIR);
  const t0 = Date.now();
  const removed = [];
  for (const id of ids) removed.push(...(await b("remove_project", { tab: id })).removed);
  const vac = await until("an automatic VACUUM after the removes", (s) => s.vacuum && s.vacuum.at >= t0 && s.vacuum, 30000, 500).then((x) => x.v, () => null);
  await pause(1000);
  const after = du(DB_DIR);
  const left = Number(sql(`SELECT count(*) FROM blocks WHERE session_id IN (${list})`));
  const freed = before - after;
  check(
    "CK6 removing 5 tabs runs a VACUUM that shrinks the database, and the folder gives back at least 70% of their rows' bytes",
    removed.length === 5 && rows === 5 && left === 0 && !!vac && vac.after < vac.before && freed >= 0.7 * rowBytes,
    { rows, rowBytes, duBefore: before, duAfter: after, freed, needed: Math.round(0.7 * rowBytes), vacuum: vac, left },
  );
  evidence("CK6", { written, ids, rows, rowBytes, duBefore: before, duAfter: after, freed, vacuum: vac, left, removed });
}

await main("close-keeps", [
  ["CK1", ckAgent, ["CK2", "CK4"]],
  ["CK3", ck3],
  ["CK5", ck5],
  ["CK6", ck6],
]);
