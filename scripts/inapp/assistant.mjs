// The workspace assistant goes on with its conversation: each message carries only what
// is new, and it starts over when it has to. The CLI is a stub that keeps what it was
// sent, so no account is used. Needs `npm run test:build`.
import fs from "node:fs";
import path from "node:path";
import { STUB_DIR, call, installStub, launch, removeStub, sandbox, until } from "../test-bridge/client.mjs";
import { appears, check, scenario } from "./lib.mjs";

const ASKED = path.join(STUB_DIR, "asked");
const seen = () => (fs.existsSync(ASKED) ? fs.readdirSync(ASKED).filter((f) => f.endsWith(".txt")).sort() : []);
const box = { role: "textbox", name: "Ask about all your projects…" };
const active = (s) => s.tabs.find((t) => t.active);

/** Ask the assistant, and answer how it was sent, to which conversation, and what. */
async function ask(text) {
  const n = seen().length;
  await call("type", { ...box, text, submit: true });
  for (const end = Date.now() + 20_000; seen().length === n; await new Promise((r) => setTimeout(r, 100)))
    if (Date.now() > end) throw new Error(`"${text}" was not sent`);
  const file = seen().at(-1);
  if (!(await appears(text.includes("[fail]") ? "told to fail" : `stub: ${n}`))) throw new Error(`no reply to "${text}"`);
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

  await work("paint it green");
  next = await ask("third question");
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
  const other = await ask("another subject");
  check("a new chat has a conversation of its own", other.how === "new" && !other.sent.includes("first question"), other.sent.slice(-300));
  await call("click", { role: "button", name: "Chats — new chat + switch/search existing" });
  await call("click", { role: "button", text: "first question" });
  const back = await ask("ninth question");
  check("and going back to the first goes on with its own", back.how === "on" && back.id === next.id && !back.sent.includes("another subject"), [back.how, back.id, next.id]);
}, removeStub);
