// The workspace assistant goes on with its conversation: each message carries only what
// is new, and it starts over when it has to. The CLI is a stub that keeps what it was
// sent, so no account is used. Needs `npm run test:build`.
import fs from "node:fs";
import path from "node:path";
import { STUB_DIR, call, installStub, launch, removeStub, sandbox, screenshot, until } from "../test-bridge/client.mjs";
import { appears, check, scenario } from "./lib.mjs";

const ASKED = path.join(STUB_DIR, "asked");
const seen = () => (fs.existsSync(ASKED) ? fs.readdirSync(ASKED).filter((f) => f.endsWith(".txt")).sort() : []);
const box = { role: "textbox", name: "Ask about the projects of this chat…" };
const active = (s) => s.tabs.find((t) => t.active);

/** Ask the assistant, and answer how it was sent, to which conversation, and what. */
async function ask(text) {
  const n = seen().length;
  await call("type", { ...box, text, submit: true });
  for (const end = Date.now() + 20_000; seen().length === n; await new Promise((r) => setTimeout(r, 100)))
    if (Date.now() > end) throw new Error(`"${text}" was not sent`);
  const file = seen().at(-1);
  const card = text === "/context" ? "62k of 400k tokens, 15%" : text === "/compact" ? "was compacted" : null;
  if (!(await appears(card ?? (text.includes("[fail]") ? "told to fail" : `stub: ${n}`)))) throw new Error(`no reply to "${text}"`);
  await new Promise((r) => setTimeout(r, 300));
  const [, how, id] = file.split(".");
  return { how, id, sent: fs.readFileSync(path.join(ASKED, file), "utf8") };
}
const work = async (text) => {
  await call("type", { text, submit: true });
  await until(`"${text}" to end`, (s) => !active(s).agent.busy && active(s).blocks.at(-1)?.text?.startsWith("stub: "));
};

await scenario(async () => {
  installStub();
  fs.rmSync(ASKED, { recursive: true, force: true });
  await launch();
  for (const name of ["red", "blue"]) {
    await call("open_tab", { cwd: sandbox(`assistant-${name}`) });
    await call("click", { role: "button", name: "Agent", exact: true });
    await work(`paint it ${name}`);
  }

  const first = await ask("first question");
  check("the first message carries the instructions and every project", first.how === "new" && ["# Orchestration", "paint it red", "paint it blue", "first question"].every((t) => first.sent.includes(t)), first);

  let next = await ask("second question");
  check("the next goes on with the same conversation", next.how === "on" && next.id === first.id, [next.how, next.id]);
  check("with nothing it was already told", next.sent.includes("No project has changed.") && next.sent.trim().endsWith("User: second question") && !["# Orchestration", "paint it", "first question"].some((t) => next.sent.includes(t)), next.sent);

  await work(`paint it green ${"x".repeat(5000)} THE-END`);
  next = await ask("third question");
  check("an agent's report arrives whole", next.sent.includes("x THE-END") && next.sent.split("x".repeat(5000)).length === 2);
  check("a project that changed is told again, the other is not", next.how === "on" && next.sent.includes("paint it green") && !next.sent.includes("paint it red"), next.sent);

  await call("settings_set", { section: "globalRules", value: "Answer in Greek." });
  next = await ask("fourth question");
  check("new rules start over, with the chat so far", next.how === "new" && ["Answer in Greek.", "paint it red", "first question", "third question"].every((t) => next.sent.includes(t)), next.sent.slice(-900));

  const fifth = await ask("fifth question");
  fs.writeFileSync(path.join(ASKED, "lost"), "");
  const sixth = await ask("sixth question");
  fs.rmSync(path.join(ASKED, "lost"));
  check("a conversation the CLI no longer has starts over, unnoticed", fifth.how === "on" && sixth.how === "new" && sixth.sent.includes("fifth question") && !(await call("find", { text: "No conversation found" })).matches.length, [fifth.how, sixth.how]);

  await ask("seventh [fail]");
  next = await ask("eighth question");
  check("after a turn that failed it starts over", next.how === "new" && next.sent.includes("sixth question"), next.how);

  await call("click", { role: "button", name: "Chats — new chat + switch/search existing" });
  await call("click", { role: "button", text: "New chat" });
  await call("click", { role: "button", name: "Same as this chat" });
  await call("click", { role: "button", name: "Start with 2" });
  const other = await ask("another subject");
  check("a new chat has a conversation of its own", other.how === "new" && !other.sent.includes("first question"), other.sent.slice(-300));
  await call("click", { role: "button", name: "Chats — new chat + switch/search existing" });
  await call("click", { role: "button", text: "first question" });
  const back = await ask("ninth question");
  check("and going back to the first goes on with its own", back.how === "on" && back.id === next.id && !back.sent.includes("another subject"), [back.how, back.id, next.id]);

  // Moving to another chat while the answer is on its way.
  const open = async (text) => {
    await call("click", { role: "button", name: "Chats — new chat + switch/search existing" });
    await call("click", { role: "button", text });
  };
  const slow = seen().length;
  await call("type", { ...box, text: "slow question [wait 3000]", submit: true });
  await open("another subject");
  await new Promise((r) => setTimeout(r, 5000));
  const shown = async (text) => (await call("find", { text })).matches.length > 0;
  check("an answer that comes while another chat is open leaves that one alone", (await shown("another subject")) && !(await shown("slow question")), seen().length - slow);
  await open("first question");
  check("and is in the chat that asked", (await shown("slow question")) && (await shown(`stub: ${slow}`)) && (await shown("ninth question")));

  // Slash commands.
  const options = async () => (await call("find", { role: "option" })).matches.map((m) => m.name.split(" ")[0]);
  await call("type", { ...box, text: "/" });
  let list = await options();
  check("/ lists the commands, the CLI's own too, without those of its screen", list.includes("/context") && list.includes("/team:docs") && !list.includes("/color"), list);
  console.log(`      ${screenshot("assistant-commands")}`);
  await call("type", { ...box, text: "/co" });
  await call("key", { ...box, key: "ArrowDown" });
  await call("key", { ...box, key: "Enter" });
  const count = seen().length;
  const value = (await call("type", { ...box, text: "", replace: false })).value;
  check("Enter writes the picked one without sending it", value === "/compact" && seen().length === count, value);
  await call("type", { ...box, text: "/" });
  await call("key", { ...box, key: "Escape" });
  check("Escape closes the list", !(await options()).length);

  const report = await ask("/context");
  check("/context goes out as typed, to this conversation, and shows a card", report.sent === "/context" && report.how === "on" && report.id === back.id, report);
  console.log(`      ${screenshot("assistant-context")}`);
  next = await ask("tenth question");
  check("and stays out of the chat", next.how === "on" && next.id === back.id && !next.sent.includes("/context") && !next.sent.includes("# Orchestration"), next.sent);

  const own = await ask("/team:docs please");
  next = await ask("eleventh question");
  check("a command of your own is part of the conversation", own.sent === "/team:docs please" && own.how === "on" && next.how === "on" && next.sent.trim().endsWith("User: eleventh question") && !next.sent.includes("/team:docs"), next.sent);

  // The row under the input.
  const see = async (text) => (await call("find", { text })).matches.length > 0;
  const row = (name) => call("click", { role: "button", name, exact: true });
  await ask("how full [context 44000] [limits 40 62]");
  check("the row shows how full the chat is and what is left of the plan", (await see("44k/200k")) && (await see("week 38% left")));
  const top = async (role, name) => (await call("find", { role, name, exact: true })).matches[0].box.y;
  check("it sits above the input, as an agent's does", (await top("button", "Orchestrator model")) < (await top("textbox", box.name)));
  await row("Context window");
  console.log(`      ${screenshot("assistant-row")}`);
  check("its reading opens, with a way to compact", await see("44,000 of 200,000 tokens"));
  const compacting = seen().length;
  await call("click", { role: "button", text: "Compact now" });
  await until("the compaction", async () => seen().length > compacting && (await see("was compacted")));
  check("Compact now compacts, and the old reading goes", fs.readFileSync(path.join(ASKED, seen().at(-1)), "utf8") === "/compact" && !(await see("44k/200k")));
  next = await ask("twelfth question");
  check("after /compact it goes on, told the rules and projects again but not the chat", next.how === "on" && next.sent.includes("# Orchestration") && next.sent.includes("paint it red") && !next.sent.includes("eleventh question"), next.sent.slice(-600));

  const model = async () => (await call("settings_get", { path: "orchestrator.model" })).value;
  const sentBefore = seen().length;
  await call("type", { ...box, text: "/model haiku", submit: true });
  check("/model sets the orchestrator's model", (await appears("Model set to Haiku")) && (await model())?.includes("haiku"), await model());
  await row("Orchestrator model");
  await call("click", { role: "button", name: "Sonnet", exact: true });
  check("so does the row, whose menu then closes", (await model())?.includes("sonnet") && !(await see("Opus")), await model());
  await row("Orchestrator account");
  console.log(`      ${screenshot("assistant-account")}`);
  await call("key", { ...box, key: "Escape" });
  check("Escape closes the account's menu", !(await see("Default (home)")));
  await call("type", { ...box, text: "/compact", submit: true });
  check("/compact says so when there is nothing to go on with", await appears("There is nothing to compact"));
  await call("type", { ...box, text: "eighteenth [signed out]", submit: true });
  check("without an account it says how to sign in", await appears("to sign in to the account the orchestrator uses"));
  console.log(`      ${screenshot("assistant-signed-out")}`);
  fs.rmSync(path.join(ASKED, seen().at(-1)));
  await call("type", { ...box, text: "/clear", submit: true });
  check("/clear opens a new chat, and none of the three asked the CLI", (await appears("Ask me about the projects of this chat")) && seen().length === sentBefore, seen().length - sentBefore);
}, removeStub);
