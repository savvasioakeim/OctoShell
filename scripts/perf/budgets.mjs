// Perf budgets from the design, on the debug test build with a synthetic store of
// 10 chats × 30 tabs × 200 blocks. Pure: no I/O.

/**
 * One perf run, as measure.mjs records it.
 * @typedef {object} PerfResult
 * @property {{ coreWebkitMB: number, cpuPct: number, allMB?: number, byKind?: Record<string, number> }} idle
 * @property {{ median?: number, interactiveMs?: number[] }} switchMs  popover-click timing, and the time until the new chat is interactive
 * @property {number} launchMs
 * @property {{ linear: boolean }} storage
 */

export const BUDGETS = { idleRssMB: 350, idleCpuPct: 2, switchMs: 300, launchMs: 6000, linearTolerance: 0.15 };

const round = (n) => Math.round(n * 10) / 10;
const base = (comm) => String(comm).split("/").pop();

const secs = (t) => t.split(":").reduce((acc, x) => acc * 60 + Number(x), 0);

/** Parse `ps -o pid=,rss=,time=,comm=` output into rows. Skips blank or malformed lines. */
export function parsePsOutput(text) {
  const rows = [];
  for (const l of String(text ?? "").split("\n")) {
    const [pid, rss, time, ...comm] = l.trim().split(/\s+/);
    if (!/^\d+$/.test(pid ?? "") || !/^\d+$/.test(rss ?? "") || !time || !comm.length) continue;
    rows.push({ pid: Number(pid), rssMB: Number(rss) / 1024, cpuS: secs(time), comm: base(comm.join(" ")) });
  }
  return rows;
}

/** Group process rows by kind. Core plus WebKit = octoshell + webview + webkit-other. */
export function summarizeProcs(rows) {
  const byKind = {};
  for (const { comm, rssMB } of rows) {
    const name = base(comm);
    let kind;
    if (/^octoshell/i.test(name)) kind = "octoshell";
    else if (/WebContent/.test(name)) kind = "webview";
    else if (/WebKit/.test(name)) kind = "webkit-other";
    else if (name === "claude" || name === "node") kind = "agents";
    else kind = name;
    byKind[kind] = (byKind[kind] ?? 0) + rssMB;
  }
  const sum = (ks) => ks.reduce((a, k) => a + (byKind[k] ?? 0), 0);
  return {
    coreWebkitMB: round(sum(["octoshell", "webview", "webkit-other"])),
    allMB: round(Object.values(byKind).reduce((a, b) => a + b, 0)),
    byKind,
  };
}

export function median(xs) {
  const s = [...xs].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Nearest-rank 90th percentile. */
export function p90(xs) {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.max(0, Math.ceil(s.length * 0.9) - 1)];
}

/** The switch number: median of the interactive times when present, else the click timing median. */
function switchValue(r) {
  const i = r.switchMs?.interactiveMs;
  return Array.isArray(i) && i.length ? median(i) : r.switchMs?.median;
}

// Numeric budgets: [key, label, unit, get, limit]. Storage is a flag, handled apart.
const METRICS = [
  ["idleRss", "idle RSS", "MB", (r) => r.idle?.coreWebkitMB, BUDGETS.idleRssMB],
  ["idleCpu", "idle CPU", "%", (r) => r.idle?.cpuPct, BUDGETS.idleCpuPct],
  ["switch", "switch", "ms", switchValue, BUDGETS.switchMs],
  ["launch", "launch", "ms", (r) => r.launchMs, BUDGETS.launchMs],
];

/** One line per number over budget. */
export function checkBudgets(r) {
  const out = [];
  for (const [, label, unit, get, limit] of METRICS) {
    const v = get(r);
    if (typeof v === "number" && v > limit) out.push(`${label} ${round(v)} ${unit} > ${limit} ${unit}`);
  }
  if (r.storage && r.storage.linear === false) out.push("storage does not grow linearly with blocks");
  return out;
}

/**
 * A lane fails when a number is over budget and either the baseline was within
 * budget or the lane made it more than 10% worse. A missing baseline counts every breach.
 */
export function laneVerdict(r, baseline) {
  const failures = [];
  for (const [, label, unit, get, limit] of METRICS) {
    const v = get(r);
    if (typeof v !== "number" || v <= limit) continue;
    const b = baseline ? get(baseline) : undefined;
    const baseWithin = typeof b !== "number" || b <= limit;
    if (baseWithin) failures.push(`${label} ${round(v)} ${unit} > ${limit} ${unit} (baseline within budget)`);
    else if (v > b * 1.1) failures.push(`${label} ${round(v)} ${unit} is over ${limit} ${unit} and more than 10% worse than baseline ${round(b)} ${unit}`);
  }
  if (r.storage && r.storage.linear === false && (!baseline || baseline.storage?.linear !== false)) failures.push("storage does not grow linearly with blocks");
  return { pass: failures.length === 0, failures };
}
