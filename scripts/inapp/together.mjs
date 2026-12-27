// Several pull requests tried together: picked in the window, and by the orchestrator.
// `gh` and the CLI are stubs and the remote is a folder, so nothing leaves this
// machine. Needs `npm run test:build`.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { STUB_DIR, call, installStub, launch, quit, removeStub, sandbox, screenshot, sleep, until } from "../test-bridge/client.mjs";
import { appears, check, scenario } from "./lib.mjs";

const repo = sandbox("shop");
const remote = sandbox("shop-remote");
const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true }).trim();
const write = (file, text) => fs.writeFileSync(path.join(repo, file), text);
const tab = (s, name) => s.tabs.find((t) => t.name === name);
const click = (name) => call("click", { role: "button", name, exact: true });
const ticked = async () => (await call("find", { role: "checkbox" })).matches.filter((m) => m.flags.includes("checked")).map((m) => m.name);
const tree = path.join(repo, ".octoshell", "worktrees", "together-main");
const prs = [];

/** A pull request that writes one file, as GitHub keeps it. */
function pr(number, branch, file, text, more = {}) {
  git("switch", "-qc", branch, "main");
  write(file, text);
  git("add", "-A"); git("commit", "-qm", branch);
  git("push", "-q", "origin", branch, `HEAD:refs/pull/${number}/head`);
  prs.push({ number, title: `Adds ${branch}`, url: "", headRefName: branch, headRefOid: git("rev-parse", "HEAD"), baseRefName: "main", isDraft: false, isCrossRepository: false, body: `## Test plan\n- [ ] Look at ${branch}\n- [ ] Run \`it\`, with \`\`\` in it`, ...more });
  git("switch", "-q", "main");
}

function installGh() {
  const list = path.join(STUB_DIR, "prs.json");
  fs.writeFileSync(list, JSON.stringify(prs));
  fs.writeFileSync(path.join(STUB_DIR, "gh.mjs"), `import fs from "node:fs";
const a = process.argv.slice(2).join(" ");
if (a.startsWith("pr list --state open")) console.log(fs.readFileSync(${JSON.stringify(list)}, "utf8"));
else { console.error("no pull requests found"); process.exit(1); }
`);
  if (process.platform === "win32") fs.writeFileSync(path.join(STUB_DIR, "gh.cmd"), '@node "%~dp0gh.mjs" %*\r\n');
  else fs.writeFileSync(path.join(STUB_DIR, "gh"), '#!/bin/sh\nexec node "$(dirname "$0")/gh.mjs" "$@"\n', { mode: 0o755 });
}

/** The orchestrator was sent one message with all of these. */
async function heardAll(...parts) {
  const asked = path.join(STUB_DIR, "asked");
  const has = () => fs.existsSync(asked) && fs.readdirSync(asked).some((f) => { const t = fs.readFileSync(path.join(asked, f), "utf8"); return parts.every((p) => t.includes(p)); });
  for (const end = Date.now() + 30_000; !has() && Date.now() < end; ) await sleep(200);
  return has();
}

await scenario(async () => {
  installStub();
  fs.rmSync(path.join(STUB_DIR, "asked"), { recursive: true, force: true });
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  git("init", "-q", "-b", "main");
  git("config", "user.name", "t"); git("config", "user.email", "t@example.com"); git("config", "commit.gpgsign", "false"); git("config", "core.autocrlf", "false");
  git("remote", "add", "origin", remote);
  write("package.json", JSON.stringify({ scripts: { test: "node test.mjs" } }));
  // Each of the two is fine alone, and they break only together.
  write("test.mjs", 'import fs from "node:fs";\nif (fs.existsSync("coupon") && fs.existsSync("tax")) { console.error("the total is wrong"); process.exit(1); }\nconsole.log("all good");\n');
  write("page.txt", "start\n");
  git("add", "-A"); git("commit", "-qm", "start"); git("push", "-q", "origin", "main");
  pr(1, "coupon", "coupon", "1");
  pr(2, "feat/title", "page.txt", "title\n");
  pr(3, "tax", "tax", "1");
  pr(4, "footer", "page.txt", "footer\n");
  pr(5, "stranger", "x", "1", { isCrossRepository: true });
  pr(6, "half", "y", "1", { isDraft: true });
  installGh();
  const before = git("ls-remote", "origin");

  await launch();
  await call("open_tab", { cwd: repo });
  const menu = async () => {
    await call("click", { text: "shop", exact: true, button: "right" });
    await call("click", { text: "Test PRs together" });
    if (!(await appears("Adds coupon"))) throw new Error("the pull requests did not come");
  };
  await menu();
  check("drafts and forks are not picked for you", JSON.stringify(await ticked()) === '["#1","#2","#3","#4"]', await ticked());
  console.log(`      ${screenshot("together-pick")}`);
  await call("click", { role: "checkbox", name: "#3" });
  await click("Test 3 together");
  check("the tests pass on those that fit", await appears("The tests passed (npm test).", 60));
  check("and one that conflicts is left out, with the file", await appears("#4 conflicts with #2 in page.txt"));
  console.log(`      ${screenshot("together-passed")}`);
  check("they are in a worktree of their own", fs.existsSync(path.join(tree, "coupon")) && fs.readFileSync(path.join(tree, "page.txt"), "utf8") === "title\n" && !fs.existsSync(path.join(tree, "tax")));
  await call("key", { key: "Escape", force: true });
  const s = await call("state");
  check("the run shows in its project", tab(s, "together-main").blocks.some((b) => b.command === "npm test" && b.output.includes("all good")));

  await menu();
  await call("click", { role: "checkbox", name: "#2" });
  await call("click", { role: "checkbox", name: "#4" });
  await click("Test 2 together");
  check("two that are fine alone fail together", await appears("The tests failed (npm test).", 60) && await appears("the total is wrong"));
  console.log(`      ${screenshot("together-failed")}`);
  await call("click", { text: "Have the orchestrator fix it" });
  check("the orchestrator is asked to fix it, with what happened", await heardAll("Have this fixed.", "the total is wrong", "#3 (tax)"));
  check("it starts anew each time", fs.readFileSync(path.join(tree, "page.txt"), "utf8") === "start\n");

  // As when the pull request is somebody else's: its branch is only on GitHub.
  git("branch", "-qD", "tax");
  await call("click", { text: "shop", exact: true });
  await call("click", { text: "shop", exact: true, button: "right" });
  await call("click", { text: "New worktree…" });
  await call("type", { name: "Branch name", text: "tax" });
  await call("click", { role: "button", name: "Create", exact: true });
  await until("tax", (x) => tab(x, "tax"));
  check("a worktree for a branch that is only on GitHub has its commits", fs.existsSync(path.join(tree, "..", "tax", "tax")) && git("rev-parse", "--abbrev-ref", "tax@{upstream}") === "origin/tax");

  await call("click", { text: "shop", exact: true });
  const ask = (text) => call("type", { role: "textbox", name: "Ask about the projects of this chat…", text, submit: true });
  await ask("go [together shop: 1 feat/title]");
  check("the orchestrator proposes it", await appears("Test pull requests together in shop (#1, feat/title)"));
  await click("Confirm");
  check("and hears how it went, with the QA", await appears("Open QA Mode (2 features)", 60) && await appears("Nothing was merged on GitHub"));
  console.log(`      ${screenshot("together-orchestrator")}`);

  await call("click", { role: "button", name: "Confirm: every action" });
  await call("click", { role: "button", name: "Live watch off" });
  await ask("go [together shop: 1 3]");
  check("with Auto on it goes by itself", await appears("Together: #1 (coupon), #3 (tax)", 60));
  check("and the orchestrator is asked to have it fixed", await heardAll("The 🧪 note above says how", "Have this fixed.", "the total is wrong"));
  await ask("go [together shop: 1 5]");
  check("it can't pick one from a fork", await appears("#5 comes from a fork"));

  check("GitHub and your branches are as they were", git("ls-remote", "origin") === before && git("status", "--short") === "" && git("branch", "--show-current") === "main", git("status", "--short"));
  const { entries } = await call("logs");
  const uncaught = entries.filter((l) => l.level.startsWith("un"));
  check("nothing threw", uncaught.length === 0, uncaught);
  await quit();
}, removeStub);
