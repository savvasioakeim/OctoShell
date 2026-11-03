// Perf run against the "OctoShell Test" build and the synthetic store (see budgets.mjs for the numbers).
//   node scripts/perf/measure.mjs [--blocks N] [--chats N] [--tabs N] [--messages N]
//        [--label <name>] [--format today|sessions] [--compare <json>] [--enforce] [--out <json>] [--front]
// Writes ~/Documents/Code/octoshell-run/perf/baseline-<label>.json (run-<label>.json with --compare); label defaults to the buildId.
// buildId is read from the built app (CFBundleVersion + Info.plist mtime), not the script's worktree, so A/B arms are labelled by what they ran.
// --enforce exits 1 when the verdict against --compare fails. IDLE_S (default 300) is the HID idle
// wait before each phase. Importing this file starts nothing; only run() launches the app.
// sample, tree, children and ps are ported from octoshell-run/perf/perf.mjs; the idle guard lives in ../test-bridge/idle.mjs.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { launch, quit, kill, must, call, sleep, APP, launchInfo } from "../test-bridge/client.mjs";
import { guard, nap, phase } from "../test-bridge/idle.mjs";
import { checkBudgets, laneVerdict, summarizeProcs, summarizeFootprint, parseTopOutput, parseVmStat, parseSwapUsedMB, pressureLevel, median, p90, parsePsOutput } from "./budgets.mjs";
import { makeStore } from "./synth.mjs";
import { writeStore, DEFAULTS, DB_DIR, WEBKIT_DIR } from "./writeStore.mjs";

const HOME = os.homedir();
const OUT_DIR = path.join(HOME, "Documents/Code/octoshell-run/perf");
const APP_BIN_DIR = `${APP}/Contents/MacOS/`;
const log = (m) => console.error(`${new Date().toISOString()} ${m}`);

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
/** The built app's identity: CFBundleVersion plus the bundle binary's mtime. */
export function buildId() {
  let v = "unknown", t = "";
  try { v = execFileSync("defaults", ["read", `${APP}/Contents/Info`, "CFBundleVersion"]).toString().trim(); } catch {}
  try { t = fs.statSync(`${APP}/Contents/Info.plist`).mtime.toISOString(); } catch {}
  return `${v}@${t}`;
}
const webkit = () => pids("com.apple.WebKit");

/**
 * Physical footprint per pid. Chosen: one `top -l 1 -stats pid,mem,cmprs` call for the whole set, filtered by pid.
 * `footprint -p` forks once per pid (31 shells plus webkit) and wants extra privileges for other users' processes;
 * top's MEM column is the same phys_footprint and one call costs far less on a machine already under pressure.
 * Unlike RSS it does not count clean shared pages the kernel reclaims, so it is stable across pressure.
 */
export function footprints(list) {
  if (!list.length) return [];
  try { return parseTopOutput(execFileSync("top", ["-l", "1", "-stats", "pid,mem,cmprs", "-n", "5000"], { maxBuffer: 64 << 20 }).toString()); } catch { return []; }
}
const sh = (cmd, args) => { try { return execFileSync(cmd, args).toString(); } catch { return ""; } };
/** System memory state at sample time, plus the per-zsh control from the footprint summary. */
export function pressureNow(fpSum) {
  const vm = parseVmStat(sh("vm_stat", []));
  const level = pressureLevel(sh("sysctl", ["-n", "kern.memorystatus_vm_pressure_level"]).trim());
  return { perZshRssMB: fpSum.perZshRssMB, perZshFootprintMB: fpSum.perZshFootprintMB, freeMB: vm.freeMB, compressorMB: vm.compressorMB, swapUsedMB: parseSwapUsedMB(sh("sysctl", ["-n", "vm.swapusage"])), level };
}

/** Samples for `ms`: memory from the last reading, CPU (% of one core) from CPU-time deltas. */
export async function sample(procsFn, ms = 60000) {
  const a = ps(procsFn()), t0 = Date.now(); let last = a;
  while (Date.now() - t0 < ms) { await nap(2000); const now = ps(procsFn()); if (now.length) last = now; }
  const cpu0 = Object.fromEntries(a.map((p) => [p.pid, p.cpuS]));
  const cpuS = last.reduce((s, p) => s + (p.cpuS - (cpu0[p.pid] ?? p.cpuS)), 0);
  const sum = summarizeProcs(last);
  if (!sum.byKind.octoshell) throw new Error("sample: no octoshell process in the final reading, refusing to record zeros");
  const fpSum = summarizeFootprint(last, footprints(last.map((p) => p.pid)));
  return {
    coreWebkitMB: sum.coreWebkitMB, allMB: sum.allMB, cpuPct: Math.round((cpuS / ((Date.now() - t0) / 1000)) * 1000) / 10, byKind: sum.byKind,
    footprintMB: fpSum.footprintMB, byKindFootprint: fpSum.byKindFootprint, pressure: pressureNow(fpSum),
  };
}

// ---- storage ----
const du = (dir) => { try { return Number(execFileSync("du", ["-sk", dir]).toString().split(/\s/)[0]) * 1024; } catch { return 0; } };
const size = (f) => { try { return fs.statSync(f).size; } catch { return 0; } };
function storageNow() {
  return { dbBytes: size(path.join(DB_DIR, "octoshell.db")), walBytes: size(path.join(DB_DIR, "octoshell.db-wal")), webkitBytes: du(WEBKIT_DIR), totalBytes: du(DB_DIR) + du(WEBKIT_DIR) };
}

// ---- app helpers ----
const prepare = async () => { await launch({ fresh: true, beforeSpawn: guard }); await quit(); };
const mainPids = () => pids(APP_BIN_DIR);

async function timedLaunch(store) {
  await quit();
  const written = writeStore(store);
  const disk = storageNow();
  await launch({ fresh: false, beforeSpawn: guard });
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

/** When the build answers `sessions` (lane 4), time switch_session too: `interactiveMs` is measured
 *  in the page, from the switch to the first frame with the chat's shown tab usable. */
async function switchSessions(n = 10) {
  const list = await call("sessions", {}, { retryMs: 0 });
  if (list.ok === false || !Array.isArray(list.sessions) || list.sessions.length < 2) return null;
  const out = [];
  let noFrames = 0;
  for (let i = 0; i < n; i++) {
    guard();
    const target = list.sessions[1 + (i % Math.min(9, list.sessions.length - 1))];
    const r = await call("switch_session", { session: target.id }, { retryMs: 0 });
    // A build from before lane 4 has no such op; any other failure is a real one, not a fallback.
    if (r.ok === false) { if (/unknown op/.test(r.error ?? "")) return null; throw new Error(`switch_session: ${r.error}`); }
    if (typeof r.interactiveMs === "number") {
      out.push(r.interactiveMs);
      // No animation frame on the way (a hidden window): a timer's number, not comparable.
      if (r.frames === false) noFrames++;
    }
    await sleep(300);
  }
  return out.length ? { ms: out, noFrames } : null;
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
  // --front: bring the window forward first, since macOS may open it behind other windows,
  // and a covered window has no animation frames (noFrameSamples), so its timings don't count.
  if (cfg.front) { try { execFileSync("osascript", ["-e", 'tell application "OctoShell Test" to activate']); } catch {} await sleep(1500); }
  // switch_session first, so each chat's first visit (its shown tab built then, 4.3b) is the one timed.
  const interactive = await switchSessions();
  const click = await switchChats(titles, expected);
  kill();
  return { launches, disk, sampled, click, interactive, written };
}

async function storagePhase(cfg) {
  await prepare();
  writeStore({ ...cfg, blocks: 50 });
  return storageNow();
}

export function parseArgs(argv) {
  const o = { ...DEFAULTS, git: true, enforce: false, compare: null, out: null, label: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--enforce") o.enforce = true;
    else if (a === "--front") o.front = true;
    else if (["--blocks", "--chats", "--tabs", "--messages"].includes(a)) o[a.slice(2)] = Number(argv[++i]);
    else if (a === "--format") o.format = argv[++i];
    else if (a === "--compare") o.compare = argv[++i];
    else if (a === "--label") o.label = argv[++i];
    else if (a === "--out") o.out = argv[++i];
    else throw new Error(`unknown flag ${a}`);
  }
  return o;
}

export async function run(o) {
  const build = buildId();
  const label = o.label ?? build.replace(/[^\w.-]+/g, "_");
  const baseline = o.compare ? JSON.parse(fs.readFileSync(o.compare, "utf8")) : null;
  const cfg = { chats: o.chats, tabs: o.tabs, blocks: o.blocks, messages: o.messages, format: o.format, git: o.git, seed: o.seed, front: o.front };
  const m = await phase("main", () => mainPhase(cfg));
  const s50 = await phase("storage-50", () => storagePhase(cfg));
  const per = (bytes, blocks) => Math.round(bytes / (cfg.chats * cfg.tabs * blocks));
  const b200 = per(m.disk.totalBytes, cfg.blocks), b50 = per(s50.totalBytes, 50);
  const r = {
    label, buildId: build, at: new Date().toISOString(),
    store: { chats: cfg.chats, tabs: cfg.tabs, blocks: cfg.blocks, messages: cfg.messages },
    launchMs: median(m.launches), launches: m.launches,
    idle: m.sampled,
    switchMs: { median: median(m.click), p90: p90(m.click), all: m.click, method: m.interactive ? "switch_session" : "chats-popover",
      ...(m.interactive
        ? {
            interactiveMs: m.interactive.ms,
            noFrameSamples: m.interactive.noFrames,
            note: "median/p90/all are the Chats popover clicks, run after switch_session here, so every chat is warm; a build without switch_session clicks cold chats. Raw click medians don't compare across those arms.",
          }
        : {}) },
    storage: { dbBytes: m.disk.dbBytes, walBytes: m.disk.walBytes, webkitBytes: m.disk.webkitBytes, bytesPerBlock50: b50, bytesPerBlock200: b200, linear: Math.abs(b200 - b50) / Math.max(b200, b50, 1) <= 0.15 },
  };
  r.over = checkBudgets(r);
  if (baseline) r.verdict = laneVerdict(r, baseline);
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const file = o.out ?? path.join(OUT_DIR, `${baseline ? "run" : "baseline"}-${label}.json`);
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
