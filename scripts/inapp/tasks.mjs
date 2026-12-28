// What happens when a task the orchestrator sent ends: the project's tests run, then a
// review when there is a new commit, and the orchestrator goes on once, after both. The
// CLI is a stub, so no account is used. Needs `npm run test:build`.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { STUB_DIR, call, installStub, launch, removeStub, sandbox, screenshot, sleep, until } from "../test-bridge/client.mjs";
import { appears, check, scenario } from "./lib.mjs";

const kept = (dir) => {
  const at = path.join(STUB_DIR, dir);
  return fs.existsSync(at) ? fs.readdirSync(at).filter((f) => f.endsWith(".txt")).sort().map((f) => fs.readFileSync(path.join(at, f), "utf8")) : [];
};
const asked = () => kept("asked");
const reviews = () => kept("reviews");
const repo = sandbox("tasks");
const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
const write = (file, text) => fs.writeFileSync(path.join(repo, file), text);
const tab = (s) => s.tabs.find((t) => t.name === "tasks");
const send = (text) => call("type", { role: "textbox", name: "Ask about the projects of this chat…", text, submit: true });
const atRest = (s) => { const { agent } = tab(s); return !agent.busy && !agent.checking && !agent.reviewing; };
const testRuns = (s) => tab(s).blocks.filter((b) => b.command === "npm test");

/** Have the orchestrator send a task, and wait for what follows it: the message that it
 *  ended. Answers that message and the state then. */
async function task(text) {
  const n = asked().length;
  await send(`go [send tasks: ${text}]`);
  for (const end = Date.now() + 60_000; asked().length < n + 2; await sleep(100)) if (Date.now() > end) throw new Error(`nothing followed "${text}"`);
  const s = await until("the project to rest", (x) => atRest(x) && x);
  await sleep(1500); // room for a second message, which there must not be
  return { told: asked()[n + 1], messages: asked().length - n - 1, state: s, agent: tab(s).agent };
}

await scenario(async () => {
  installStub();
  for (const dir of ["asked", "reviews"]) fs.rmSync(path.join(STUB_DIR, dir), { recursive: true, force: true });
  git("init", "-q", "-b", "main");
  git("config", "user.name", "t"); git("config", "user.email", "t@example.com"); git("config", "commit.gpgsign", "false"); git("config", "core.autocrlf", "false");
  write("package.json", JSON.stringify({ scripts: { test: "node test.mjs" } }));
  write("test.mjs", `import fs from "node:fs";
const has = (f) => fs.existsSync(f);
console.log("testing, CI " + process.env.CI);
if (has("slow")) await new Promise((r) => setTimeout(r, 60000));
if (has("broken")) { console.error("expected 2 but got 3"); process.exit(1); }
console.log("all good");
`);
  git("add", "-A"); git("commit", "-qm", "start");

  await launch();
  await call("settings_set", { section: "reviewAgent", value: { checkTests: true, enabled: true } });
  await call("open_tab", { cwd: repo });
  await call("click", { role: "button", name: "Agent", exact: true });
  await call("click", { role: "button", name: "Confirm: every action" });
  await call("click", { role: "button", name: "Live watch off" });

  let r = await task("look around");
  check("a task that changes nothing is neither tested nor reviewed", !testRuns(r.state).length && !reviews().length && r.agent.checked.tests === "skipped", r.agent.checked);
  check("and the orchestrator hears there was no commit", r.messages === 1 && r.told.includes("made no new commit"), r.told.slice(-1500));

  const before = git("rev-parse", "HEAD");
  r = await task("add it (wait 1500) (commit one.txt)");
  const [run] = testRuns(r.state);
  check("a commit is tested", run?.status === "success" && run.output.includes("all good") && run.output.includes("CI true"), run);
  check("then reviewed, from where the last review ended", reviews().length === 1 && reviews()[0].includes(`${before}..${git("rev-parse", "HEAD")}`) && reviews()[0].includes("`npm test` just passed"), reviews()[0]?.slice(0, 900));
  check("the orchestrator hears once, after both, with the offer of QA", r.messages === 1 && ["tests: ✅ passed", "✅ PASS", "offer QA"].every((t) => r.told.includes(t)), [r.messages, r.told.slice(-1500)]);
  console.log(`      ${screenshot("tasks")}`);

  r = await task("look again");
  check("without a new commit nothing is reviewed again", reviews().length === 1 && testRuns(r.state).length === 1 && !r.told.includes("offer QA"), [reviews().length, r.told.slice(-600)]);

  write("broken", "");
  r = await task("break it (wait 1500) (commit two.txt)");
  check("tests that fail leave the task open", r.agent.checked.tests === "failed" && r.agent.status === "error" && ["FAILED (npm test)", "NOT done", "expected 2 but got 3"].every((t) => r.told.includes(t)), r.told.slice(-1500));
  check("with no review and no offer of QA", reviews().length === 1 && r.messages === 1 && !r.told.includes("offer QA"), r.messages);

  fs.rmSync(path.join(repo, "broken"));
  r = await task("fix it (wait 1500) (commit three.txt)");
  check("fixed, both commits are reviewed together", reviews().length === 2 && r.agent.checked.tests === "passed" && git("rev-list", "--count", /NOT REVIEWED YET: the commits (\S+)/.exec(reviews()[1])[1]) === "2", [reviews().length, r.agent.checked, /NOT REVIEWED YET: .{0,120}/.exec(reviews()[1])?.[0], git("log", "--oneline", "-4")]);

  // Stopped, and cut short by more work.
  write("slow", "");
  const n = asked().length;
  await send("go [send tasks: long one (wait 1500) (commit four.txt)]");
  await until("its tests", (s) => tab(s).agent.checking?.command);
  check("the project says that it is being tested", await appears("Testing the work: npm test") && tab(await call("state")).agent.status === "active");
  console.log(`      ${screenshot("tasks-testing")}`);
  await call("click", { role: "button", name: "Stop the check" });
  let s = await until("the check to stop", (x) => !tab(x).agent.checking && x);
  await sleep(1500);
  check("stopped, nothing goes on by itself", tab(s).agent.checked.tests === "stopped" && asked().length === n + 1 && reviews().length === 2, [tab(s).agent.checked, asked().length - n]);

  await send("go [send tasks: once more (wait 1500) (commit five.txt)]");
  await until("its tests", (x) => tab(x).agent.checking?.command);
  fs.rmSync(path.join(repo, "slow"));
  await call("type", { text: "and this too", submit: true });
  s = await until("all of it to be checked", (x) => atRest(x) && tab(x).agent.checked?.review === "started" && x);
  check("work added during the check is checked with it", tab(s).agent.checked.tests === "passed" && reviews().length === 3 && ["once more", "Then the user added:", "and this too"].every((t) => reviews()[2].includes(t)), reviews().at(-1)?.slice(0, 900));
}, removeStub);
