// npm run test:tokens: what the workspace assistant sends for one message, and how
// that grows as the chat does. The agents and the assistant are a stub, so nothing
// reaches an account. Sizes are characters, and tokens are those divided by four:
// good for comparing two versions of the app, not for reading a bill. The cost counts
// what is sent twice and what the conversation already holds a tenth, as the service
// does while its cache lasts an hour. The CLI's own instructions are left out.
//
//   node scripts/perf/orchestrator.mjs [--projects 5] [--messages 20] [--out file.json]
//
// Needs `npm run test:build`.
import fs from "node:fs";
import path from "node:path";
import { STUB_DIR, call, installStub, kill, launch, quit, removeStub, sandbox, until } from "../test-bridge/client.mjs";

const o = { projects: 5, messages: 20, out: "" };
for (let i = 2; i < process.argv.length; i += 2) {
  const k = process.argv[i].replace(/^--/, "");
  if (!(k in o) || process.argv[i + 1] === undefined) throw new Error(`unknown or incomplete option ${process.argv[i]}`);
  o[k] = typeof o[k] === "number" ? Number(process.argv[i + 1]) : process.argv[i + 1];
}

/** What a person types, an agent's report and an assistant's reply come to, in characters. */
const ASK = 200;
const REPORT = 1200;
const REPLY = 1200;
const words = (n) => "Changed the settings page and ran the tests. ".repeat(Math.ceil(n / 45)).slice(0, n);
const ASKED = path.join(STUB_DIR, "asked");
const seen = () => (fs.existsSync(ASKED) ? fs.readdirSync(ASKED).sort() : []);
const active = (s) => s.tabs.find((t) => t.active);

/** Split one prompt into the parts it is made of. */
function parts(prompt) {
  const end = prompt.indexOf("<</WORKSPACE CONTEXT>>");
  const projects = Math.max(prompt.indexOf("\n# Open projects\n"), prompt.indexOf("\n# Projects that changed\n"));
  if (end < 0) throw new Error("this is not the assistant's prompt");
  const rules = projects < 0 ? end : projects;
  return { rules, projects: end - rules, chat: prompt.length - end, all: prompt.length };
}

try {
  installStub();
  fs.rmSync(ASKED, { recursive: true, force: true });
  await launch();
  for (let i = 0; i < o.projects; i++) {
    await call("open_tab", { cwd: sandbox(`tokens-${i}`) });
    await call("click", { role: "button", name: "Agent", exact: true });
    for (let turn = 0; turn < 4; turn++) {
      await call("type", { text: `${words(REPORT)} ${turn} [tool]`, submit: true });
      const tab = await until("an agent's turn", (s) => !active(s).agent.busy && active(s).blocks.filter((b) => b.role === "assistant").length > turn && active(s));
      if (!tab.blocks.at(-1).text?.startsWith("stub: ")) throw new Error(`this is not the stub: ${JSON.stringify(tab.blocks.at(-1))}`);
    }
  }
  const rows = [];
  let held = 0;
  for (let i = 0; i < o.messages; i++) {
    // One agent has worked since the last message, as when you follow a plan.
    await call("type", { text: `Step ${i}. ${words(REPORT)}`, submit: true });
    await until("the agent's turn", (s) => !active(s).agent.busy && active(s).blocks.at(-1)?.text?.startsWith(`stub: Step ${i}.`) && active(s).blocks.at(-1).role === "assistant");
    await call("type", { role: "textbox", name: "Ask about the projects of this chat…", text: `${words(ASK)} ${i} [reply ${REPLY}]`, submit: true });
    for (const end = Date.now() + 20_000; seen().length <= i; await new Promise((r) => setTimeout(r, 100)))
      if (Date.now() > end) throw new Error("the assistant did not ask the stub");
    await new Promise((r) => setTimeout(r, 400)); // its reply lands
    const file = seen()[i];
    const sent = parts(fs.readFileSync(path.join(ASKED, file), "utf8"));
    if (!file.includes(".on.")) held = 0;
    rows.push({ message: i + 1, ...sent, held, cost: sent.all * 2 + held / 10 });
    held += sent.all + REPLY;
  }
  const k = (n) => String(Math.round(n / 4)).padStart(8);
  console.log(`${o.projects} projects, tokens (about, characters / 4)\n message   rules projects    chat     all    held    cost`);
  for (const r of rows) if (r.message === 1 || r.message % 5 === 0) console.log(`${String(r.message).padStart(8)}${k(r.rules)}${k(r.projects)}${k(r.chat)}${k(r.all)}${k(r.held)}${k(r.cost)}`);
  const sum = (f) => rows.reduce((n, r) => n + r[f], 0);
  console.log(`     sum${k(sum("rules"))}${k(sum("projects"))}${k(sum("chat"))}${k(sum("all"))}${k(sum("held"))}${k(sum("cost"))}`);
  if (o.out) fs.writeFileSync(o.out, JSON.stringify({ projects: o.projects, rows }, null, 1));
  await quit();
} finally {
  kill();
  removeStub();
}
