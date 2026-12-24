// Smart Commit and Smart PR, in a project's right-click menu. The agent and `gh`
// are stubs and the remote is a folder, so nothing leaves this machine. Needs
// `npm run test:build`.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { STUB_DIR, call, installStub, launch, quit, removeStub, sandbox, screenshot, until } from "../test-bridge/client.mjs";
import { appears, check, scenario } from "./lib.mjs";

const active = (s) => s.tabs.find((t) => t.active);
const see = async (text) => (await call("find", { text })).matches.length > 0;
const repo = sandbox("smart-commit");
const remote = sandbox("smart-commit-remote");
const git = (...args) => execFileSync("git", ["-c", "core.quotePath=false", ...args], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true }).trim();
const write = (file, text) => fs.writeFileSync(path.join(repo, file), text);
const prFile = path.join(STUB_DIR, "pr.json");
const setPr = (pr) => fs.writeFileSync(prFile, JSON.stringify({ number: 7, state: "OPEN", reviewDecision: null, reviews: [], comments: [], ...pr }));

/** A `gh` that knows one PR, kept in a file. */
function installGh() {
  fs.rmSync(prFile, { force: true });
  fs.writeFileSync(path.join(STUB_DIR, "gh.mjs"), `import fs from "node:fs";
const file = ${JSON.stringify(prFile)}, a = process.argv.slice(2).join(" ");
const none = (why) => { console.error(why); process.exit(1); };
if (a === "pr create --fill") fs.existsSync(file + ".refuse") ? none("gh stub: no commits between main and feature") : fs.writeFileSync(file, '{"number":7,"state":"OPEN","reviews":[],"comments":[]}');
else if (!fs.existsSync(file)) none("no pull requests found");
else console.log(a.includes("--comments") ? "please rename it" : fs.readFileSync(file, "utf8"));
`);
  if (process.platform === "win32") fs.writeFileSync(path.join(STUB_DIR, "gh.cmd"), '@node "%~dp0gh.mjs" %*\r\n');
  else fs.writeFileSync(path.join(STUB_DIR, "gh"), '#!/bin/sh\nexec node "$(dirname "$0")/gh.mjs" "$@"\n', { mode: 0o755 });
}

const menu = () => call("click", { text: "smart-commit", exact: true, button: "right" });
/** Click a row of the menu once it is there and enabled. */
async function row(text) {
  if (!(await appears(text))) throw new Error(`no row "${text}": ${JSON.stringify((await call("find", { text: "PR" })).matches)}`);
  await call("click", { role: "button", text });
}
const closeMenu = async () => {
  await call("key", { key: "Escape", role: "textbox", name: "Give the agent a task" });
  if (await see("Smart Commit")) throw new Error("Escape left the menu open");
};
const refs = () => git("ls-remote", "origin");

await scenario(async () => {
  installStub();
  installGh();
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  git("init", "-q", "-b", "main");
  git("config", "user.name", "t"); git("config", "user.email", "t@example.com");
  git("config", "commit.gpgsign", "false");
  git("remote", "add", "origin", remote);
  write("mine.txt", "1\n"); write("νέο.txt", "1\n");
  git("add", "-A"); git("commit", "-qm", "start");

  await launch();
  await call("open_tab", { cwd: repo });
  await call("click", { role: "button", name: "Agent", exact: true });
  await menu();
  await row("Smart Commit");
  check("nothing changed, and it says so", await appears("Nothing to commit"));
  await row("Create PR");
  check("the main branch is not pushed", (await appears("This is main")) && refs() === "");
  await closeMenu();

  git("switch", "-qc", "feature");
  await menu();
  await row("Create PR");
  check("an empty remote does not get the branch as its main one", (await appears("Push your main branch first")) && refs() === "", refs());
  git("push", "-q", "origin", "main");
  await row("Create PR");
  check("a branch with nothing new is not pushed", (await appears("Nothing here that main doesn't have")) && !refs().includes("feature"), refs());
  await closeMenu();
  git("switch", "-qc", "trunk");
  git("push", "-q", "origin", "trunk");
  execFileSync("git", ["symbolic-ref", "HEAD", "refs/heads/trunk"], { cwd: remote });
  await menu();
  await row("Create PR");
  check("the remote's main branch is known by any name", await appears("GitHub has trunk as this repo's main branch"));
  await closeMenu();
  execFileSync("git", ["symbolic-ref", "HEAD", "refs/heads/main"], { cwd: remote });
  git("push", "-q", "origin", "--delete", "trunk");
  git("switch", "-q", "feature");
  write("mine.txt", "2\n");
  await call("type", { text: "go [edit νέο.txt]", submit: true });
  const tab = await until("the turn", (s) => !active(s).agent.busy && active(s).blocks.some((b) => b.tool === "Write") && active(s));
  if (!tab.blocks.at(-1).text?.startsWith("stub:")) throw new Error(`this is not the stub: ${JSON.stringify(tab.blocks)}`);
  await menu();
  await row("Smart Commit");
  check("it says how many files it left out", await appears("leaves out 1 other changed file"));
  console.log(`      ${screenshot("smart-commit")}`);
  await closeMenu();
  const { mode, input } = active(await call("state"));
  check("the command waits in the terminal's input", mode === "shell" && input.includes("νέο.txt") && !input.includes("mine.txt") && !input.includes("push"), input);
  check("and nothing ran", git("log", "--format=%s") === "start");
  await call("key", { key: "Enter" });
  await until("the commit", (s) => active(s).blocks.at(-1)?.kind === "command" && active(s).blocks.at(-1).status !== "running");
  check("it commits the agent's file under the AI's words, quotes and all", git("log", "-1", "--format=%s", "--name-only") === "feat: it's 'read' '; exit\n\nνέο.txt", git("log", "-1", "--format=%s", "--name-only"));
  check("your own change stays", git("status", "--short") === "M mine.txt", git("status", "--short"));

  await call("type", { text: "half a command" });
  await menu();
  await row("Smart Commit");
  check("what you were typing stays", (await appears("The input has text in it")) && active(await call("state")).input === "half a command");
  await closeMenu();
  await call("type", { text: "" });

  fs.writeFileSync(`${prFile}.refuse`, "");
  await menu();
  await row("Create PR");
  check("a refusal says why", await appears("no commits between main and feature"));
  check("the branch went up, and main stayed", refs().includes("refs/heads/feature") && refs().includes(`${git("rev-parse", "main")}\trefs/heads/main`), refs());
  fs.rmSync(`${prFile}.refuse`);
  await row("Create PR");
  const start = Date.now();
  check("then the PR opens", await appears("PR #7 is open", 20));
  console.log(`      in ${Date.now() - start} ms`);
  await closeMenu();

  setPr({ comments: [{}] });
  await menu();
  check("the menu offers to open the PR", await appears("Open PR #7"));
  await row("Check PR #7");
  await row("Resolve comments on #7");
  await until("the agent", (s) => !active(s).agent.busy && active(s).blocks.some((b) => b.text === "stub: please rename it"));
  check("the comments go to the agent, and the menu closes", !(await see("Smart Commit")));
  const before = refs();
  git("commit", "-qam", "renamed");
  await menu();
  await row("Push to PR #7");
  check("the fixes go up when you say so", (await appears("Pushed")) && refs() !== before);
  await row("Check PR #7");
  check("comments that were dealt with are not new", await appears("No new comments"));
  setPr({ state: "MERGED" });
  await row("Check PR #7");
  check("a merge is noticed", await appears("Merged."));

  const { entries } = await call("logs");
  const uncaught = entries.filter((l) => l.level.startsWith("un"));
  check("nothing threw", uncaught.length === 0, uncaught);
  await quit();
}, removeStub);
