// How a reply is drawn: tables, lists, links and code. The agent is a stub, so no
// account is used, and no link or page is opened in a browser. Needs `npm run test:build`.
import http from "node:http";
import { call, installStub, launch, quit, removeStub, sandbox, screenshot, until } from "../test-bridge/client.mjs";
import { appears, check, scenario } from "./lib.mjs";

const active = (s) => s.tabs.find((t) => t.active);
const matches = async (query) => (await call("find", query)).matches;
const see = async (text, exact = true) => (await matches({ text, exact })).length > 0;

await scenario(async () => {
  installStub();
  await launch();
  await call("open_tab", { cwd: sandbox("markdown") });
  await call("click", { role: "button", name: "Agent", exact: true });
  await call("type", { text: "[markdown]", submit: true });
  const tab = await until("the reply", (s) => !active(s).agent.busy && active(s));
  if (!tab.blocks.at(-1).text.startsWith("## What changed")) throw new Error("this is not the stub");
  check("the end of a streamed reply is drawn", await appears("The end."));
  console.log(`      ${screenshot("markdown")}`);

  check("no raw signs are left", !(await see("**", false)) && !(await see("|---", false)) && !(await see("## What", false)));
  check("a table has cells", (await see("Lines")) && (await see("120")) && (await see("a | b")));
  check("code inside bold is code", await see("slash"));
  const links = (await matches({ role: "link" })).map((m) => m.name);
  check("web links are links, a file and a picture's text", links.some((n) => n.includes("the docs") || n.includes("a=1&b=2")) && !links.some((n) => n.includes("the code")), links);
  check("a Windows path is whole", await see("C:\\.claude\\_x", false));
  check("so is a network one in a quote, next to a real escape", await see("\\\\srv\\.share\\(x) *here*", false));
  check("HTML is shown as text", (await see("<b>raw</b>", false)) && (await see("<div>", false)));
  const boxes = (await matches({ role: "checkbox" })).filter((m) => m.flags?.includes("disabled"));
  check("a checklist has its boxes", boxes.length === 2 && boxes.filter((m) => m.flags.includes("checked")).length === 1, boxes);
  await call("click", { role: "button", name: "Copy code", force: true });
  check("code can be copied", await appears("Copied"));

  // The page asks this server for something in every way a page can.
  const asked = [];
  const server = http.createServer((q, a) => (asked.push(q.url), a.end())).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const { port } = server.address();
  await fetch(`http://127.0.0.1:${port}/counted`);
  await call("type", { text: `[page ${port}]`, submit: true });
  await until("the page's code", (s) => !active(s).agent.busy);
  check("an HTML block is code at first", (await appears("Show the page")) && !(await see("Show the code")));
  await call("click", { role: "button", name: "Show the page", exact: true });
  check("and a page when asked", await appears("Show the code"));
  await new Promise((r) => setTimeout(r, 4000));
  console.log(`      ${screenshot("html-page")}`);
  check("which reaches nothing, by picture, style, script, frame or refresh", asked.join() === "/counted", asked);
  await call("click", { role: "button", name: "Show the code", exact: true });
  check("and code again", await appears("Show the page"));
  server.close();

  const { entries } = await call("logs");
  const uncaught = entries.filter((l) => l.level.startsWith("un"));
  check("nothing threw", uncaught.length === 0, uncaught);
  await quit();
}, removeStub);
