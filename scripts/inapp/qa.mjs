// The QA window: ticking steps, and checking them by commands, asked for or by itself.
// The CLI is a stub. The window is another webview than the one the bridge reaches, so
// it is driven through WebView2's own debugging port, on Windows only.
// Needs `npm run test:build`.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { STUB_DIR, call, installStub, launch, quit, removeStub, sandbox, sleep, until, screenshot } from "../test-bridge/client.mjs";
import { appears, check, scenario } from "./lib.mjs";

if (process.platform !== "win32") {
  console.log("SKIP  the QA window can only be driven on Windows");
  process.exit(0);
}
const PORT = 9337;
process.env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = `--remote-debugging-port=${PORT}`;

/** The QA window, by the script it runs. */
async function qaWindow() {
  for (const end = Date.now() + 30_000; Date.now() < end; await sleep(200)) {
    const pages = await fetch(`http://127.0.0.1:${PORT}/json`).then((r) => r.json()).catch(() => []);
    for (const page of pages.filter((p) => p.type === "page")) {
      const socket = new WebSocket(page.webSocketDebuggerUrl);
      await new Promise((ok, no) => { socket.onopen = ok; socket.onerror = no; });
      let n = 0;
      const run = (expression) => new Promise((ok, no) => {
        const id = ++n;
        const heard = (e) => {
          const m = JSON.parse(e.data);
          if (m.id !== id) return;
          socket.removeEventListener("message", heard);
          if (m.result?.exceptionDetails) no(new Error(m.result.exceptionDetails.exception?.description));
          else ok(m.result?.result?.value);
        };
        socket.addEventListener("message", heard);
        socket.send(JSON.stringify({ id, method: "Runtime.evaluate", params: { expression, returnByValue: true, awaitPromise: true } }));
      });
      if (await run('(document.body?.innerText ?? "").includes("What to check") || (document.body?.innerText ?? "").toLowerCase().includes("what to check")')) {
        const text = () => run('(document.body?.innerText ?? "")');
        return {
          run, text,
          shows: async (part, seconds = 30) => {
            for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(100)) if ((await text()).includes(part)) return true;
            return false;
          },
          click: (name) => run(`(() => { const b = [...document.querySelectorAll("button")].find((b) => b.innerText.trim() === ${JSON.stringify(name)} || b.title === ${JSON.stringify(name)}); if (!b) throw new Error("no button " + ${JSON.stringify(name)}); b.click(); })()`),
          tick: (i) => run(`document.querySelectorAll("input[type=checkbox]")[${i}].click()`),
          ticks: async () => JSON.stringify(await run('[...document.querySelectorAll("input[type=checkbox]")].map((c) => c.checked)')),
        };
      }
      socket.close();
    }
  }
  throw new Error("the QA window did not open");
}

const repo = sandbox("shop");
const ran = path.join(repo, "ran");
const asked = path.join(STUB_DIR, "checks-asked.txt");

await scenario(async () => {
  installStub();
  for (const f of ["asked", "checks-asked.txt"]) fs.rmSync(path.join(STUB_DIR, f), { recursive: true, force: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  // Another program has the port at first.
  const taken = http.createServer((_, r) => r.end("not the shop")).listen(0);
  await new Promise((r) => taken.once("listening", r));
  fs.writeFileSync(path.join(repo, ".env"), `PORT=${taken.address().port}`);
  fs.writeFileSync(path.join(repo, "server.mjs"), 'import http from "node:http";\nhttp.createServer((q, r) => r.end("coupon box")).listen(process.env.PORT, () => console.log("http://localhost:" + process.env.PORT));\n');
  fs.writeFileSync(path.join(STUB_DIR, "qa.txt"), JSON.stringify([
    { title: "Coupon", project: "shop", startCommand: "node server.mjs", steps: ["The box is on the page", "The total is right", "It looks good"] },
    { title: "Gone", project: "shop", branch: "feat/gone", steps: ["It works"] },
    { title: "Stranger", project: "shop", fork: true, steps: ["It works"] },
  ]));
  fs.writeFileSync(path.join(STUB_DIR, "checks.txt"), `\`\`\`octo-checks\n${JSON.stringify([
    { id: "1.1", check: "New-Item ran -Force | Out-Null; $p = curl.exe -s @URL@; if ($p -match 'coupon') { \"found: $p\" } else { 'not there'; exit 1 }" },
    { id: "1.2", check: "'the total is 7'; exit 3" },
    { id: "1.3", eyes: "it is about looks" },
  ])}\n\`\`\``);

  await launch();
  await call("open_tab", { cwd: repo });
  const ask = (text) => call("type", { role: "textbox", name: "Ask about the projects of this chat…", text, submit: true });
  await ask("one [qa]");
  if (!(await appears("Open QA Mode (3 features)"))) throw new Error("no QA was offered");
  await sleep(1500);
  check("nothing is checked unless you ask", !fs.existsSync(asked) && !fs.existsSync(ran));
  await call("click", { text: "Open QA Mode (3 features)" });
  let qa = await qaWindow();
  await qa.tick(2);
  check("a step can be ticked", await qa.ticks() === "[false,false,true]", await qa.ticks());

  await qa.click("Check what you can");
  check("without its server, it says who has the port", await qa.shows(`Port ${taken.address().port} is in use by`, 60) && fs.readFileSync(asked, "utf8").includes("dev server does not run"), await qa.text());
  await qa.click("Don't run");
  taken.closeAllConnections();
  await new Promise((r) => taken.close(r));
  await qa.shows("Check what you can");
  await qa.click("Check what you can");
  check("the commands are shown", await qa.shows("Claude wrote these 2 commands", 60) && (await qa.text()).includes("exit 3"), await qa.text());
  check("and none has run", !fs.existsSync(ran));
  const said = fs.readFileSync(asked, "utf8");
  check("Claude could only read, in that folder", said.split("\n")[0].includes("--tools Read,Grep,Glob") && said.split("\n")[0].includes(`--add-dir ${repo}`) && !said.split("\n")[0].includes("dangerously"), said.split("\n")[0]);
  check("it was given the server, and only what can be checked", /runs at http:\/\/localhost:\d+/.test(said) && !said.includes("Stranger") && !said.includes("Gone"));

  await qa.click("Run 2");
  check("they run once you say so", await qa.shows("Checked by commands: 1 passed, 1 failed, 3 for you to look at", 60), await qa.text());
  check("what passed is ticked, next to yours", await qa.ticks() === "[true,false,true]", await qa.ticks());
  check("each says why", (await qa.text()).includes("A command proved it") && (await qa.text()).includes("The check failed") && (await qa.text()).includes("For you: it is about looks"));
  check("with what it printed", await qa.run('document.body.textContent.includes("found: coupon box") && document.body.textContent.includes("the total is 7")'));
  check("nothing is approved by it", (await qa.text()).includes("0/3 decided"));
  await qa.click("Gone");
  check("without its worktree a feature is left to you", await qa.shows('The worktree of "feat/gone" is not open'), await qa.text());
  await qa.click("Stranger");
  check("and so is code from a fork", await qa.shows("comes from a fork"));

  await qa.click("Coupon");
  await qa.click("Decline");
  await qa.click("Close QA (verdicts are sent)");
  const told = await until("the fix", (s) => s.tabs.flatMap((t) => t.blocks).map((b) => b.output ?? b.text ?? "").find((t) => t.includes("did NOT pass QA")));
  console.log(`      ${screenshot("qa-summary")}`);
  check("a decline tells the agent which check failed and how", told.includes("The check of step 2 failed") && told.includes("the total is 7") && told.includes("These steps were fine: 1, 3."), told);

  await call("click", { text: "Open QA Mode (3 features)" });
  qa = await qaWindow();
  check("the ticks and the checks are still there", await qa.shows("Checked by commands") && await qa.ticks() === "[true,false,true]", await qa.ticks());
  await qa.click("Close QA (verdicts are sent)");

  fs.rmSync(ran, { force: true });
  await call("settings_set", { section: "reviewAgent", value: { checkQa: true } });
  await ask("two [qa]");
  for (const end = Date.now() + 60_000; !fs.existsSync(ran) && Date.now() < end; ) await sleep(200);
  check("with the setting on, a new QA is checked by itself", fs.existsSync(ran));
  const { entries } = await call("logs");
  const uncaught = entries.filter((l) => l.level.startsWith("un"));
  check("nothing threw", uncaught.length === 0, uncaught);
  await quit();
}, removeStub);
