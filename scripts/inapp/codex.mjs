// Codex over ACP: a message reaches it while it works, and Stop ends its turn without
// losing the conversation. The adapter is a stub, so no account is used. Needs
// `npm run test:build`.
import { call, installCodexStub, installStub, launch, quit, removeStub, sandbox, screenshot, sleep, until } from "../test-bridge/client.mjs";
import { appears, check, scenario } from "./lib.mjs";

const active = (s) => s.tabs.find((t) => t.active);
const send = (text, now) => (now ? call("type", { text }).then(() => call("key", { key: "Ctrl+Enter" })) : call("type", { text, submit: true }));
const texts = (t) => t.blocks.filter((b) => b.kind === "agentText").map((b) => `${b.role === "user" ? "> " : ""}${b.text}`);
const idle = (what, ms = 30_000) => until(what, (s) => !active(s).agent.busy && !active(s).agent.queue.length && active(s), { ms });
const said = (what, text) => until(what, (s) => texts(active(s)).some((t) => t.includes(text)) && active(s));
const last = (t, n) => texts(t).slice(-n);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

await scenario(async () => {
  installStub();
  installCodexStub();
  await launch();
  await call("open_tab", { cwd: sandbox("codex") });
  await call("click", { role: "button", name: "Agent", exact: true });
  await call("click", { role: "button", name: "Agent provider (CLI)" });
  await call("click", { role: "button", name: "Codex", exact: true });
  await send("hello");
  let tab = await idle("the first turn");
  if (!last(tab, 1)[0].endsWith("turn 1: hello")) throw new Error(`this is not the stub: ${JSON.stringify(last(tab, 2))}`);

  await send("build it [wait 9000]");
  await said("the turn to begin", "turn 2");
  await send("and make it blue", true);
  tab = await said("the message to be read", "read: and make it blue");
  check("a message sent now is read while it works", tab.agent.busy && !tab.agent.queue.length, tab.agent);
  console.log(`      ${screenshot("codex-steer")}`);
  await send("first");
  await send("second");
  check("others wait as before", same(active(await call("state")).agent.queue, ["first", "second"]));
  await call("click", { role: "button", text: "Send now", nth: 1 });
  await said("the second to be read", "read: second");
  tab = await idle("the queue to run");
  check("in the order things happened, in one turn", same(last(tab, 8), ["> build it [wait 9000]", "turn 2: build it [wait 9000]", "> and make it blue", "read: and make it blue", "> second", "read: second", "> first", "turn 3: first"]), last(tab, 9));

  await send("long [wait 30000]");
  await said("it to begin", "turn 4");
  await call("click", { role: "button", name: "Stop the agent" });
  await idle("Stop");
  await send("where were we");
  tab = await idle("the turn after Stop");
  check("Stop keeps the conversation", last(tab, 1)[0] === "turn 5: where were we", last(tab, 2));

  await send("stubborn [refuse] [wait 30000]");
  await said("it to begin", "turn 6");
  await send("instead", true);
  tab = await idle("the message it refused");
  check("one it refuses ends the turn and goes next", same(last(tab, 2), ["> instead", "turn 7: instead"]), last(tab, 3));

  await send("careful [ask]");
  await appears("rm things");
  await call("click", { role: "button", name: "Stop the agent" });
  await idle("Stop while it asks");
  await send("still there");
  tab = await idle("the turn after it asked");
  check("Stop answers what it was asking", last(tab, 1)[0] === "turn 9: still there", last(tab, 2));

  await send("deaf [deaf] [wait 60000]");
  await said("it to begin", "turn 10");
  await call("click", { role: "button", name: "Stop the agent" });
  await sleep(500);
  await idle("an agent that does not hear Stop", 20_000);
  await send("anew");
  tab = await idle("a new conversation");
  check("one that does not hear Stop is ended, and starts anew", last(tab, 1)[0].endsWith("turn 1: anew"), last(tab, 2));

  const { entries } = await call("logs");
  const uncaught = entries.filter((l) => l.level.startsWith("un"));
  check("nothing threw", uncaught.length === 0, uncaught);
  await quit();
}, removeStub);
