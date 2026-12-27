// The readings above the input: context with its warnings, plan limits shared by
// the tabs of an account, and /compact. The agent is a stub, so no account is
// used. Needs `npm run test:build`.
import { call, installStub, launch, quit, removeStub, sandbox, screenshot, until } from "../test-bridge/client.mjs";
import { check, scenario } from "./lib.mjs";

const active = (s) => s.tabs.find((t) => t.active);
const said = (t) => t.blocks.filter((b) => b.kind === "agentText" && b.role === "assistant").map((b) => b.text);
const send = async (text) => {
  await call("type", { text, submit: true });
  return until(`"${text}" to end`, (s) => !active(s).agent.busy && active(s));
};
const see = async (what) => (await call("find", typeof what === "string" ? { text: what } : what)).matches.length > 0;
const press = (name) => call("click", { role: "button", name });

await scenario(async () => {
  installStub();
  await launch();
  await call("open_tab", { cwd: sandbox("status-one") });
  await call("click", { role: "button", name: "Agent", exact: true });

  let tab = await send("/compact");
  check("/compact with no conversation says so and starts none", said(tab).at(-1).startsWith("Nothing to compact yet") && !tab.agent.sessionId, said(tab));

  tab = await send("hello");
  if (said(tab).at(-1) !== "stub: hello") throw new Error(`this is not the stub: ${JSON.stringify(tab.blocks)}`);
  check("no reading is shown before there is one", !(await see("% left")) && !(await see({ role: "button", name: "Context window", exact: true })));

  tab = await send("work [context 120000] [limits 40 12]");
  check("the fuller limit is the one shown", await see("5h 60% left"), tab.agent.limits);
  check("a short conversation has no warning", (await see({ text: "12%", exact: true })) && !(await see("large")), tab.agent.context);
  await send("work [context 260000] [limits 40 80]");
  check("the week takes over when it is closer", await see("week 20% left"));
  check("at 250k the reading says so", await see("26% · large"));
  await call("settings_set", { section: "workspace", value: { contextWarnings: false } });
  check("the setting turns the word off", !(await see("large")));
  await call("settings_set", { section: "workspace", value: { contextWarnings: true } });

  for (const mode of ["always", "bigger", "off"]) {
    await call("settings_set", { section: "workspace", value: { taskSteps: mode } });
    tab = await send("[steps?] [plan]");
    check(`steps ${mode}: the agent is told, and the bar follows`, said(tab).at(-1) === `stub: steps ${mode}` && (await see("Write the tests")) === (mode !== "off"), said(tab).at(-1));
  }

  await press("Plan limits");
  check("its menu has both windows", (await see("5 hours")) && (await see("40% used")) && (await see("80% used")));
  console.log(`      ${screenshot("plan-limits")}`);
  await press("Context window");
  check("opening one menu closes the other", (await see("Compact now")) && !(await see("80% used")));
  console.log(`      ${screenshot("context-menu")}`);
  await call("key", { key: "Escape" });
  check("Escape closes the menu", !(await see("Compact now")));

  await call("settings_set", { section: "globalRules", value: "Answer in Greek." });
  tab = await send("first [rules?]");
  check("rules are not repeated in a running conversation", said(tab).at(-1) === "stub: rules not given", said(tab));
  await press("Context window");
  await call("click", { role: "button", text: "Compact now" });
  tab = await until("the compaction", (s) => !active(s).agent.busy && said(active(s)).some((t) => t.includes("compacted")) && active(s));
  check("Compact now compacts, and no reading is shown until there is a real one", !(await see({ role: "button", name: "Context window", exact: true })), tab.agent.context);
  tab = await send("second [context 30000] [rules?]");
  check("the next message brings the rules again", said(tab).at(-1) === "stub: rules given", said(tab));
  check("the next turn shows the new size", await see({ text: "3%", exact: true }), tab.agent.context);
  tab = await send("third [rules?]");
  check("and only that one", said(tab).at(-1) === "stub: rules not given", said(tab));

  await call("open_tab", { cwd: sandbox("status-two") });
  await call("click", { role: "button", name: "Agent", exact: true });
  check("another tab on the account shows its limits", await see("week 20% left"));

  const { entries } = await call("logs");
  const uncaught = entries.filter((l) => l.level.startsWith("un"));
  check("nothing threw", uncaught.length === 0, uncaught);
  await quit();
}, removeStub);
