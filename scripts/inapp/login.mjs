// Signing in: /login runs in the tab's terminal, for the agent's own account and
// not the one the terminal has, and takes a bare Enter. The agent is a stub, so
// nothing is signed in anywhere. Needs `npm run test:build`.
import path from "node:path";
import { call, installStub, launch, quit, removeStub, sandbox, screenshot, until } from "../test-bridge/client.mjs";
import { appears, check, scenario, stubInTerminal } from "./lib.mjs";

const active = (s) => s.tabs.find((t) => t.active);
const last = (t) => t.blocks.at(-1);
const mode = (name) => call("click", { role: "button", name, exact: true });
/** Send /login, answer it with an empty Enter, and return its finished block. */
async function login() {
  await call("type", { text: "/login", submit: true });
  await until("the login to start", (s) => active(s).busy && active(s).mode === "shell");
  check("the input says it takes an answer", (await call("find", { role: "textbox", name: "Answer the running command" })).matches.length === 1);
  await new Promise((r) => setTimeout(r, 2500)); // its prompt is drawn on a canvas, which `find` can't read
  if (last(active(await call("state"))).status !== "running") throw new Error("the login did not wait for an answer");
  await call("key", { key: "Enter" });
  return last(await until("the login to end", (s) => !active(s).busy && last(active(s)).status !== "running" && active(s)));
}

await scenario(async () => {
  installStub();
  const other = path.join(sandbox("login-account"), "my account");
  await launch();
  await call("storage_set", { key: "octoshell.ai.profiles", value: [{ id: "p1", name: "other", configDir: other }] });
  await quit();
  await launch({ fresh: false });
  await call("open_tab", { cwd: sandbox("login") });
  await stubInTerminal("terminal-account");

  await mode("Agent");
  await call("type", { text: "hello [signed out]", submit: true });
  let tab = await until("the failure", (s) => !active(s).agent.busy && active(s));
  check("an expired login points to /login", tab.blocks.some((b) => b.text?.includes("Send `/login` here")), tab.blocks);

  let done = await login();
  if (!done.output?.includes("stub: login")) throw new Error(`this is not the stub: ${JSON.stringify(done)}`);
  check("a bare Enter answers it, and Default means the home account", done.status === "success" && done.output.includes("login for []"), done);
  check("the input is back on the agent", (await call("state")).tabs.find((t) => t.active).mode === "agent");
  console.log(`      ${screenshot("login")}`);

  await call("click", { role: "button", name: "Agent and account" });
  await call("click", { role: "button", name: other });
  done = await login();
  check("another profile signs in to its own account", done.output.replace(/\n/g, "").includes(`login for [${other}]`), done);

  const see = async (text) => (await call("find", { text })).matches.length > 0;
  await call("type", { text: "hello", submit: true });
  tab = await until("a turn", (s) => !active(s).agent.busy && last(active(s)).text === "stub: hello" && active(s));
  check("a claude.ai connector nobody signed in to is no fault", tab.agent.mcp.length === 1 && !(await call("find", { role: "button", name: "MCP servers" })).matches.length, tab.agent.mcp);
  await call("type", { text: "hello [mcp]", submit: true });
  await until("the next turn", (s) => !active(s).agent.busy && last(active(s)).text === "stub: hello [mcp]");
  check("servers that are down or signed out show above the input", await see("MCP 1 failed, 2 signed out"));
  await call("click", { role: "button", name: "MCP servers" });
  console.log(`      ${screenshot("mcp")}`);
  const signIns = (await call("find", { role: "button", name: "Sign in to" })).matches.map((m) => m.name);
  check("each can be signed in to, except one whose name is not safe to type", signIns.join() === "Sign in to my docs,Sign in to claude.ai Gmail", signIns);
  await call("click", { role: "button", name: "Sign in to my docs" });
  await until("the sign-in to start", (s) => active(s).busy && active(s).mode === "shell");
  await new Promise((r) => setTimeout(r, 2500));
  await call("key", { key: "Enter" });
  tab = await until("the sign-in to end", (s) => !active(s).busy && last(active(s)).status !== "running" && active(s));
  check("it signs in for the agent's account", last(tab).output.replace(/\n/g, "").includes(`stub: my docs for [${other}]`), last(tab));
  check("the server leaves the list, and the input is back on the agent", tab.mode === "agent" && (await see("MCP 1 failed, 1 signed out")), tab.agent.mcp);

  await call("click", { role: "button", name: "MCP servers" });
  await call("click", { role: "button", name: "Turn off broken in this project" });
  check("a server can be turned off from there", (await appears("MCP 1 signed out")) && !(await see("broken")));
  await call("key", { key: "Escape" });
  await call("type", { text: "again [mcp]", submit: true });
  tab = await until("the turn without it", (s) => !active(s).agent.busy && last(active(s)).text === "stub: again [mcp]" && active(s));
  const down = tab.agent.mcp.map((m) => m.name);
  check("the agent is started without it", down.join() === "my docs,a&calc,claude.ai Gmail", down);
  await call("click", { text: "login", exact: true, button: "right" });
  await call("click", { role: "button", text: "Project scripts" });
  await appears("MCP servers for Claude agents");
  const box = async (name) => (await call("find", { role: "checkbox", name: `${name} in login`, exact: true })).matches[0]?.flags;
  check("Settings shows it unticked, among all the others", !(await box("broken"))?.includes("checked") && (await box("github"))?.includes("checked") && (await box("claude.ai Gmail"))?.includes("checked"), [await box("broken"), await box("github")]);
  console.log(`      ${screenshot("project-mcp")}`);
  await call("click", { role: "checkbox", name: "broken in login", exact: true });
  await call("click", { role: "button", text: "Close" });
  await call("type", { text: "third [mcp]", submit: true });
  tab = await until("the turn with it", (s) => !active(s).agent.busy && last(active(s)).text === "stub: third [mcp]" && active(s));
  check("ticked again, it comes back", tab.agent.mcp.some((m) => m.name === "broken"), tab.agent.mcp);

  await mode("Shell");
  const show = process.platform === "win32" ? "echo $env:CLAUDE_CONFIG_DIR" : "echo $CLAUDE_CONFIG_DIR";
  await call("type", { text: show, submit: true });
  tab = await until("the echo", (s) => last(active(s)).command === show && last(active(s)).status === "success" && active(s));
  check("the terminal keeps the account it had", last(tab).output.includes("terminal-account"), last(tab));

  const { entries } = await call("logs");
  const uncaught = entries.filter((l) => l.level.startsWith("un"));
  check("nothing threw", uncaught.length === 0, uncaught);
  await quit();
}, removeStub);
