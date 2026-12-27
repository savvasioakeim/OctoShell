// The orchestrator chooses the model and effort of each task it sends, and a task whose
// account is full goes on with another one, or waits. The CLI is a stub and the accounts
// are empty folders: one is full while its file `full` holds a time to come.
// Needs `npm run test:build`.
import fs from "node:fs";
import path from "node:path";
import { STUB_DIR, call, installStub, launch, removeStub, sandbox, screenshot, sleep, until } from "../test-bridge/client.mjs";
import { appears, check, scenario } from "./lib.mjs";

const repo = sandbox("choice");
const one = sandbox("account-one");
const two = sandbox("account-two");
const fill = (dir, seconds) => fs.writeFileSync(path.join(dir, "full"), String(Math.floor(Date.now() / 1000) + seconds));
const tab = (s) => s.tabs.find((t) => t.name === "choice");
const says = (s) => tab(s).blocks.filter((b) => b.kind === "agentText");
const send = (text) => call("type", { role: "textbox", name: "Ask about the projects of this chat…", text, submit: true });
const answer = (text) => until(`"${text}"`, (s) => !tab(s).agent.busy && says(s).some((b) => b.role === "assistant" && b.text.includes(text)) && s);
const confirm = async () => { await appears({ role: "button", name: "Confirm", exact: true }); await call("click", { role: "button", name: "Confirm", exact: true }); };
const rulesOf = (n) => { const dir = path.join(STUB_DIR, "asked"); return fs.readFileSync(path.join(dir, fs.readdirSync(dir).filter((f) => f.endsWith(".txt")).sort().at(n)), "utf8"); };

await scenario(async () => {
  installStub();
  fs.rmSync(path.join(STUB_DIR, "asked"), { recursive: true, force: true });
  await launch();
  for (const [name, configDir] of [["one", one], ["two", two]]) await call("settings_set", { section: "profile", value: { name, configDir } });
  const all = await call("settings_get", { path: "profiles" });
  const [a, b] = (all.value ?? all).slice(-2);
  await call("settings_set", { section: "agent", value: { profileId: a.id } });
  await call("open_tab", { cwd: repo });
  await call("click", { role: "button", name: "Agent", exact: true });

  // Off, as it is at first.
  await send("go [send choice as haiku low: first (as?)]");
  await confirm();
  let s = await answer("model none");
  check("off, the project's own model runs", says(s).at(-1).text.includes("effort none, account account-one") && !says(s)[0].choice, says(s));
  check("and the orchestrator is not asked to choose", !rulesOf(-1).includes("MODEL PER TASK"));

  await call("settings_set", { section: "taskChoice", value: { enabled: true } });
  await send("go [send choice as sonnet low: second (as?)]");
  check("the card shows the model and why", await appears("small change") && (await call("find", { role: "combobox", name: "Model for this task" })).matches.length === 1);
  console.log(`      ${screenshot("choice-card")}`);
  check("the orchestrator is asked to choose, and hears of the plan", ["MODEL PER TASK", "model: default", "Plan limits: enough left."].every((t) => rulesOf(-1).includes(t)));
  await confirm();
  s = await answer("model sonnet");
  check("the task runs with it", says(s).at(-1).text.includes("effort low"), says(s).at(-1));
  check("the feed says so, and the project keeps its own", says(s).at(-2).choice === "Sonnet · low effort · small change" && tab(s).agent.model === null, [says(s).at(-2), tab(s).agent.model]);

  await send("go [send choice as sonnet low: third (as?)]");
  await appears({ role: "button", name: "Confirm", exact: true });
  await call("type", { role: "combobox", name: "Model for this task", text: "Opus" });
  await confirm();
  s = await answer("model opus");
  check("your choice on the card wins", says(s).at(-1).text.includes("effort low"), says(s).at(-1));

  await send("go [send choice as gpt-9 low: fourth (as?)]");
  await confirm();
  s = await until("the fourth", (x) => !tab(x).agent.busy && says(x).at(-1).text.includes("fourth") && x);
  check("a model that does not exist leaves the project its own", says(s).at(-1).text.includes("model none, effort none"), says(s).at(-1));

  await call("type", { text: "mine [as?]", submit: true });
  s = await until("mine", (x) => !tab(x).agent.busy && says(x).at(-1).text.includes("mine") && x);
  check("what you type yourself is never changed", says(s).at(-1).text.includes("model none"), says(s).at(-1));

  // The account ends in the middle of a task.
  await call("settings_set", { section: "taskChoice", value: { accounts: [b.id] } });
  fill(one, 600);
  await send("go [send choice as sonnet low: fifth (as?)]");
  await confirm();
  s = await answer("account account-two, takes over");
  check("cut off by its limit, the task goes on with the other account", says(s).at(-1).text.includes("model sonnet, effort low") && tab(s).agent.status !== "error", says(s).slice(-4));
  check("and the feed says why", says(s).some((x) => x.text.includes("**one** has too little left") && x.text.includes("**two**")), says(s).slice(-4));
  console.log(`      ${screenshot("choice-moved")}`);

  await send("go [send choice as sonnet low: sixth (as?)]");
  await confirm();
  s = await until("the sixth", (x) => !tab(x).agent.busy && says(x).at(-1).text.includes("sixth") && x);
  check("the next task stays there, in the same conversation", says(s).at(-1).text.includes("account account-two") && !says(s).at(-1).text.includes("takes over"), says(s).at(-1));

  await call("click", { role: "button", name: "Settings" });
  await call("click", { role: "button", name: "Profiles & AI" });
  await call("scroll", { text: "Accounts that may take over" });
  check("Settings list the accounts that may take over", (await call("find", { role: "checkbox", name: "two" })).matches[0]?.flags?.includes("checked"));
  console.log(`      ${screenshot("choice-settings")}`);
  await call("click", { role: "button", name: "Close", exact: true });

  // Both full: the first refusal is an ordinary failure, and what comes next waits.
  fill(two, 25);
  await send("go [send choice as sonnet low: seventh (as?)]");
  await confirm();
  await until("the refusal", (x) => !tab(x).agent.busy && says(x).some((m) => m.text.includes("seventh")) && tab(x).blocks.at(-1).turn?.how === "failed" && x);
  await send("go [send choice as sonnet low: eighth (as?)]");
  await confirm();
  check("with no account left a task waits", await appears("Send now") && !says(await call("state")).some((m) => m.text.includes("eighth")));
  console.log(`      ${screenshot("choice-waits")}`);
  await send("what now");
  await sleep(1500);
  check("and the orchestrator is told not to send it again", rulesOf(-2).includes("Plan limits: reached.") && rulesOf(-1).includes("not to be sent again: choice"), rulesOf(-1).slice(-700));
  s = await until("the eighth", (x) => !tab(x).agent.busy && says(x).at(-1).text.includes("eighth") && x, 60_000);
  check("it goes by itself when the limit resets", says(s).at(-1).text.includes("account account-two") && !(await call("find", { text: "Send now" })).matches.length, says(s).at(-1));
}, removeStub);
