// Signing in: /login runs in the tab's terminal, for the agent's own account and
// not the one the terminal has, and takes a bare Enter. The agent is a stub, so
// nothing is signed in anywhere. Needs `npm run test:build`.
import path from "node:path";
import { STUB_DIR, call, installStub, launch, quit, removeStub, sandbox, screenshot, until } from "../test-bridge/client.mjs";
import { check, scenario } from "./lib.mjs";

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
  // The terminal loads the user's profile, which can put the real CLI first, and
  // that one would sign in to a real account. So nothing goes on until the stub
  // is what this terminal runs, asked the way /login runs it.
  const win = process.platform === "win32";
  const ask = win ? "cmd /c 'claude --version'" : "env claude --version";
  const set = win
    ? `$env:PATH='${STUB_DIR};'+$env:PATH; $env:CLAUDE_CONFIG_DIR='terminal-account'; ${ask}`
    : `export PATH='${STUB_DIR}':"$PATH" CLAUDE_CONFIG_DIR=terminal-account; ${ask}`;
  await call("type", { text: set, submit: true });
  const which = last(await until("the terminal's CLI", (s) => last(active(s))?.status === "success" && active(s)));
  if (which.output.trim() !== "0.0.0 (stub)") throw new Error(`the terminal runs a real CLI: ${JSON.stringify(which)}`);

  await mode("Agent");
  await call("type", { text: "hello [signed out]", submit: true });
  let tab = await until("the failure", (s) => !active(s).agent.busy && active(s));
  check("an expired login points to /login", tab.blocks.some((b) => b.text?.includes("Send `/login` here")), tab.blocks);

  let done = await login();
  if (!done.output?.includes("stub: login")) throw new Error(`this is not the stub: ${JSON.stringify(done)}`);
  check("a bare Enter answers it, and Default means the home account", done.status === "success" && done.output.includes("login for []"), done);
  check("the input is back on the agent", (await call("state")).tabs.find((t) => t.active).mode === "agent");
  console.log(`      ${screenshot("login")}`);

  await call("click", { role: "button", name: "Profile (account" });
  await call("click", { role: "button", name: other });
  done = await login();
  check("another profile signs in to its own account", done.output.replace(/\n/g, "").includes(`login for [${other}]`), done);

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
