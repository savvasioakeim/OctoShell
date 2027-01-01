// Sign-ins for tests: the user signs in once, and agents find it signed in, also after the
// browser was closed. The browser is the real one, and this script types in it as the user
// would. The app's cookie ends with the browser, as in many apps. Needs `npm run test:build`.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { CACHE, OBS_SETTINGS, call, installStub, launch, removeStub, sandbox, screenshot, sleep, until } from "../test-bridge/client.mjs";
import { browserWindows, startObs } from "../test-bridge/obs-stub.mjs";
import { appears, check, scenario } from "./lib.mjs";

let session = "first";
const server = http.createServer((q, r) => {
  const { pathname, searchParams } = new URL(q.url, "http://x");
  r.setHeader("content-type", "text/html");
  if (pathname === "/enter" && searchParams.get("code") === "246810") {
    r.writeHead(302, { "set-cookie": `session=${session}; HttpOnly; SameSite=Lax; Path=/`, location: "/" });
    return r.end();
  }
  const inside = q.headers.cookie?.includes(`session=${session}`);
  r.end(inside ? "<title>App</title><h1>Welcome Anna</h1><button>Orders</button>" : "<title>App</title><h1>Who are you?</h1><form action=/enter><label>Code from your email <input name=code></label><button>Enter</button></form>");
});
await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
const url = `http://127.0.0.1:${server.address().port}/`;

const button = (name) => ({ role: "button", name, exact: true });
const active = (s) => s.tabs.find((t) => t.active);
const send = async (text) => {
  const n = active(await call("state")).blocks.length;
  await call("type", { text, submit: true });
  return async () => {
    const { text: said } = (await until(`the answer to ${text}`, (s) => !active(s).agent.busy && active(s).blocks.length > n && active(s).blocks.at(-1).text?.startsWith("stub: ") && active(s), { ms: 90_000 })).blocks.at(-1);
    return JSON.parse(said.slice(said.indexOf("{")));
  };
};
const ask = async (op, args = {}) => (await send(`[do ${op} ${JSON.stringify(args)}]`))();
const has = (r, words) => JSON.stringify(r ?? "").includes(words);

/** Type the code in the window that is open, as the user. */
async function enterCode() {
  for (const end = Date.now() + 20_000; Date.now() < end; await sleep(200)) {
    const root = path.join(CACHE, "browsers");
    // That of the sign-in has the longer name: the visitor's can be open too.
    for (const dir of (fs.existsSync(root) ? fs.readdirSync(root) : []).sort((a, b) => b.length - a.length).slice(0, 1)) {
      try {
        const [port] = fs.readFileSync(path.join(root, dir, "DevToolsActivePort"), "utf8").split("\n");
        const page = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === "page" && t.url === url && t.title === "App");
        if (!page) continue;
        const ws = new WebSocket(page.webSocketDebuggerUrl);
        await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no; });
        const said = await new Promise((ok) => {
          ws.onmessage = (m) => ok(JSON.parse(m.data));
          ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression: "const f = document.forms[0]; if (f) { f.code.value = '246810'; f.submit(); } !!f", returnByValue: true } }));
        });
        ws.close();
        if (said.result.result.value) return await sleep(700);
      } catch { /* closed, or not yet open */ }
    }
  }
  throw new Error("no window asks for the code");
}

let obs;
await scenario(async () => {
  obs = await startObs(OBS_SETTINGS, sandbox("videos"));
  if (process.platform === "win32") obs.more = browserWindows;
  installStub();
  await launch();
  await call("open_tab", { cwd: sandbox("shop") });
  await call("click", button("Agent"));
  await call("click", button("Media"));
  await call("click", { role: "tab", name: "Agents", exact: true });
  await appears("Agents may use a browser");
  for (const s of (await call("find", { role: "switch" })).matches) await call("click", { id: s.id });

  await call("click", button("Add a sign-in"));
  await call("type", { name: "Name", text: "Anna" });
  await call("type", { name: "Link of the app", text: url });
  await call("click", button("Open and sign in"));
  check("its window opens, and the page says what to do", await appears(button("Done with Anna")));
  await enterCode();
  console.log(`      ${screenshot("logins")}`);
  await call("click", button("Done with Anna"));
  check("then it is kept", await appears("signed in just now") || await appears(button("Sign in to Anna")));
  await sleep(1500);
  await call("click", button("Main hub"));
  await call("click", button("Open Coding"));

  let r = await ask("br_open", { url });
  check("without it an agent is a visitor, and hears of it", has(r.page, "Who are you?") && r.logins?.[0] === "Anna", r);
  r = await ask("br_open", { url, login: "Nobody" });
  check("a name that is not there says which are", !r.ok && has(r, "There are: Anna"), r);
  r = await ask("br_open", { url, login: "anna" });
  check("with it the agent is signed in, though the browser was closed", has(r.page, "Welcome Anna") && r.signed_in_as === "Anna", r);
  r = await ask("br_close", { forget: true });
  check("an agent can't clear it", !r.ok && has(r, "only the user"), r);
  await ask("br_close");
  r = await ask("br_open", { url });
  check("it stays also when the agent closes the window", has(r.page, "Welcome Anna"), r);

  // ---- when it ran out ----
  session = "second";
  r = await ask("br_open", { url });
  check("it runs out", has(r.page, "Who are you?"), r);
  const later = await send("[signs]");
  check("the user is asked to sign in", await appears(button("Continue")));
  const filmed = process.platform === "win32";
  if (filmed) check("and nothing is recorded meanwhile", obs.recording && obs.halted, [obs.recording, obs.halted]);
  console.log(`      ${screenshot("logins-ask")}`);
  await enterCode();
  await call("click", button("Continue"));
  r = await later();
  check("the agent goes on, signed in", r.user_is_done && has(r.page, "Welcome Anna"), r);
  if (filmed) check("and so does the recording", obs.resumed > obs.paused, [obs.paused, obs.resumed]);
  check("the code is nowhere in what the agent got", !has(r, "246810"), r);

  // ---- not now ----
  const no = await send("[do br_sign_in {}]");
  await appears(button("Not now"));
  await call("click", button("Not now"));
  r = await no();
  check("a no is a no", !r.ok && has(r, "did not sign in"), r);
  r = await ask("br_open", { url, login: "" });
  check("it can be a visitor again", has(r.page, "Who are you?") && !r.signed_in_as, r);

  await call("click", button("Media"));
  await call("click", { role: "tab", name: "Agents", exact: true });
  await call("click", button("Remove Anna"));
  await call("click", button("Remove"));
  await sleep(2500);
  check("removing it clears its browser", !(await call("find", button("Remove Anna"))).matches.length && fs.readdirSync(path.join(CACHE, "browsers")).length === 1, fs.readdirSync(path.join(CACHE, "browsers")));
  const uncaught = (await call("logs")).entries.filter((l) => l.level.startsWith("un"));
  check("nothing threw", !uncaught.length, uncaught);
}, () => { obs?.close(); removeStub(); server.closeAllConnections(); server.close(); });
