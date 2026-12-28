// A new installation: the check of the tools, then whether an agent is logged in, a
// folder and a first task. The agent is a stub, which is logged in while a file says so.
// Needs `npm run test:build`.
import fs from "node:fs";
import path from "node:path";
import { STUB_DIR, call, installStub, launch, quit, removeStub, sandbox, screenshot, sleep, until } from "../test-bridge/client.mjs";
import { appears, check, scenario, settingsTab } from "./lib.mjs";

const active = (s) => s.tabs.find((t) => t.active);
const button = (name) => ({ role: "button", name, exact: true });
const has = async (what) => (await call("find", what)).matches.length > 0;
const click = (name) => call("click", button(name));
const login = path.join(STUB_DIR, "signed-in");
const providers = async () => [(await call("settings_get", { path: "agent.provider" })).value, (await call("settings_get", { path: "orchestrator.provider" })).value].join();
const showAgain = async () => {
  await call("click", { role: "button", text: "Settings" });
  await settingsTab("System", "Setup");
  await click("Show the first steps");
};

await scenario(async () => {
  installStub();
  fs.rmSync(login, { force: true });

  await launch({ steps: true });
  check("a new installation begins with the agents", (await appears({ text: "Step 1 of 3" })) && (await appears({ text: "Not logged in" })));
  check("and has no button that logs in", !(await has({ role: "button", text: "Sign in" })) && !(await has({ role: "button", text: "Log in" })));
  console.log(`      ${screenshot("first-steps-logged-out")}`);

  await quit();
  await launch({ fresh: false });
  check("steps left open are there after a restart", await appears({ text: "Not logged in" }));

  fs.writeFileSync(login, "");
  await call("come_back", { minutes: 0 });
  // What the card says without Claude's login, with a Codex login on this machine or not.
  const without = async () => (await has({ text: "New projects will use Codex" })) || (await has({ text: "log in from any terminal" }));
  for (let i = 0; i < 100 && (await without()); i++) await sleep(200);
  check("a login made elsewhere shows on coming back", !(await without()) && (await has({ text: "Logged in" })));
  console.log(`      ${screenshot("first-steps-account")}`);
  await click("Continue");
  check("then a folder", await appears({ text: "Step 2 of 3" }));
  await call("next_folder", { cwd: sandbox("first-steps") });
  await click("Choose a folder");
  check("then a first task", await appears({ text: "Step 3 of 3" }));

  await click("Explain this project to me");
  const tab = await until("the text in the input", (s) => active(s).input?.startsWith("Explain what this project does") && active(s));
  check("an example goes in the input and is not sent", tab.mode === "agent" && !tab.agent.busy && !tab.blocks.some((b) => b.role === "user"), tab);
  await click("Run the tests");
  await until("the other text", (s) => active(s).input?.startsWith("Find out how the tests"));
  await call("key", { key: "Enter" });
  await until("the turn", (s) => !active(s).agent.busy && active(s).blocks.some((b) => b.role === "assistant"));
  check("Enter sends it, and the steps are done", !(await has({ text: "Step 3 of 3" })));

  await quit();
  await launch({ fresh: false });
  await until("the project", (s) => s.tabs.some((t) => t.active && t.cwd));
  await sleep(1000);
  check("they do not come back", !(await has(button("Close the first steps"))));

  await showAgain();
  check("Settings shows them again", await appears({ text: "Logged in" }));
  await click("Continue");
  check("with a project open they go straight to the task", (await appears({ text: "Step 3 of 3" })) && !(await has({ text: "is not logged in yet" })) && (await providers()) === "claude,claude");
  await click("Close the first steps");

  fs.rmSync(login);
  await showAgain();
  await appears({ text: "Not logged in" });
  // This machine's own Codex may be logged in or not.
  const codex = await has({ text: "New projects will use Codex" });
  await click("Continue");
  check("the last step says when the project's agent is not logged in", (await appears({ text: "is not logged in yet" })) && (await has(button("Run the tests"))));
  check(codex ? "with Codex alone, new projects and the orchestrator use it" : "with no login the defaults stay", (await providers()) === (codex ? "acp-codex,acp-codex" : "claude,claude"), await providers());
  console.log(`      ${screenshot("first-steps-task")}`);
  await click("Close the first steps");
  check("and close", !(await has({ text: "of 3" })));
}, removeStub);
