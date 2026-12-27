// The dev servers that ran when OctoShell closed are offered when it opens again.
// Needs `npm run test:build`.
import { mkdirSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { call, installStub, kill, launch, quit, removeStub, sandbox, screenshot, sleep } from "../test-bridge/client.mjs";
import { appears, check, scenario } from "./lib.mjs";

const SERVER = `require("http").createServer((_, r) => r.end("ok")).listen(process.env.PORT, () => console.log("on http://localhost:" + process.env.PORT));`;
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, () => { const { port } = s.address(); s.close(() => r(port)); }); });
const answers = (port) => new Promise((done) => {
  const req = http.get({ host: "localhost", port, agent: false, timeout: 3000 }, (res) => { res.resume(); done(true); });
  req.on("timeout", () => req.destroy()).on("error", () => done(false));
});
const comes = async (fn) => {
  for (let i = 0; i < 100; i++, await sleep(200)) if (await fn()) return true;
  return false;
};
const there = async (query) => (await call("find", query)).matches.length > 0;
const click = (name) => call("click", { role: "button", name, exact: true });
const TITLE = { text: "Start your dev servers again?", exact: true };
const asks = () => comes(() => there(TITLE));
/** Whether nothing was asked, once the projects are back and had time to. */
const quiet = async () => { await comes(() => there({ text: "red", exact: true })); await sleep(3000); return !(await there(TITLE)); };
const down = (...ports) => comes(async () => !(await Promise.all(ports.map(answers))).some(Boolean));

await scenario(async () => {
  const root = sandbox("servers");
  const make = async (name) => {
    const dir = path.join(root, name);
    const port = await freePort();
    mkdirSync(path.join(dir, "node_modules", "x"), { recursive: true });
    writeFileSync(path.join(dir, "server.js"), SERVER);
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ scripts: { dev: "node server.js" } }));
    writeFileSync(path.join(dir, ".env"), `PORT=${port}`);
    return { dir, port, name };
  };
  const openServer = async ({ name, port }) => {
    await call("click", { text: "Projects", exact: true });
    await call("click", { text: name, exact: true, button: "right" });
    await call("click", { text: "▶ Open dev server", exact: true });
    if (!(await comes(() => answers(port)))) throw new Error(`${name} did not start`);
  };
  const [red, blue] = [await make("red"), await make("blue")];
  const again = () => launch({ fresh: false });

  installStub();
  await launch();
  for (const p of [red, blue]) await call("open_tab", { cwd: p.dir });
  for (const p of [red, blue]) await openServer(p);

  await quit();
  check("closing OctoShell stops them", await down(red.port, blue.port));
  await again();
  check("when it opens, it asks", await asks());
  check("and starts nothing by itself", !(await answers(red.port)) && !(await answers(blue.port)));
  console.log(`      ${screenshot("servers-ask")}`);

  await quit();
  await again();
  check("closed without an answer, it asks again", await asks());
  await call("click", { role: "checkbox", name: "blue" });
  await click("Start");
  check("it starts the ones you pick", (await comes(() => answers(red.port))) && !(await answers(blue.port)));
  await call("click", { text: "Services", exact: true });
  check("the other one is in Services, stopped", (await there({ role: "button", name: "Clear" })) && (await there({ role: "button", name: "Stop", exact: true })));
  console.log(`      ${screenshot("servers-panel")}`);
  // It is not the app's normal end, so nothing gets the chance to write.
  kill();
  await down(red.port);
  await again();
  check("after a crash too, only for what ran", (await asks()) && (await there({ role: "checkbox", name: "red" })) && !(await there({ role: "checkbox", name: "blue" })));
  await click("Not now");
  await sleep(500);
  await quit();
  await again();
  check("Not now is the end of it", await quiet());

  await openServer(red);
  await call("click", { text: "Services", exact: true });
  await call("click", { role: "button", name: "Stop", exact: true });
  await down(red.port);
  await quit();
  await again();
  check("a server you stopped is not offered", await quiet());

  await openServer(red);
  await call("settings_set", { section: "system", value: { devServers: "restart" } });
  await quit();
  await again();
  check("set to, it starts them without asking", (await comes(() => answers(red.port))) && !(await there(TITLE)));
  await call("settings_set", { section: "system", value: { devServers: "stop" } });
  await quit();
  await again();
  check("or leaves them stopped", (await quiet()) && !(await answers(red.port)));
  await call("click", { role: "button", name: "Settings" });
  await call("click", { text: "System & Database", exact: true });
  check("Settings has the choice", await appears("Dev servers that were running"));
  console.log(`      ${screenshot("servers-settings")}`);
}, removeStub);
