// Accounts of Codex, and tasks the orchestrator gives to it in a project of Claude. Both
// CLIs are stubs and the accounts are folders: one is full while its file `full` holds a
// time to come. Needs `npm run test:build`.
import fs from "node:fs";
import path from "node:path";
import { call, installCodexStub, installStub, launch, quit, removeStub, sandbox, screenshot, until } from "../test-bridge/client.mjs";
import { appears, check, scenario, settingsTab } from "./lib.mjs";

const repo = sandbox("codex-tasks");
const one = sandbox("codex-one");
// A folder with a space has to reach the adapter whole.
const two = path.join(sandbox("codex-two"), "codex two");
fs.mkdirSync(two);
const work = sandbox("claude-work");
const fill = (dir, seconds) => fs.writeFileSync(path.join(dir, "full"), String(Math.floor(Date.now() / 1000) + seconds));
const tab = (s) => s.tabs.find((t) => t.name === "codex-tasks");
const says = (s) => tab(s).blocks.filter((b) => b.kind === "agentText");
const send = (text) => call("type", { role: "textbox", name: "Ask about the projects of this chat…", text, submit: true });
const confirm = async () => { await appears({ role: "button", name: "Confirm", exact: true }); await call("click", { role: "button", name: "Confirm", exact: true }); };
/** The last answer, once the turn for `text` has ended. */
const after = async (text, ms = 40_000) => {
  const s = await until(`"${text}"`, (x) => {
    const all = tab(x) && says(x);
    const asked = all?.findLastIndex((b) => b.role === "user" && b.text.includes(text));
    return asked >= 0 && !tab(x).agent.busy && all.slice(asked + 1).some((b) => b.role === "assistant") && x;
  }, { ms });
  return { s, text: says(s).at(-1).text, t: tab(s) };
};
const task = async (model, text) => { await send(`go [send codex-tasks as ${model} high: ${text} (as?)]`); await confirm(); return after(text); };

await scenario(async () => {
  installStub();
  installCodexStub();
  await launch();
  for (const v of [{ name: "c-work", configDir: work }, { name: "c-one", configDir: one, provider: "acp-codex" }, { name: "c-two", configDir: two, provider: "acp-codex" }])
    await call("settings_set", { section: "profile", value: v });
  const all = await call("settings_get", { path: "profiles" });
  const [, , second] = (all.value ?? all).slice(-3);
  await call("open_tab", { cwd: repo });
  await call("click", { role: "button", name: "Agent", exact: true });
  await call("type", { text: "mine [as?]", submit: true });
  await after("mine");
  const own = tab(await call("state")).agent;

  // Off, as it is at first.
  await call("settings_set", { section: "taskChoice", value: { enabled: true } });
  let r = await task("codex", "nought");
  check("off, a task for Codex stays with the project's agent", !r.text.includes("codex") && r.text.includes("model none"), r.text);

  await call("settings_set", { section: "taskChoice", value: { codex: true } });
  await send("go [send codex-tasks as gpt-6.2-sol high: first (as?) (wait 2500)]");
  await appears({ role: "button", name: "Confirm", exact: true });
  console.log(`      ${screenshot("codex-card")}`);
  await confirm();
  await until("Codex to begin", (s) => tab(s).agent.lent && tab(s).agent.busy);
  check("the row says who does the task", await appears("Codex, for this task") && !(await call("find", { role: "button", name: "Agent and account" })).matches.length);
  console.log(`      ${screenshot("codex-lent")}`);
  r = await after("first");
  check("Codex does it, on that model and effort", says(r.s).some((b) => b.text.includes("as: codex gpt-6.2-sol, effort high, account default")), says(r.s).slice(-2));
  check("the feed says so", says(r.s).some((b) => b.choice === "Codex · GPT-6.2 Sol · high effort · small change"), says(r.s).slice(-2));
  check("the project is back with its own agent and conversation", !r.t.agent.lent && r.t.agent.provider === own.provider && r.t.agent.sessionId === own.sessionId && r.t.agent.model === own.model, [own, r.t.agent]);

  r = await task("codex", "follow-up");
  check("a follow-up goes on in its conversation, on its own model", r.text.includes("as: codex stub, effort high") && r.text.includes("turn 2:"), r.text);

  await call("type", { text: "back [as?]", submit: true });
  r = await after("back");
  check("the project's agent hears that Codex worked there", r.text.includes("hears of Codex"), r.text);
  await call("type", { text: "again [as?]", submit: true });
  r = await after("again");
  check("once", !r.text.includes("hears of Codex"), r.text);
  r = await task("codex", "third");
  check("and Codex hears of its work", r.text.includes("hears of the other") && r.text.includes("turn 3:"), r.text);

  // A project whose agent is Codex.
  await call("click", { role: "button", name: "Agent and account" });
  await call("click", { role: "button", name: "Codex", exact: true });
  await call("click", { role: "button", name: "Agent and account" });
  const listed = async (text) => (await call("find", { text })).matches.length;
  check("it offers the accounts of Codex only", (await listed("c-one")) && (await listed("c-two")) && !(await listed("c-work")));
  console.log(`      ${screenshot("codex-accounts")}`);
  await call("click", { text: "c-one" });
  await call("type", { text: "hello [as?]", submit: true });
  r = await after("hello");
  check("the account chosen is the one it runs on", r.text.includes("account codex-one"), r.text);
  const read = await until("its limits", (s) => tab(s).agent.limits && s);
  check("and what is used of its plan is shown", tab(read).agent.limits.session.used === 30 && tab(read).agent.limits.week.used === 40 && await appears("60% left"), tab(read).agent.limits);
  await call("click", { role: "button", name: "Plan limits" });
  console.log(`      ${screenshot("codex-limits")}`);
  await call("key", { key: "Escape", force: true });

  await call("settings_set", { section: "taskChoice", value: { accounts: [second.id] } });
  fill(one, 600);
  await send("go [send codex-tasks as gpt-6-luna high: cut off (as?)]");
  await confirm();
  await until("the move", (s) => !tab(s).agent.busy && says(s).at(-1).text.includes("account codex two") && s);
  r = await after("cut off");
  check("cut off by its limit, the task goes on with the other account", r.text.includes("codex gpt-6-luna, effort high") && r.text.includes("takes over"), says(r.s).slice(-3));
  check("and the feed says why", says(r.s).some((b) => b.text.includes("**c-one** has too little left") && b.text.includes("**c-two**")), says(r.s).slice(-3));
  await call("type", { text: "mine again [as?]", submit: true });
  r = await after("mine again");
  check("the choice was for that task only", r.text.includes("codex stub, effort low, account codex two") && r.text.includes("turn 2:"), r.text);

  // What you type yourself does not move, and its conversation outlives the limit.
  fill(two, 6);
  await call("type", { text: "refused [as?]", submit: true });
  r = await after("refused");
  check("a refusal says so", r.text.includes("hit your usage limit"), r.text);
  await until("the limit to reset", () => !(Number(fs.readFileSync(path.join(two, "full"), "utf8")) > Date.now() / 1000), { ms: 15_000 });
  await call("type", { text: "resumed [as?]", submit: true });
  r = await after("resumed");
  check("after it resets, the same conversation goes on", r.text.includes("turn 3:"), r.text);

  await call("click", { role: "button", name: "Settings" });
  await settingsTab("AI & accounts", "Accounts");
  await appears("Codex accounts");
  check("Settings have an account list for Codex, with a way to sign in", (await call("find", { role: "button", name: "Sign in to c-two" })).matches.length === 1 && !(await call("find", { role: "button", name: "Sign in to c-work" })).matches.length);
  console.log(`      ${screenshot("codex-settings")}`);
  await settingsTab("Coding", "Orchestrator");
  await call("scroll", { text: "Accounts that may take over" });
  check("and list them apart among those that may take over", (await call("find", { role: "checkbox", name: "Codex: c-two" })).matches[0]?.flags?.includes("checked"));
  console.log(`      ${screenshot("codex-take-over")}`);

  const { entries } = await call("logs");
  const uncaught = entries.filter((l) => l.level.startsWith("un"));
  check("nothing threw", uncaught.length === 0, uncaught);
  await quit();
}, removeStub);
