// Pictures and diagrams in replies. The agent is a stub, so no account is used.
// Needs `npm run test:build`.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { call, installStub, launch, quit, removeStub, sandbox, screenshot, until } from "../test-bridge/client.mjs";
import { appears, check, scenario } from "./lib.mjs";

const active = (s) => s.tabs.find((t) => t.active);
const matches = async (query) => (await call("find", query)).matches;
const enlarge = (name) => ({ role: "button", name: `Enlarge ${name}`, exact: true });

await scenario(async () => {
  installStub();
  await launch();
  const cwd = sandbox("pictures");
  mkdirSync(path.join(cwd, "docs"), { recursive: true });
  writeFileSync(path.join(cwd, "docs", "my chart.svg"), `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="80"><rect width="200" height="80" fill="teal"/></svg>`);
  await call("open_tab", { cwd });
  await call("click", { role: "button", name: "Agent", exact: true });
  await call("type", { text: "[pictures]", submit: true });
  await until("the reply", (s) => !active(s).agent.busy && active(s).blocks.at(-1)?.text?.endsWith("The end."));

  const shown = async (query) => {
    for (let i = 0; i < 40; i++) {
      if ((await matches(query)).length) return true;
      await new Promise((r) => setTimeout(r, 250));
    }
    return false;
  };
  check("a picture of the project is shown", await shown(enlarge("from the project")));
  check("a tool's picture is shown", await shown(enlarge("picture from Screenshot")));
  check("one that is missing says so", await appears("not there (this picture can't be shown)"));
  const links = (await matches({ role: "link" })).map((m) => m.name);
  check("one on the web is a link", links.includes("elsewhere") && !(await matches(enlarge("elsewhere"))).length, links);
  check("a diagram is drawn", await shown(enlarge("diagram")));
  check("a broken one shows its code and says so", (await appears("This diagram can't be drawn.")) && (await matches({ text: "nonsense" })).length > 0);
  check("only the good one is drawn", (await matches(enlarge("diagram"))).length === 1);
  console.log(`      ${screenshot("pictures")}`);

  await call("click", enlarge("diagram"));
  check("a click enlarges it", await shown({ role: "button", name: "Close picture", exact: true }));
  console.log(`      ${screenshot("pictures-large")}`);
  await call("click", { role: "button", name: "Close picture", exact: true });
  const closed = async () => (await matches({ role: "button", name: "Close picture", exact: true })).length === 0;
  check("its button closes it", await closed());

  await quit();
  await launch({ fresh: false });
  check("after a restart the tool's picture is still there", await shown(enlarge("picture from Screenshot")));
  const { entries } = await call("logs");
  const uncaught = entries.filter((l) => l.level.startsWith("un"));
  check("nothing threw", uncaught.length === 0, uncaught);
  await quit();
}, removeStub);
