// Opening an agent's conversation in the terminal: it gets the keyboard, and
// messages for the agent wait until it is quit there. The agent is a stub.
// Needs `npm run test:build`.
import { call, installStub, launch, quit, removeStub, sandbox, screenshot, until } from "../test-bridge/client.mjs";
import { appears, check, scenario, stubInTerminal } from "./lib.mjs";

const active = (s) => s.tabs.find((t) => t.active);
const last = (t) => t.blocks.at(-1);
const mode = (name) => call("click", { role: "button", name, exact: true });
const more = () => call("click", { role: "button", name: "More for this agent" });
const button = async () => (await call("find", { role: "button", text: "Open in terminal" })).matches[0];
const said = (text) => until(`"${text}"`, (s) => !active(s).agent.busy && last(active(s)).text === text && active(s));

await scenario(async () => {
  installStub();
  await launch();
  // Typed while the shell still loads, so its first prompt comes after.
  await call("open_tab", { cwd: sandbox("early") });
  await call("type", { text: "sleep 3", submit: true });
  let free = false;
  await until("the early command", (s) => {
    free ||= last(active(s)).status === "running" && !active(s).busy;
    return last(active(s)).status === "success";
  });
  check("a command typed before the first prompt still counts as running", !free);

  await call("open_tab", { cwd: sandbox("terminal") });
  await stubInTerminal("terminal-account");
  await mode("Agent");
  check("with no conversation there is nothing to open", !(await button()) && !(await call("find", { role: "button", name: "More for this agent" })).matches.length);
  await call("type", { text: "hello", submit: true });
  await said("stub: hello");
  await appears("More for this agent");
  await more();

  await call("click", { role: "button", text: "Open in terminal" });
  await until("the terminal to have it", (s) => active(s).busy && active(s).mode === "shell");
  check("the keyboard goes to it", await appears("keys go to app"));
  await new Promise((r) => setTimeout(r, 2500)); // its prompt is drawn on a canvas, which `find` can't read
  console.log(`      ${screenshot("terminal")}`);

  await mode("Agent");
  await call("type", { text: "meanwhile", submit: true });
  let tab = active(await until("the message to wait", (s) => active(s).agent.queue.length === 1 && s));
  check("a message for the agent waits", !tab.agent.busy && tab.busy, tab.agent);
  await call("type", { text: "and this" });
  await call("key", { key: "Ctrl+Enter" });
  tab = active(await until("the second to wait", (s) => active(s).agent.queue.length === 2 && s));
  check("nor does one sent with Ctrl+Enter go ahead of the terminal", !tab.agent.busy, tab.agent);
  check("the queue says what it waits for", await appears("Waiting for you to quit the agent in the terminal (2)"));
  console.log(`      ${screenshot("terminal-waits")}`);

  await mode("Shell");
  await call("key", { key: "Enter" });
  tab = await said("stub: meanwhile");
  const ran = tab.blocks.findLast((b) => b.command?.includes("--resume"));
  check("it opened this conversation, for the agent's account", ran.status === "success" && ran.output.includes("stub: stub for []"), ran);
  check("quitting it gives the agent the input and the message", tab.mode === "agent" && tab.agent.queue.length === 0, tab.agent);
  await more();
  check("it can be opened again", (await button()) && !(await button()).disabled);

  const { entries } = await call("logs");
  const uncaught = entries.filter((l) => l.level.startsWith("un"));
  check("nothing threw", uncaught.length === 0, uncaught);
  await quit();
}, removeStub);
