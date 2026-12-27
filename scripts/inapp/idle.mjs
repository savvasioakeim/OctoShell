// A long conversation that nobody goes on with is compacted before Claude lets go
// of it, when Settings says so. Needs `npm run test:build`.
import { call, installStub, launch, removeStub, sandbox, screenshot, sleep, until } from "../test-bridge/client.mjs";
import { appears, check, scenario } from "./lib.mjs";

const active = (s) => s.tabs.find((t) => t.active);
const compactions = (t) => t.blocks.filter((b) => b.kind === "agentText" && b.text.includes("compacted by OctoShell")).length;
const send = async (text) => {
  await call("type", { text, submit: true });
  await until(`"${text}" to end`, (s) => !active(s).agent.busy && active(s).blocks.some((b) => b.text === `stub: ${text}`));
};
/** What a wait of 54 minutes takes here. */
const WAIT = 1500;
const waits = async (text) => {
  const before = compactions(active(await call("state")));
  await send(text);
  await sleep(WAIT + 1500);
  return compactions(active(await call("state"))) === before;
};

await scenario(async () => {
  installStub();
  await launch();
  await call("long_waits", { ms: WAIT });
  await call("open_tab", { cwd: sandbox("idle") });
  await call("click", { role: "button", name: "Agent", exact: true });

  check("it is off until you turn it on", await waits("one [context 260000] [limits 10 20]"));
  await call("settings_set", { section: "workspace", value: { idleCompact: true } });
  check("a short conversation is left alone", await waits("two [context 150000]"));
  check("one that Claude keeps for 5 minutes too", await waits("three [context 260000] [5m]"));
  check("and one on a plan that is nearly used up", await waits("four [context 260000] [limits 10 85]"));

  await send("five [context 260000] [limits 10 20]");
  const tab = await until("the compaction", (s) => compactions(active(s)) === 1 && !active(s).agent.busy && active(s));
  check("a long one is compacted, and says who did it", await appears("compacted by OctoShell"));
  check("with no message of yours that you did not write", !tab.blocks.some((b) => b.text === "/compact"));
  console.log(`      ${screenshot("idle-compact")}`);
  await sleep(WAIT + 1500);
  check("once", compactions(active(await call("state"))) === 1);
  await call("settings_set", { section: "globalRules", value: "Answer in Greek." });
  await call("type", { text: "six [rules?]", submit: true });
  check("the next message brings the rules again", await appears("stub: rules given"));

  await call("click", { role: "button", name: "Settings" });
  await call("click", { text: "Workspace & Git", exact: true });
  check("the switch is in Settings", await appears("Compact a conversation you left"));
}, removeStub);
