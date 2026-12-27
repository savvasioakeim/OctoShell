// Each orchestrator chat has its own projects. Changing chat closes nothing: terminals
// and agents go on, and what a chat waits for comes to that chat. The CLI is a stub, so
// no account is used. Needs `npm run test:build`.
import fs from "node:fs";
import path from "node:path";
import { STUB_DIR, call, installStub, launch, quit, removeStub, sandbox, screenshot, sleep, until } from "../test-bridge/client.mjs";
import { appears, check, scenario } from "./lib.mjs";

const ASKED = path.join(STUB_DIR, "asked");
const seen = () => (fs.existsSync(ASKED) ? fs.readdirSync(ASKED).filter((f) => f.endsWith(".txt")).sort() : []);
const sent = () => fs.readFileSync(path.join(ASKED, seen().at(-1)), "utf8");
const box = { role: "textbox", name: "Ask about the projects of this chat…" };
const button = (name) => ({ role: "button", name, exact: true });
const click = (name) => call("click", button(name));
const there = async (query) => (await call("find", query)).matches.length > 0;
const active = (s) => s.tabs.find((t) => t.active);
const tab = (s, name) => s.tabs.find((t) => t.name === name);
const front = (name) => until(`${name} in front`, (s) => active(s)?.name === name && active(s));
/** The rows of the project list: the ones of this chat. */
const mine = async () => {
  const names = [];
  for (const n of ["chats-red", "chats-blue", "chats-green"]) if (!(await there(button(`Open ${n} again`))) && (await there({ text: n, exact: true }))) names.push(n);
  return names.join();
};
const chats = () => call("click", { role: "button", name: "Chats — new chat + switch/search existing" });
const open = async (text) => {
  await chats();
  await call("click", { role: "button", text });
};
const newChat = async () => {
  await chats();
  await call("click", { role: "button", name: "New chat", exact: true });
};
const ticked = async (name) => (await call("find", { role: "checkbox", name, exact: true })).matches[0]?.flags.includes("checked");
const tick = (name) => call("click", { role: "checkbox", name, exact: true });
const send = (text) => call("type", { ...box, text, submit: true });
const asks = async (n) => {
  for (const end = Date.now() + 20_000; seen().length < n; await sleep(100)) if (Date.now() > end) throw new Error(`message ${n} was not sent`);
};
const ask = async (text) => {
  const n = seen().length;
  await send(text);
  await asks(n + 1);
  if (!(await appears(`stub: ${n}`))) throw new Error(`no reply to "${text}"`);
};
const menu = async (project, item) => {
  await call("click", { text: project, exact: true, button: "right" });
  await call("click", { text: item, exact: true });
};

await scenario(async () => {
  installStub();
  fs.rmSync(ASKED, { recursive: true, force: true });
  await launch();
  for (const name of ["chats-red", "chats-blue"]) {
    await call("open_tab", { cwd: sandbox(name) });
    await click("Agent");
  }
  await ask("the first chat");
  check("a chat has the projects opened in it", sent().includes("chats-red") && sent().includes("chats-blue"));

  await call("type", { text: "long [wait 9000]", submit: true });
  const before = await until("the agent to start", (s) => tab(s, "chats-blue").agent.busy && s);
  await newChat();
  check("a new chat asks for its projects, with none picked", !(await ticked("chats-red")) && !(await ticked("chats-blue")));
  await call("key", { role: "textbox", name: "Search projects", key: "Escape" });
  await chats();
  check("cancelled, there is no new chat", (await call("find", { role: "button", name: "Delete chat" })).matches.length === 1);
  await call("click", { role: "button", name: "New chat", exact: true });
  await click("+ New group");
  await call("type", { role: "textbox", name: "Group name", text: "Colours" });
  await call("key", { role: "textbox", name: "Group name", key: "Enter" });
  await call("type", { role: "combobox", name: "Group of chats-red", text: "Colours", force: true });
  const pressed = async (n) => (await call("find", button(`Colour ${n}`))).matches[0]?.flags.includes("pressed");
  await click("Colour of Colours");
  await click("Colour 5");
  await click("Colour of Colours");
  check("a group takes the colour that is picked", await pressed(5));
  await click("Colour of Colours");
  await tick("All of Colours");
  check("a group picks its projects with one click", (await ticked("chats-red")) && !(await ticked("chats-blue")));
  await call("type", { role: "textbox", name: "Search projects", text: "blu" });
  await call("key", { role: "textbox", name: "Search projects", key: "Enter" });
  check("the search and Enter pick one", (await ticked("chats-blue")) && (await ticked("chats-red")));
  await tick("chats-blue");
  console.log(`      ${screenshot("chats-pick")}`);
  await click("Start with 1");
  let t = await front("chats-red");
  check("the chat starts with what was picked, the same project that was open", t.id === tab(before, "chats-red").id && (await mine()) === "chats-red", await mine());
  let s = await call("state");
  check("the others stay open, with their agent at work", tab(s, "chats-blue").agent.busy, s.tabs.map((x) => x.name));
  check("and the list says so", await there({ role: "button", name: "working in other chats" }));
  await chats();
  check("the list of chats says which has an agent at work", await there({ text: "1 working" }));
  console.log(`      ${screenshot("chats-list")}`);
  await call("click", { role: "button", name: "Close the list of chats" });
  await ask("the second chat");
  check("the orchestrator knows only this chat's projects", sent().includes("chats-red") && !sent().includes("chats-blue"), sent().slice(-600));

  await menu("chats-red", "Take out of this chat");
  check("with none left, the window offers them", await there({ text: "This chat has no projects" }));
  s = await call("state");
  check("taken out of this chat, it stays open for the other", tab(s, "chats-red") && (await mine()) === "", s.tabs.map((x) => x.name));

  await open("the first chat");
  await front("chats-blue");
  check("back in a chat, its projects are there and the one it was left on", (await mine()) === "chats-red,chats-blue", await mine());
  await until("the agent to end", (x) => !tab(x, "chats-blue").agent.busy);
  check("and the turn that ended meanwhile", await appears("stub: long [wait 9000]"));

  // On its own, and what ends while another chat is open.
  await call("click", { role: "button", name: "Confirm: every action" });
  await call("click", { role: "button", name: "Live watch off" });
  let n = seen().length;
  await send("go [task chats-red 3000]");
  await until("the task to start", (x) => tab(x, "chats-red").agent.busy);
  await open("the second chat");
  await until("the task to end", (x) => !tab(x, "chats-red").agent.busy);
  await sleep(1500);
  check("a task that ends is not told to another chat", seen().length === n + 1 && !(await there({ text: "live watch" })), seen().length - n);
  await open("the first chat");
  await asks(n + 2);
  await sleep(2500);
  check("its own chat goes on with it, once", seen().length === n + 2 && sent().includes("(live watch)"), seen().length - n);

  n = seen().length;
  await send("later [wait 2000] [task chats-red 500]");
  await open("the second chat");
  await sleep(4000);
  const blocks = async () => tab(await call("state", { blocks: 50 }), "chats-red").blockCount;
  const had = await blocks();
  await open("the first chat");
  await until("the task", (x) => tab(x, "chats-red").blockCount > had);
  await asks(n + 2);
  await sleep(1500);
  const has = await blocks();
  await open("the second chat");
  await open("the first chat");
  await sleep(1500);
  check("a task from an answer that came meanwhile starts when its chat opens, once", (await blocks()) === has, [had, has, await blocks()]);

  // /clear, an empty chat in use, and a restart.
  await send("/clear");
  await sleep(500);
  check("/clear keeps the projects", (await mine()) === "chats-red,chats-blue", await mine());
  await menu("chats-red", "Take out of this chat");
  await sleep(1500);
  await quit();
  await launch({ fresh: false });
  await front("chats-blue");
  check("after a restart the chat has the same projects, written in or not", (await mine()) === "chats-blue", await mine());
  await open("the first chat");
  await sleep(300);
  check("and so do the others", (await mine()) === "chats-red,chats-blue", await mine());
  await menu("chats-blue", "Close in every chat");
  await until("it to close", (x) => !tab(x, "chats-blue"));
  await call("click", { role: "button", name: "Closed (1)" });
  await click("Open chats-blue again");
  await front("chats-blue");
  check("closed everywhere, it is back with its history when opened again", await appears("stub: long [wait 9000]"));

  // Changing the projects of a chat, and closed ones.
  await call("open_tab", { cwd: sandbox("chats-green") });
  await call("click", { role: "button", name: "New project" });
  check("the window shows what the chat has", (await ticked("chats-green")) && (await ticked("chats-red")));
  await tick("chats-green");
  await click("Save");
  await until("it to close", (x) => !tab(x, "chats-green"));
  check("one that no chat has any more closes", (await mine()) === "chats-red,chats-blue", await mine());
  await call("click", { text: "Colours", exact: true, button: "right" });
  await click("#4ade80");
  await click("New project");
  await click("Colour of Colours");
  check("a right-click on the group in the list changes it too", await pressed(3));
  await click("Cancel");

  // The search is of this chat first, then of the rest.
  const find = (text) => call("type", { role: "textbox", name: "Find a project", text });
  // The orchestrator's own list, on the right, has the names too.
  const named = async (text) => (await call("find", { text, exact: true })).matches.length;
  const was = [await named("chats-red"), await named("chats-blue")];
  await find("blu");
  const now = [await named("chats-red"), await named("chats-blue")];
  check("the search leaves what matches", now[0] === was[0] - 1 && now[1] === was[1], { was, now });
  await find("green");
  check("and finds what this chat does not have", await there(button("Open chats-green here")) && await there({ text: "closed", exact: true }));
  console.log(`      ${screenshot("chats-search")}`);
  await find("nothing like it");
  check("or says there is none", await there({ text: "No project matches." }));
  await call("key", { key: "Escape" });
  check("Escape brings the list back", (await mine()) === "chats-red,chats-blue", await mine());
  await newChat();
  await tick("chats-green");
  await click("Start with 1");
  await front("chats-green");
  await call("click", { role: "button", name: "Shell", exact: true });
  await call("type", { text: "echo here", submit: true });
  await until("its terminal", (x) => active(x).blocks.some((b) => b.command === "echo here" && b.status === "success"));
  check("a closed project opens when it is picked, terminal and all", (await mine()) === "chats-green", await mine());

  // A folder that is new here, and one that is not.
  const rows = async (name) => (await call("find", { role: "checkbox", name, exact: true })).matches.length;
  const add = async (cwd) => {
    await call("next_folder", { cwd });
    await call("click", { role: "button", name: "New project" });
    await call("click", { role: "button", name: "Add a project that is not in OctoShell yet" });
    await sleep(400);
  };
  const grey = sandbox("chats-grey");
  await add(grey);
  await click("Cancel");
  check("a new folder is nothing until it is saved", !tab(await call("state"), "chats-grey"));
  await add(grey);
  check("a new folder is ticked, next to what the chat has", (await ticked("chats-grey")) && (await ticked("chats-green")));
  await click("Save");
  await front("chats-grey");
  check("saved, it is open and in front", await there({ text: "chats-green", exact: true }));
  await add(grey);
  check("the same folder again is not added twice", (await rows("chats-grey")) === 1 && (await ticked("chats-grey")));
}, () => {
  removeStub();
  fs.rmSync(ASKED, { recursive: true, force: true });
});
