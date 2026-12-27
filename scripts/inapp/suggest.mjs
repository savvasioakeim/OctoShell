// The shell input suggests the rest of a command, and Tab takes it.
// Needs `npm run test:build`.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { call, launch, sandbox, screenshot, sleep, until } from "../test-bridge/client.mjs";
import { appears, check, scenario } from "./lib.mjs";

const active = (s) => s.tabs.find((t) => t.active);
const input = async () => active(await call("state")).input;
const type = (text) => call("type", { text });
const key = (k) => call("key", { key: k });
const run = async (text) => {
  await call("type", { text, submit: true });
  await until(`"${text}" to end`, (s) => !active(s).busy && active(s).blocks.some((b) => b.kind === "command" && b.command === text && b.exitCode !== null && b.exitCode !== undefined));
};

await scenario(async () => {
  const cwd = sandbox("suggest");
  for (const d of ["octoshell/inside", "octopus", "my dir"]) mkdirSync(path.join(cwd, d), { recursive: true });
  writeFileSync(path.join(cwd, "octave.txt"), "");
  await launch();
  await call("open_tab", { cwd });
  await until("the shell", (s) => active(s).input !== undefined);

  await type("cd octos");
  check("the rest of a folder shows as you type", await appears("hell", 30));
  console.log(`      ${screenshot("suggest")}`);
  await key("Tab");
  check("Tab takes it", (await input()) === "cd octoshell", await input());
  await key("Tab");
  await sleep(700);
  check("Tab again goes into it", /^cd octoshell[\\/]$/.test(await input()), await input());

  await type("cd octo");
  await sleep(700);
  await key("Shift+Tab");
  check("Shift+Tab shows all the choices", await appears("octopus"));
  await key("Escape");

  await type("cd my");
  await sleep(700);
  await key("Tab");
  check("a name with a space can be used as it is", /^cd ('.*my dir'|my\\ dir\/)$/.test(await input()), await input());

  await run("echo first");
  await run("node --version");
  await run("echo second");
  await type("echo f");
  check("an earlier command is suggested", await appears("irst"));
  await key("ArrowRight");
  check("the right arrow takes it", (await input()) === "echo first", await input());

  await type("echo");
  await key("ArrowUp");
  await key("ArrowUp");
  check("Up goes through those that start the same", (await input()) === "echo first", await input());
  await key("ArrowDown");
  await key("ArrowDown");
  check("and Down comes back to what you typed", (await input()) === "echo", await input());
});
