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
  // The enlarged one is the last: the feed's own is still behind it.
  const large = async () => (await matches({ role: "img", name: "diagram", exact: true })).at(-1);
  const near = (a, b) => Math.abs(a - b) < 2;
  const fits = (await large()).box;
  const id = (await large()).id;
  const tool = (name) => call("click", { role: "button", name, exact: true });
  await call("wheel", { id, by: -200, x: 0.25, y: 0.25 });
  await call("wheel", { id, by: -200, x: 0.25, y: 0.25 });
  await call("wheel", { id, by: -200, x: 0.25, y: 0.25 });
  let now = (await large()).box;
  check("the wheel zooms in", now.width > fits.width * 3, { fits, now });
  await tool("Fit to window");
  now = (await large()).box;
  check("Fit to window undoes it", near(now.width, fits.width) && near(now.x, fits.x) && near(now.y, fits.y), { fits, now });

  await call("click", { id });
  const clicked = (await large()).box;
  check("a click on it zooms in too", clicked.width > fits.width * 2, { fits, clicked });
  const before = clicked;
  const point = { x: before.x + before.width / 2, y: before.y + before.height / 2 };
  await call("wheel", { id, by: -100 });
  now = (await large()).box;
  check("what is under the pointer stays there", near(now.x + now.width / 2, point.x) && near(now.y + now.height / 2, point.y), { before, now });
  console.log(`      ${screenshot("pictures-zoomed")}`);
  // It is wide and low, so up and down there is nowhere to go.
  await call("drag", { id, dx: 40, dy: 30 });
  const moved = (await large()).box;
  check("a drag moves it, and does not close or zoom", near(moved.x - now.x, 40) && near(moved.y, now.y) && near(moved.width, now.width), { now, moved });
  await call("key", { id, key: "ArrowRight" });
  check("so do the arrow keys", near((await large()).box.x, moved.x - 60), { moved, now: (await large()).box });
  await call("wheel", { id, by: -200 });
  const tall = (await large()).box;
  await call("drag", { id, dx: 0, dy: 30 });
  check("once it is taller than the window it moves up and down too", near((await large()).box.y - tall.y, 30), { tall, now: (await large()).box });
  await call("key", { id, key: "0" });
  await call("key", { id, key: "=" });
  check("the + key zooms in", near((await large()).box.width, fits.width * 1.25), (await large()).box);
  await call("key", { id, key: "-" });
  await call("key", { id, key: "-" });
  check("the - key zooms out, no further than what fits", near((await large()).box.width, fits.width), (await large()).box);

  await call("key", { id, key: "=" });
  await tool("Close picture");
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
