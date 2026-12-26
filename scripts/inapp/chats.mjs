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
  for (const n of ["chats-red", "chats-blue"]) if (!(await there(button(`Add ${n} to this chat`))) && (await there({ text: n, exact: true }))) names.push(n);
  return names.join();
};
const chats = () => call("click", { role: "button", name: "Chats — new chat + switch/search existing" });
const open = async (text) => {
  await chats();
  await call("click", { role: "button", text });
};
const newChat = async () => {
  await chats();
  await call("click", { role: "button", name: "✚ New chat" });
};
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
  check("a new chat starts with none", (await appears("Pick the projects of this chat")) && (await mine()) === "");
  let s = await call("state");
  check("the others stay open, with their agent at work", tab(s, "chats-red") && tab(s, "chats-blue").agent.busy, s.tabs.map((t) => t.name));
  console.log(`      ${screenshot("chats-empty")}`);
  await chats();
  check("the list says which chat has an agent at work", await there({ text: "1 working" }));
  console.log(`      ${screenshot("chats-list")}`);
  await call("click", { role: "button", text: "✕", exact: true });

  await click("Add chats-red to this chat");
  let t = await front("chats-red");
  check("and the list stays open to pick more", await there(button("Add chats-blue to this chat")));
  check("a project added is the one that was open", t.id === tab(before, "chats-red").id && (await mine()) === "chats-red", t.id);
  await ask("the second chat");
  check("the orchestrator knows only this chat's projects", sent().includes("chats-red") && !sent().includes("chats-blue"), sent().slice(-600));

  await menu("chats-red", "Take out of this chat");
  s = await call("state");
  check("taken out of this chat, it stays open for the other", tab(s, "chats-red") && (await mine()) === "", s.tabs.map((x) => x.name));

  await open("the first chat");
  t = await front("chats-blue");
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
}, () => {
  removeStub();
  fs.rmSync(ASKED, { recursive: true, force: true });
});
