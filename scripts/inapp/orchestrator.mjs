// In-app checks of the orchestrator as it behaves today, driven through the test bridge
// with a scripted orchestrator CLI (../test-bridge/claude-stub.mjs). Agent tabs are real
// Claude haiku tabs given one-word tasks; O9 uses a real haiku orchestrator.
//
//   node scripts/inapp/orchestrator.mjs [--expect today|fixed[,closeKeeps]] [--only O1,O9,…]
//
// --expect fixed flips O12 (H3) from recording where the reply lands to asserting it lands
// in the chat that asked, and adds O8's and O2's per-chat checks (Task 4.3: a chat owns its
// projects and its autonomy). Idle and pressure gates: see lib.mjs.
import path from "node:path";
import { execFileSync } from "node:child_process";
import { DB_DIR } from "../perf/writeStore.mjs";
import {
  agentTab, b, check, evidence, folder, installStub, main, pause, removeStub, shellTab,
  shown, slim, start, state, stubPrompts, tabNamed, until, untilShown,
} from "./lib.mjs";

const BOX = "Message the orchestrator";
const DB = path.join(DB_DIR, "octoshell.db");
const actions = (list) => `Here is the next step.\n\`\`\`octo-actions\n${JSON.stringify(list)}\n\`\`\``;
const dispatch = (project, prompt, extra = {}) => actions([{ action: "dispatch", project, prompt, ...extra }]);
const userBlocks = (t, prompt) => (t?.blocks ?? []).filter((x) => x.kind === "agentText" && x.role === "user" && x.text.includes(prompt)).length;
const msgs = (s) => s.orchestrator?.messages ?? [];
const typeBox = (text) => b("type", { name: BOX, text, submit: true });

/** Send `text` and wait for the turn to land: thinking over, and at least `more` new messages. */
async function ask(text, { more = 2, ms = 60000 } = {}) {
  const s0 = await state();
  if (!s0.orchestrator) throw new Error("the orchestrator panel isn't on screen (state.orchestrator is null)");
  const n0 = s0.orchestrator.messageCount;
  await typeBox(text);
  return (await until(`the turn for "${text}" to land`, (s) => !s.orchestrator.thinking && s.orchestrator.messageCount >= n0 + more, ms)).s;
}

// Round 9 put an <Icon> where the emoji were, so the pills are named by their words alone:
// "Confirm" / "Auto" (the autonomy pill, AiSidebar.tsx:556-557), "Watch" (AiSidebar.tsx:580-581).
// The dispatch card's own button is also "Confirm" (AiSidebar.tsx:1234), and sits below the
// header in the document, so the pill is the first match and the card's button the last.
async function setAuto() {
  await b("click", { role: "button", name: "Confirm", exact: true, nth: 0 });
  await until("the autonomy pill to read Auto", async () => (await b("find", { role: "button", name: "Auto", exact: true })).matches.length > 0, 5000);
}

const settled = (name, ms = 180000) => until(`${name} to settle`, (s) => { const t = tabNamed(s, name); return t && !t.agent.busy && t.agent.status !== "active"; }, ms, 500);

const P1 = "Reply with the single word ok. (first)";
const P2 = "Reply with the single word ok. (second)";

async function o1to3() {
  await start();
  await agentTab("oc-a");
  installStub([
    { match: "O1-GO", reply: dispatch("oc-a", P1) },
    { match: "O2-GO", reply: dispatch("oc-a", P2) },
    { match: "O3-GO", reply: dispatch("oc-a", P2) },
  ]);

  // O1, confirm mode: the card waits for a click.
  await ask("O1-GO");
  await untilShown("Send task to oc-a", 10000);
  let started = null;
  const t0 = Date.now();
  while (Date.now() - t0 < 5000) {
    const t = tabNamed(await state(), "oc-a");
    if (t.agent.busy || userBlocks(t, P1)) { started = Date.now() - t0; break; }
    await pause(400);
  }
  check("O1 confirm: no turn in oc-a for 5 s after the card", started === null, started === null ? "" : `turn started after ${started} ms`);
  const confirms = (await b("find", { role: "button", name: "Confirm", exact: true })).matches;
  if (confirms.length < 2) throw new Error(`expected the autonomy pill and the card's Confirm, found ${confirms.length} button(s) named Confirm`);
  await b("click", { id: confirms[confirms.length - 1].id });
  const went = await until("oc-a to get the first prompt", (s) => userBlocks(tabNamed(s, "oc-a"), P1) === 1, 20000);
  check("O1 confirm: clicking the card's Confirm starts the turn", true, `prompt in oc-a ${went.ms} ms after the click`);
  await untilShown("Sent a task to", 10000);
  check("O1 confirm: the card then reads \"Sent a task to\"", true);
  const o1 = await settled("oc-a");
  evidence("O1", { state: slim(o1.s), prompts: stubPrompts() });

  // O2, auto mode: no click, exactly one user block.
  await setAuto();
  await ask("O2-GO");
  await until("oc-a to get the second prompt", (s) => userBlocks(tabNamed(s, "oc-a"), P2) >= 1, 20000);
  await settled("oc-a");
  await pause(3000);
  const s2 = await state();
  const n2 = userBlocks(tabNamed(s2, "oc-a"), P2);
  check("O2 auto: the dispatch runs with no click and oc-a gets exactly one user block with the prompt", n2 === 1, `user blocks with the prompt: ${n2}`);
  evidence("O2", { state: slim(s2) });

  // O3: the same reply again is refused on the card.
  await ask("O3-GO");
  await untilShown("this exact task went to", 15000);
  const s3 = await state();
  const n3 = userBlocks(tabNamed(s3, "oc-a"), P2);
  check("O3 the same dispatch again turns the card to error, \"this exact task went to\"", n3 === 1, `oc-a user blocks with the prompt after the repeat: ${n3}`);
  evidence("O3", { state: slim(s3), card: (await b("find", { text: "this exact task went to" })).matches });
}

async function o4() {
  await start();
  const repo = folder("oc-repo", { commit: true });
  await shellTab("oc-repo", repo);
  const P = "Reply with the single word ok. (worktree)";
  const Pb = "Reply with the single word ok. (worktree again)";
  installStub([
    { match: "O4-AGAIN", reply: dispatch("oc-repo", Pb, { branch: "feat/char" }) },
    { match: "O4-GO", reply: dispatch("oc-repo", P, { branch: "feat/char" }) },
  ]);
  await setAuto();
  await ask("O4-GO");
  const { s } = await until("a feat-char tab with the prompt", (x) => userBlocks(tabNamed(x, "feat-char"), P) >= 1, 60000);
  const wt = tabNamed(s, "feat-char");
  check("O4 branch dispatch makes a tab feat-char under .octoshell/worktrees/", wt.cwd.startsWith(`${repo}/.octoshell/worktrees/feat-char`), wt.cwd);
  check("O4 the worktree tab is active", s.activeTab === wt.id, `active ${s.activeTab}, worktree ${wt.id}`);
  check("O4 the worktree tab got the prompt", userBlocks(wt, P) === 1);
  await settled("feat-char");
  const before = (await state()).tabs.length;
  await ask("O4-AGAIN");
  const again = await until("the second prompt in feat-char", (x) => userBlocks(tabNamed(x, "feat-char"), Pb) >= 1, 30000);
  const after = again.s.tabs;
  check("O4 a second dispatch on that branch adds no tab", after.length === before && after.filter((t) => t.name === "feat-char").length === 1 && tabNamed(again.s, "feat-char").id === wt.id, `tabs ${before} -> ${after.length}`);
  evidence("O4", { state: slim(again.s) });
}

async function o5() {
  await start();
  const a = await agentTab("oc-a");
  // Wait until the tab is in front, in agent mode and built, then type. The 4ccc9e0 run left oc-a
  // with no user block, not busy and no session 90 s later: the Enter had been dropped, and
  // waiting for `sleep 20` hid that. Fail early and say so if the prompt doesn't land.
  await until("oc-a to be active, built and in agent mode", (s) => { const t = tabNamed(s, "oc-a"); return t && t.active && t.mode === "agent" && t.built !== false; }, 10000, 200);
  await b("type", { tab: a.id, text: "Use the Bash tool to run exactly this command: sleep 20. Then reply with the single word done.", submit: true });
  await until("the sleep prompt to land in oc-a as a user block (the Enter was not dropped)", (s) => tabNamed(s, "oc-a").blockCount > 0, 15000, 300);
  await until("oc-a to be running sleep 20", (s) => {
    const t = tabNamed(s, "oc-a");
    return t.agent.busy && t.blocks.some((x) => x.kind === "agentTool" && x.status === "running" && /sleep 20/.test(x.input));
  }, 90000, 500);
  installStub([{ match: "O5-GO", reply: actions([{ action: "cancel", project: "oc-a" }]) }]);
  await setAuto();
  await ask("O5-GO");
  const t0 = Date.now();
  const r = await until("oc-a to stop being busy", (s) => !tabNamed(s, "oc-a").agent.busy, 15000, 200);
  const ms = Date.now() - t0;
  // It stopped because of the cancel, not because sleep finished and the agent answered.
  const blocks = tabNamed(r.s, "oc-a").blocks;
  const sleep = blocks.find((x) => x.kind === "agentTool" && /sleep 20/.test(x.input));
  const done = blocks.some((x) => x.kind === "agentText" && x.role === "assistant" && /^done\.?$/i.test(x.text.trim()));
  check("O5 a stub cancel makes the sleeping oc-a not busy within 5 s", ms <= 5000 && sleep?.status !== "success" && !done, `not busy ${ms} ms after the cancel reply landed; sleep block ${sleep?.status}; "done" reply: ${done}`);
  evidence("O5", { state: slim(r.s), ms });
}

async function o6() {
  const { profileId } = await start();
  const repo = folder("oc-repo", { commit: true });
  await shellTab("oc-repo", repo);
  await b("settings_set", { section: "reviewAgent", value: { enabled: true, provider: "claude", model: "claude-haiku-5-5", profileId } });
  installStub([{ match: "O6-GO", reply: actions([{ action: "review", project: "oc-repo" }]) }]);
  await setAuto();
  const p0 = tabNamed(await state(), "oc-repo").review.passes;
  await ask("O6-GO");
  const r = await until("a review pass on oc-repo", (s) => tabNamed(s, "oc-repo").review.passes >= p0 + 1, 20000);
  const p1 = tabNamed(r.s, "oc-repo").review.passes;
  check("O6 a stub review raises oc-repo's review.passes by 1", p1 === p0 + 1, `passes ${p0} -> ${p1}`);
  evidence("O6", { state: slim(r.s) });
}

async function o7() {
  await start();
  await agentTab("oc-a");
  const P = "Reply with the single word ok. (watched)";
  installStub([
    { match: "(live watch)", reply: "All done, nothing more to dispatch." },
    { match: "O7-GO", reply: dispatch("oc-a", P) },
  ]);
  await setAuto();
  await b("click", { role: "button", name: "Watch", exact: true });
  await ask("O7-GO");
  await until("oc-a to get the watched prompt", (s) => userBlocks(tabNamed(s, "oc-a"), P) >= 1, 20000);
  const pill = (await b("find", { role: "button", name: "working" })).matches.map((m) => m.name);
  await until("oc-a to settle", (s) => !tabNamed(s, "oc-a").agent.busy, 180000, 200);
  const t0 = Date.now();
  const pings = (s) => msgs(s).filter((m) => m.role === "user" && m.text.startsWith("👁 (live watch)")).length;
  const r = await until("a live watch ping", (s) => pings(s) >= 1, 15000, 200);
  const ms = Date.now() - t0;
  check("O7 watch: a 👁 (live watch) message arrives within 10 s of oc-a settling", ms <= 10000, `${ms} ms; pill while working: ${JSON.stringify(pill)}`);
  await until("the ping's turn to land", (s) => !s.orchestrator.thinking, 30000);
  await pause(20000);
  const s2 = await state();
  check("O7 watch: the stub's no-actions answer ends the watch (no second ping in 20 s)", pings(s2) === 1, `pings: ${pings(s2)}`);
  evidence("O7", { state: slim(s2), prompts: stubPrompts() });
}

/** Open the Chats popover unless it's already open (its backdrop covers the button). */
async function openChats() {
  if ((await b("find", { role: "button", name: "New chat", exact: true })).matches.length) return;
  await b("click", { role: "button", name: "Chats — new chat", exact: false });
}
// From the snapshot, not `find`, which stops at 50 matches: the sidebar and every tab's controls
// can fill that before the popover's rows. Names come back with their \" escapes undone.
const chatRows = async () => {
  const { tree } = await b("snapshot", { max_chars: 500000 });
  return [...(tree || "").matchAll(/- button "((?:[^"\\]|\\.)*)" \[e\d+\]/g)].map((m) => m[1].replace(/\\"/g, '"'));
};

const pill = async (name) => (await b("find", { role: "button", name, exact: true })).matches.length > 0;

async function o8({ expect }) {
  await start();
  // --expect fixed (Task 4.3): every chat owns its projects and its autonomy.
  const fixed = expect.has("fixed");
  let first = null;
  if (fixed) {
    const a = await shellTab("o8-a");
    await shellTab("o8-b");
    await b("select_tab", { tab: a.id });
    first = { ids: (await state()).tabs.map((t) => t.id), active: a.id };
    await setAuto();
  }
  installStub([{ match: "O8-FIRST", reply: "O8-REPLY one" }]);
  await ask("O8-FIRST");
  await openChats();
  await b("click", { role: "button", name: "New chat", exact: true });
  const fresh = await until("an empty chat", (s) => s.orchestrator.messageCount === 0, 5000);
  check("O8 New chat gives messageCount 0", true, `${fresh.ms} ms`);
  if (fixed) {
    const empty = await until("the new chat's empty sidebar", (s) => s.tabs.length === 0, 5000).then((r) => r.s, () => null);
    const panel = await shown("No projects yet");
    check("O8 (fixed) New chat empties the sidebar and the work panel", !!empty && panel, JSON.stringify({ tabs: (empty ?? (await state())).tabs.map((t) => t.name), emptyWorkspace: panel }));
    check("O2 (fixed) a new chat starts from the last autonomy set (Auto)", await pill("Auto"));
    // This chat goes back to Confirm, so the first chat's own Auto is what switching back must show.
    await b("click", { role: "button", name: "Auto", exact: true });
    await until("the new chat's pill to read Confirm", async () => pill("Confirm"), 5000);
  }
  await openChats();
  const listed = (await b("find", { role: "button", name: "O8-FIRST", exact: true })).matches.length > 0;
  check("O8 the Chats popover lists the previous chat's title", listed, JSON.stringify(await chatRows()));
  await b("click", { role: "button", name: "O8-FIRST", exact: true });
  const back = await until("the first chat's messages", (s) => s.orchestrator.messageCount === 2 && msgs(s).some((m) => m.text === "O8-REPLY one"), 5000);
  check("O8 switching back restores its messages", true, JSON.stringify(msgs(back.s)));
  if (fixed) {
    const tabs = await until("the first chat's tabs", (s) => s.tabs.length === first.ids.length && s.activeTab === first.active, 10000).then((r) => r.s, () => null);
    const s = tabs ?? (await state());
    check("O8 (fixed) switching back restores the tabs and the previous active tab",
      !!tabs && JSON.stringify(s.tabs.map((t) => t.id)) === JSON.stringify(first.ids),
      JSON.stringify({ want: first, got: { ids: s.tabs.map((t) => t.id), active: s.activeTab } }));
    check("O2 (fixed) autonomy is per chat: the first chat still reads Auto after the new one was set to Confirm", await pill("Auto"));
  }
  await openChats();
  await b("click", { role: "button", name: 'Delete "O8-FIRST"', exact: true });
  const armed = (await b("find", { role: "button", name: 'Click again to delete "O8-FIRST"', exact: true })).matches.length > 0;
  await b("click", { role: "button", name: 'Click again to delete "O8-FIRST"', exact: true });
  await pause(500);
  await openChats();
  const rows = await chatRows();
  const gone = !rows.some((n) => n === "O8-FIRST" || n === "● O8-FIRST");
  check("O8 a two-click Delete removes it from the list", armed && gone && rows.includes("New chat"), `armed after one click: ${armed}; buttons now: ${JSON.stringify(rows.filter((n) => /O8|New chat/.test(n)))}`);
  await b("key", { name: "Search chats", key: "Escape" }).catch(() => {});
  evidence("O8", { state: slim(await state()) });
}

async function o9() {
  await start();
  removeStub();
  const story = "Write a 600-word story about a lighthouse keeper. Plain prose, no headings.";
  let queued = null;
  for (let attempt = 1; attempt <= 2 && !queued; attempt++) {
    const n0 = (await state()).orchestrator.messageCount;
    await typeBox(story);
    await until("the real orchestrator to start", (s) => s.orchestrator.thinking, 15000, 100);
    await pause(2500);
    await typeBox("Also say QUEUED-OK.");
    const q = await until("the queue to answer", (s) => s.orchestrator.queue.includes("Also say QUEUED-OK.") || !s.orchestrator.thinking, 5000, 100);
    if (q.s.orchestrator.queue.includes("Also say QUEUED-OK.")) { queued = q.s; break; }
    // The turn ended before the message reached it: not what this checks. Let it land, try once more.
    await until("the turn to end", (s) => !s.orchestrator.thinking && s.orchestrator.messageCount > n0, 180000, 500);
  }
  check("O9 Enter during a real turn puts the message in state.orchestrator.queue", !!queued, queued ? JSON.stringify(queued.orchestrator.queue) : "the turn ended before the message could queue, twice");
  if (!queued) return;
  await b("key", { name: BOX, key: "Ctrl+Enter" });
  const t0 = Date.now();
  const emptied = await until("the queue to empty", (s) => s.orchestrator.queue.length === 0, 30000, 200);
  const ms = Date.now() - t0;
  // Still thinking: the turn read the message, it didn't just end and hand it to the next one.
  check("O9 Ctrl+Enter on the empty box empties the queue within 15 s, mid-turn", ms <= 15000 && emptied.s.orchestrator.thinking === true, `${ms} ms, thinking ${emptied.s.orchestrator.thinking}`);
  const end = await until("the turn to end", (s) => !s.orchestrator.thinking, 180000, 500);
  // The bridge cuts long messages short, and the story is long, so read the
  // answer from the chat's stored row: a reply after the queued message says QUEUED-OK.
  let answered = null;
  const t1 = Date.now();
  while (!answered && Date.now() - t1 < 15000) {
    answered = storedO9Answer();
    if (!answered) await pause(500);
  }
  check("O9 the stored chat row has a reply after the queued message with QUEUED-OK", !!answered,
    answered ? `${Date.now() - t0} ms after the queue emptied` : "no assistant message with QUEUED-OK after \"Also say QUEUED-OK.\" in SQLite 15 s after the turn ended");
  evidence("O9", { state: slim(end.s), queueEmptiedMs: ms, emptied: slim(emptied.s).orchestrator, storedAnswer: answered?.slice(-400) ?? null });
}

/** The stored chats' rows, as message lists, read with `sqlite3 -readonly`. */
function storedRows() {
  const out = execFileSync("sqlite3", ["-readonly", "-json", DB, "SELECT data FROM chats"], { timeout: 10000 }).toString().trim();
  return (out ? JSON.parse(out) : []).map((r) => JSON.parse(r.data).messages);
}

/** O9's answer in the stored rows: an assistant message after the queued one
 *  that says QUEUED-OK (its text, or null). */
function storedO9Answer() {
  for (const m of storedRows()) {
    const q = m.findLastIndex((x) => x.role === "user" && x.content.includes("Also say QUEUED-OK."));
    const hit = q < 0 ? undefined : m.slice(q + 1).find((x) => x.role === "assistant" && x.content.includes("QUEUED-OK"));
    if (hit) return hit.content;
  }
  return null;
}

async function o10() {
  await start();
  installStub([{ match: "O10-GO", reply: "O10-LATE", delayMs: 8000 }]);
  const n0 = (await state()).orchestrator.messageCount;
  await typeBox("O10-GO");
  await until("the stub to have the turn", (s) => s.orchestrator.thinking && stubPrompts().some((p) => p.text.includes("O10-GO")), 15000, 100);
  await b("click", { role: "button", name: "Stop everything", exact: false });
  const t0 = Date.now();
  const stopped = await until("thinking to end", (s) => !s.orchestrator.thinking, 10000, 100);
  const ms = Date.now() - t0;
  check("O10 Stop mid-turn makes thinking false within 2 s", ms <= 2000, `${ms} ms`);
  await pause(20000);
  const s = await state();
  const late = msgs(s).some((m) => m.text.includes("O10-LATE"));
  check("O10 no reply lands in the next 20 s", !late && s.orchestrator.messageCount === n0 + 1, `messages ${n0} -> ${s.orchestrator.messageCount}, late reply: ${late}`);
  evidence("O10", { state: slim(s), stopped: slim(stopped.s).orchestrator });
}

async function o11() {
  await start();
  const limit = "Claude AI usage limit reached. Your limit resets at 5pm.";
  installStub([{ match: "O11-GO", error: limit }]);
  const seq0 = Math.max(0, ...(await b("notify_log", {})).entries.map((e) => e.seq));
  await typeBox("O11-GO");
  const ms = await untilShown("Orchestrator paused on a usage limit", 30000);
  check("O11 a usage-limit error shows the strip line \"Orchestrator paused on a usage limit\"", true, `${ms} ms`);
  let entry = null;
  const t0 = Date.now();
  while (!entry && Date.now() - t0 < 5000) {
    entry = (await b("notify_log", { since_seq: seq0 })).entries.find((e) => e.id === "orchestratorFailed") ?? null;
    if (!entry) await pause(300);
  }
  check("O11 notify_log has orchestratorFailed with dot \"error\"", entry?.dot === "error", JSON.stringify(entry));
  evidence("O11", { state: slim(await state()), notify: entry, limitText: limit });
}

/** The messages of every stored chat row that mentions O12, read from the test
 *  build's database with `sqlite3 -readonly`. */
function storedO12Rows() {
  return storedRows()
    .map((m) => m.map((x) => x.content))
    .filter((m) => m.some((c) => c.startsWith("O12")));
}

async function o12({ expect }) {
  await start();
  installStub([
    { match: "O12-OTHER", reply: "O12-OTHER-REPLY" },
    { match: "O12-ASK", reply: "O12-REPLY", delayMs: 6000 },
  ]);
  await ask("O12-OTHER");
  await openChats();
  await b("click", { role: "button", name: "New chat", exact: true });
  await until("an empty chat", (s) => s.orchestrator.messageCount === 0, 5000);
  await typeBox("O12-ASK");
  await until("the stub to have the slow turn", (s) => s.orchestrator.thinking && stubPrompts().some((p) => p.text.includes("O12-ASK")), 15000, 100);
  await pause(1000);
  await openChats();
  await b("click", { role: "button", name: "O12-OTHER", exact: true });
  await until("the other chat on screen", (s) => msgs(s).some((m) => m.text === "O12-OTHER-REPLY"), 5000);
  // The slow turn runs in the asking chat, which is no longer in front, and
  // `orchestrator.thinking` is the chat in front's (3.2). So wait for that turn to
  // land, as the app's notify log records it, up to 20 s. A reply that never lands
  // fails below. (Polling SQLite here instead would read the database mid-turn.)
  const t0 = Date.now();
  const landed = { ms: null };
  while (Date.now() - t0 < 20000) {
    const notes = (await b("notify_log", {})).entries;
    if (notes.some((e) => e.id.startsWith("orchestrator") && /O12-REPLY/.test(e.body ?? ""))) { landed.ms = Date.now() - t0; break; }
    await pause(200);
  }
  await pause(1500);
  // The chat on screen after the turn, then each chat as stored, read back through the
  // Chats list. The one on screen reads "● <title>" there.
  const onScreen = await state();
  const screen = msgs(onScreen).map((m) => m.text);
  const rowsNow = async () => { await openChats(); return (await chatRows()).filter((n) => /O12/.test(n) && !n.startsWith("Delete")); };
  const titles = (rows) => rows.map((n) => n.replace(/^● /, ""));
  const rows = await rowsNow();
  /** Switch to the chat titled `title` that isn't on screen; answers its messages once
   *  its row carries the marker, or null when there is no such row. */
  const open = async (title) => {
    if (!(await b("find", { role: "button", name: title, exact: true })).matches.length) return null;
    const before = JSON.stringify(msgs(await state()).map((m) => m.text));
    await b("click", { role: "button", name: title, exact: true });
    // Both: today two chats can share a title, so the marker alone can't tell them apart.
    const r = await until(`"${title}" marked as the chat on screen`, async (x) => {
      if (JSON.stringify(msgs(x).map((m) => m.text)) === before) return false;
      await openChats();
      return (await b("find", { role: "button", name: `● ${title}`, exact: true })).matches.length > 0;
    }, 5000);
    return msgs(r.s).map((m) => m.text);
  };
  await openChats();
  const askingMsgs = (await open("O12-ASK")) ?? [];
  await openChats();
  const otherAgain = await open("O12-OTHER");
  const rowsAfter = await rowsNow();
  const inOther = screen.includes("O12-REPLY");
  const inAsking = askingMsgs.includes("O12-REPLY");
  const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);
  const where = inAsking && inOther ? "both chats" : inAsking ? "the asking chat" : inOther ? "the chat on screen (the other chat)" : "nowhere";
  // Each chat's row as SQLite holds it: what a restart would read. The panel
  // shows a chat's in-memory copy, so a broken save would still look right there.
  await pause(500);
  const stored = storedO12Rows();
  const data = { screen, askingMsgs, otherAgain, rows, rowsAfter, stored };
  const detail = `reply landed in ${where}; ${JSON.stringify(data)}`;
  if (expect.has("fixed")) {
    check("O12 the asking chat's turn landed within 20 s", landed.ms !== null, landed.ms === null ? "no orchestrator notice with O12-REPLY in the notify log within 20 s" : `${landed.ms} ms`);
    check("O12 (H3) a reply lands in the chat that asked", same(askingMsgs, ["O12-ASK", "O12-REPLY"]), detail);
    check("O12 (H3) the chat on screen is unchanged", same(screen, ["O12-OTHER", "O12-OTHER-REPLY"]), detail);
    const t = titles(rowsAfter);
    check("O12 (H3) the Chats list holds one O12-OTHER and one O12-ASK", t.filter((x) => x === "O12-OTHER").length === 1 && t.filter((x) => x === "O12-ASK").length === 1, detail);
    check("O12 (H3) the other chat's stored row still holds its own messages", same(otherAgain, ["O12-OTHER", "O12-OTHER-REPLY"]), detail);
    const has = (want) => stored.filter((r) => same(r, want)).length === 1;
    check("O12 (H3) SQLite holds each chat's row with exactly its own messages",
      stored.length === 2 && has(["O12-ASK", "O12-REPLY"]) && has(["O12-OTHER", "O12-OTHER-REPLY"]), detail);
  } else {
    const otherChatKept = same(otherAgain, ["O12-OTHER", "O12-OTHER-REPLY"]);
    check("O12 (H3) recorded where a reply lands after a mid-turn chat switch", where !== "nowhere", detail, { knownBug: "H3", landed: where, otherChatKept, ...data });
  }
  evidence("O12", { expect: [...expect], where, ...data, onScreen: slim(onScreen).orchestrator, turnEndMs: landed.ms, prompts: stubPrompts() });
}

await main("orchestrator", [
  ["O1-O3", o1to3, ["O1", "O2", "O3"]],
  ["O4", o4],
  ["O5", o5],
  ["O6", o6],
  ["O7", o7],
  ["O8", o8],
  ["O9", o9],
  ["O10", o10],
  ["O11", o11],
  ["O12", o12],
]);
