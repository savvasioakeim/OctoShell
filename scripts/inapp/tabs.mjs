// In-app checks of project tabs as they behave today: open, restore, close, worktrees.
//
//   node scripts/inapp/tabs.mjs [--expect today|closeKeeps[,fixed]] [--only T1,T4,…]
//
// --expect closeKeeps is lane 2's behaviour: Close keeps a project (no dialog, a Closed
// row, the same id and history on reopen), and the worktree dialog moves behind "Remove
// from OctoShell". Idle and pressure gates: see lib.mjs.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { quit } from "../test-bridge/client.mjs";
import {
  agentTab, b, buttonNear, check, closeButtonOf, evidence, folder, main, pause, shellTab, shot, shown, slim, start, state,
  tabNamed, until, untilShown,
} from "./lib.mjs";

const WT_BUTTON = "Create an isolated git worktree";
const DIALOG = (name) => `Remove the worktree "${name}"?`;
const DISK_BOX = "Delete the worktree from disk too";

/** A sandbox repo with one commit and a bare `origin` holding main. Remove deletes a
 *  worktree folder only when nothing in it is uncommitted and every commit is on a
 *  remote, and a fresh worktree off main adds no commits. */
function pushedRepo(name) {
  const repo = folder(name, { commit: true });
  const origin = folder(`${name}-origin`);
  execFileSync("git", ["init", "-q", "--bare"], { cwd: origin });
  execFileSync("git", ["remote", "add", "origin", origin], { cwd: repo });
  execFileSync("git", ["push", "-q", "origin", "main"], { cwd: repo });
  return repo;
}

/** Click a sidebar row's × ("Close project", its title; ProjectSidebar.tsx:391). */
async function closeX(name) {
  const id = await closeButtonOf(name);
  if (!id) throw new Error(`no × next to "${name}" in the sidebar`);
  await b("click", { id });
}

/** Open a sidebar row's menu. `click {text}` takes the first element holding the name
 *  anywhere in the window, which can be a header or a path rather than the row, so the
 *  right click goes to the row's own ×: the contextmenu event rises to the row, as from
 *  any spot on it. */
async function rightClickRow(name) {
  const id = await closeButtonOf(name);
  if (!id) throw new Error(`no sidebar row for "${name}"`);
  await b("click", { id, button: "right" });
}

/** The open project menu's items named `name`, as the ids a person can reach. Anything
 *  under the menu's backdrop is flagged `covered`, so dropping those leaves the menu's
 *  own items, but only while the menu is open: its reachable "Close project" item says
 *  it is (each row's × has that name too, and is covered then). */
async function menuItems(name) {
  const reach = async (n) => (await b("find", { role: "button", name: n, exact: true })).matches.filter((x) => !x.flags.includes("covered"));
  if ((await reach("Close project")).length !== 1) throw new Error("no project menu open (no reachable Close project item)");
  return (await reach(name)).map((x) => x.id);
}

/** Sidebar "New worktree" off the active tab; answers the new tab once it's there. */
async function newWorktree(branch) {
  await b("click", { role: "button", name: WT_BUTTON });
  await b("type", { role: "textbox", name: "branch name", text: branch, submit: true });
  const name = branch.replace(/\//g, "-");
  return (await until(`the ${name} tab`, (s) => tabNamed(s, name), 60000)).s;
}

async function boxChecked() {
  const m = (await b("find", { role: "checkbox", name: DISK_BOX })).matches;
  if (!m.length) throw new Error(`no "${DISK_BOX}" box in the dialog`);
  return m[0].flags.includes("checked");
}

/** No removal dialog within `ms` after a close. */
async function noDialog(ms = 1500) {
  await pause(ms);
  return !(await shown("Remove the worktree")) && !(await shown(DISK_BOX));
}

async function t1() {
  await start();
  const cwd = folder("t1");
  const a = await b("open_tab", { cwd, name: "t1" });
  const c = await b("open_tab", { cwd, name: "t1" });
  const s = await state();
  const same = s.tabs.filter((t) => t.cwd === cwd);
  check("T1 open_tab twice on one folder gives the same id", a.tab.id === c.tab.id && same.length === 1, `${a.tab.id} / ${c.tab.id}, tabs on it: ${same.length}`);
  evidence("T1", { first: a.tab.id, second: c.tab.id, state: slim(s) });
}

async function t2() {
  await start();
  const a = await agentTab("t2-agent");
  await shellTab("t2-shell");
  await shellTab("t2-repo", folder("t2-repo", { commit: true }));
  await b("type", { tab: a.id, text: "Reply with the single word ok.", submit: true });
  await until("t2-agent's turn to finish with a session", (s) => { const t = tabNamed(s, "t2-agent"); return t.agent.sessionId && !t.agent.busy; }, 180000, 500);
  const pick = (s) => s.tabs.map((t) => ({ id: t.id, name: t.name, mode: t.mode, sessionId: t.agent.sessionId }));
  const s0 = await state();
  const before = pick(s0);
  const blocksBefore = Object.fromEntries(s0.tabs.map((t) => [t.id, t.blockCount]));
  await quit();
  await start({ fresh: false });
  const { s } = await until("the tabs to come back", (x) => x.tabs.length >= before.length, 60000);
  const after = pick(s);
  check("T2 after a restart ids, names, order, mode and agent.sessionId all match", JSON.stringify(after) === JSON.stringify(before), JSON.stringify({ before, after }));
  // Task 4.3b: a launch builds only the tab in front; the others are data until shown.
  const built = s.tabs.filter((t) => t.built === true).map((t) => t.id);
  const unbuilt = s.tabs.filter((t) => t.built === false).map((t) => t.id);
  check("T2 (lazy) after a restart exactly one tab is built, the active one, and the rest are built:false",
    built.length === 1 && built[0] === s.activeTab && unbuilt.length === s.tabs.length - 1,
    JSON.stringify({ activeTab: s.activeTab, built, unbuilt }));
  // Selecting another one builds it, with its history (the agent tab's, when it isn't the one in front).
  const next = s.tabs.find((t) => t.built === false && t.name === "t2-agent") ?? s.tabs.find((t) => t.built === false);
  let selected = null;
  if (next) {
    selected = (await b("select_tab", { tab: next.id })).tab;
    const s2 = await state();
    check("T2 (lazy) selecting an unbuilt tab builds it with its history, and nothing else starts",
      selected.built === true && selected.blockCount === blocksBefore[next.id] && s2.tabs.filter((t) => t.built).length === 2,
      JSON.stringify({ tab: next.name, built: selected.built, blockCount: selected.blockCount, before: blocksBefore[next.id], builtNow: s2.tabs.filter((t) => t.built).map((t) => t.name) }));
  } else {
    check("T2 (lazy) selecting an unbuilt tab builds it with its history, and nothing else starts", false, "no unbuilt tab to select after the restart");
  }
  evidence("T2", { before, after, blocksBefore, built, unbuilt, selected, state: slim(s) });
}

async function t3({ expect }) {
  await start();
  await shellTab("t3-keep");
  const cwd = folder("oc-t3");
  const t = await shellTab("oc-t3", cwd);
  await b("type", { tab: t.id, text: "echo t3-block", submit: true });
  const ran = await until("the echo block", (s) => tabNamed(s, "oc-t3").blocks.some((x) => x.kind === "command" && x.command === "echo t3-block" && x.status === "success"), 30000);
  const blocks = tabNamed(ran.s, "oc-t3").blockCount;
  await closeX("oc-t3");
  const gone = await until("oc-t3 to close", (s) => !s.tabs.some((x) => x.cwd === cwd), 10000);
  check("T3 × on a plain project removes the tab", true, `${gone.ms} ms`);
  const r = await b("open_tab", { cwd, name: "oc-t3" });
  const back = tabNamed(await state(), "oc-t3");
  const detail = `before: ${t.id}, ${blocks} blocks; reopened: ${back.id}, ${back.blockCount} blocks`;
  if (expect.has("closeKeeps")) check("T3 (closeKeeps) reopening the folder gives the same id and the same block count", back.id === t.id && back.blockCount === blocks, detail);
  else check("T3 (today) reopening the folder gives a new id and 0 blocks", back.id !== t.id && back.blockCount === 0, detail);
  evidence("T3", { before: { id: t.id, blocks }, reopened: r.tab, state: slim(await state()) });
}

async function t4({ expect }) {
  await start();
  await shellTab("t4-keep");
  const repo = pushedRepo("oc-repo4");
  const root = await shellTab("oc-repo4", repo);
  await b("select_tab", { tab: root.id });
  const s = await newWorktree("feat/t4");
  const wt = tabNamed(s, "feat-t4");
  const order = s.tabs.map((t) => t.name);
  check("T4 New worktree makes a tab named after the branch, nested under its repo", wt.cwd.startsWith(`${repo}/.octoshell/worktrees/feat-t4`) && order.indexOf("feat-t4") === order.indexOf("oc-repo4") + 1, `${wt.cwd}; order ${JSON.stringify(order)}`);
  const ev = { created: wt };

  if (!expect.has("closeKeeps")) {
    await closeX("feat-t4");
    await untilShown(DIALOG("feat-t4"), 5000);
    check("T4 (today) × on a worktree opens the removal dialog, box ticked", await boxChecked());
    await b("click", { role: "checkbox", name: DISK_BOX });
    const unticked = !(await boxChecked());
    await b("click", { role: "button", name: "Remove", exact: true });
    await until("feat-t4 to close", (x) => !tabNamed(x, "feat-t4"), 10000);
    check("T4 (today) Remove with the box unticked closes the tab and keeps the folder", unticked && fs.existsSync(wt.cwd), `unticked ${unticked}, folder there ${fs.existsSync(wt.cwd)}`);
    // An unopened row is a button holding the folder's name and its branch.
    const row = await until("an unopened row for feat-t4", async () => (await b("find", { role: "button", name: "feat-t4" })).matches.find((m) => m.name.includes("feat/t4")), 30000);
    check("T4 (today) the kept worktree shows as an unopened row", !tabNamed(row.s, "feat-t4"), `row ${JSON.stringify(row.v)}`);
    await b("click", { id: row.v.id });
    const re = await until("feat-t4 to reopen", (x) => tabNamed(x, "feat-t4"), 15000);
    const reopened = tabNamed(re.s, "feat-t4");
    check("T4 (today) clicking the row reopens it", reopened.cwd === wt.cwd, `${reopened.id} at ${reopened.cwd} (was ${wt.id})`);
    ev.reopened = reopened;
    await closeX("feat-t4");
    await untilShown(DIALOG("feat-t4"), 5000);
  } else {
    await closeX("feat-t4");
    const quiet = await noDialog();
    const closed = await until("feat-t4 to close", (x) => !tabNamed(x, "feat-t4"), 10000);
    check("T4 (closeKeeps) × on a worktree closes it with no dialog and keeps the folder", quiet && fs.existsSync(wt.cwd), `no dialog ${quiet}, folder there ${fs.existsSync(wt.cwd)}, ${closed.ms} ms`);
    await untilShown("Closed", 10000);
    const reopen = await buttonNear("feat-t4", "Reopen");
    check("T4 (closeKeeps) it shows as a row in Closed", !!reopen);
    if (!reopen) throw new Error("no Reopen button next to feat-t4");
    await b("click", { id: reopen });
    const re = await until("feat-t4 to reopen", (x) => tabNamed(x, "feat-t4"), 15000);
    const reopened = tabNamed(re.s, "feat-t4");
    check("T4 (closeKeeps) Reopen brings it back with the same id", reopened.cwd === wt.cwd && reopened.id === wt.id, `${reopened.id} (was ${wt.id})`);
    ev.reopened = reopened;
    await rightClickRow("feat-t4");
    const [item] = await menuItems("Remove from OctoShell");
    if (!item) throw new Error("no Remove from OctoShell in feat-t4's menu");
    await b("click", { id: item });
    await untilShown(DISK_BOX, 5000);
  }
  const ticked = await boxChecked();
  await b("click", { role: "button", name: "Remove", exact: true });
  const deleted = await until("the worktree folder to go", () => !fs.existsSync(wt.cwd), 30000, 500).then(() => true, () => false);
  check(`T4 (${expect.has("closeKeeps") ? "closeKeeps, through Remove from OctoShell" : "today"}) the dialog with the box ticked deletes the folder`, ticked && deleted, `ticked ${ticked}, folder gone ${deleted}`);
  evidence("T4", { ...ev, state: slim(await state()) });
}

/** Safe delete keeps a worktree with an uncommitted file (lane 2 only: Remove sits in the
 *  row's menu). The tab goes, the folder stays, and the tab in front says why. */
async function t4b({ expect }) {
  if (!expect.has("closeKeeps")) return;
  await start();
  await shellTab("t4b-keep");
  const repo = pushedRepo("oc-repo4b");
  const root = await shellTab("oc-repo4b", repo);
  await b("select_tab", { tab: root.id });
  const wt = tabNamed(await newWorktree("feat/t4b"), "feat-t4b");
  fs.writeFileSync(path.join(wt.cwd, "wip.txt"), "not committed\n");
  await rightClickRow("feat-t4b");
  const [item] = await menuItems("Remove from OctoShell");
  if (!item) throw new Error("no Remove from OctoShell in feat-t4b's menu");
  await b("click", { id: item });
  await untilShown(DIALOG("feat-t4b"), 5000);
  const ticked = await boxChecked();
  await b("click", { role: "button", name: "Remove", exact: true });
  const note = "# Remove worktree: kept feat-t4b on disk, 1 uncommitted file.";
  const got = await until("the kept note in the tab in front", (x) => !tabNamed(x, "feat-t4b") && x.tabs.find((t) => t.active)?.input === note, 30000)
    .then((r) => r.s, () => null);
  const front = (got ?? (await state())).tabs.find((t) => t.active);
  const kept = fs.existsSync(path.join(wt.cwd, "wip.txt"));
  check("T4b (closeKeeps) Remove with the box ticked on a worktree with an uncommitted file: the tab goes, the folder stays, the tab in front says why",
    ticked && !!got && kept, `ticked ${ticked}, folder there ${kept}, front ${front?.name}: ${JSON.stringify(front?.input)}`);
  evidence("T4b", { created: wt, note: front?.input, state: slim(got ?? (await state())) });
}

/** Remove on a repo takes its open worktree (lane 2 only). The dialog names the count;
 *  with the box ticked, a clean pushed worktree's folder goes and the repo's stays. */
async function t4c({ expect }) {
  if (!expect.has("closeKeeps")) return;
  await start();
  await shellTab("t4c-keep");
  const repo = pushedRepo("oc-repo4c");
  const root = await shellTab("oc-repo4c", repo);
  await b("select_tab", { tab: root.id });
  const wt = tabNamed(await newWorktree("feat/t4c"), "feat-t4c");
  await rightClickRow("oc-repo4c");
  const [item] = await menuItems("Remove from OctoShell");
  if (!item) throw new Error("no Remove from OctoShell in oc-repo4c's menu");
  await b("click", { id: item });
  await untilShown('Remove "oc-repo4c" from OctoShell?', 5000);
  const says = await shown("Its history, agent conversation and settings are deleted. The folder stays on disk. Its 1 open worktree goes too.");
  const BOX = "Delete its worktree folder too";
  const box = (await b("find", { role: "checkbox", name: BOX })).matches;
  const ticked = !!box.length && box[0].flags.includes("checked");
  await b("click", { role: "button", name: "Remove", exact: true });
  const closed = await until("both tabs to go", (x) => !tabNamed(x, "oc-repo4c") && !tabNamed(x, "feat-t4c"), 10000).then(() => true, () => false);
  const deleted = await until("the worktree folder to go", () => !fs.existsSync(wt.cwd), 30000, 500).then(() => true, () => false);
  const repoKept = fs.existsSync(path.join(repo, "README.md"));
  check("T4c (closeKeeps) Remove on a repo names its 1 open worktree, and with the box ticked both tabs go, the worktree folder is deleted and the repo folder stays",
    says && ticked && closed && deleted && repoKept, `message ${says}, box ticked ${ticked}, tabs gone ${closed}, worktree gone ${deleted}, repo there ${repoKept}`);
  evidence("T4c", { created: wt, state: slim(await state()) });
}

async function t5({ expect }) {
  await start();
  await shellTab("t5-keep");
  const p = await shellTab("oc-t5");
  await b("select_tab", { tab: p.id });
  await b("key", { tab: p.id, key: "Cmd+w" });
  await until("oc-t5 to close", (s) => !tabNamed(s, "oc-t5"), 5000);
  check("T5 Cmd+W closes the active plain tab", true);
  const repo = folder("oc-repo5", { commit: true });
  const root = await shellTab("oc-repo5", repo);
  await b("select_tab", { tab: root.id });
  const s = await newWorktree("feat/t5");
  const wt = tabNamed(s, "feat-t5");
  await until("feat-t5 active", (x) => x.activeTab === wt.id, 5000);
  await b("key", { tab: wt.id, key: "Cmd+w" });
  if (!expect.has("closeKeeps")) {
    await untilShown(DIALOG("feat-t5"), 5000);
    check("T5 (today) Cmd+W on a worktree opens the removal dialog", true);
    await b("click", { role: "button", name: "Cancel", exact: true });
    const kept = await until("the dialog to close", async (x) => tabNamed(x, "feat-t5") && !(await shown(DISK_BOX)), 5000);
    check("T5 (today) Cancel keeps the worktree tab", true, `${kept.ms} ms`);
  } else {
    const quiet = await noDialog();
    await until("feat-t5 to close", (x) => !tabNamed(x, "feat-t5"), 10000);
    await untilShown("Closed", 10000);
    const row = await buttonNear("feat-t5", "Reopen");
    check("T5 (closeKeeps) Cmd+W on a worktree closes it with no dialog and adds a Closed row", quiet && !!row && fs.existsSync(wt.cwd), `no dialog ${quiet}, Closed row ${!!row}`);
  }
  evidence("T5", { state: slim(await state()) });
}

async function t6() {
  await start();
  await shellTab("t6-keep");
  const repo = folder("oc-repo6", { commit: true });
  const root = await shellTab("oc-repo6", repo);
  await b("select_tab", { tab: root.id });
  const s = await newWorktree("feat/t6");
  const wt = tabNamed(s, "feat-t6");
  const n = s.tabs.length;
  await b("select_tab", { tab: root.id });
  await b("click", { role: "button", name: WT_BUTTON });
  await b("type", { role: "textbox", name: "branch name", text: "feat/t6", submit: true });
  const r = await until("the existing worktree tab to come to the front", (x) => x.activeTab === wt.id, 30000);
  await pause(1500);
  const after = await state();
  check("T6 adopting an already-open worktree path returns the existing tab", after.tabs.length === n && after.tabs.filter((t) => t.cwd === wt.cwd).length === 1 && after.activeTab === wt.id, `tabs ${n} -> ${after.tabs.length}, active ${after.activeTab} (worktree ${wt.id}), ${r.ms} ms`);
  evidence("T6", { worktree: wt, state: slim(after) });
}

/** The sidebar's Closed list and Remove from OctoShell (Task 2.4). Lane 2 only. */
async function t7({ expect }) {
  if (!expect.has("closeKeeps")) return;
  await start();
  await shellTab("t7-keep");
  await shellTab("t7-other");
  const closedDir = folder("t-close");
  const t = await shellTab("t-close", closedDir);
  await closeX("t-close");
  await until("t-close to close", (s) => !tabNamed(s, "t-close"), 10000);
  const header = await untilShown("Closed", 10000).then(() => true, () => false);
  const reopen = await buttonNear("t-close", "Reopen");
  check("T7 (closeKeeps) a closed project shows under Closed with a Reopen button", header && !!reopen, `"Closed" shown ${header}, Reopen ${reopen}`);
  const shots = { closedRow: shot("T7-closed-row") };

  await rightClickRow("t7-other");
  const items = await menuItems("Remove from OctoShell");
  check("T7 (closeKeeps) a project's menu has Remove from OctoShell", items.length === 1, JSON.stringify(items));
  shots.menu = shot("T7-menu");
  if (!items.length) throw new Error("no Remove from OctoShell in t7-other's menu");
  await b("click", { id: items[0] });
  const asks = await untilShown('Remove "t7-other" from OctoShell?', 5000).then(() => true, () => false);
  const says = await shown("Its history, agent conversation and settings are deleted. The folder stays on disk.");
  check("T7 (closeKeeps) Remove from OctoShell asks first, saying the folder stays", asks && says, `title ${asks}, message ${says}`);
  shots.confirmOpen = shot("T7-confirm-open-tab");
  await b("click", { role: "button", name: "Cancel", exact: true });
  await untilShown('Remove "t7-other" from OctoShell?', 5000, { gone: true });

  const remove = await buttonNear("t-close", "Remove t-close from OctoShell");
  if (!remove) throw new Error("no Remove from OctoShell button on the t-close row");
  await b("click", { id: remove });
  const closedAsks = await untilShown('Remove "t-close" from OctoShell?', 5000).then(() => true, () => false);
  shots.confirmClosed = shot("T7-confirm-closed-row");
  await b("click", { role: "button", name: "Remove", exact: true });
  const gone = await untilShown("Closed", 5000, { gone: true }).then(() => true, () => false);
  const s = await state();
  const kept = fs.existsSync(closedDir);
  check("T7 (closeKeeps) Remove on a Closed row asks, then the row and the empty section go, and the folder stays", closedAsks && gone && kept && !tabNamed(s, "t-close") && !!tabNamed(s, "t7-other"), `asked ${closedAsks}, section gone ${gone}, folder there ${kept}`);
  evidence("T7", { closed: t, shots, state: slim(s) });
}

await main("tabs", [
  ["T1", t1],
  ["T2", t2],
  ["T3", t3],
  ["T4", t4],
  ["T4b", t4b],
  ["T4c", t4c],
  ["T5", t5],
  ["T6", t6],
  ["T7", t7],
]);
