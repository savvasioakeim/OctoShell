// Perf run against the "OctoShell Test" build and the synthetic store (see budgets.mjs for the numbers).
//   node scripts/perf/measure.mjs [--blocks N] [--chats N] [--tabs N] [--messages N]
//        [--format today|sessions] [--compare <json>] [--enforce] [--out <json>]
// Writes ~/Documents/Code/octoshell-run/perf/baseline-<sha>.json (run-<sha>.json with --compare).
// --enforce exits 1 when the verdict against --compare fails. IDLE_S (default 300) is the HID idle
// wait before each phase. Importing this file starts nothing; only run() launches the app.
// sample, tree, children, ps and the idle guard are ported from octoshell-run/perf/perf.mjs.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { launch, quit, kill, must, call, sleep, APP, launchInfo } from "../test-bridge/client.mjs";
import { checkBudgets, laneVerdict, summarizeProcs, median, p90, parsePsOutput } from "./budgets.mjs";
import { makeStore } from "./synth.mjs";
import { writeStore, DEFAULTS, DB_DIR, WEBKIT_DIR } from "./writeStore.mjs";

const HOME = os.homedir();
const OUT_DIR = path.join(HOME, "Documents/Code/octoshell-run/perf");
const IDLE_S = Number(process.env.IDLE_S || 300);
const APP_BIN_DIR = `${APP}/Contents/MacOS/`;
const log = (m) => console.error(`${new Date().toISOString()} ${m}`);

// ---- HID idle guard (ported) ----
export function hidIdleSeconds() {
  const m = execFileSync("ioreg", ["-c", "IOHIDSystem"]).toString().match(/"HIDIdleTime" = (\d+)/);
  if (!m) throw new Error("cannot read HIDIdleTime from ioreg");
  return Number(m[1]) / 1e9;
}
class Back extends Error {}
let watching = false;
const guard = () => { if (watching && hidIdleSeconds() < 4) throw new Back("user input"); };
async function nap(ms) { const end = Date.now() + ms; while (Date.now() < end) { guard(); await sleep(Math.min(1000, end - Date.now())); } }
async function waitIdleStretch(why) {
  watching = false;
  log(`waiting for ${IDLE_S} s idle (${why})`);
  while (hidIdleSeconds() < IDLE_S) await sleep(15000);
  log("idle, starting");
  watching = true;
}

// ---- processes (ported) ----
export const pids = (pat) => { try { return execFileSync("pgrep", ["-f", pat]).toString().trim().split("\n").filter(Boolean).map(Number); } catch { return []; } };
export function children(p) { try { return execFileSync("pgrep", ["-P", String(p)]).toString().trim().split("\n").filter(Boolean).map(Number); } catch { return []; } }
export function tree(root) { const out = [root]; for (let i = 0; i < out.length; i++) for (const c of children(out[i])) out.push(c); return out; }
/** `ps -p` exits 1 when a listed pid died after pgrep, but still prints the live ones: use that output. */
export function ps(list) {
  if (!list.length) return [];
  try {
    return parsePsOutput(execFileSync("ps", ["-o", "pid=,rss=,time=,comm=", "-p", list.join(",")]).toString());
  } catch (e) { return parsePsOutput(e?.stdout?.toString?.() ?? ""); }
}
const webkit = () => pids("com.apple.WebKit");

/** Samples for `ms`: memory from the last reading, CPU (% of one core) from CPU-time deltas. */
export async function sample(procsFn, ms = 60000) {
  const a = ps(procsFn()), t0 = Date.now(); let last = a;
  while (Date.now() - t0 < ms) { await nap(2000); const now = ps(procsFn()); if (now.length) last = now; }
  const cpu0 = Object.fromEntries(a.map((p) => [p.pid, p.cpuS]));
  const cpuS = last.reduce((s, p) => s + (p.cpuS - (cpu0[p.pid] ?? p.cpuS)), 0);
  const sum = summarizeProcs(last);
  if (!sum.byKind.octoshell) throw new Error("sample: no octoshell process in the final reading, refusing to record zeros");
  return { coreWebkitMB: sum.coreWebkitMB, allMB: sum.allMB, cpuPct: Math.round((cpuS / ((Date.now() - t0) / 1000)) * 1000) / 10, byKind: sum.byKind };
}

// ---- storage ----
const du = (dir) => { try { return Number(execFileSync("du", ["-sk", dir]).toString().split(/\s/)[0]) * 1024; } catch { return 0; } };
const size = (f) => { try { return fs.statSync(f).size; } catch { return 0; } };
function storageNow() {
  return { dbBytes: size(path.join(DB_DIR, "octoshell.db")), walBytes: size(path.join(DB_DIR, "octoshell.db-wal")), webkitBytes: du(WEBKIT_DIR), totalBytes: du(DB_DIR) + du(WEBKIT_DIR) };
}

// ---- app helpers ----
const prepare = async () => { await launch({ fresh: true }); await quit(); };
const mainPids = () => pids(APP_BIN_DIR);

async function timedLaunch(store) {
  await quit();
  const written = writeStore(store);
  const disk = storageNow();
  await launch({ fresh: false });
  const want = (s) => s.tabs?.length === (store.chats > 0 ? store.tabs : 0) && s.orchestrator?.messageCount === store.messages;
  for (;;) {
    guard();
    const s = await call("state", { blocks: 1 });
    if (s.ok !== false && want(s)) return { ms: Date.now() - launchInfo.spawnedAt, disk, written };
    if (Date.now() - launchInfo.spawnedAt > 120000) throw new Error(`launch: state never reached ${store.tabs} tabs and ${store.messages} messages`);
    await sleep(100);
  }
}

const lastText = (c) => { const m = JSON.parse(c.data).messages; return m[m.length - 1]?.content ?? ""; };

async function switchChats(titles, expected, n = 10) {
  const clickMs = [];
  for (let i = 0; i < n; i++) {
    const k = i % titles.length;
    guard();
    await must("click", { role: "button", name: "Chats" });
    const t0 = Date.now();
    await must("click", { text: titles[k] });
    for (;;) {
      guard();
      const s = await call("state", { blocks: 1 });
      const last = s.orchestrator?.messages?.at(-1)?.text ?? "";
      if (s.ok !== false && last && last.startsWith(expected[k].slice(0, 60))) break;
      if (Date.now() - t0 > 20000) throw new Error(`switch to ${titles[k]} never showed its last message`);
      await sleep(20);
    }
    clickMs.push(Date.now() - t0);
    await sleep(300);
  }
  return clickMs;
}

/** When the build answers `sessions` (lane 4), time switch_session too. The reply shape is lane 4's; read defensively. */
async function switchSessions(n = 10) {
  const list = await call("sessions", {}, { retryMs: 0 });
  if (list.ok === false || !Array.isArray(list.sessions) || list.sessions.length < 2) return null;
  const out = [];
  for (let i = 0; i < n; i++) {
    guard();
    const target = list.sessions[1 + (i % Math.min(9, list.sessions.length - 1))];
    const r = await call("switch_session", { id: target.id ?? target.session ?? target }, { retryMs: 0 });
    if (r.ok === false) return null;
    if (typeof r.interactiveMs === "number") out.push(r.interactiveMs);
    await sleep(300);
  }
  return out.length ? out : null;
}

async function mainPhase(cfg) {
  const store = { ...cfg };
  await prepare();
  const launches = []; let disk, sampled, titles, expected, written;
  for (let i = 0; i < 3; i++) {
    const before = new Set(webkit());
    const r = await timedLaunch(store);
    launches.push(r.ms); if (i === 0) { disk = r.disk; written = r.written; }
    log(`launch ${i + 1}: ${r.ms} ms`);
    if (i < 2) continue;
    const procs = () => [...new Set([...mainPids().flatMap(tree), ...webkit().filter((p) => !before.has(p))])];
    await nap(30000);
    sampled = await sample(procs, 60000);
    log(`idle ${JSON.stringify(sampled)}`);
    const chats = makeStore({ ...store, seed: store.seed, root: "/x" }).chats;
    titles = chats.slice(1, 10).map((c) => JSON.parse(c.data).title); expected = chats.slice(1, 10).map(lastText);
  }
  const click = await switchChats(titles, expected);
  const interactive = await switchSessions();
  kill();
  return { launches, disk, sampled, click, interactive, written };
}

async function storagePhase(cfg) {
  await prepare();
  writeStore({ ...cfg, blocks: 50 });
  return storageNow();
}

async function phase(name, fn) {
  for (let attempt = 1; attempt <= 20; attempt++) {
    await waitIdleStretch(`${name} attempt ${attempt}`);
    try { return await fn(); } catch (e) {
      kill();
      if (e instanceof Back) { log(`${name}: stopped, user input`); continue; }
      throw e;
    }
  }
  throw new Error(`${name}: gave up after 20 attempts`);
}

export function parseArgs(argv) {
  const o = { ...DEFAULTS, git: true, enforce: false, compare: null, out: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--enforce") o.enforce = true;
    else if (["--blocks", "--chats", "--tabs", "--messages"].includes(a)) o[a.slice(2)] = Number(argv[++i]);
    else if (a === "--format") o.format = argv[++i];
    else if (a === "--compare") o.compare = argv[++i];
    else if (a === "--out") o.out = argv[++i];
    else throw new Error(`unknown flag ${a}`);
  }
  return o;
}

export async function run(o) {
  const sha = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: path.dirname(fileURLToPath(import.meta.url)) }).toString().trim();
  const baseline = o.compare ? JSON.parse(fs.readFileSync(o.compare, "utf8")) : null;
  const cfg = { chats: o.chats, tabs: o.tabs, blocks: o.blocks, messages: o.messages, format: o.format, git: o.git, seed: o.seed };
  const m = await phase("main", () => mainPhase(cfg));
  const s50 = await phase("storage-50", () => storagePhase(cfg));
  const per = (bytes, blocks) => Math.round(bytes / (cfg.chats * cfg.tabs * blocks));
  const b200 = per(m.disk.totalBytes, cfg.blocks), b50 = per(s50.totalBytes, 50);
  const r = {
    sha, at: new Date().toISOString(),
    store: { chats: cfg.chats, tabs: cfg.tabs, blocks: cfg.blocks, messages: cfg.messages },
    launchMs: median(m.launches), launches: m.launches,
    idle: m.sampled,
    switchMs: { median: median(m.click), p90: p90(m.click), all: m.click, method: m.interactive ? "switch_session" : "chats-popover", ...(m.interactive ? { interactiveMs: m.interactive } : {}) },
    storage: { dbBytes: m.disk.dbBytes, walBytes: m.disk.walBytes, webkitBytes: m.disk.webkitBytes, bytesPerBlock50: b50, bytesPerBlock200: b200, linear: Math.abs(b200 - b50) / Math.max(b200, b50, 1) <= 0.15 },
  };
  r.over = checkBudgets(r);
  if (baseline) r.verdict = laneVerdict(r, baseline);
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const file = o.out ?? path.join(OUT_DIR, `${baseline ? "run" : "baseline"}-${sha}.json`);
  fs.writeFileSync(file, JSON.stringify(r, null, 2));
  console.log(JSON.stringify(r, null, 2)); log(`wrote ${file}`);
  return r;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const o = parseArgs(process.argv.slice(2));
    const r = await run(o);
    if (o.enforce && r.verdict && !r.verdict.pass) process.exit(1);
  } catch (e) { kill(); console.error(e.stack || e.message); process.exit(1); }
}
