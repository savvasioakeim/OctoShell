// Slash commands: the cards, what stays out of the conversation, the ones
// OctoShell answers itself. The agent is a stub, so no account is used. Needs
// `npm run test:build`.
import { call, installStub, launch, quit, removeStub, sandbox, screenshot, until } from "../test-bridge/client.mjs";
import { appears, check, scenario } from "./lib.mjs";

const active = (s) => s.tabs.find((t) => t.active);
const last = (t) => t.blocks.at(-1);
const idle = (what) => until(what, (s) => !active(s).agent.busy && active(s));
const send = async (text) => {
  await call("type", { text, submit: true });
  return idle(`"${text}" to end`);
};
const see = async (text) => (await call("find", { text })).matches.length > 0;

await scenario(async () => {
  installStub();
  await launch();
  await call("open_tab", { cwd: sandbox("slash") });
  await call("click", { role: "button", name: "Agent", exact: true });
  await call("settings_set", { section: "globalRules", value: "Answer in Greek." });

  const options = async () => (await call("find", { role: "option" })).matches.map((m) => m.name.split(" ")[0]);
  await call("type", { text: "/" });
  check("/ lists the commands known before any turn", (await options()).join(" ") === "/context /usage /recap /compact /clear /model /login", await options());
  console.log(`      ${screenshot("slash-list")}`);
  await call("key", { key: "Escape" });
  check("Escape closes the list and keeps the text", !(await options()).length && active(await call("state")).input === "/");
  await call("type", { text: "/co" });
  check("typing narrows it", (await options()).join(" ") === "/context /compact", await options());
  await call("key", { key: "ArrowDown" });
  await call("key", { key: "Enter" });
  let picked = active(await call("state"));
  check("Enter writes the picked command without sending it", picked.input === "/compact" && !picked.blocks.length && !(await options()).length, picked);
  await call("type", { text: "/home/me" });
  check("a path opens no list", !(await options()).length);
  await call("type", { text: "" });

  let tab = await send("/context");
  if (last(tab).text !== "stub: context, kept out: true") throw new Error(`this is not the stub: ${JSON.stringify(tab.blocks)}`);
  check("/context answers in a card, kept out of the conversation", last(tab).command === "context" && (await see("62k of 400k tokens, 15%")), last(tab));
  check("and starts no session and no turn line", !tab.agent.sessionId && !last(tab).turn, tab.agent);
  check("tools that are not loaded are not counted as used", await see("779k of tools that load only when needed"));
  console.log(`      ${screenshot("slash-context")}`);
  await call("click", { role: "button", text: "Full report" });
  check("the full report opens", await see("kept out: true"));

  await call("type", { text: "/" });
  let all = await options();
  check("after a turn the project's own commands are in it, the terminal's are not", all.includes("/ping") && all.includes("/team:docs") && !all.includes("/color"), all);
  await call("type", { text: "/do" });
  check("a word inside a name finds it, and Tab writes it", (await options())[0] === "/team:docs", await options());
  await call("key", { key: "Tab" });
  check("Tab wrote it", active(await call("state")).input === "/team:docs");
  await call("type", { text: "" });

  tab = await send("/ping [rules?]");
  check("a command of your own goes out as typed", last(tab).text === "stub: rules not given" && !!last(tab).turn, last(tab));
  await quit();
  await launch({ fresh: false });
  await until("the project to come back", (s) => active(s)?.blocks.some((b) => b.command === "context"));
  check("the card survives a restart", await appears("62k of 400k tokens, 15%"));
  await call("click", { role: "button", name: "Agent", exact: true });
  tab = await send("hello [rules?]");
  check("the next message brings the rules, restart or not", last(tab).text === "stub: rules given", last(tab));
  tab = await send("again [rules?]");
  check("and only that one", last(tab).text === "stub: rules not given", last(tab));

  await send("more [context 30000]");
  tab = await send("/context");
  check("the reading above the input takes its size and keeps its own limit", tab.agent.context.used === 61698 && tab.agent.context.window === 1_000_000 && (await see("6%")), tab.agent.context);

  tab = await send("/usage");
  check("/usage refreshes the plan reading", last(tab).command === "usage" && (await see("week 55% left")), tab.agent.limits);
  tab = await send("/recap");
  check("/recap answers in a card, kept out too", last(tab).command === "recap" && last(tab).text === "stub: recap, kept out: true" && !!tab.agent.sessionId, last(tab));

  tab = await send("/model opus");
  check("/model sets the menu", last(tab).text.startsWith("Model set to Opus") && tab.agent.model === "opus", tab.agent);
  tab = await send("/model nothing");
  check("an unknown model changes nothing", last(tab).text.includes("Fable, Opus") && tab.agent.model === "opus", last(tab));

  await call("type", { text: "slow [wait 1500]", submit: true });
  await call("type", { text: "/model haiku", submit: true });
  await call("type", { text: "after", submit: true });
  tab = await until("the queue to drain", (s) => !active(s).agent.busy && last(active(s)).text === "stub: after" && active(s));
  check("a queued command runs in its turn and lets the next one through", tab.agent.model === "haiku", tab.blocks);

  tab = await send("/clear");
  check("/clear starts a new session", !tab.agent.sessionId && last(tab).text.includes("New agent session"), last(tab));

  const { entries } = await call("logs");
  const uncaught = entries.filter((l) => l.level.startsWith("un"));
  check("nothing threw", uncaught.length === 0, uncaught);
  await quit();
}, removeStub);
