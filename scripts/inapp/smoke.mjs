// npm run test:app: the shortest walk through the real app that would notice if
// it were broken. Start clean, open a project, run a command that works and one
// that fails, restart, and find it all still there. Needs `npm run test:build`.
import fs from "node:fs";
import { appPid, call, kill, launch, quit, sandbox, screenshot, until } from "../test-bridge/client.mjs";

const results = [];
function check(name, pass, detail) {
  results.push(!!pass);
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${pass || detail === undefined ? "" : `\n      ${JSON.stringify(detail)}`}`);
}
const same = (a, b) => a.replaceAll("\\", "/").toLowerCase() === b.replaceAll("\\", "/").toLowerCase();

/** Type `command` into the active tab, and wait for its block to finish. */
async function run(command) {
  await call("type", { text: command, submit: true });
  return until(`"${command}" to finish`, (s) => {
    const b = s.tabs.find((t) => t.active).blocks.findLast((x) => x.kind === "command" && x.command === command);
    return b && b.status !== "running" && b;
  });
}

try {
  const cwd = fs.realpathSync.native(sandbox("smoke"));
  await launch();
  const { tab } = await call("open_tab", { cwd });
  check("a project opens in its folder", same(tab.cwd, cwd), tab);

  const said = await run("echo octo-smoke");
  check("a command runs and its output is kept", said.status === "success" && said.output.includes("octo-smoke"), said);
  const failed = await run('node -e "process.exit(3)"');
  check("a failing command shows its exit code", failed.status === "error" && failed.exitCode === 3, failed);
  console.log(`      ${screenshot("smoke")}`);

  const pid = appPid();
  await quit();
  let gone = false;
  try { process.kill(pid, 0); } catch { gone = true; }
  check("quitting ends the process", gone);

  await launch({ fresh: false });
  const back = await until("the project to come back", (s) => s.tabs.find((t) => same(t.cwd, cwd)));
  check("the project and its history survive a restart", back.blocks.some((b) => b.output?.includes("octo-smoke")), back);

  const { entries } = await call("logs");
  const uncaught = entries.filter((l) => l.level.startsWith("un"));
  check("nothing threw", uncaught.length === 0, uncaught);
  await quit();
} catch (e) {
  check(`ran to the end (${e.message})`, false);
} finally {
  kill();
}
const bad = results.filter((r) => !r).length;
console.log(`\n${results.length - bad} passed, ${bad} failed`);
process.exit(bad ? 1 : 0);
