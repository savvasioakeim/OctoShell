// Shared pieces of the in-app checks (orchestrator.mjs, tabs.mjs): the scripted `claude`,
// evidence files, checks, and a scenario runner that keeps the test build off the user's
// screen while he works.
//
// Each scenario waits for IDLE_S seconds of HID idle and for machine pressure to leave RED
// before it launches the app, then polls the idle time every second and the pressure about
// every 10 s. Input from him, or RED, kills the app at once and the scenario runs again
// after the next idle stretch; its partial checks are thrown away. A pressure probe that
// fails counts as RED. Waits for idle that add up past IDLE_CAP_MIN (default 60) end the
// script with exit code 3 ("waiting for idle"). Importing this file starts nothing.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { call, kill, launch, quit, sleep, APP, BUILT } from "../test-bridge/client.mjs";
import { Back, WaitCap, guard, pressureRed, waitIdleStretch, waited, IDLE_S } from "../test-bridge/idle.mjs";
import { BIN, STUB } from "../test-bridge/claude-stub.mjs";

const HOME = os.homedir();
export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const SANDBOX = path.join(HOME, "Library/Caches/octoshell-run/sandbox/inapp");
export const CONFIG_DIR = process.env.OCTO_TEST_CLAUDE_DIR || path.join(HOME, ".claude");
export const MODEL = "claude-haiku-5-5";
const CAP_MS = Number(process.env.IDLE_CAP_MIN || 60) * 60_000;
const log = (m) => console.error(`${new Date().toISOString()} ${m}`);

// ───────────────────────────── arguments ─────────────────────────────

/** `--expect a,b` (or repeated) and `--only O1,O4`. Expect defaults to `today`. */
export function parseArgs(argv) {
  const expect = new Set();
  const only = new Set();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const list = (v) => (v ?? "").split(",").map((x) => x.trim()).filter(Boolean);
    if (a === "--expect") for (const x of list(argv[++i])) expect.add(x);
    else if (a.startsWith("--expect=")) for (const x of list(a.slice(9))) expect.add(x);
    else if (a === "--only") for (const x of list(argv[++i])) only.add(x);
    else throw new Error(`unknown argument ${a} (use --expect today|fixed|closeKeeps[,…] and --only <scenarios>)`);
  }
  for (const x of expect) if (!["today", "fixed", "closeKeeps"].includes(x)) throw new Error(`unknown --expect ${x}`);
  if (!expect.size) expect.add("today");
  return { expect, only };
}

// ───────────────────────────── stub ─────────────────────────────

/** Put the scripted `claude` first on the test build's PATH, answering by `rules`
 *  (`[{match, reply?, delayMs?, error?}]`). Call after launch(): a fresh launch wipes the cache.
 *  The stub runs from a copy in the cache: the test build may have no privacy grant for
 *  ~/Documents, and reading the repo's copy would hang on a prompt nobody answers. */
export function installStub(rules) {
  fs.mkdirSync(BIN, { recursive: true });
  fs.mkdirSync(STUB, { recursive: true });
  const copy = path.join(STUB, "claude-stub.mjs");
  fs.copyFileSync(path.join(REPO, "scripts/test-bridge/claude-stub.mjs"), copy);
  const exe = path.join(BIN, "claude");
  fs.writeFileSync(exe, `#!/bin/sh\n# Scripted claude for the in-app checks (scripts/inapp/lib.mjs). Removed when they end.\nexec "${process.execPath}" "${copy}" "$@"\n`);
  fs.chmodSync(exe, 0o755);
  fs.writeFileSync(path.join(STUB, "script.json"), JSON.stringify(rules, null, 2));
  fs.writeFileSync(path.join(STUB, "prompts.jsonl"), "");
}

export function removeStub() {
  fs.rmSync(path.join(BIN, "claude"), { force: true });
  fs.rmSync(STUB, { recursive: true, force: true });
}

/** What the scripted orchestrator was sent, oldest first: `[{at, text}]`. */
export function stubPrompts() {
  try {
    return fs.readFileSync(path.join(STUB, "prompts.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  } catch { return []; }
}

// ───────────────────────────── evidence and checks ─────────────────────────────

let evidenceDir = null;
let scriptName = "inapp";
const sha = () => { try { return execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: REPO }).toString().trim(); } catch { return "nogit"; } };

function dir() {
  if (!evidenceDir) {
    evidenceDir = process.env.OCTO_INAPP_EVIDENCE || path.join(HOME, "Library/Caches/octoshell-run/evidence/inapp", sha(), scriptName);
    fs.mkdirSync(evidenceDir, { recursive: true });
  }
  return evidenceDir;
}

/** Write `obj` as `<evidence>/<name>.json`; returns the path. */
export function evidence(name, obj) {
  const f = path.join(dir(), `${name}.json`);
  fs.writeFileSync(f, JSON.stringify(obj, null, 2));
  return f;
}

/** A state answer without the settings, and each tab cut to what the checks read. */
export function slim(s) {
  if (!s) return s;
  return {
    activeTab: s.activeTab,
    tabs: s.tabs?.map((t) => ({
      id: t.id, name: t.name, cwd: t.cwd, active: t.active, mode: t.mode, busy: t.busy,
      agent: { status: t.agent?.status, busy: t.agent?.busy, sessionId: t.agent?.sessionId, model: t.agent?.model },
      review: t.review ? { passes: t.review.passes, active: t.review.active } : null,
      blockCount: t.blockCount,
      blocks: t.blocks?.slice(-8),
    })),
    orchestrator: s.orchestrator,
    notifyLog: s.notifyLog,
  };
}

const results = [];
let pending = null;
let currentScenario = "";

/** One assertion. `extra` lands in the summary next to it (e.g. `{knownBug: "H3"}`). */
export function check(name, pass, detail = "", extra = {}) {
  const r = { scenario: currentScenario, name, pass: !!pass, detail, ...extra };
  (pending ?? results).push(r);
  log(`${r.pass ? "PASS" : "FAIL"} ${name}${detail ? `: ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`);
  return !!pass;
}

/** Capture the test build's main window into the evidence folder, the way the bridge's
 *  MCP `screenshot` does: its largest normal window, even behind other windows. Answers
 *  the path, or null when the capture failed (no Screen Recording grant for this
 *  process, say); a missing picture never fails a check. */
export function shot(name) {
  try {
    const ep = JSON.parse(fs.readFileSync(path.join(HOME, "Library/Caches/OctoShell-com.octoshell.test/test-bridge.json"), "utf8"));
    const js = `ObjC.import("CoreGraphics");
const all = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo($.kCGWindowListOptionAll, $.kCGNullWindowID)));
const mine = all.filter((w) => w.kCGWindowOwnerPID === ${Number(ep.pid)} && w.kCGWindowLayer === 0 && w.kCGWindowAlpha > 0 && w.kCGWindowBounds.Width > 100 && w.kCGWindowBounds.Height > 100);
mine.sort((a, b) => b.kCGWindowBounds.Width * b.kCGWindowBounds.Height - a.kCGWindowBounds.Width * a.kCGWindowBounds.Height);
mine.length ? String(mine[0].kCGWindowNumber) : "";`;
    const win = execFileSync("osascript", ["-l", "JavaScript", "-e", js], { timeout: 20000 }).toString().trim();
    if (!/^\d+$/.test(win)) throw new Error(`no window for pid ${ep.pid}`);
    const f = path.join(dir(), `${name}.png`);
    execFileSync("screencapture", ["-l", win, "-x", "-o", f], { timeout: 20000, stdio: "pipe" });
    log(`screenshot ${f}`);
    return f;
  } catch (e) {
    log(`screenshot ${name} failed: ${String(e.stderr || e.message).trim()}`);
    return null;
  }
}

// ───────────────────────────── the bridge, stopping on input ─────────────────────────────

let interrupted = false;
const back = () => { if (interrupted) throw new Back("user input"); };

/** A bridge call that fails loudly, and stops at once when the person came back. */
export async function b(op, args = {}) {
  back();
  const r = await call(op, args, { retryMs: 10000 });
  back();
  if (r.ok === false) throw new Error(`${op} ${JSON.stringify(args)}: ${r.error}`);
  return r;
}

export async function pause(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { back(); await sleep(Math.min(250, end - Date.now())); }
}

export const state = () => b("state", { blocks: 50 });
export const tabNamed = (s, name) => s.tabs.find((t) => t.name === name);

/** Poll `state` until `fn(state)` is truthy. Answers `{s, v, ms}`. */
export async function until(what, fn, ms = 30000, every = 300) {
  const t0 = Date.now();
  let last;
  for (;;) {
    last = await state();
    const v = await fn(last);
    if (v) return { s: last, v, ms: Date.now() - t0 };
    if (Date.now() - t0 > ms) {
      const e = new Error(`timed out after ${ms} ms waiting for ${what}`);
      e.state = slim(last);
      throw e;
    }
    await pause(every);
  }
}

/** The text is on screen (case-sensitive, as `wait_for text`). */
export async function shown(text) {
  const f = await b("find", { text, match_case: true });
  if (f.matches?.length) return true;
  const t = await b("snapshot", { max_chars: 500000 });
  return (t.tree || "").includes(text);
}

export async function untilShown(text, ms = 30000, { gone = false } = {}) {
  const t0 = Date.now();
  for (;;) {
    if ((await shown(text)) !== gone) return Date.now() - t0;
    if (Date.now() - t0 > ms) throw new Error(`timed out after ${ms} ms waiting for "${text}"${gone ? " to go" : ""}`);
    await pause(300);
  }
}

/** The id of the first button named `button` within a few snapshot lines after the text
 *  line `text` (a sidebar row's name, then its × or Reopen). */
export async function buttonNear(text, button, within = 8) {
  const { tree } = await b("snapshot", { max_chars: 500000 });
  const lines = (tree || "").split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() !== `- text: ${text}`) continue;
    for (let j = i + 1; j < Math.min(lines.length, i + within); j++) {
      const m = lines[j].match(/- button "((?:[^"\\]|\\.)*)" \[(e\d+)\]/);
      if (m && m[1].includes(button)) return m[2];
    }
  }
  return null;
}

/** The id of the × ("Close project") button on the sidebar row for project `name`.
 *  A row is itself a button (ProjectSidebar.tsx:343) and the snapshot does not list what
 *  is inside a button, so the × is not in the snapshot. `find` does see it, though. Every
 *  row's name reads "<project>×<branch…>" (the row's text), and the × buttons come back in
 *  the same document order as the rows, so the Nth × belongs to the Nth row. */
export async function closeButtonOf(name) {
  const rows = (await b("find", { role: "button", name: "×" })).matches;
  const xs = (await b("find", { role: "button", name: "Close project", exact: true })).matches;
  if (rows.length !== xs.length) throw new Error(`the sidebar has ${rows.length} project rows but ${xs.length} Close project buttons (a menu open?)`);
  const i = rows.findIndex((r) => r.name.includes(`${name}×`));
  return i < 0 ? null : xs[i].id;
}

// ───────────────────────────── app and folders ─────────────────────────────

/** Launch the test build and point agents and the orchestrator at haiku on the test profile.
 *  Stops before the app starts (no window) once the guard has seen input or RED pressure. */
export async function start({ fresh = true } = {}) {
  back();
  await launch({ fresh, beforeSpawn: back });
  back();
  if (!fresh) return {};
  const p = await b("settings_set", { section: "profiles", value: { name: "test", configDir: CONFIG_DIR } });
  const profileId = p.result;
  await b("settings_set", { section: "agent", value: { provider: "claude", model: MODEL, profileId, approval: false } });
  await b("settings_set", { section: "orchestrator", value: { provider: "claude", model: MODEL, profileId } });
  return { profileId };
}

/** A fresh folder under the sandbox; with `commit`, a git repo on main with one commit. */
export function folder(name, { git = false, commit = false } = {}) {
  const d = path.join(SANDBOX, name);
  if (!d.startsWith(SANDBOX + "/")) throw new Error(`refusing a folder outside the sandbox: ${d}`);
  fs.rmSync(d, { recursive: true, force: true });
  fs.mkdirSync(d, { recursive: true });
  if (git || commit) execFileSync("git", ["init", "-q", "-b", "main"], { cwd: d });
  if (commit) {
    fs.writeFileSync(path.join(d, "README.md"), `# ${name}\n`);
    execFileSync("git", ["add", "."], { cwd: d });
    execFileSync("git", ["-c", "user.name=inapp", "-c", "user.email=inapp@example.invalid", "commit", "-q", "-m", "init"], { cwd: d });
  }
  return d;
}

export async function agentTab(name, cwd = folder(name, { git: true })) {
  const r = await b("open_tab", { cwd, name, kind: "agent", provider: "claude", model: MODEL, approval: false, config_dir: CONFIG_DIR });
  return r.tab;
}

export async function shellTab(name, cwd = folder(name)) {
  const r = await b("open_tab", { cwd, name, kind: "shell" });
  return r.tab;
}

// ───────────────────────────── runner ─────────────────────────────

/** Only ours: the copy launch() runs, not the installed app or another session's build. */
function appRunning() {
  try { execFileSync("pgrep", ["-f", `${APP}/Contents/MacOS/`], { stdio: "ignore" }); return true; } catch { return false; }
}

/** Run one scenario under the idle and pressure gates. Input from the person kills the
 *  app and runs it again later; a script error is a FAIL. The app and the stub are gone
 *  afterwards either way. */
export async function scenario(name, fn, { attempts = 6 } = {}) {
  currentScenario = name;
  let redStops = 0;
  for (let attempt = 1; ; attempt++) {
    await waitIdleStretch(`${name} attempt ${attempt}`, { pressure: true, capMs: CAP_MS });
    pending = [];
    interrupted = false;
    let ticks = 0;
    const watch = setInterval(() => {
      if (interrupted) return;
      try { guard(); } catch { interrupted = "input"; log(`${name}: input, killing the test build`); kill(); return; }
      if (++ticks % 10 === 0 && pressureRed()) { interrupted = "pressure"; log(`${name}: pressure RED, killing the test build`); kill(); }
    }, 1000);
    try {
      await fn();
      results.push(...pending);
      return;
    } catch (e) {
      if (interrupted || e instanceof Back) {
        kill();
        // RED pressure retries don't use up the attempts meant for input; they have their own 20.
        if (interrupted === "pressure" && ++redStops <= 20) attempt--;
        if (attempt >= attempts) { results.push({ scenario: name, name: `${name} ran`, pass: false, detail: `gave up after ${attempts} interrupted attempts` }); return; }
        log(`${name}: stopped by ${interrupted || "input"}, will run again`);
        continue;
      }
      results.push(...pending);
      const f = evidence(`${name}-error`, { error: String(e.stack || e), state: e.state ?? null });
      results.push({ scenario: name, name: `${name} ran to the end`, pass: false, detail: `${e.message} (see ${f})` });
      log(`FAIL ${name}: ${e.message}`);
      return;
    } finally {
      clearInterval(watch);
      pending = null;
      removeStub();
      if (appRunning()) { try { await quit(); } catch { kill(); } }
    }
  }
}

/** Run `scenarios` (`[id, fn, aliases?]`; all, or those `--only` names), print the summary,
 *  and exit: 1 on any FAIL, 3 when the idle wait passed its cap. */
export async function main(name, scenarios, argv = process.argv.slice(2)) {
  scriptName = name;
  const { expect, only } = parseArgs(argv);
  const cleanup = () => { removeStub(); kill(); };
  process.on("SIGINT", () => { cleanup(); process.exit(130); });
  process.on("SIGTERM", () => { cleanup(); process.exit(143); });
  process.on("SIGHUP", () => { cleanup(); process.exit(129); });
  const t0 = Date.now();
  let capped = null;
  try {
    for (const [id, fn, aliases = []] of scenarios) {
      if (only.size && !only.has(id) && !aliases.some((a) => only.has(a))) continue;
      await scenario(id, () => fn({ expect }));
    }
  } catch (e) {
    if (!(e instanceof WaitCap)) { cleanup(); throw e; }
    capped = e.message;
  }
  removeStub();
  const failed = results.filter((r) => !r.pass);
  const summary = {
    script: name, expect: [...expect], at: new Date().toISOString(), head: sha(),
    app: (() => { try { return { built: BUILT, mtime: fs.statSync(path.join(BUILT, "Contents/MacOS")).mtime }; } catch { return null; } })(),
    idleS: IDLE_S, waitedForIdleMin: Math.round(waited.ms / 6000) / 10, minutes: Math.round((Date.now() - t0) / 6000) / 10,
    capped, pass: results.length - failed.length, fail: failed.length, results,
  };
  const f = evidence("summary", summary);
  console.log(`\n${name} (--expect ${[...expect].join(",")}): ${summary.pass} PASS, ${summary.fail} FAIL. Evidence: ${path.dirname(f)}`);
  for (const r of results) console.log(`  ${r.pass ? "PASS" : "FAIL"}  ${r.name}${r.knownBug ? `  [knownBug ${r.knownBug}]` : ""}`);
  if (capped) { console.log(`NEEDS_CONTEXT waiting for idle: ${capped}`); process.exit(3); }
  process.exit(failed.length ? 1 : 0);
}
