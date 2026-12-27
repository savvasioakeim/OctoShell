// Deleting a worktree says what would be lost, and keeps it unless you say so.
// Needs `npm run test:build`.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { call, launch, quit, sandbox, screenshot, sleep, until } from "../test-bridge/client.mjs";
import { appears, check, scenario } from "./lib.mjs";

const active = (s) => s.tabs.find((t) => t.active);
const click = (name) => call("click", { role: "button", name, exact: true });
const there = async (query) => (await call("find", query)).matches.length > 0;
const box = async () => (await call("find", { role: "checkbox" })).matches[0];
const ticked = async () => (await box())?.flags.includes("checked");
const goes = async (dir) => {
  // It goes under another name for a moment, and that has to go too.
  const left = () => readdirSync(path.dirname(dir)).some((f) => f.includes(path.basename(dir)));
  for (let i = 0; i < 100; i++, await sleep(100)) if (!left()) return true;
  return false;
};
let holder;

await scenario(async () => {
  const repo = sandbox("worktrees");
  const trees = path.join(repo, ".octoshell", "worktrees");
  const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args]).toString();
  git(repo, "init", "-q", "-b", "main");
  git(repo, "commit", "-q", "--allow-empty", "-m", "first");
  const make = async (name) => {
    await call("click", { text: "worktrees", exact: true, button: "right" });
    await call("click", { text: "New worktree…" });
    await call("type", { name: "Branch name", text: name });
    await call("click", { role: "button", name: "Create", exact: true });
    await until(name, (s) => active(s)?.name === name);
    return path.join(trees, name);
  };
  const askToClose = async (name) => {
    await call("click", { text: name, exact: true, button: "right" });
    await call("click", { text: "Close worktree…", exact: true });
    await appears("in the repository");
  };
  const gone = (name) => until(`${name} closed`, (s) => !s.tabs.some((t) => t.name === name));

  await launch();
  await call("open_tab", { cwd: repo });

  const work = await make("work");
  writeFileSync(path.join(work, "mine.txt"), "mine");
  git(work, "commit", "-q", "--allow-empty", "-m", "only here");
  await askToClose("work");
  check("it shows the file that would be lost", (await there({ text: "Not committed (1)" })) && (await there({ text: "mine.txt", exact: true })));
  check("and that the commit stays in its branch", await there({ text: "not pushed yet" }));
  check("the folder stays unless you ask", !(await ticked()));
  console.log(`      ${screenshot("worktree-loss")}`);
  await click("Close worktree");
  await gone("work");
  check("closing leaves the file", existsSync(path.join(work, "mine.txt")));

  check("it is listed as not open", await appears("work"));
  await call("click", { role: "button", name: "Delete this worktree from disk" });
  check("deleting it from there shows the same", await appears("Not committed (1)"));
  await click("Delete");
  check("and after a yes it goes", await goes(work));
  check("its branch stays, with the commit", git(repo, "log", "--oneline", "work").includes("only here"));

  const clean = await make("clean");
  await askToClose("clean");
  check("with nothing to lose, the folder goes too", await ticked());
  console.log(`      ${screenshot("worktree-clean")}`);
  await click("Close and delete");
  await gone("clean");
  check("while its terminal was in it", await goes(clean));
  check("and it is not under Closed", !(await there({ text: "Closed (" })));

  if (process.platform === "win32") {
    const held = await make("held");
    holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { cwd: held, stdio: "ignore" });
    await askToClose("held");
    await click("Close and delete");
    check("one that a program has open says so", await appears('"held" was not deleted'));
    check("and is whole", existsSync(path.join(held, ".git")) && git(repo, "worktree", "list").includes("held"));
    console.log(`      ${screenshot("worktree-held")}`);
    holder.kill();
    await click("Try again");
    check("until that program ends", await goes(held));
  }

  const { entries } = await call("logs");
  const uncaught = entries.filter((l) => l.level.startsWith("un"));
  check("nothing threw", uncaught.length === 0, uncaught);
  await quit();
}, () => holder?.kill());
