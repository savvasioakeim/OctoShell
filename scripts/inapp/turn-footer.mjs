// The line under each agent turn: how it ended, when, how long it took. The
// agent is a stub, so no account is used. Needs `npm run test:build`.
import { call, installStub, launch, quit, removeStub, sandbox, screenshot, until } from "../test-bridge/client.mjs";
import { check, scenario } from "./lib.mjs";

const active = (s) => s.tabs.find((t) => t.active);
const idle = (what) => until(what, (s) => !active(s).agent.busy && active(s));
const send = (text) => call("type", { text, submit: true });
const ends = (t) => t.blocks.filter((b) => b.turn);
const see = async (text) => (await call("find", { text })).matches.length > 0;

await scenario(async () => {
  installStub();
  await launch();
  await call("open_tab", { cwd: sandbox("turn-footer") });
  await call("click", { role: "button", name: "Agent", exact: true });

  await send("hello [tool] [wait 1200]");
  check("nothing is said while the turn runs", ends(active(await call("state"))).length === 0);
  let tab = await idle("the first turn");
  let last = tab.blocks.at(-1);
  if (last.text !== "stub: hello [tool] [wait 1200]") throw new Error(`this is not the stub: ${JSON.stringify(tab.blocks)}`);
  check("a finished turn says so under its reply", last.turn?.how === "finished" && last.turn.tools === 1 && last.turn.ms >= 1200 && last.turn.ms < 10_000, last);
  check("the line is on screen", (await see("Finished")) && (await see("1 tool call")));

  await send("breaks [fail]");
  tab = await idle("the failure");
  check("a failed turn says so under its error", tab.blocks.at(-1).turn?.how === "failed" && ends(tab).length === 2, tab.blocks.slice(-2));

  await send("long [tool] [wait 20000]");
  await until("the tool", (s) => active(s).blocks.at(-1).kind === "agentTool");
  await call("click", { role: "button", name: "Stop the agent" });
  tab = await idle("the stop");
  last = tab.blocks.at(-1);
  check("a stopped turn says so, though it ended on a tool", last.kind === "agentTool" && last.turn?.how === "stopped", last);
  await send("/compact");
  tab = await idle("the compaction");
  check("compacting gets no line", !tab.blocks.at(-1).turn && ends(tab).length === 3, tab.blocks.at(-1));
  console.log(`      ${screenshot("turn-footer")}`);

  await quit();
  await launch({ fresh: false });
  await until("the project to come back", (s) => ends(active(s) ?? { blocks: [] }).length === 3);
  check("the lines survive a restart", (await see("Finished")) || (await see("Stopped")));

  const { entries } = await call("logs");
  const uncaught = entries.filter((l) => l.level.startsWith("un"));
  check("nothing threw", uncaught.length === 0, uncaught);
  await quit();
}, removeStub);
