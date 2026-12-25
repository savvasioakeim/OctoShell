// npm run test:perf: how long a full workspace takes to come back, and what the
// app costs while nobody touches it. Runs the test build against made-up
// projects, so your own workspace is neither read nor needed.
//
//   node scripts/perf/measure.mjs [--projects 10] [--launches 3] [--label name] [--compare file.json]
//
// Needs `npm run test:build`, and Node 22.13 or newer for node:sqlite. Compare
// only runs from the same machine, with the same options.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { DATA_DIR, RUN, appPid, call, kill, launch, quit, sandbox, sleep, spawnedAt } from "../test-bridge/client.mjs";

/** What the app keeps per project (MAX_PERSISTED_BLOCKS in ShellController.ts). */
const BLOCKS = 80;
const SETTLE_MS = 10_000;
const SAMPLE_MS = 20_000;

function options(argv) {
  const o = { projects: 10, launches: 3, label: new Date().toISOString().slice(0, 16).replace(/\D+/g, "-"), compare: null };
  for (let i = 0; i < argv.length; i += 2) {
    const k = argv[i].replace(/^--/, "");
    if (!(k in o) || argv[i + 1] === undefined) throw new Error(`unknown or incomplete option ${argv[i]}`);
    o[k] = typeof o[k] === "number" ? Number(argv[i + 1]) : argv[i + 1];
  }
  if (!(o.projects >= 1 && o.launches >= 1)) throw new Error("--projects and --launches need a number from 1 up");
  return o;
}

const LINE = "build commit deploy editor feature index kernel merge output query render state update window\n";
/** A project's history: the same mix and sizes every time. */
function history(cwd) {
  const start = Date.now() - BLOCKS * 60_000;
  return Array.from({ length: BLOCKS }, (_, i) => {
    const base = { id: randomUUID(), startedAt: start + i * 60_000 };
    if (i % 4 === 1) return { ...base, kind: "agentText", role: "user", text: LINE.repeat(2) };
    if (i % 4 === 2) return { ...base, kind: "agentText", role: "assistant", provider: "claude", text: `## Step ${i}\n\n${LINE.repeat(8)}` };
    if (i % 4 === 3) return { ...base, kind: "agentTool", toolName: "Bash", toolInput: "npm test", status: "success", result: LINE.repeat(15) };
    const text = LINE.repeat(12);
    return { ...base, kind: "command", command: `echo ${i}`, status: "success", exitCode: 0, cwd, outputText: text, frozenHtml: `<pre>${text}</pre>` };
  });
}

/** Fill the test profile with `n` projects. */
async function seed(n) {
  const root = sandbox("perf");
  const projects = Array.from({ length: n }, (_, i) => {
    const cwd = path.join(root, `p${i}`);
    fs.mkdirSync(cwd);
    return { id: randomUUID(), name: `p${i}`, cwd };
  });
  await launch(); // creates the database, through the app's own migrations
  await call("storage_set", { key: "octoshell.projects", value: projects });
  await quit();
  const db = new DatabaseSync(path.join(DATA_DIR, "octoshell.db"));
  const put = db.prepare("INSERT OR REPLACE INTO blocks (session_id, data, updated_at) VALUES (?, ?, ?)");
  for (const p of projects) put.run(p.id, JSON.stringify(history(p.cwd)), Date.now());
  db.close();
  return projects;
}

/** Milliseconds from starting the process until every project is back with its history. */
async function timedLaunch(projects) {
  await launch({ fresh: false });
  for (;;) {
    const { tabs } = await call("state", { blocks: 0 });
    if (projects.every((p) => tabs.find((t) => t.id === p.id)?.blockCount >= BLOCKS)) return Date.now() - spawnedAt;
    if (Date.now() - spawnedAt > 90_000) {
      throw new Error(`the projects never came back: ${JSON.stringify(tabs.map((t) => [t.name, t.blockCount]))}`);
    }
    await sleep(50);
  }
}

/** Every process on the machine: pid, parent, name, memory (bytes), CPU time used (s). */
function processes() {
  if (process.platform === "win32") {
    // The private working set, which is the number Task Manager shows. Adding up
    // plain working sets would count what processes share once per process.
    const script =
      "$t = Get-CimInstance Win32_PerfRawData_PerfProc_Process | Where-Object IDProcess -ne 0 | " +
      "Select-Object IDProcess, CreatingProcessID, Name, WorkingSetPrivate, PercentProcessorTime; ConvertTo-Json -Compress @($t)";
    const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { maxBuffer: 1 << 26, windowsHide: true });
    return JSON.parse(out).map((p) => ({
      pid: p.IDProcess, ppid: p.CreatingProcessID, name: p.Name.replace(/#\d+$/, ""), mem: Number(p.WorkingSetPrivate), cpu: Number(p.PercentProcessorTime) / 1e7,
    }));
  }
  return execFileSync("ps", ["-axo", "pid=,ppid=,rss=,time=,comm="], { maxBuffer: 1 << 26 }).toString().trim().split("\n").map((l) => {
    const [, pid, ppid, rss, time, comm] = l.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/);
    return { pid: +pid, ppid: +ppid, name: path.basename(comm), mem: rss * 1024, cpu: time.split(":").reduce((s, x) => s * 60 + Number(x), 0) };
  });
}

const isWebKit = (p) => p.name.startsWith("com.apple.WebKit");
/** The app, everything it started, and on macOS the WebKit processes that
 *  appeared with it: launchd starts those, so they are nobody's children. */
function ours(all, webkitBefore) {
  const pids = new Set([appPid()]);
  for (let size = 0; size !== pids.size; ) {
    size = pids.size;
    for (const p of all) if (pids.has(p.ppid)) pids.add(p.pid);
  }
  return all.filter((p) => pids.has(p.pid) || (isWebKit(p) && !webkitBefore.has(p.pid)));
}

const MB = (n) => Math.round(n / 1024 / 1024);
async function idle(webkitBefore) {
  // The terminals start one after another behind the window: wait for the last one.
  for (let had = -1, now; (now = ours(processes(), webkitBefore).length) > had; had = now) await sleep(SETTLE_MS);
  const before = new Map(ours(processes(), webkitBefore).map((p) => [p.pid, p.cpu]));
  const t0 = Date.now();
  await sleep(SAMPLE_MS);
  const after = ours(processes(), webkitBefore);
  const seconds = (Date.now() - t0) / 1000;
  const kinds = { app: 0, webview: 0, shells: 0 };
  for (const p of after) kinds[p.pid === appPid() ? "app" : /webview|webkit/i.test(p.name) ? "webview" : "shells"] += p.mem;
  const cpu = after.reduce((s, p) => s + p.cpu - (before.get(p.pid) ?? 0), 0);
  return {
    memoryMB: { app: MB(kinds.app), webview: MB(kinds.webview), appAndWebview: MB(kinds.app + kinds.webview), shells: MB(kinds.shells) },
    cpuPercentOfOneCore: Math.round((cpu / seconds) * 1000) / 10,
    processes: after.length,
  };
}

const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

try {
  const o = options(process.argv.slice(2));
  const projects = await seed(o.projects);
  const launches = [];
  let webkitBefore;
  for (let i = 0; i < o.launches; i++) {
    await quit();
    if (i === o.launches - 1) webkitBefore = new Set(processes().filter(isWebKit).map((p) => p.pid));
    launches.push(await timedLaunch(projects));
    console.error(`launch ${i + 1}: ${launches.at(-1)} ms`);
  }
  const result = {
    label: o.label, at: new Date().toISOString(), platform: process.platform,
    store: { projects: o.projects, blocksEach: BLOCKS },
    launchMs: median(launches), launches, idle: await idle(webkitBefore),
  };
  await quit();
  const dir = path.join(RUN, "perf");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${o.label.replace(/[^\w-]+/g, "_")}.json`);
  fs.writeFileSync(file, JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
  console.log(`written to ${file}`);
  if (o.compare) {
    const was = JSON.parse(fs.readFileSync(o.compare, "utf8"));
    if (was.platform !== result.platform || JSON.stringify(was.store) !== JSON.stringify(result.store)) throw new Error("not comparable: a different system or a different store");
    const row = (name, get) => console.log(`${name.padEnd(28)} ${String(get(was)).padStart(8)} -> ${String(get(result)).padStart(8)}`);
    console.log(`\n${was.label} -> ${result.label}`);
    row("launch, ms", (r) => r.launchMs);
    row("memory, app + webview, MB", (r) => r.idle.memoryMB.appAndWebview);
    row("memory, shells, MB", (r) => r.idle.memoryMB.shells);
    row("idle CPU, % of one core", (r) => r.idle.cpuPercentOfOneCore);
  }
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
} finally {
  kill();
}
