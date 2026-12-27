// Closing a project keeps its history, and only Remove deletes it. The agent is a
// stub, so no account is used. Needs `npm run test:build`.
import { execFileSync } from "node:child_process";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { call, installStub, launch, quit, removeStub, sandbox, screenshot, sleep, until } from "../test-bridge/client.mjs";
import { appears, check, scenario } from "./lib.mjs";

const active = (s) => s.tabs.find((t) => t.active);
const button = (name) => ({ role: "button", name, exact: true });
const click = (name) => call("click", button(name));
const there = async (query) => (await call("find", query)).matches.length > 0;
/** The list stays the way it was left, so a click could also shut it. */
const showClosed = async () => {
  const [toggle] = (await call("find", { role: "button", name: "Closed (1)" })).matches;
  if (!toggle?.flags.includes("expanded")) await call("click", { role: "button", name: "Closed (1)" });
};
const menu = async (project, item) => {
  await call("click", { text: project, exact: true, button: "right" });
  await call("click", { text: item, exact: true });
};
const say = async (text, reply = `stub: ${text}`) => {
  await call("type", { text, submit: true });
  return active(await until(reply, (s) => !active(s).agent.busy && active(s).blocks.some((b) => b.text === reply) && s));
};
const texts = (tab) => tab.blocks.map((b) => b.text);
const front = (name) => until(`${name} in front`, (s) => active(s)?.name === name && active(s).blocks.length > 0 && active(s));
const gone = (name) => until(`${name} closed`, (s) => !s.tabs.some((t) => t.name === name));

await scenario(async () => {
  installStub();
  await launch();
  const one = sandbox("closed-one");
  const two = sandbox("closed-two");
  writeFileSync(path.join(one, "mine.txt"), "mine");
  const git = (...args) => execFileSync("git", ["-C", two, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { stdio: "ignore" });
  git("init", "-b", "main");
  git("commit", "--allow-empty", "-m", "first");
  await call("open_tab", { cwd: two });
  await call("open_tab", { cwd: one });
  await click("Agent");
  const before = await say("hello");
  await call("type", { text: "half a thought" });

  // At once, before any timer has written anything.
  await menu("closed-one", "Close project");
  await gone("closed-one");
  await showClosed();
  check("a closed project is in the list", await there(button("Open closed-one again")));
  console.log(`      ${screenshot("closed")}`);
  await click("Open closed-one again");
  let t = await front("closed-one");
  check("it is the same project, with its history", t.id === before.id && texts(t).includes("stub: hello"), t);
  check("its agent conversation", t.agent.sessionId && t.agent.sessionId === before.agent.sessionId, [before.agent.sessionId, t.agent.sessionId]);
  check("and the text that was not sent", t.mode === "agent" && t.input === "half a thought", t);
  check("the list is empty again", !(await there({ text: "Closed (" })));

  await call("type", { text: "slow [wait 15000]", submit: true });
  await until("the turn", (s) => active(s).agent.busy);
  await menu("closed-one", "Close project");
  await gone("closed-one");
  await showClosed();
  await click("Open closed-one again");
  t = await front("closed-one");
  await sleep(1500);
  t = active(await call("state", { blocks: 20 }));
  check("closed in the middle of a turn, it comes back at rest", !t.agent.busy && !t.busy && texts(t).includes("stub: hello"), t);
  await say("and on");
  check("and goes on", true);

  await menu("closed-one", "Close project");
  await gone("closed-one");
  await quit();
  await launch({ fresh: false });
  await until("the open project", (s) => s.tabs.some((x) => x.name === "closed-two"));
  check("after a restart it is still closed", !(await call("state")).tabs.some((x) => x.name === "closed-one") && (await there({ role: "button", name: "Closed (1)" })));
  await call("open_tab", { cwd: one });
  t = await front("closed-one");
  check("opening its folder finds its history too", t.id === before.id && texts(t).includes("stub: and on"), t);

  await menu("closed-one", "Remove from OctoShell…");
  check("Remove asks first", await there({ role: "dialog", name: 'Remove "closed-one" from OctoShell?' }));
  console.log(`      ${screenshot("closed-remove")}`);
  await call("key", { ...button("Cancel"), key: "Escape" });
  check("Escape keeps it", !(await there({ role: "dialog" })) && active(await call("state")).id === before.id);
  await menu("closed-one", "Remove from OctoShell…");
  await click("Remove");
  await gone("closed-one");
  check("once removed it is not in the list", !(await there({ text: "Closed (" })));
  check("its files are still there", existsSync(path.join(one, "mine.txt")));
  await call("open_tab", { cwd: one });
  await sleep(1000);
  t = active(await call("state"));
  check("and its folder opens as a new project", t.id !== before.id && t.blocks.length === 0 && !t.agent.sessionId, t);

  await menu("closed-one", "Close project");
  await gone("closed-one");
  // The menu's question to `gh` may still be running in there.
  for (let left = 20; existsSync(one); left--) {
    try { rmSync(one, { recursive: true, force: true }); } catch (e) { if (!left) throw e; await sleep(500); }
  }
  await showClosed();
  await click("Open closed-one again");
  check("one whose folder is gone says so", await appears('The folder of "closed-one" is not there'));
  await click("Remove");
  check("and can be removed", !(await there({ text: "Closed (" })));

  await click("New project");
  await click("+ New worktree");
  await call("type", { name: "Branch name", text: "side" });
  await click("Create");
  await until("the worktree", (s) => active(s)?.name === "side");
  await click("Agent");
  const side = await say("from the side");
  await menu("side", "Close worktree…");
  await appears("in the repository"); // it has looked at what would be lost
  await call("click", { role: "checkbox" });
  await click("Close worktree");
  await gone("side");
  check("a worktree left on disk is under its project, not in the list", (await appears("side")) && !(await there({ text: "Closed (" })));
  // The list of worktrees is read again when the tabs change.
  await call("click", { role: "button", name: "git worktree (not open)" }).catch(() => call("click", { text: "side", exact: true }));
  t = await front("side");
  check("and opens with its history", t.id === side.id && t.worktree && texts(t).includes("stub: from the side"), t);

  const { entries } = await call("logs");
  const uncaught = entries.filter((l) => l.level.startsWith("un"));
  check("nothing threw", uncaught.length === 0, uncaught);
  await quit();
}, removeStub);
