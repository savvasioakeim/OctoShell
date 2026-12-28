// The Hooks page in Settings, on a throwaway account's own settings file. The CLI
// is a stub, and no hook runs. Needs `npm run test:build`.
import fs from "node:fs";
import path from "node:path";
import { call, installStub, launch, quit, removeStub, sandbox, screenshot } from "../test-bridge/client.mjs";
import { appears, check, scenario, settingsTab } from "./lib.mjs";

const account = path.join(sandbox("hooks-account"), "my account");
const main = path.join(account, "settings.json");
const read = (name = "settings.json") => JSON.parse(fs.readFileSync(path.join(account, name), "utf8"));
const command = (c) => ({ type: "command", command: c });
const button = (name) => call("click", { role: "button", name, exact: true });
const box = (name) => ({ role: "checkbox", name, exact: true });
const see = async (query) => (await call("find", query)).matches.length > 0;
const commands = (root, event) => (root.hooks?.[event] ?? []).flatMap((g) => g.hooks.map((h) => h.command));

await scenario(async () => {
  installStub();
  fs.mkdirSync(account, { recursive: true });
  const start = { model: "opus", hooks: { PreToolUse: [{ matcher: "Bash", hooks: [command("guard"), command("log it")] }], Stop: [{ hooks: [command("ring")] }] } };
  fs.writeFileSync(main, JSON.stringify(start));
  await launch();
  await call("storage_set", { key: "octoshell.ai.profiles", value: [{ id: "p1", name: "other", configDir: account }] });
  await call("storage_set", { key: "octoshell.defaults.agent", value: { provider: "claude", model: null, profileId: "p1", approval: true } });
  await quit();
  await launch({ fresh: false });
  await call("open_tab", { cwd: sandbox("tabby") });
  await call("click", { text: "tabby", exact: true, button: "right" });
  await call("click", { role: "button", text: "Project scripts" });
  await settingsTab("AI & accounts", "Hooks");
  // Never past here on a real account's file.
  if (!(await appears(main))) throw new Error("the page is not on the throwaway account");

  check("it lists the account's hooks and a plugin's", (await see(box("PreToolUse: guard"))) && (await see(box("Stop: ring"))) && (await appears("play chime")));
  check("the CLI's copy of the account's own is left out", !(await see({ text: "from settings" })));
  console.log(`      ${screenshot("hooks")}`);

  await call("click", box("Stop: ring"));
  check("one that can't block turns off at once", await appears("Turned off."));
  check("it waits in a file of its own", !read().hooks.Stop && commands(read("octoshell-disabled-hooks.json"), "Stop").join() === "ring", read());
  const copies = fs.readdirSync(account).filter((f) => f.endsWith(".bak"));
  check("the file as it was is kept", copies.length === 1 && fs.readFileSync(path.join(account, copies[0]), "utf8") === JSON.stringify(start), copies);
  await call("click", box("Stop: ring"));
  check("it comes back", (await appears("Turned on.")) && commands(read(), "Stop").join() === "ring" && !read("octoshell-disabled-hooks.json").hooks);

  await call("click", box("PreToolUse: guard"));
  check("one that can block asks first", (await appears("can block what an agent does")) && commands(read(), "PreToolUse").length === 2);
  await call("key", { key: "Escape", role: "button", name: "Cancel" });
  check("Escape takes the question back, not the page", !(await see({ text: "can block what an agent does" })) && (await see(box("PreToolUse: guard"))));
  await call("click", box("PreToolUse: guard"));
  await button("Turn it off");
  check("then it turns off", (await appears("Turned off.")) && commands(read(), "PreToolUse").join() === "log it", read());

  await button("Add a hook");
  check("an event says what it is", await appears("Before tool execution"));
  await call("type", { name: "For which tools", text: "Edit|Write" });
  await call("type", { name: "Command", exact: true, text: "check it" });
  await call("type", { name: "Stop it after (seconds)", text: "soon" });
  check("a time that is no number is refused", await appears("above 0"));
  await call("type", { name: "Stop it after (seconds)", text: "7" });
  console.log(`      ${screenshot("hooks-form")}`);
  await button("Save hook");
  await appears("Added.");
  check("a new one is written", JSON.stringify(read().hooks.PreToolUse.at(-1)) === JSON.stringify({ matcher: "Edit|Write", hooks: [{ ...command("check it"), timeout: 7 }] }), read());
  await button("Edit log it");
  await call("type", { name: "Command", exact: true, text: "log more" });
  await button("Save hook");
  await appears("Changed.");
  check("an edit stays in its place", commands(read(), "PreToolUse").join() === "log more,check it", read());
  await button("Remove log more");
  await button("Remove it");
  await appears("Removed.");
  check("a removed one is gone, and the rest of the file is not", commands(read(), "PreToolUse").join() === "check it" && read().model === "opus", read());

  const theirs = JSON.stringify({ ...read(), model: "sonnet" });
  fs.writeFileSync(main, theirs);
  await call("click", box("Stop: ring"));
  check("a file the CLI changed meanwhile is not overwritten", (await appears("changed since this page read it")) && fs.readFileSync(main, "utf8") === theirs);
  check("the hook is still on", commands(read(), "Stop").join() === "ring");

  await call("click", { text: "Edit the whole settings.json" });
  await call("type", { role: "textbox", name: "settings.json", exact: true, text: "{ nope" });
  check("a file that is not JSON can't be saved", await appears("Not valid JSON."));
  await call("type", { role: "textbox", name: "settings.json", exact: true, text: '{ "model": "haiku" }' });
  await button("Save settings.json");
  check("the whole file can be edited", (await appears("Saved.")) && read().model === "haiku" && !read().hooks, read());

  const { entries } = await call("logs");
  const uncaught = entries.filter((l) => l.level.startsWith("un"));
  check("nothing threw", uncaught.length === 0, uncaught);
  await quit();
}, removeStub);
