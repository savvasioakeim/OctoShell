// Starts and drives a test build of OctoShell (bundle id com.octoshell.test)
// through its test bridge. Works on Windows and macOS. Importing this file has
// no side effects. The idea, and the macOS half, come from dimokol's client on
// handover/workflow.
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

export const TEST_ID = "com.octoshell.test";
const NAME = "OctoShell Test";
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const HOME = os.homedir();
const WIN = process.platform === "win32";
if (!WIN && process.platform !== "darwin") throw new Error("the test client knows Windows and macOS only");

const LOCAL = WIN ? process.env.LOCALAPPDATA : path.join(HOME, "Library/Caches");
const TARGET = path.join(process.env.CARGO_TARGET_DIR || path.join(REPO, "src-tauri/target"), "debug");

/** Everything a run writes that is not the app's own profile. */
export const RUN = process.env.OCTO_RUN_DIR || path.join(LOCAL, "octoshell-test-run");
export const SHOTS = path.join(RUN, "shots");
/** Where `npm run test:build` leaves the app, and the copy that runs: Windows
 *  locks a running exe, and the next build has to be able to replace it. */
const BUILT = WIN ? path.join(TARGET, "octoshell.exe") : path.join(TARGET, `bundle/macos/${NAME}.app`);
const APP = path.join(RUN, "app", WIN ? "octoshell-test.exe" : `${NAME}.app`);

/** The test build's own cache dir (`scoped` in platform.rs) and its profile. */
export const CACHE = path.join(LOCAL, `OctoShell-${TEST_ID}`);
const ENDPOINT = path.join(CACHE, "test-bridge.json");
export const DATA_DIR = WIN ? path.join(process.env.APPDATA, TEST_ID) : path.join(HOME, "Library/Application Support", TEST_ID);
const PROFILE = [
  DATA_DIR,
  path.join(LOCAL, TEST_ID),
  path.join(os.tmpdir(), `octoshell-${TEST_ID}`),
  path.join(os.tmpdir(), `octoshell-drops-${TEST_ID}`),
  ...(WIN ? [] : [path.join(HOME, "Library/WebKit", TEST_ID)]),
];

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The app this process started, if any. The only thing `kill` may end. */
let child = null;
/** When it was started (ms epoch), so callers can time from there. */
export let spawnedAt = 0;
export const appPid = () => child?.pid ?? null;

const readEndpoint = () => {
  try { return JSON.parse(fs.readFileSync(ENDPOINT, "utf8")); } catch { return null; }
};

function ask(ep, op, args, timeoutMs) {
  return new Promise((resolve) => {
    const s = net.connect(ep.port, "127.0.0.1");
    let buf = "";
    const done = (r) => { s.destroy(); resolve(r); };
    s.setTimeout(timeoutMs, () => done({ ok: false, error: "no answer" }));
    s.on("connect", () => s.write(JSON.stringify({ token: ep.token, op, args }) + "\n"));
    s.on("data", (d) => { buf += d; });
    s.on("end", () => {
      try { done(JSON.parse(buf)); } catch { done({ ok: false, error: `unreadable answer: ${buf.slice(0, 200)}` }); }
    });
    s.on("error", (e) => done({ ok: false, error: String(e), down: true }));
  });
}

/** One op. Throws on failure; waits while the window is still loading. */
export async function call(op, args = {}, { waitMs = 30_000 } = {}) {
  for (const end = Date.now() + waitMs; ; await sleep(100)) {
    const ep = readEndpoint();
    const r = ep ? await ask(ep, op, args, 40_000) : { ok: false, error: "the test build is not running", down: true };
    if (r.ok) return r;
    if (child && child.exitCode !== null) throw new Error(`the test build exited with code ${child.exitCode}`);
    if (!(r.down || /^not ready/.test(r.error)) || Date.now() > end) throw new Error(`${op} ${JSON.stringify(args)}: ${r.error}`);
  }
}

/** Poll until `fn(state)` is truthy; answers that value. */
export async function until(what, fn, { ms = 30_000, blocks = 20 } = {}) {
  for (const end = Date.now() + ms; ; await sleep(150)) {
    const s = await call("state", { blocks });
    const v = await fn(s);
    if (v) return v;
    if (Date.now() > end) {
      const { name, mode, busy, input, blocks: b = [] } = s.tabs.find((t) => t.active) ?? {};
      throw new Error(`timed out after ${ms} ms waiting for ${what}. In front: ${JSON.stringify({ name, mode, busy, input, last: b.slice(-2) }).slice(0, 700)}`);
    }
  }
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** Delete a file or folder. Windows holds on to one for a moment after the
 *  processes in it have gone, and Node 24's own `maxRetries` gives up at once. */
function remove(target) {
  for (const end = Date.now() + 15_000; ; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250)) {
    try { return fs.rmSync(target, { recursive: true, force: true }); } catch (e) { if (Date.now() > end) throw e; }
  }
}

/** End the app the normal way and wait for it to go. Fine when none runs. */
export async function quit() {
  const ep = readEndpoint();
  // The endpoint outlives a crash, and its pid may be another program's by now:
  // only a listener that knows the token proves it is the test build.
  const answered = ep && (await ask(ep, "quit", {}, 5_000)).ok;
  const pid = answered ? ep.pid : child?.exitCode === null ? child.pid : null;
  fs.rmSync(ENDPOINT, { force: true });
  if (pid === null) return;
  for (const end = Date.now() + 10_000; alive(pid); await sleep(100)) {
    if (Date.now() > end) throw new Error(`the test build (pid ${pid}) did not quit within 10 s`);
  }
  child = null;
}

/** End the app this process started, without asking. */
export function kill() {
  if (child?.exitCode === null) child.kill("SIGKILL");
  child = null;
}

/** Forget the test build's profile. Its embedding model stays: it is a
 *  download. So does the stub, which `installStub` has just put there. */
function wipeProfile() {
  for (const dir of PROFILE) {
    if (!path.basename(dir).endsWith(TEST_ID)) throw new Error(`refusing to delete ${dir}`);
    remove(dir);
  }
  for (const f of fs.existsSync(CACHE) ? fs.readdirSync(CACHE) : []) {
    if (!["models", "bin", path.basename(OBS_SETTINGS)].includes(f)) remove(path.join(CACHE, f));
  }
}

/** The program itself: the exe, or the one binary inside a macOS bundle. */
function binaryOf(app) {
  if (WIN) return app;
  const dir = path.join(app, "Contents/MacOS");
  return path.join(dir, fs.readdirSync(dir)[0]);
}

/** Bring the copy up to date with the build. */
async function copyBuild() {
  if (!fs.existsSync(BUILT)) throw new Error("no test build yet: run `npm run test:build`");
  const stamp = String(fs.statSync(binaryOf(BUILT)).mtimeMs);
  const stampFile = path.join(RUN, "app", "built-at");
  if (fs.existsSync(APP) && fs.existsSync(stampFile) && fs.readFileSync(stampFile, "utf8") === stamp) return;
  remove(APP);
  fs.mkdirSync(path.dirname(APP), { recursive: true });
  if (WIN) fs.copyFileSync(BUILT, APP);
  else execFileSync("ditto", [BUILT, APP]);
  fs.writeFileSync(stampFile, stamp);
}

/** Agents started by an app that inherits these believe they run inside another
 *  Claude Code session, and stall. */
function cleanEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDECODE|CLAUDE_CODE_|OCTO_|TAURI_)/i.test(k)));
}

/** Start the test build. `fresh` (the default) starts from an empty profile and
 *  goes past the welcome screen, and past its steps too without `steps`. Resolves
 *  when the window answers. */
export async function launch({ fresh = true, steps = false } = {}) {
  await quit();
  if (fresh) wipeProfile();
  await copyBuild();
  const log = fs.openSync(path.join(RUN, "app.log"), "w");
  spawnedAt = Date.now();
  child = spawn(binaryOf(APP), [], { cwd: HOME, stdio: ["ignore", log, log], env: cleanEnv() });
  fs.closeSync(log);
  const failed = new Promise((_, no) => child.once("error", no));
  await Promise.race([call("state", {}, { waitMs: 60_000 }), failed]);
  // A build of the real app must never be driven, whatever answered.
  const id = readEndpoint()?.bundleId;
  if (id !== TEST_ID) throw new Error(`expected ${TEST_ID}, but ${id} answered`);
  if (fresh) {
    for (const end = Date.now() + 30_000; ; await sleep(200)) {
      const { matches } = await call("find", { role: "button", name: "Get started", exact: true });
      if (matches.length && !matches[0].flags.includes("disabled")) break;
      if (Date.now() > end) throw new Error("the welcome screen never offered Get started (is a required tool missing?)");
    }
    await call("click", { role: "button", name: "Get started", exact: true });
    await call("click", { role: "button", name: "Open Coding", exact: true });
    if (!steps) await call("click", { role: "button", name: "Close the first steps", exact: true });
  }
}

/** Where a test build looks for the settings of OBS (obs.rs). */
export const OBS_SETTINGS = path.join(CACHE, "obs-websocket.json");
export const STUB_DIR = path.join(CACHE, "bin");
/** Put a stand-in `claude` where only the test build looks (claude-stub.rs).
 *  Call it before `launch`, and check the first answer: were the stub missing,
 *  the app would find the real CLI. */
export function installStub() {
  const dir = STUB_DIR;
  const src = path.join(REPO, "scripts/test-bridge/claude-stub.rs");
  const exe = path.join(dir, WIN ? "claude.exe" : "claude");
  if (fs.existsSync(exe) && fs.statSync(exe).mtimeMs > fs.statSync(src).mtimeMs) return;
  fs.mkdirSync(dir, { recursive: true });
  execFileSync("rustc", ["-O", "--edition", "2021", "-o", exe, src], { cwd: dir, stdio: "pipe", windowsHide: true });
}

/** Put a stand-in for the Codex adapter there too, as the `npx` that starts it. */
export function installCodexStub() {
  const adapter = path.join(REPO, "scripts/test-bridge/codex-stub.mjs");
  fs.mkdirSync(STUB_DIR, { recursive: true });
  if (WIN) fs.writeFileSync(path.join(STUB_DIR, "npx.cmd"), `@"${process.execPath}" "${adapter}"\r\n`);
  else fs.writeFileSync(path.join(STUB_DIR, "npx"), `#!/bin/sh\nexec "${process.execPath}" "${adapter}"\n`, { mode: 0o755 });
}

/** Take it away again, so other scenarios see the machine's own CLIs. */
export function removeStub() {
  remove(path.join(CACHE, "bin"));
}

/** An empty folder for a scenario to work in. */
export function sandbox(name) {
  if (!/^[\w-]+$/.test(name)) throw new Error(`bad sandbox name ${name}`);
  const dir = path.join(RUN, "sandbox", name);
  remove(dir);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// PrintWindow draws the window into our bitmap, so it works behind other windows
// and never brings it forward. 2 is PW_RENDERFULLCONTENT, without which a
// WebView2 window comes out black.
const PRINT_WINDOW = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
Add-Type -Namespace Octo -Name Win -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr dc, uint flags);
[DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, int[] rect);
[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
'@
[void][Octo.Win]::SetProcessDPIAware()
$h = (Get-Process -Id $env:SHOT_PID).MainWindowHandle
if ($h -eq 0) { throw 'the app has no window' }
$r = New-Object int[] 4
[void][Octo.Win]::GetWindowRect($h, $r)
$bmp = New-Object System.Drawing.Bitmap ($r[2] - $r[0]), ($r[3] - $r[1])
$g = [System.Drawing.Graphics]::FromImage($bmp)
$dc = $g.GetHdc()
$ok = [Octo.Win]::PrintWindow($h, $dc, 2)
$g.ReleaseHdc($dc)
if (-not $ok) { throw 'PrintWindow failed' }
$bmp.Save($env:SHOT_FILE, [System.Drawing.Imaging.ImageFormat]::Png)
`;

/** The id of a macOS process's largest window. */
const windowIdScript = (pid) => `ObjC.import("CoreGraphics");
const all = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo($.kCGWindowListOptionAll, $.kCGNullWindowID)));
const area = (w) => w.kCGWindowBounds.Width * w.kCGWindowBounds.Height;
const mine = all.filter((w) => w.kCGWindowOwnerPID === ${pid} && w.kCGWindowLayer === 0).sort((a, b) => area(b) - area(a));
mine.length ? String(mine[0].kCGWindowNumber) : "";`;

/** A picture of the app's window, wherever it is on screen. Answers the path. */
export function screenshot(name) {
  const pid = Number(readEndpoint()?.pid);
  if (!pid) throw new Error("the test build is not running");
  fs.mkdirSync(SHOTS, { recursive: true });
  const file = path.join(SHOTS, `${name.replace(/[^\w-]+/g, "_")}.png`);
  if (WIN) {
    const encoded = Buffer.from(PRINT_WINDOW, "utf16le").toString("base64");
    execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
      env: { ...process.env, SHOT_PID: String(pid), SHOT_FILE: file }, stdio: "pipe", timeout: 30_000, windowsHide: true,
    });
  } else {
    const win = execFileSync("osascript", ["-l", "JavaScript", "-e", windowIdScript(pid)], { timeout: 20_000 }).toString().trim();
    if (!/^\d+$/.test(win)) throw new Error("the app has no window");
    execFileSync("screencapture", ["-l", win, "-x", "-o", file], { timeout: 20_000, stdio: "pipe" });
  }
  return file;
}
