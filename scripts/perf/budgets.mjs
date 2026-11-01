// Perf budgets from the design, on the debug test build with a synthetic store of
// 10 chats × 30 tabs × 200 blocks. Pure: no I/O.

/**
 * One perf run, as measure.mjs records it.
 * @typedef {object} PerfResult
 * @property {{ coreWebkitMB: number, footprintMB?: number, byKindFootprint?: Record<string, number>, pressure?: object, cpuPct: number, allMB?: number, byKind?: Record<string, number> }} idle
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

function kindOf(comm) {
  const name = base(comm);
  if (/^octoshell/i.test(name)) return "octoshell";
  if (/WebContent/.test(name)) return "webview";
  if (/WebKit/.test(name)) return "webkit-other";
  if (name === "claude" || name === "node") return "agents";
  return name;
}

/** Group process rows by kind. Core plus WebKit = octoshell + webview + webkit-other. */
export function summarizeProcs(rows) {
  const byKind = {};
  for (const { comm, rssMB } of rows) {
    const kind = kindOf(comm);
    byKind[kind] = (byKind[kind] ?? 0) + rssMB;
  }
  const sum = (ks) => ks.reduce((a, k) => a + (byKind[k] ?? 0), 0);
  return {
    coreWebkitMB: round(sum(["octoshell", "webview", "webkit-other"])),
    allMB: round(Object.values(byKind).reduce((a, b) => a + b, 0)),
    byKind,
  };
}

/** "636M", "1.5G", "512K", "88B" or a bare number (bytes) to MB. NaN when unparseable. */
export function parseSizeMB(tok) {
  const m = /^(\d+(?:\.\d+)?)([BKMGT]?)[+-]?$/i.exec(String(tok ?? "").trim());
  if (!m) return NaN;
  const f = { B: 1 / 1048576, K: 1 / 1024, M: 1, G: 1024, T: 1048576 }[m[2].toUpperCase() || "B"];
  return Number(m[1]) * f;
}

/** Parse `top -l 1 -stats pid,mem,cmprs` rows into [{ pid, footprintMB, cmprsMB }]. Header and junk lines are skipped. */
export function parseTopOutput(text) {
  const rows = [];
  for (const l of String(text ?? "").split("\n")) {
    const [pid, mem, cmprs] = l.trim().split(/\s+/);
    if (!/^\d+$/.test(pid ?? "")) continue;
    const footprintMB = parseSizeMB(mem);
    if (Number.isNaN(footprintMB)) continue;
    const c = parseSizeMB(cmprs);
    rows.push({ pid: Number(pid), footprintMB, cmprsMB: Number.isNaN(c) ? 0 : c });
  }
  return rows;
}

/**
 * Join ps rows (pid, comm) with top rows by pid and group physical footprint by kind.
 * perZshFootprintMB / perZshRssMB are the per-shell means: the pressure control, since zsh code never changes between arms.
 */
export function summarizeFootprint(psRows, topRows) {
  const fp = new Map(topRows.map((r) => [r.pid, r.footprintMB]));
  const byKindFootprint = {}; let zshFp = 0, zshRss = 0, zsh = 0;
  for (const { pid, comm, rssMB } of psRows) {
    if (!fp.has(pid)) continue;
    const kind = kindOf(comm);
    byKindFootprint[kind] = (byKindFootprint[kind] ?? 0) + fp.get(pid);
    if (kind === "zsh") { zsh++; zshFp += fp.get(pid); zshRss += rssMB; }
  }
  const sum = (ks) => ks.reduce((a, k) => a + (byKindFootprint[k] ?? 0), 0);
  for (const k of Object.keys(byKindFootprint)) byKindFootprint[k] = round(byKindFootprint[k]);
  return {
    footprintMB: round(sum(["octoshell", "webview", "webkit-other"])),
    byKindFootprint,
    perZshFootprintMB: zsh ? round(zshFp / zsh) : null,
    perZshRssMB: zsh ? round(zshRss / zsh) : null,
  };
}

/** vm_stat text to { freeMB, compressorMB } using the page size from its header. */
export function parseVmStat(text) {
  const t = String(text ?? "");
  const page = Number(/page size of (\d+) bytes/.exec(t)?.[1] ?? 16384);
  const pages = (label) => Number(new RegExp(`${label}:\\s+(\\d+)`).exec(t)?.[1]);
  const mb = (n) => (Number.isFinite(n) ? round((n * page) / 1048576) : null);
  return { freeMB: mb(pages("Pages free")), compressorMB: mb(pages("Pages occupied by compressor")) };
}

/** `sysctl vm.swapusage` text to used MB, or null. */
export function parseSwapUsedMB(text) {
  const m = /used = ([\d.]+)([KMG])/.exec(String(text ?? ""));
  return m ? round(parseSizeMB(m[1] + m[2])) : null;
}

/** kern.memorystatus_vm_pressure_level value (1 normal, 2 warn, 4 critical) to a name. */
export function pressureLevel(n) {
  return { 1: "normal", 2: "warn", 4: "critical" }[Number(n)] ?? "unknown";
}

/**
 * Compare two arms. INVALID when the zsh footprint control differs by more than 15% or the pressure level differs.
 * Otherwise returns the footprint delta (b minus a).
 */
export function compareArms(a, b) {
  const pa = a.idle?.pressure ?? {}, pb = b.idle?.pressure ?? {};
  const reasons = [];
  const za = pa.perZshFootprintMB, zb = pb.perZshFootprintMB;
  if (typeof za !== "number" || typeof zb !== "number") reasons.push("perZshFootprintMB missing on one arm");
  else if (Math.abs(za - zb) / Math.min(za, zb) > 0.15) reasons.push(`perZshFootprintMB differs by more than 15% (${za} vs ${zb})`);
  if (pa.level !== pb.level) reasons.push(`pressure level differs (${pa.level} vs ${pb.level})`);
  if (reasons.length) return { valid: false, reasons };
  const fa = a.idle?.footprintMB, fb = b.idle?.footprintMB;
  const deltaMB = typeof fa === "number" && typeof fb === "number" ? round(fb - fa) : null;
  return { valid: true, reasons, deltaMB, deltaPct: deltaMB !== null && fa ? round((deltaMB / fa) * 100) : null };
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
  ["idleRss", "idle RSS", "MB", (r, fp = true) => (fp ? r.idle?.footprintMB : undefined) ?? r.idle?.coreWebkitMB, BUDGETS.idleRssMB],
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
  // Footprint only when both sides have it; otherwise compare RSS with RSS.
  const fp = typeof r.idle?.footprintMB === "number" && (!baseline || typeof baseline.idle?.footprintMB === "number");
  for (const [, label, unit, get, limit] of METRICS) {
    const v = get(r, fp);
    if (typeof v !== "number" || v <= limit) continue;
    const b = baseline ? get(baseline, fp) : undefined;
    const baseWithin = typeof b !== "number" || b <= limit;
    if (baseWithin) failures.push(`${label} ${round(v)} ${unit} > ${limit} ${unit} (baseline within budget)`);
    else if (v > b * 1.1) failures.push(`${label} ${round(v)} ${unit} is over ${limit} ${unit} and more than 10% worse than baseline ${round(b)} ${unit}`);
  }
  if (r.storage && r.storage.linear === false && (!baseline || baseline.storage?.linear !== false)) failures.push("storage does not grow linearly with blocks");
  return { pass: failures.length === 0, failures };
}
