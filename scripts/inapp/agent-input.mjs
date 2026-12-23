// Sending messages to an agent that is already working, getting earlier ones
// back with Up and Down, and pasting a screenshot. The agent is a stub, so no
// account is used. Needs `npm run test:build`.
import fs from "node:fs";
import { call, installStub, launch, quit, removeStub, sandbox, screenshot, until } from "../test-bridge/client.mjs";
import { check, scenario } from "./lib.mjs";

const active = (s) => s.tabs.find((t) => t.active);
const said = (t, role) => t.blocks.filter((b) => b.kind === "agentText" && b.role === role).map((b) => b.text);
const idle = (what) => until(what, (s) => !active(s).agent.busy && active(s));
const send = (text) => call("type", { text, submit: true });
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const input = async () => active(await call("state")).input;

await scenario(async () => {
  installStub();
  const cwd = fs.realpathSync.native(sandbox("agent-input"));
  await launch();
  await call("open_tab", { cwd });
  await call("click", { role: "button", name: "Agent", exact: true });

  // Nothing below may reach a real CLI, so the first turn proves the stub is it.
  await send("hello");
  let tab = await idle("the first turn");
  if (!same(said(tab, "assistant"), ["stub: hello"])) throw new Error(`this is not the stub: ${JSON.stringify(tab.blocks)}`);

  await send("one [wait 2500]");
  await send("two");
  await send("three");
  await call("type", { text: "half a thought" });
  tab = active(await call("state"));
  check("messages to a working agent wait in order", same(tab.agent.queue, ["two", "three"]) && tab.agent.busy, tab.agent);
  console.log(`      ${screenshot("agent-queue")}`);
  tab = await idle("the queue to run");
  check("the turn finishes, then each message runs", same(said(tab, "assistant").slice(1), ["stub: one [wait 2500]", "stub: two", "stub: three"]), said(tab, "assistant"));
  check("a queued turn leaves the unsent text alone", tab.input === "half a thought", tab.input);

  await send("slow [wait 20000]");
  await send("later");
  await call("type", { text: "now" });
  await call("key", { key: "Ctrl+Enter" });
  tab = await idle("the interrupt");
  check("Ctrl+Enter ends the turn and goes first", same(said(tab, "assistant").slice(-2), ["stub: now", "stub: later"]) && !said(tab, "assistant").some((t) => t.includes("slow")), said(tab, "assistant"));

  await send("breaks [wait 1500] [fail]");
  await send("follow-up");
  tab = await idle("the failure");
  check("after a failed turn the queue waits for you", same(tab.agent.queue, ["follow-up"]) && !said(tab, "assistant").includes("stub: follow-up"), tab.agent);
  await call("click", { role: "button", text: "Send now" });
  tab = await idle("the held message");
  check("and Send now sends it", said(tab, "assistant").includes("stub: follow-up") && !tab.agent.queue.length, tab.agent);

  await send("long [wait 20000]");
  await send("typo");
  await call("click", { role: "button", text: "Edit", exact: true });
  check("Edit takes a message back", (await input()) === "typo" && !active(await call("state")).agent.queue.length);
  await send("kept");
  await call("click", { role: "button", name: "Stop the agent" });
  tab = await idle("the stop");
  check("Stop does not start the next message", same(tab.agent.queue, ["kept"]), tab.agent);
  await call("click", { role: "button", name: "Remove from the queue" });

  await call("settings_set", { section: "workspace", value: { whileAgentWorks: "interrupt" } });
  await send("slow2 [wait 20000]");
  await send("takes over");
  tab = await idle("the takeover");
  check("with the setting on interrupt, Enter takes over", said(tab, "assistant").at(-1) === "stub: takes over", said(tab, "assistant"));

  await send("--password hunter2 is wrong");
  await idle("the secret");
  await call("type", { text: "draft" });
  await call("key", { key: "ArrowUp" });
  await call("key", { key: "ArrowUp" });
  check("Up brings back earlier messages", (await input()) === "takes over", await input());
  await call("key", { key: "ArrowDown" });
  await call("key", { key: "ArrowDown" });
  check("Down returns to the unsent text", (await input()) === "draft", await input());
  await call("type", { text: "first line\nsecond line" });
  const up = await call("key", { key: "ArrowUp" });
  check("Up inside a longer message only moves the caret", (await input()) === "first line\nsecond line" && !up.handled, up);

  await call("type", { text: "what is this" });
  await call("paste", { image: true });
  await until("the picture to attach", async () => (await call("find", { text: "image.png" })).matches.length);
  console.log(`      ${screenshot("agent-paste")}`);
  await call("key", { key: "Enter" });
  tab = await idle("the picture's turn");
  const file = said(tab, "user").at(-1).match(/^what is this "?(.+?image\.png)"?$/)?.[1];
  check("a pasted screenshot is sent as a file that exists", file && fs.existsSync(file) && fs.statSync(file).size > 0, said(tab, "user").at(-1));
  const withText = await call("paste", { image: true, text: "cells" });
  check("a copy that also holds text is not taken as a picture", withText.handled === false, withText);

  await quit();
  await launch({ fresh: false });
  await until("the project to come back", (s) => active(s)?.cwd);
  await call("click", { role: "button", name: "Agent", exact: true });
  await call("key", { key: "ArrowUp" });
  await call("key", { key: "ArrowUp" });
  check("history survives a restart, without the secret", (await input()) === "takes over", await input());

  const { entries } = await call("logs");
  const uncaught = entries.filter((l) => l.level.startsWith("un"));
  check("nothing threw", uncaught.length === 0, uncaught);
  await quit();
}, removeStub);
