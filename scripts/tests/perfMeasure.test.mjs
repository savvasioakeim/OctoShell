import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { checkBudgets, laneVerdict, parseSizeMB, parseTopOutput, summarizeFootprint, parseVmStat, parseSwapUsedMB, pressureLevel, compareArms } from "../perf/budgets.mjs";

const fx = (n) => new URL(`./fixtures/perf/${n}.json`, import.meta.url);
const arm = (n) => JSON.parse(fs.readFileSync(fx(n), "utf8"));

test("parseSizeMB handles K, M, G, bare bytes and suffix marks", () => {
  assert.equal(parseSizeMB("636M"), 636); assert.equal(parseSizeMB("1.5G"), 1536);
  assert.equal(parseSizeMB("512K"), 0.5); assert.equal(parseSizeMB("1048576"), 1); assert.equal(parseSizeMB("12M+"), 12);
  assert.ok(Number.isNaN(parseSizeMB("abc")));
});
test("parseTopOutput skips header and junk, keeps compressed", () => {
  const rows = parseTopOutput("Processes: 1\nPID    MEM  CMPRS\n53514  636M 563M \n12  2048K 0B\nnope\n7 xx 1M\n");
  assert.deepEqual(rows, [{ pid: 53514, footprintMB: 636, cmprsMB: 563 }, { pid: 12, footprintMB: 2, cmprsMB: 0 }]);
});
test("summarizeFootprint groups by kind and gives the per-zsh control", () => {
  const ps = [
    { pid: 1, comm: "octoshell", rssMB: 154 }, { pid: 2, comm: "com.apple.WebKit.WebContent", rssMB: 295 },
    { pid: 3, comm: "com.apple.WebKit.GPU", rssMB: 80 }, { pid: 4, comm: "zsh", rssMB: 1.6 }, { pid: 5, comm: "zsh", rssMB: 3.4 }, { pid: 6, comm: "zsh", rssMB: 9 },
  ];
  const top = [1, 2, 3, 4, 5].map((pid, i) => ({ pid, footprintMB: [55, 415, 31, 2, 3][i], cmprsMB: 0 }));
  const s = summarizeFootprint(ps, top);
  assert.equal(s.footprintMB, 501); assert.equal(s.byKindFootprint.zsh, 5);
  assert.equal(s.perZshFootprintMB, 2.5); assert.equal(s.perZshRssMB, 2.5);
});
test("vm_stat, swap and pressure level parse", () => {
  const vm = parseVmStat("Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free:     115426.\nPages occupied by compressor:  256000.\n");
  assert.deepEqual(vm, { freeMB: 1803.5, compressorMB: 4000 });
  assert.equal(parseSwapUsedMB("total = 5120.00M  used = 4042.00M  free = 1078.00M  (encrypted)"), 4042);
  assert.equal(pressureLevel("2"), "warn"); assert.equal(pressureLevel("x"), "unknown");
});
test("the idle memory budget uses footprint when present, else RSS", () => {
  const r = (idle) => ({ idle: { cpuPct: 0, ...idle }, switchMs: {}, launchMs: 1 });
  assert.deepEqual(checkBudgets(r({ coreWebkitMB: 540, footprintMB: 340 })), []);
  assert.equal(checkBudgets(r({ coreWebkitMB: 300, footprintMB: 400 })).length, 1);
  assert.equal(checkBudgets(r({ coreWebkitMB: 400 })).length, 1);
});
test("laneVerdict compares footprint only when both arms have it", () => {
  const r = (idle) => ({ idle: { cpuPct: 0, ...idle }, switchMs: {}, launchMs: 1 });
  const head = r({ coreWebkitMB: 540, footprintMB: 340 });
  assert.equal(laneVerdict(head, r({ coreWebkitMB: 300, footprintMB: 330 })).pass, true);
  assert.equal(laneVerdict(head, r({ coreWebkitMB: 300 })).pass, false); // mixed: RSS 540 vs 300 baseline
  assert.equal(laneVerdict(r({ coreWebkitMB: 300, footprintMB: 420 }), r({ coreWebkitMB: 300, footprintMB: 300 })).pass, false);
});
test("compareArms: valid, control drift, pressure level", () => {
  const ok = compareArms(arm("armA"), arm("armB"));
  assert.equal(ok.valid, true); assert.equal(ok.deltaMB, 10);
  assert.equal(compareArms(arm("armA"), arm("armBad")).valid, false);
  assert.match(compareArms(arm("armA"), arm("armWarn")).reasons[0], /pressure level/);
});
test("abCheck CLI prints INVALID and exits 2, or the delta and exits 0", () => {
  const run = (b) => spawnSync("node", [new URL("../perf/abCheck.mjs", import.meta.url).pathname, fx("armA").pathname, fx(b).pathname], { encoding: "utf8" });
  const bad = run("armBad"); assert.equal(bad.status, 2); assert.match(bad.stdout, /INVALID/);
  const ok = run("armB"); assert.equal(ok.status, 0); assert.match(ok.stdout, /delta \+10 MB/); assert.match(ok.stdout, /webview 415/);
});
