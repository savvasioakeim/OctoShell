// A server that finds its port taken stops nothing by itself: it says who has the
// port, and asks. Needs `npm run test:build`.
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { call, installStub, launch, removeStub, sandbox, screenshot, sleep } from "../test-bridge/client.mjs";
import { appears, check, scenario } from "./lib.mjs";

const SERVER = `const port = Number(process.argv[2] || process.env.PORT);
require("http").createServer((_, r) => r.end(process.pid + " " + process.cwd())).listen(port, process.argv[3], () => console.log("on http://localhost:" + port));`;
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, () => { const { port } = s.address(); s.close(() => r(port)); }); });
/** Who answers on a port: its process and folder. */
const who = (port) => new Promise((done) => {
  const req = http.get({ host: "localhost", port, agent: false, timeout: 3000 }, (res) => {
    let text = "";
    res.on("data", (d) => (text += d)).on("end", () => {
      const [pid, ...dir] = text.split(" ");
      done({ pid: Number(pid), dir: path.basename(dir.join(" ")) });
    });
  });
  req.on("timeout", () => req.destroy()).on("error", () => done(null));
});
const comes = async (fn) => {
  for (let i = 0; i < 100; i++, await sleep(200)) if (await fn()) return true;
  return false;
};
const there = async (query) => (await call("find", query)).matches.length > 0;
const click = (name) => call("click", { role: "button", name, exact: true });
const asks = (port) => comes(() => there({ text: `Port ${port} is in use`, exact: true }));
const others = [];

await scenario(async () => {
  const root = sandbox("ports");
  const project = (name, env, dev = "node server.js") => {
    const dir = path.join(root, name);
    mkdirSync(path.join(dir, "node_modules", "x"), { recursive: true });
    writeFileSync(path.join(dir, "server.js"), SERVER);
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ scripts: { dev } }));
    if (env) writeFileSync(path.join(dir, ".env"), env);
    return dir;
  };
  /** A server OctoShell knows nothing about. */
  const outside = async (port, host) => {
    const child = spawn(process.execPath, [path.join(root, "red", "server.js"), String(port), ...(host ? [host] : [])], { cwd: root, stdio: "ignore" });
    others.push(child);
    if (!(await comes(async () => (await who(port))?.pid === child.pid))) throw new Error(`nothing came up on ${port}`);
    return child;
  };
  const alive = (child) => child.exitCode === null && child.signalCode === null;
  const openServer = async (name) => {
    await call("click", { text: "Projects", exact: true });
    await call("click", { text: name, exact: true, button: "right" });
    await call("click", { text: "▶ Open dev server", exact: true });
  };

  const port = await freePort();
  const red = project("red", `PORT=${port}`);
  const blue = project("blue", `PORT=${port}`);
  // On IPv6 only, as most Node servers are for `localhost`.
  const mine = await outside(port, "::1");

  installStub();
  await launch();
  for (const cwd of [red, blue]) await call("open_tab", { cwd });

  await openServer("red");
  check("a taken port is asked about, with who has it", (await asks(port)) && (await appears(`PID ${mine.pid}`)));
  console.log(`      ${screenshot("ports-busy")}`);
  await click("Cancel");
  await sleep(500);
  check("Cancel leaves it running", alive(mine) && (await who(port))?.pid === mine.pid);

  await call("select_tab", { tab: "red" });
  await call("click", { role: "button", name: "Agent", exact: true });
  await call("type", { text: "go [server]", submit: true });
  check("an agent is told that only you can stop it", (await appears("only the user can stop it")) && alive(mine));
  check("and no window opens over your work", !(await there({ role: "dialog" })));

  await call("click", { text: "Services", exact: true });
  check("the Services panel says it too", await appears("What to do"));
  await call("click", { role: "button", name: "What to do", nth: 0 });
  await asks(port);
  await click("Stop it and start");
  check("told to, it stops that one and starts yours", (await comes(async () => (await who(port))?.dir === "red")) && !alive(mine));

  await openServer("blue");
  check("another project's server is asked about too, by its folder", (await asks(port)) && (await appears(`the server in ${red}`)));
  await click("Cancel");
  const first = await who(port);
  check("and stays", first?.dir === "red");
  await openServer("red");
  check("an older copy from the same folder is replaced without asking", (await comes(async () => { const w = await who(port); return w?.dir === "red" && w.pid !== first.pid; })) && !(await there({ role: "dialog" })));

  await openServer("blue");
  await asks(port);
  await click("Stop it and start");
  check("told to, it gives way", await comes(async () => (await who(port))?.dir === "blue"));

  // A project that names no port: 3000 is our guess. Its server uses another one.
  await outside(3000).catch(() => {}); // or the one that this machine already has there
  const own = await freePort();
  await call("open_tab", { cwd: project("green", null, `node server.js ${own}`) });
  await openServer("green");
  const on3000 = await who(3000);
  check("a guessed port says that it is a guess", (await asks(3000)) && (await appears("is a guess")));
  await call("click", { role: "button", name: "start it anyway" });
  check("and can be started anyway", (await comes(async () => (await who(own))?.dir === "green")) && Object.is((await who(3000))?.pid, on3000?.pid)); // NaN when it is not one of ours

  const last = await outside(await freePort());
  const lastPort = Number(last.spawnargs[2]);
  await call("click", { text: "Ports", exact: true });
  const kill = { role: "button", name: `Kill the process on :${lastPort}` };
  await comes(() => there(kill));
  await call("click", kill);
  check("the Ports panel asks before it stops what is not ours", (await appears(`Stop what is using port ${lastPort}?`)) && alive(last));
  console.log(`      ${screenshot("ports-kill")}`);
  await click("Stop it");
  check("then stops it", await comes(() => !alive(last)));
  const ours = { role: "button", name: `Kill the process on :${port}` };
  await comes(() => there(ours));
  await call("click", ours);
  check("a server of ours goes with one click", (await comes(async () => !(await who(port)))) && !(await there({ role: "dialog" })));
}, () => {
  removeStub();
  for (const c of others) c.kill();
});
