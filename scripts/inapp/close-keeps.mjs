// In-app checks that Close keeps a project and Remove frees it, through the test
// bridge's close_project, reopen_project, remove_project and storage_keys (Task 2.5).
//
//   node scripts/inapp/close-keeps.mjs [--only CK1,CK3,CK5,CK6]
//
// CK1, CK2 and CK4 share one launch and one real haiku tab (ck-a): close it, reopen it,
// then remove it. CK6 writes a synthetic store into the quit test build. Idle and
// pressure gates: see lib.mjs.
import fs from "node:fs";
import os from "node:os";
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

const ENDPOINT = path.join(os.homedir(), "Library/Caches/OctoShell-com.octoshell.test/test-bridge.json");

/** The test build's process tree, from its pid in the bridge endpoint. */
function appTree() {
  const root = JSON.parse(fs.readFileSync(ENDPOINT, "utf8")).pid;
  const out = [root];
  for (let i = 0; i < out.length; i++) {
    try { for (const c of execFileSync("pgrep", ["-P", String(out[i])]).toString().trim().split("\n")) if (c) out.push(Number(c)); } catch {}
  }
  return out;
}

/** The pids of the `claude` CLIs the test build runs in `cwd` (its process tree, read
 *  with ps and lsof). Pids only: a CLI's command line carries MCP tokens, so it is
 *  parsed here and never kept. */
function cliPids(cwd) {
  const tree = appTree();
  let ps = "";
  try { ps = execFileSync("ps", ["-o", "pid=,args=", "-p", tree.join(",")]).toString(); } catch (e) { ps = e.stdout?.toString() ?? ""; }
  const clis = ps.split("\n").map((l) => l.trim().match(/^(\d+)\s+(\S+)/)).filter((m) => m && /(^|\/)claude$/.test(m[2])).map((m) => Number(m[1]));
  if (!clis.length) return [];
  let lsof = "";
  try { lsof = execFileSync("lsof", ["-a", "-d", "cwd", "-Fpn", "-p", clis.join(",")]).toString(); } catch (e) { lsof = e.stdout?.toString() ?? ""; }
  const want = fs.realpathSync(cwd);
  const hits = [];
  let pid = 0;
  for (const l of lsof.split("\n")) {
    if (l.startsWith("p")) pid = Number(l.slice(1));
    else if (l.startsWith("n") && l.slice(1) === want) hits.push(pid);
  }
  return hits;
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** CLIs of `cwd` still running: any of `before` still alive, plus any the tree shows now. */
const cliLeft = (cwd, before) => [...new Set([...before.filter(alive), ...cliPids(cwd)])];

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
  const procsBefore = cliPids(a.cwd);
  const r = await b("close_project", { tab: a.id });
  const s1 = await state();
  const procs = await until("ck-a's CLI to exit", () => cliLeft(a.cwd, procsBefore).length === 0, 10000, 500).then(() => [], () => cliLeft(a.cwd, procsBefore));
  check(
    "CK1 close_project drops ck-a from tabs, puts it in closed, and stops the claude CLI it ran (seen before, gone after)",
    r.closed?.id === a.id && !s1.tabs.some((t) => t.id === a.id) && s1.closed.some((c) => c.id === a.id) && procsBefore.length > 0 && procs.length === 0,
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
  const procsBeforeRemove = cliPids(a.cwd);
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
  const procsAfter = await until("ck-a's CLI to exit", () => cliLeft(a.cwd, procsBeforeRemove).length === 0, 10000, 500).then(() => [], () => cliLeft(a.cwd, procsBeforeRemove));
  const s4 = await state();
  check(
    "CK4 remove_project leaves no key (but risk 7's) and no blocks row for ck-a within 2 s, and 2 s later, and stops the claude CLI (seen before, gone after)",
    rm.removed?.includes(a.id) && keysBefore.length > 0 && rowBefore === 1 && at2.ms <= 2000 && !at2.keys.length && !at2.row && !later.keys.length && !later.row && procsBeforeRemove.length > 0 && !procsAfter.length && !s4.tabs.some((t) => t.id === a.id) && !s4.closed.some((c) => c.id === a.id),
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
  // Only the tab in front is built after the restart (Task 4.3b): its row shrinks to 80
  // blocks on its first save (H16), and the other four keep their 200 until shown. The
  // reclaim check is relative to the rows' bytes as measured here, so it holds either
  // way: measure once the sizes hold still.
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
  const lastRemoveAt = Date.now();
  // The VACUUM that counts follows the last remove (each one restarts its 10 s timer), never
  // the one a minute after launch. Its own sizes are the reclaim: the folder's du also
  // holds the WAL, whose TRUNCATE alone would pass.
  let vac = null;
  let lastVacuum = null;
  for (const end = Date.now() + 30000; Date.now() < end; ) {
    lastVacuum = (await b("state", { blocks: 0 })).vacuum;
    if (lastVacuum && lastVacuum.at >= lastRemoveAt) { vac = lastVacuum; break; }
    await pause(500);
  }
  await pause(1000);
  const after = du(DB_DIR);
  const left = Number(sql(`SELECT count(*) FROM blocks WHERE session_id IN (${list})`));
  const reclaimed = vac ? vac.before - vac.after : 0;
  check(
    "CK6 removing 5 tabs runs a VACUUM after the last remove that gives back at least 70% of their rows' bytes",
    removed.length === 5 && rows === 5 && left === 0 && !!vac && reclaimed >= 0.7 * rowBytes,
    { rows, rowBytes, needed: Math.round(0.7 * rowBytes), reclaimed, vacuum: vac, t0, lastRemoveAt, ...(vac ? {} : { lastAutoVacuum: lastVacuum }), duBefore: before, duAfter: after, left },
  );
  evidence("CK6", { written, ids, rows, rowBytes, reclaimed, vacuum: vac, t0, lastRemoveAt, lastAutoVacuum: lastVacuum, duBefore: before, duAfter: after, left, removed });
}

await main("close-keeps", [
  ["CK1", ckAgent, ["CK2", "CK4"]],
  ["CK3", ck3],
  ["CK5", ck5],
  ["CK6", ck6],
]);
