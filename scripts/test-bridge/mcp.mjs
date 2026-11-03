#!/usr/bin/env node
// MCP stdio server for the test bridge: how the unattended run's verifier drives
// the "OctoShell Test" build. No dependencies, Node 18+.
//
// It reads the endpoint the running test build wrote (debug builds with a
// bundle id other than the installed app's, see src-tauri/src/testbridge.rs),
// and turns each tool call into one request to that bridge. Screenshots are taken
// here with `screencapture -l <window number>`, so they work while another app is
// in front. Nothing moves the cursor or takes focus. Tool list: README.md.
//
// Environment:
//   OCTOTEST_BUNDLE_ID  which build to drive (default com.octoshell.test)
//   OCTOTEST_ENDPOINT   the endpoint file itself, if not in the default place
//   OCTOTEST_EVIDENCE   where screenshots go (default: the current folder)

import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";

const BUNDLE_ID = process.env.OCTOTEST_BUNDLE_ID || "com.octoshell.test";
const ENDPOINT =
  process.env.OCTOTEST_ENDPOINT ||
  path.join(os.homedir(), "Library", "Caches", `OctoShell-${BUNDLE_ID}`, "test-bridge.json");
const CALL_TIMEOUT_MS = 40_000;

class ToolError extends Error {}

function endpoint() {
  let e;
  try {
    e = JSON.parse(fs.readFileSync(ENDPOINT, "utf8"));
  } catch {
    throw new ToolError(`no test bridge endpoint at ${ENDPOINT}: is a debug build of ${BUNDLE_ID} running?`);
  }
  try {
    process.kill(e.pid, 0);
  } catch {
    throw new ToolError(`the endpoint at ${ENDPOINT} belongs to pid ${e.pid}, which is gone: start the test build again`);
  }
  return e;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const NOT_READY = "not ready:";

/** One request to the bridge. Right after launch the window may still be
 *  loading; the bridge says so at once, and this waits up to 30 s for it. */
async function call(op, args = {}) {
  for (let tries = 0; ; tries++) {
    try {
      return await callOnce(op, args);
    } catch (err) {
      if (!(err instanceof ToolError && err.message.includes(NOT_READY)) || tries >= 60) throw err;
      await sleep(500);
    }
  }
}

/** A JSON line out, a JSON line back. */
function callOnce(op, args) {
  const e = endpoint();
  return new Promise((resolve, reject) => {
    let buf = "";
    const sock = net.connect(e.port, "127.0.0.1", () => sock.write(JSON.stringify({ token: e.token, op, args }) + "\n"));
    sock.setEncoding("utf8");
    sock.setTimeout(CALL_TIMEOUT_MS, () => { sock.destroy(); reject(new ToolError(`${op}: the test build did not answer in ${CALL_TIMEOUT_MS / 1000} s`)); });
    sock.on("data", (d) => {
      buf += d;
      const i = buf.indexOf("\n");
      if (i < 0) return;
      sock.end();
      let r;
      try { r = JSON.parse(buf.slice(0, i)); } catch { return reject(new ToolError(`${op}: unreadable answer`)); }
      if (r && r.ok === false) reject(new ToolError(`${op}: ${r.error}`));
      else resolve(r);
    });
    sock.on("error", (err) => reject(new ToolError(`${op}: cannot reach the test build on port ${e.port} (${err.message})`)));
    // Closed before a whole line came back (the app quit mid-request, say). After
    // an answer this is a no-op: a settled promise ignores a later reject.
    sock.on("close", () => reject(new ToolError(`${op}: the test build closed the connection without an answer`)));
  });
}

function run(cmd, args) {
  return new Promise((resolve, reject) =>
    execFile(cmd, args, { timeout: 20_000 }, (err, stdout, stderr) =>
      err ? reject(new ToolError(`${cmd}: ${(stderr || err.message).trim()}`)) : resolve(stdout.trim())));
}

/** The app's main window: its largest normal-layer window, by CoreGraphics'
 *  window list (no Screen Recording permission needed to read numbers). With
 *  `qa`, the QA window instead: the one titled "OctoShell · QA" (titles need
 *  that permission, which screencapture needs anyway), else the largest window
 *  after the main one, on any layer, since it floats above the others. */
async function windowNumber(pid, which) {
  const js = `ObjC.import("CoreGraphics");
const all = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo($.kCGWindowListOptionAll, $.kCGNullWindowID)));
const area = (w) => w.kCGWindowBounds.Width * w.kCGWindowBounds.Height;
const mine = all.filter((w) => w.kCGWindowOwnerPID === ${Number(pid)} && w.kCGWindowAlpha > 0 && w.kCGWindowBounds.Width > 100 && w.kCGWindowBounds.Height > 100);
mine.sort((a, b) => area(b) - area(a));
const main = mine.filter((w) => w.kCGWindowLayer === 0);
let pick = main[0];
if (${JSON.stringify(which === "qa")}) {
  pick = mine.find((w) => w.kCGWindowName === "OctoShell · QA") ?? mine.find((w) => w !== main[0]);
}
pick ? String(pick.kCGWindowNumber) : "";`;
  const n = await run("osascript", ["-l", "JavaScript", "-e", js]);
  if (!/^\d+$/.test(n)) throw new ToolError(`no ${which === "qa" ? "QA " : ""}window found for pid ${pid}`);
  return Number(n);
}

/** Name of the app in front, as evidence that the capture was taken behind it. */
async function frontmostApp() {
  try {
    const asn = await run("lsappinfo", ["front"]);
    const info = await run("lsappinfo", ["info", "-only", "name", asn]);
    // `"LSDisplayName"="Finder"`, or `"Finder" ASN:…` on some systems.
    return info.match(/"LSDisplayName"="([^"]*)"/)?.[1] ?? info.match(/^"([^"]+)"/)?.[1] ?? null;
  } catch {
    return null;
  }
}

async function screenshot(args) {
  const name = String(args.name || "").trim();
  if (!name) throw new ToolError("screenshot needs a name");
  const dir = process.env.OCTOTEST_EVIDENCE || process.cwd();
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name.replace(/[^\w.-]+/g, "_").replace(/\.png$/i, "") + ".png");
  const { pid } = endpoint();
  const win = await windowNumber(pid, args.window);
  const frontmost = await frontmostApp();
  // -l: that window only, even when covered. -x: no sound. -o: no shadow.
  await run("screencapture", ["-l", String(win), "-x", "-o", file]);
  const size = fs.statSync(file).size;
  return { ok: true, path: file, bytes: size, window: win, frontmost };
}

/** A tab reference (id or name, or the active tab) to the tab's id. The
 *  orchestrator's CLI lines are kept under "orchestrator". */
async function tabId(tab) {
  if (tab === "orchestrator") return tab;
  const s = await call("state", { tab: tab || undefined, blocks: 0 });
  if (tab) return s.tabs[0].id;
  if (!s.activeTab || !s.tabs.some((t) => t.id === s.activeTab)) throw new ToolError("no tab is open");
  return s.activeTab;
}

/** Poll until a text is on screen, a stream line shows up, or a state
 *  expression is true. */
async function waitFor(args) {
  const kinds = ["text", "stream", "state"].filter((k) => args[k] !== undefined && args[k] !== "");
  if (kinds.length !== 1) throw new ToolError("wait_for needs exactly one of text, stream or state");
  const timeout = Number(args.timeout_ms) || 30_000;
  const interval = Math.max(100, Number(args.interval_ms) || 300);
  const deadline = Date.now() + timeout;
  let check;
  let lastError = "";
  if (kinds[0] === "text") {
    check = async () => {
      // The whole text of every visible element, as `find` matches it (but
      // case-sensitive), so a long sentence counts even where the snapshot
      // cuts a name short. The snapshot still covers names that live only in
      // an aria-label or title.
      let found, shown;
      try {
        found = (await call("find", { text: args.text, match_case: true, window: args.window })).matches.length > 0;
        shown = found || (await call("snapshot", { max_chars: 500_000, window: args.window })).tree.includes(args.text);
      } catch (err) {
        // The QA window opening (or closing) is a wait, not a failure.
        if (!/window isn't open/.test(err.message)) throw err;
        lastError = err.message;
        shown = false;
      }
      // `gone`: wait for the text to leave the screen instead.
      return shown !== (args.gone === true) ? { matched: args.text, gone: args.gone === true } : null;
    };
  } else if (kinds[0] === "stream") {
    const id = await tabId(args.tab);
    // Without since_seq, only lines printed after this call count, so an
    // earlier turn's line can't satisfy the wait.
    let since = args.since_seq;
    if (since === undefined) since = (await call("stream_tail", { tab: id, lines: 1 })).lines.at(-1)?.seq ?? 0;
    check = async () => {
      const t = await call("stream_tail", { tab: id, lines: 500, since_seq: since });
      const hit = t.lines.find((l) => l.line.includes(args.stream));
      return hit ? { matched: hit } : null;
    };
  } else {
    let pred;
    try {
      pred = new Function("state", "tab", `return (${args.state});`);
    } catch (err) {
      throw new ToolError(`wait_for state: not an expression (${err.message})`);
    }
    check = async () => {
      const s = await call("state", { blocks: Number(args.blocks) || 5 });
      const want = args.tab;
      const tab = s.tabs.find((t) => (want ? t.id === want || t.name === want : t.id === s.activeTab));
      // A tab that isn't there yet makes `tab.x` throw: that's "not yet".
      try {
        return pred(s, tab) ? { matched: args.state, tab: tab ?? null } : null;
      } catch (err) {
        lastError = err.message;
        return null;
      }
    };
  }
  for (;;) {
    const hit = await check();
    if (hit) return { ok: true, waitedMs: timeout - (deadline - Date.now()), ...hit };
    if (Date.now() >= deadline) throw new ToolError(`wait_for timed out after ${timeout} ms (${kinds[0]}: ${JSON.stringify(args[kinds[0]])})${lastError ? `; last error: ${lastError}` : ""}`);
    await sleep(interval);
  }
}

const S = (description, properties = {}, required = []) => ({ type: "object", description, properties, required });
const str = (description) => ({ type: "string", description });
const num = (description) => ({ type: "number", description });
const bool = (description) => ({ type: "boolean", description });
const TAB = str("Tab id or name. Default: the active tab.");
const SESSION = str("A chat's id, or its title when only one chat has it (see sessions). Default: the chat in front.");
const WINDOW = str("qa: act in the QA window instead of the main one. Default: the main window.");
const PICK = {
  id: str("Element id from a snapshot, like e12."),
  role: str("Role as the snapshot shows it: button, textbox, link, clickable, checkbox, heading, terminal..."),
  name: str("Part of the element's name (case-insensitive)."),
  text: str("Part of the element's text (case-insensitive); picks the innermost element holding it."),
  exact: bool("Match name or text exactly instead of as a part."),
  nth: num("Which match to use, from 0. Default 0."),
  force: bool("Act even if another element covers this one (an overlay) or it's disabled. Default false: that's an error, as it would stop a real user."),
};

const TOOLS = [
  { name: "snapshot", description: "The visible window as an accessibility-style tree: one line per element, `- role \"name\" [id] flags: value`, loose text as `- text: ...`. Ids are stable across snapshots.", inputSchema: S("", { window: WINDOW, id: str("Only this element's subtree."), max_chars: num("Cap on the tree's size. Default 40000.") }) },
  { name: "find", description: "List visible elements matching role / name / text, with their ids and flags (checked, pressed, selected, expanded, disabled, focused, covered). name and text match the whole name or text, not the snapshot's cut one.", inputSchema: S("", { window: WINDOW, role: PICK.role, name: PICK.name, text: PICK.text, exact: PICK.exact }) },
  { name: "click", description: "Click an element (synthetic pointer and mouse events inside the page; the real cursor does not move). An element cut off by its scroll container, or covered by the edge of the dialog it scrolls in, is scrolled into view first.", inputSchema: S("", { window: WINDOW, ...PICK, button: str("right: a right click, which opens the element's context menu. Default: a left click.") }) },
  { name: "scroll", description: "Bring an element into view (scrollIntoView, centred) inside its scroll container, or scroll a feed to its top or bottom. With `to` and an element, that element's scroll container moves; with `to` alone, the active tab's feed, or the orchestrator's chat with feed: \"orchestrator\".", inputSchema: S("", { window: WINDOW, ref: str("Element id from a snapshot, like e12 (same as id)."), id: PICK.id, role: PICK.role, name: PICK.name, text: PICK.text, exact: PICK.exact, nth: PICK.nth, to: str("top or bottom."), feed: str("With `to` and no element: tab (default, the active tab's feed) or orchestrator.") }) },
  { name: "type", description: "Put text into a field the way typing does (React sees it). Default field: the tab's prompt box. On a combobox (a select), text picks the option with that label or value.", inputSchema: S("", { window: WINDOW, text: str("The text to type."), tab: TAB, id: PICK.id, role: PICK.role, name: PICK.name, exact: PICK.exact, nth: PICK.nth, force: PICK.force, replace: bool("Replace what is there (default true); false appends."), submit: bool("Press Enter afterwards.") }, ["text"]) },
  { name: "focus", description: "Give an element real keyboard focus (a click doesn't move it). Focusing another element blurs this one, so onBlur handlers run.", inputSchema: S("", { window: WINDOW, ...PICK }, []) },
  { name: "key", description: "Press a key or combo on a field: Enter, Ctrl+Enter, Cmd+Enter, Shift+Enter, ArrowUp, ArrowDown, Escape, Tab. Default field: the tab's prompt box.", inputSchema: S("", { window: WINDOW, key: str("Key or combo, modifiers joined with +."), tab: TAB, ...PICK }, ["key"]) },
  { name: "screenshot", description: "Capture the test build's main window only (or the QA window, with window: qa), even behind other windows. Saved as <name>.png in $OCTOTEST_EVIDENCE (else the current folder).", inputSchema: S("", { window: WINDOW, name: str("File name, without .png.") }, ["name"]) },
  { name: "state", description: "The chat in front's tabs (id, name, cwd, mode, input, agent status, provider, model, session id, context, tokens, queue, last blocks, idle compaction, Context strategy values and the flags the CLI got) and Closed list (closed), every chat (foreground, sessions, as the sessions tool) and settings values (secrets blanked).", inputSchema: S("", { tab: str("Only this tab (id or name)."), blocks: num("How many of each tab's last blocks to include. Default 5.") }) },
  { name: "wait_for", description: "Wait until a text is on screen (text), a tab's agent printed a stream line containing a string (stream), or a JS expression over `state` and `tab` is true (state).", inputSchema: S("", { window: WINDOW, text: str("Text in any visible element's whole text, a textbox's value, or the snapshot (case-sensitive)."), gone: bool("text: wait until the text is no longer on screen."), stream: str("Substring of a raw stream line printed after this call (or after since_seq)."), state: str("JS expression, e.g. `tab.agent.status === \"idle\"` or `state.tabs.length === 2`."), tab: TAB, since_seq: num("stream: count lines after this seq instead (from stream_tail), to catch one that may already be out."), timeout_ms: num("Default 30000."), interval_ms: num("Poll interval. Default 300.") }) },
  { name: "pty_tail", description: "The last events of a tab's shell, as the backend saw them: `in \"...\"` (bytes written to the PTY), `out \"...\"` (output of a running command), `end <code>`, `ready` (a prompt), `cwd <path>`, and `closed` when output stopped reaching the window. Each has a seq.", inputSchema: S("", { tab: TAB, lines: num("Default 20, max 2000."), since_seq: num("Only events after this seq.") }) },
  { name: "logs", description: "Errors and warnings the page logged since the bridge started (console.error, console.warn, uncaught errors, unhandled rejections), newest last, each with a seq.", inputSchema: S("", { lines: num("Default 50, max 200."), since_seq: num("Only entries after this seq.") }) },
  { name: "stream_tail", description: "The last raw stdout lines of a tab's agent CLI (stream-json for Claude, ACP updates for Codex), including the CLI's replays of our own messages. Each has a seq. tab \"orchestrator\" reads the orchestrator's claude CLI.", inputSchema: S("", { tab: TAB, lines: num("Default 20, max 2000."), since_seq: num("Only lines after this seq.") }) },
  { name: "open_tab", description: "Open a folder as a project tab and set it up. Focuses it.", inputSchema: S("", { cwd: str("Folder, absolute."), name: str("Tab name. Default: the folder's name."), kind: str("shell (default) or agent: the prompt box's mode."), provider: str("claude, codex, gemini, or any provider id."), model: str("Model id, e.g. claude-haiku-5-5 or gpt-6-luna."), effort: str("Effort level."), profile: str("Account profile id or name from settings."), config_dir: str("Account folder (CLAUDE_CONFIG_DIR / CODEX_HOME) instead of a profile."), approval: bool("Ask before tools.") }, ["cwd"]) },
  { name: "sessions", description: "Every chat as the Chats list has it, newest first: {foreground, sessions: [{id, title, updatedAt, status, counts, projects, tabIds, closed, activeTabId, live, messageCount}]}.", inputSchema: S("", {}) },
  { name: "switch_session", description: "Bring a chat to the front, as a click in the Chats list does. Answers once it's usable (its sidebar is up and the tab it shows is built with its prompt box on screen): {foreground, activeTab, interactiveMs, frames}. interactiveMs is timed in the page, to the first animation frame where that holds; frames is false when no frame ran (a hidden window).", inputSchema: S("", { session: str("The chat's id, or its title when only one chat has it.") }, ["session"]) },
  { name: "new_session", description: "Start a fresh chat in front, as New chat does, with no projects. Answers {session}, its id.", inputSchema: S("", {}) },
  { name: "close_project", description: "Close a tab as the sidebar's x does: it goes to the Closed list with its history and agent session (a repo takes its open worktrees). Answers the new Closed row {id, name, cwd, closedAt, worktrees}.", inputSchema: S("", { tab: TAB, session: SESSION }, ["tab"]) },
  { name: "reopen_project", description: "Reopen a closed project under its old id, with its history. Answers the tab once it's open (in front, when its chat is).", inputSchema: S("", { id: str("A Closed row's id (state.closed)."), cwd: str("Instead of id: a closed tab's folder."), session: SESSION }) },
  { name: "remove_project", description: "What Remove from OctoShell does once confirmed, without the dialog: forget an open tab or a Closed row (history, agent session, per-tab keys). A repo also takes its open worktree tabs. Answers {removed: [ids]}.", inputSchema: S("", { tab: str("An open tab, id or name."), id: str("Instead of tab: an open tab's id or a Closed row's id."), delete_from_disk: bool("An open worktree, or an open repo's worktrees, only: also git worktree remove and delete each folder, when nothing in it is uncommitted and every commit is on a remote. Refused outside ~/Library/Caches/octoshell-run/sandbox/. Default false."), session: SESSION }) },
  { name: "storage_keys", description: "The localStorage keys whose name contains match, e.g. a tab id: {keys: [...]}.", inputSchema: S("", { match: str("Part of the key name.") }, ["match"]) },
  { name: "select_tab", description: "Bring a tab to the front inside the app (the app itself is not activated).", inputSchema: S("", { tab: TAB }, ["tab"]) },
  { name: "settings_get", description: "The test build's settings (secrets blanked), or one value by dotted path like `agent.model`.", inputSchema: S("", { path: str("Dotted path.") }) },
  { name: "settings_set", description: "Change the test build's settings through the app's own store. section: agent, orchestrator, dispatchTiers, workspace, appearance, notifications, system, reviewAgent, ollama, memory, mobile (value: a partial object); globalRules, spendLimitUsd, questionTimeoutMin, sttEngine, autoUpdateCheck, orchestratorReadonly, envVars, contextStrategy (value: the new value); profiles (value: {name, configDir, provider?}, adds one and answers its id).", inputSchema: S("", { section: str("Section name."), value: { description: "New value or partial object." } }, ["section", "value"]) },
  { name: "notify_log", description: "Every notifyEvent call since the page loaded, written when the call is over: {seq, at, id, tab, fired, wantSound, wantBanner, sound, banner, reason?, error?, dot, push, title, body}. fired is false with a reason (muted, scope, off, in view, dot only) when the settings stopped it; sound and banner say what actually went out, and error why a wanted one did not; dot is the taskbar dot it painted; push is true when it sent the phone push.", inputSchema: S("", { since_seq: num("Only calls after this seq.") }) },
  { name: "click_notification", description: "Do what a click on a notification's banner does: open the tab it is about. Answers the active tab after.", inputSchema: S("", { seq: num("The notification's seq, from notify_log.") }, ["seq"]) },
  { name: "simulate_focus", description: "Do what the window losing (focused: false) or getting back (focused: true) focus does for the \"While you were away\" card, without touching the real window. Answers the away clock and the card.", inputSchema: S("", { focused: bool("false: the window went away. true: it is back.") }, ["focused"]) },
  { name: "debug_set", description: "Shorten what a person would wait for, in this page until it reloads. value: {idleCompactFraction?, idleCompactMinTokens?, recapAwayMs?, recapTurnMs?}, each a positive number, or null to drop it. recapAwayMs: ms out of focus before the \"While you were away\" card (default 900000); recapTurnMs: ms a turn runs before it gets a recap (default 300000). Answers every override now in force.", inputSchema: S("", { value: { description: "Overrides to set, e.g. {\"idleCompactFraction\": 0.03, \"idleCompactMinTokens\": 40000}." } }, ["value"]) },
  { name: "run_script", description: "Evaluate one JS expression in the window's page through the webview's native eval, which the page CSP doesn't block. Answers once it is handed over; collect the value with script_result. Made for a a layout checker's script.", inputSchema: S("", { window: WINDOW, source: str("One JS expression; its value is kept as JSON.") }, ["source"]) },
  { name: "script_result", description: "The last run_script's value as a JSON string (a thrown error as {\"error\": ...}), or null while it hasn't finished. Read once, then cleared.", inputSchema: S("", { window: WINDOW }) },
  { name: "load_storage", description: "Write one localStorage key of the test build (value: a string, or JSON that is stringified) and reload the page so the app reads it as on launch.", inputSchema: S("", { key: str("localStorage key, e.g. octoshell.settings.notifications."), value: { description: "String or JSON value." } }, ["key", "value"]) },
];

async function callTool(name, args) {
  switch (name) {
    case "screenshot": return screenshot(args);
    case "wait_for": return waitFor(args);
    case "stream_tail":
    case "pty_tail":
      return call(name, { tab: await tabId(args.tab), lines: args.lines, since_seq: args.since_seq });
    default:
      if (!TOOLS.some((t) => t.name === name)) throw new ToolError(`unknown tool ${name}`);
      return call(name, args);
  }
}

const send = (o) => process.stdout.write(JSON.stringify(o) + "\n");
function handle(m) {
  if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: (m.params && m.params.protocolVersion) || "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "octotest", version: "1.0.0" } } });
  else if (m.method === "tools/list") send({ jsonrpc: "2.0", id: m.id, result: { tools: TOOLS } });
  else if (m.method === "tools/call") {
    const name = m.params && m.params.name;
    callTool(name, (m.params && m.params.arguments) || {}).then(
      (r) => send({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: name === "snapshot" && r.tree !== undefined ? r.tree + (r.truncated ? "\n(truncated)" : "") : JSON.stringify(r, null, 2) }] } }),
      (err) => send({ jsonrpc: "2.0", id: m.id, result: { isError: true, content: [{ type: "text", text: err instanceof ToolError ? err.message : String(err && err.stack || err) }] } }),
    );
  } else if (m.id != null && m.method) send({ jsonrpc: "2.0", id: m.id, result: {} });
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let m; try { m = JSON.parse(line); } catch { continue; }
    handle(m);
  }
});
