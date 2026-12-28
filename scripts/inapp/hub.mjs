// The main hub: into the coding workspace and back, with the agents at work
// meanwhile. The agent is a stub. Needs `npm run test:build`.
import { call, installStub, launch, quit, removeStub, sandbox, screenshot, sleep, until } from "../test-bridge/client.mjs";
import { appears, check, scenario } from "./lib.mjs";

const active = (s) => s.tabs.find((t) => t.active);
const has = async (what) => (await call("find", typeof what === "string" ? { text: what } : what)).matches.length > 0;
const opened = async () => (await call("state")).tabs.some((t) => t.name === "hub");
const HUB = { role: "button", name: "Main hub", exact: true };
const CODING = { role: "button", name: "Open Coding", exact: true };
const INPUT = { role: "button", name: "Agent", exact: true };

await scenario(async () => {
  installStub();
  await launch();
  check("the way back is over the coding workspace", await appears(HUB));
  await call("click", HUB);
  check("it leads to the hub, with nothing of the workspace on screen", (await appears(CODING)) && !(await has(HUB)) && !(await has(INPUT)));
  check("the card says there is no project", await appears("No projects yet"));

  await call("click", CODING);
  await call("open_tab", { cwd: sandbox("hub") });
  await call("click", INPUT);
  await call("type", { text: "a long job [wait 6000]", submit: true });
  await until("the agent at work", (s) => active(s).agent.busy);
  await call("type", { text: "half a thought" });
  await call("click", HUB);
  check("the card says who is at work", await appears("1 working"));
  console.log(`      ${screenshot("hub")}`);
  await call("key", { key: "Ctrl+w", force: true });
  await sleep(500);
  check("Ctrl+W closes nothing from the hub", await opened(), (await call("state")).tabs.map((t) => [t.name, t.cwd]));
  const done = await until("the end of the turn", (s) => !active(s).agent.busy && active(s));
  check("the turn ends behind the hub", done.blocks.at(-1).text === "stub: a long job [wait 6000]", done.blocks);
  check("and the card says so", (await appears("no agent at work")) && (await has("1 done")) && !(await has("with an error")));
  check("a workspace that is not ready can't be opened", (await has("Coming soon")) && !(await has({ role: "button", name: "Unreal Engine" })));

  await call("click", CODING);
  check("the workspace is as it was left", (await appears("stub: a long job")) && active(await call("state")).input === "half a thought");
  const page = await call("find", { role: "textbox" });
  check("with the keyboard in the input", page.matches.some((m) => m.flags.includes("focused")), page.matches);
  console.log(`      ${screenshot("hub-coding")}`);

  const box = (say) => ({ role: "button", name: `Coding: ${say}`, exact: true });
  check("a project that was opened is no news any more", await appears(box("no agent at work")));
  await call("type", { text: "go wrong [wait 3000] [fail]", submit: true });
  check("the line over the middle column counts who is at work", await appears(box("1 working")));
  await call("click", HUB);
  check("an agent that failed meanwhile is on the card", await appears("1 with an error"));
  await call("click", CODING);
  check("until its project is opened", await appears(box("no agent at work")));

  // Whichever column is in the middle has the button, and moving them rebuilds none.
  await call("settings_set", { section: "appearance", value: { columns: ["projects", "orchestrator", "work"] } });
  await sleep(300);
  check("another order keeps the button", (await call("find", HUB)).matches.length === 1 && (await has("stub: a long job")));
  console.log(`      ${screenshot("hub-order")}`);

  await quit();
  await launch({ fresh: false });
  check("it opens again in the workspace", (await appears(HUB)) && !(await has(CODING)));
  await call("click", HUB);
  await appears(CODING);
  await quit();
  await launch({ fresh: false });
  check("or in the hub, if closed there", (await appears(CODING)) && !(await has(HUB)));

  // The profile of someone from before the hub.
  await call("storage_set", { key: "octoshell.openWorkspace", value: "" });
  await quit();
  await launch({ fresh: false });
  check("someone with projects from before the hub starts in the workspace", (await appears(HUB)) && !(await has(CODING)));
  // The same key does its work where the project is on screen.
  await call("key", { key: "Ctrl+w", force: true });
  await until("the project closed", (s) => !s.tabs.some((t) => t.name === "hub"));
  check("Ctrl+W still closes a project in the workspace", !(await opened()));
  const uncaught = (await call("logs")).entries.filter((l) => l.level.startsWith("un"));
  check("nothing threw", !uncaught.length, uncaught);
}, removeStub);
