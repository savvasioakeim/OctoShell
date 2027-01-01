// What a restart gives back: the project you were in, its mode, the text you had not
// sent and the messages that waited. The agent is a stub. Needs `npm run test:build`.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { call, installStub, launch, quit, removeStub, sandbox, screenshot, until } from "../test-bridge/client.mjs";
import { check, scenario } from "./lib.mjs";

/** Of the window, from a picture of it. */
const size = () => ((b) => `${b.readUInt32BE(16)}x${b.readUInt32BE(20)}`)(fs.readFileSync(screenshot("restart-size")));
const active = (s) => s.tabs.find((t) => t.active);
const now = async () => active(await call("state"));
const type = (text, more = {}) => call("type", { text, ...more });
const mode = (name) => call("click", { role: "button", name, exact: true });
const ASSISTANT = "Ask about the projects of this chat";
const typingRests = () => new Promise((r) => setTimeout(r, 1500));
const again = async () => {
  await typingRests();
  await quit();
  await launch({ fresh: false });
  return active(await until("the projects to come back", (s) => s.tabs.some((t) => t.active && t.cwd.includes("restart-")) && s));
};

await scenario(async () => {
  installStub();
  await launch();
  await call("open_tab", { cwd: sandbox("restart-one") });
  await call("open_tab", { cwd: sandbox("restart-two") });
  await call("open_tab", { cwd: sandbox("restart-three") });
  await call("click", { text: "restart-two", exact: true });
  await mode("Agent");
  await type("hello", { submit: true });
  const tab = active(await until("a turn", (s) => !active(s).agent.busy && active(s).blocks.length > 1 && s));
  if (tab.blocks.at(-1).text !== "stub: hello") throw new Error(`this is not the stub: ${JSON.stringify(tab.blocks)}`);
  await type("slow [wait 20000]", { submit: true });
  await type("what waited", { submit: true });
  await type("--password hunter2", { submit: true });
  await type("half a thought\nand more");
  await type("for the assistant", { name: ASSISTANT });

  if (process.platform === "win32") {
    execFileSync("powershell", ["-NoProfile", "-Command", `Add-Type 'using System;using System.Runtime.InteropServices;public class W{[DllImport("user32.dll")]public static extern bool SetWindowPos(IntPtr h,IntPtr a,int x,int y,int w,int t,uint f);}'; [W]::SetWindowPos((Get-Process octoshell-test).MainWindowHandle,0,30,20,1120,700,0x14)`]);
    await typingRests();
  }
  const before = size();
  let t = await again();
  check("the window opens in the size it was left in", size() === before && (process.platform !== "win32" || before === "1120x700"), [before, size()]);
  check("it opens the project it was closed on", t.cwd.endsWith("restart-two"), t.cwd);
  check("on the same mode", t.mode === "agent", t.mode);
  check("with the text that was not sent", t.input === "half a thought\nand more", t.input);
  check("the queue is back, but nothing goes by itself", t.agent.queue.join() === "what waited" && !t.agent.busy, t.agent);
  const assistant = async () => (await call("find", { role: "textbox", name: ASSISTANT })).matches[0];
  check("the assistant's text is back too", (await assistant()).value === "for the assistant", await assistant());
  console.log(`      ${screenshot("restart")}`);

  await call("click", { role: "button", text: "Send now" });
  await until("the message that waited", (s) => !active(s).agent.busy && active(s).blocks.at(-1).text === "stub: what waited");
  await type("sent now", { submit: true });
  await until("the next", (s) => !active(s).agent.busy && active(s).blocks.at(-1).text === "stub: sent now");
  await type("--password hunter2");
  t = await again();
  check("what was sent does not come back, nor does a password", t.input === "" && !t.agent.queue.length, t);
  await mode("Shell");
  await type("sleep 6", { submit: true });
  await until("the command", (s) => active(s).busy);
  await type("an answer");
  t = await again();
  check("what was typed to a running command does not come back", t.mode === "shell" && t.input === "", t);

  // The terminals start behind the projects: a command typed before that waits for its own.
  await quit();
  await launch({ fresh: false });
  for (const name of ["restart-two", "restart-three", "restart-one"]) {
    await call("click", { text: name, exact: true });
    await mode("Shell");
    await type(`echo early-${name}`, { submit: true });
  }
  const ran = (s) => s.tabs.filter((x) => x.blocks.some((b) => b.command === `echo early-${x.name}` && b.status === "success" && b.output.includes(`early-${x.name}`)));
  const done = await until("all three commands", (s) => ran(s).length === 3 && s);
  check("a command typed right after the start runs, in every project", ran(done).length === 3);

  const { entries } = await call("logs");
  const uncaught = entries.filter((l) => l.level.startsWith("un"));
  check("nothing threw", uncaught.length === 0, uncaught);
  await quit();
}, removeStub);
