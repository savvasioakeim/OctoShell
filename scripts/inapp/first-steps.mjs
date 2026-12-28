// A new installation: the check of the tools, then an account, a folder and a first
// task. The agent is a stub, so nothing is signed in anywhere, and no sign-in is
// started before the terminal is seen to run it. Needs `npm run test:build`.
import fs from "node:fs";
import path from "node:path";
import { STUB_DIR, call, installStub, launch, quit, removeStub, sandbox, screenshot, sleep, until } from "../test-bridge/client.mjs";
import { appears, check, scenario, stubInTerminal } from "./lib.mjs";

const active = (s) => s.tabs.find((t) => t.active);
const button = (name) => ({ role: "button", name, exact: true });
const has = async (what) => (await call("find", what)).matches.length > 0;
const gone = async (what) => {
  for (let i = 0; i < 100; i++, await sleep(200)) if (!(await has(what))) return true;
  return false;
};
const click = (name) => call("click", button(name));
const mark = path.join(STUB_DIR, "signed-in");
const signIn = async (shot) => {
  await click("Sign in to Claude Code");
  check("the sign-in runs in the terminal under the card", await appears({ text: "The sign-in runs in the terminal below" }));
  await sleep(2500); // its prompt is drawn on a canvas, which `find` can't read
  if (shot) console.log(`      ${screenshot(shot)}`);
  // More than once: the shell may still be starting, and drops what comes before the prompt.
  for (let i = 0; i < 20 && !fs.existsSync(mark); i++, await sleep(1000)) await call("key", { key: "Enter" });
  if (!fs.existsSync(mark)) throw new Error("the stub was not signed in");
  check("its end is noticed", await gone(button("Sign in to Claude Code")));
};

/** With no project the sign-in has a terminal that can't be typed in, so it can't be
 *  asked which CLI it has. A project's is asked instead, with nothing set for it: every
 *  terminal of this app starts the same way. */
async function withoutProject() {
  await launch();
  const probe = sandbox("first-steps-probe");
  await call("open_tab", { cwd: probe });
  const last = (s) => active(s).blocks.at(-1);
  await call("type", { text: process.platform === "win32" ? "cmd /c 'claude --version'" : "env claude --version", submit: true });
  const which = last(await until("the terminal's CLI", (s) => last(s)?.status === "success" && s));
  if (which.output.trim() !== "0.0.0 (stub)") throw new Error(`terminals here run a real CLI: ${JSON.stringify(which)}`);

  await call("storage_set", { key: "octoshell.projects", value: [] });
  await call("storage_set", { key: "octoshell.firstSteps", value: true });
  await quit();
  await launch({ fresh: false });
  check("steps left open are there after a restart", await appears(button("Sign in to Claude Code")));
  if ((await call("state")).tabs.some((t) => t.cwd === probe)) throw new Error("the probe is still open");
  await signIn("first-steps-signing-in");
}

await scenario(async () => {
  installStub();
  fs.rmSync(mark, { force: true });
  await withoutProject();

  await launch({ steps: true });
  check("a new installation begins with the account", (await appears({ text: "Step 1 of 3" })) && (await appears(button("Continue"))) && !(await has(button("Sign in to Claude Code"))));
  console.log(`      ${screenshot("first-steps-account")}`);
  await click("Continue");
  check("then a folder", await appears({ text: "Step 2 of 3" }));
  console.log(`      ${screenshot("first-steps-project")}`);
  await call("next_folder", { cwd: sandbox("first-steps") });
  await click("Choose a folder");
  check("then a first task", await appears({ text: "Step 3 of 3" }));

  await click("Explain this project to me");
  let tab = await until("the text in the input", (s) => active(s).input?.startsWith("Explain what this project does") && active(s));
  check("an example goes in the input and is not sent", tab.mode === "agent" && !tab.agent.busy && !tab.blocks.some((b) => b.role === "user"), tab);
  await click("Run the tests");
  await until("the other text", (s) => active(s).input?.startsWith("Find out how the tests"));
  console.log(`      ${screenshot("first-steps-task")}`);
  await call("key", { key: "Enter" });
  await until("the turn", (s) => !active(s).agent.busy && active(s).blocks.some((b) => b.role === "assistant"));
  check("Enter sends it, and the steps are done", !(await has({ text: "Step 3 of 3" })));

  await quit();
  await launch({ fresh: false });
  await until("the project", (s) => s.tabs.some((t) => t.active && t.cwd));
  await sleep(1000);
  check("they do not come back", !(await has(button("Close the first steps"))));

  await call("click", { role: "button", name: "Shell", exact: true });
  await stubInTerminal("first-steps-account");
  fs.rmSync(mark, { force: true });
  await call("click", { role: "button", text: "Settings" });
  await click("System & Database");
  await click("Show the first steps");
  check("Settings shows them again", await appears(button("Sign in to Claude Code")));
  await signIn();
  await click("Continue");
  check("with a project open they go straight to the task", await appears({ text: "Step 3 of 3" }));
  await click("Close the first steps");

  fs.rmSync(mark);
  await call("click", { role: "button", text: "Settings" });
  await click("System & Database");
  await click("Show the first steps");
  await appears(button("Sign in to Claude Code"));
  // Continue where Codex has an account on this machine, Skip where it has none.
  await click((await has(button("Continue"))) ? "Continue" : "Skip");
  check("without the project's account the last step says so", (await appears(button("Back to the sign-in"))) && !(await has(button("Run the tests"))));
  console.log(`      ${screenshot("first-steps-no-account")}`);
  await click("Back to the sign-in");
  check("and leads back", await appears({ text: "Step 1 of 3" }));
  console.log(`      ${screenshot("first-steps-back")}`);
  const providers = async () => [(await call("settings_get", { path: "agent.provider" })).value, (await call("settings_get", { path: "orchestrator.provider" })).value].join();
  const codex = await has(button("Continue"));
  check("with Codex alone, new projects and the orchestrator use it", (await providers()) === (codex ? "acp-codex,acp-codex" : "claude,claude"), await providers());
  await signIn();
  await click("Continue");
  check("once Claude has an account both go back to it", (await appears({ text: "Step 3 of 3" })) && (await providers()) === "claude,claude", await providers());
  await click("Close the first steps");
  check("and close", !(await has({ text: "of 3" })));
}, removeStub);
