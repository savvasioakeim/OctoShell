// "While you were away": what the agents did, on coming back to the window. The
// agent is a stub, so no account is used. Needs `npm run test:build`.
import { call, installStub, launch, quit, removeStub, sandbox, screenshot, until } from "../test-bridge/client.mjs";
import { appears, check, scenario } from "./lib.mjs";

const active = (s) => s.tabs.find((t) => t.active);
const idle = (what) => until(what, (s) => !active(s).agent.busy && active(s));
const see = async (text) => (await call("find", { text })).matches.length > 0;
const back = (minutes) => call("come_back", { minutes });
const TITLE = "While you were away";

await scenario(async () => {
  installStub();
  await launch();
  const first = (await call("open_tab", { cwd: sandbox("away-one") })).tab;
  await call("click", { role: "button", name: "Agent", exact: true });
  await back(20);
  check("nothing happened, so no card", !(await see(TITLE)));

  await call("type", { text: "first job", submit: true });
  const tab = await idle("the first turn");
  if (tab.blocks.at(-1).text !== "stub: first job") throw new Error(`this is not the stub: ${JSON.stringify(tab.blocks)}`);
  await call("type", { text: "second job [fail]", submit: true });
  await idle("the failure");
  await call("open_tab", { cwd: sandbox("away-two") });

  await back(10);
  check("ten minutes are not away", !(await see(TITLE)));
  await back(20);
  check("coming back shows the card", await appears(TITLE));
  check("with how long it was, and how each turn ended", (await see("20 min")) && (await see("stub: first job")) && (await see("told to fail")));
  console.log(`      ${screenshot("away")}`);
  await call("key", { key: "Escape" });
  check("Escape closes it", !(await see(TITLE)));

  await back(20);
  await appears(TITLE);
  await call("click", { role: "button", name: `Open ${first.name}`, exact: true });
  await until("the tab", (s) => s.activeTab === first.id);
  check("a tab's name opens it and closes the card", !(await see(TITLE)));

  await call("settings_set", { section: "notifications", value: { awayCard: false } });
  await back(20);
  check("the setting turns it off", !(await see(TITLE)));

  const { entries } = await call("logs");
  const uncaught = entries.filter((l) => l.level.startsWith("un"));
  check("nothing threw", uncaught.length === 0, uncaught);
  await quit();
}, removeStub);
