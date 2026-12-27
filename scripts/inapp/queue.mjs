// Tasks from the orchestrator that can't start yet wait and go by themselves: for an
// agent at work, and for their turn when many are. Needs `npm run test:build`.
import fs from "node:fs";
import path from "node:path";
import { STUB_DIR, call, installStub, launch, removeStub, sandbox, screenshot, sleep, until } from "../test-bridge/client.mjs";
import { appears, check, scenario } from "./lib.mjs";

const tab = (s, name) => s.tabs.find((t) => t.name === name);
const did = (s, name) => tab(s, name).blocks.filter((b) => b.kind === "agentText" && b.role === "assistant").map((b) => b.text);
const has = (s, name, text) => did(s, name).some((t) => t.includes(text));
const send = (text) => call("type", { role: "textbox", name: "Ask about the projects of this chat…", text, submit: true });
const task = async (to, text) => {
  await send(`go [send ${to}: ${text}]`);
  await appears({ role: "button", name: "Confirm", exact: true });
  await call("click", { role: "button", name: "Confirm", exact: true });
};
const starts = (name) => until(`${name} at work`, (s) => tab(s, name).agent.busy);
const ends = (name, text) => until(`"${text}" in ${name}`, (s) => !tab(s, name).agent.busy && has(s, name, text) && s);
const there = async (text) => (await call("find", { text })).matches.length > 0;
const lastAsked = () => { const dir = path.join(STUB_DIR, "asked"); return fs.readFileSync(path.join(dir, fs.readdirSync(dir).filter((f) => f.endsWith(".txt")).sort().at(-1)), "utf8"); };

await scenario(async () => {
  const root = sandbox("queue");
  installStub();
  fs.rmSync(path.join(STUB_DIR, "asked"), { recursive: true, force: true });
  await launch();
  for (const name of ["red", "blue"]) {
    fs.mkdirSync(path.join(root, name));
    await call("open_tab", { cwd: path.join(root, name) });
  }

  await task("red", "one (wait 9000)");
  await starts("red");
  await task("red", "two (wait 300)");
  check("a task for an agent at work waits for it", await appears("It waits for the agent in red to finish."));
  check("and can't be pushed into its turn", !(await there("Send now")));
  await task("red", "three");
  check("a third waits behind the second", await appears("It waits for the task before it."));
  console.log(`      ${screenshot("queue-busy")}`);
  await send("what now");
  await sleep(1200);
  check("the orchestrator is told not to send them again", lastAsked().includes("not to be sent again: red: It waits for the agent in red to finish."), lastAsked().slice(-500));
  let s = await ends("red", "three");
  const order = ["one", "two", "three"].map((t) => did(s, "red").findIndex((x) => x.includes(`stub: ${t}`)));
  check("they go by themselves, in order", order[0] >= 0 && order[0] < order[1] && order[1] < order[2], did(s, "red"));

  await task("red", "long (wait 20000)");
  await starts("red");
  await task("red", "after it");
  await appears("It waits for the agent in red to finish.");
  await call("select_tab", { tab: "red" });
  await call("click", { role: "button", name: "Stop the agent" });
  check("when you stop the work, the next one waits for you", await appears("The work before it was stopped, so it waits for you."));
  await sleep(2500);
  check("and does not go by itself", !has(await call("state"), "red", "after it"));
  await call("click", { role: "button", name: "Send now", exact: true });
  await ends("red", "after it");
  check("Send now sends it", !(await there("Send now")));

  await call("settings_set", { section: "workspace", value: { maxAgents: 1 } });
  await task("red", "busy (wait 9000)");
  await starts("red");
  await task("blue", "its turn");
  check("over the limit a task waits, though its agent is free", await appears("It waits for its turn: 1 of 1 agents are at work."));
  console.log(`      ${screenshot("queue-limit")}`);
  check("one at a time", !tab(await call("state"), "blue").agent.busy);
  s = await ends("blue", "its turn");
  check("it goes when there is room", has(s, "red", "busy"));

  await task("red", "again (wait 9000)");
  await starts("red");
  await task("blue", "pushed");
  await appears("It waits for its turn");
  await call("click", { role: "button", name: "Send now", exact: true });
  s = await ends("blue", "pushed");
  check("Send now does not wait for room", tab(s, "red").agent.busy);
  await call("select_tab", { tab: "blue" });
  await call("click", { role: "button", name: "Agent", exact: true });
  await call("type", { text: "mine", submit: true });
  s = await ends("blue", "mine");
  check("what you send yourself never waits", tab(s, "red").agent.busy);

  await until("red at rest", (x) => !tab(x, "red").agent.busy);

  await task("red", "last (wait 20000)");
  await starts("red");
  await task("blue", "never");
  await appears("It waits for its turn");
  await call("click", { role: "button", name: "Stop everything" });
  check("the orchestrator's Stop holds what waits too", await appears("You stopped the work, so it waits for you."));
  await until("red to stop", (x) => !tab(x, "red").agent.busy);
  await sleep(2500);
  check("though there is room now", !has(await call("state"), "blue", "never"));

  await call("click", { role: "button", name: "Settings" });
  await call("click", { role: "button", name: "Profiles & AI" });
  await call("scroll", { text: "Agents at work at once" });
  console.log(`      ${screenshot("queue-settings")}`);
  check("the limit is in Settings", await there("What you send yourself never waits."));
}, removeStub);
