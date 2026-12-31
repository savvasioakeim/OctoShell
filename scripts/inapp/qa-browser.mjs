// A QA that an agent tries in a browser: only what the page shows counts as passed, each step
// has its moment in the video, and the agent has no other tools. The CLI and OBS are stubs,
// the browser is the real one. Windows only: see qaWindow.mjs. Needs `npm run test:build`.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { CACHE, OBS_SETTINGS, STUB_DIR, call, installStub, launch, quit, removeStub, sandbox, screenshot, sleep, until } from "../test-bridge/client.mjs";
import { browserWindows, startObs } from "../test-bridge/obs-stub.mjs";
import { appears, check, scenario } from "./lib.mjs";
import { qaWindow } from "./qaWindow.mjs";

const repo = sandbox("shop");
const told = path.join(STUB_DIR, "tester-told.txt");
const PAGE = `<title>Shop</title><h1>Cart</h1><button onclick="const p = document.createElement('p'); p.textContent = 'Coupon: 10% off'; document.body.append(p); setTimeout(() => p.remove(), 900)">Apply</button><button onclick="fetch('/pay')">Pay</button>`;
const plan = (lines) => fs.writeFileSync(path.join(STUB_DIR, "tester.txt"), lines.map(([op, ask]) => `${op} ${JSON.stringify(ask)}`).join("\n"));

let obs;
await scenario(async () => {
  obs = await startObs(OBS_SETTINGS, sandbox("videos"));
  obs.more = browserWindows;
  installStub();
  fs.rmSync(told, { force: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "server.mjs"), `import http from "node:http";
const s = http.createServer((q, r) => { if (q.url === "/pay") { r.writeHead(500); return r.end(); } r.setHeader("content-type", "text/html"); r.end(${JSON.stringify(PAGE)}); });
s.listen(process.env.PORT, "127.0.0.1", () => console.log("http://127.0.0.1:" + s.address().port));
`);
  const free = http.createServer().listen(0);
  await new Promise((r) => free.once("listening", r));
  fs.writeFileSync(path.join(repo, ".env"), `PORT=${free.address().port}`);
  await new Promise((r) => free.close(r));
  fs.writeFileSync(path.join(STUB_DIR, "qa.txt"), JSON.stringify([
    { title: "Coupon", project: "shop", startCommand: "node server.mjs", steps: ["Press Apply: 10% off", "Press Pay: thanks", "It looks good", "The mail is sent"] },
    { title: "Stranger", project: "shop", fork: true, steps: ["It works"] },
  ]));
  plan([
    ["qa_step", { step: 1, result: "passed", shows: "10% off", why: "too early" }],
    ["br_act", { steps: [{ do: "click", text: "Apply" }] }],
    ["wait", 1500],
    ["qa_step", { step: 1, result: "passed", shows: "20% off", why: "made up" }],
    ["qa_step", { step: 1, result: "passed", shows: "Coupon: 10% off", why: "The discount came" }],
    ["br_act", { steps: [{ do: "click", text: "Pay" }] }],
    ["qa_step", { step: 2, result: "failed", why: "Nothing came after Pay" }],
    ["qa_step", { step: 9, result: "failed", why: "x" }],
    ["qa_step", { step: 3, result: "person", why: "It is about looks" }],
    ["start", {}],
    ["br_sign_in", { why: "To see the mail" }],
    ["br_open", { url: "https://shop.example/" }],
  ]);

  await launch();
  await call("open_tab", { cwd: repo });
  await call("type", { role: "textbox", name: "Ask about the projects of this chat…", text: "one [qa]", submit: true });
  if (!(await appears("Open QA Mode (2 features)"))) throw new Error("no QA was offered");
  await call("click", { text: "Open QA Mode (2 features)" });
  let qa = await qaWindow();
  await qa.click("Try it in a browser");
  check("the sign-in is asked for in the QA window", await qa.shows("Your turn: sign in", 60) && (await qa.text()).includes("To see the mail"), await qa.text());
  check("what was found so far is there already", (await qa.text()).includes("The discount came"));
  await qa.click("Continue");
  check("and so is another site", await qa.shows("May the agent open shop.example?", 30), await qa.text());
  await qa.click("Don't allow");
  check("each step has its result", await qa.shows("Checked: 1 passed, 1 failed, 3 for you to look at", 60), await qa.text());

  const all = fs.readFileSync(told, "utf8");
  const said = all.split("\n");
  const answers = said.slice(1).filter((l) => l.startsWith("qa_step"));
  check("the agent could read and use the browser, nothing else", all.includes("--tools Read,Grep,Glob") && all.includes("--strict-mcp-config") && all.includes("services-tester-mcp") && !all.includes("dangerously"), all.slice(0, 3000));
  check("nor start a server", said.some((l) => l.startsWith("start:") && l.includes("only the browser")), said);
  check("words that the page did not show prove nothing", [0, 1].every((i) => answers[i].includes("does not show")), answers);
  check("words that were there for a moment do", answers[2].includes('"ok":true'), answers);
  check("a step that is not there is refused", answers[4].includes("The steps are 1, 2, 3, 4"), answers);
  const text = await qa.text();
  check("a pass shows its proof", text.includes("Passed in a browser") && text.includes("Coupon: 10% off"), text);
  check("a failure says what came", text.includes("Failed in a browser") && text.includes("Nothing came after Pay"), text);
  check("the rest is for you", text.includes("For you: It is about looks") && text.includes("The agent did not say how it went"), text);
  check("only the pass is ticked, and nothing approved", await qa.ticks() === "[true,false,false,false]" && text.includes("0/2 decided"), await qa.ticks());
  check("the pages' own errors are listed", text.includes("The pages reported a problem"), text);
  const moments = await qa.run('[...document.querySelectorAll("button[title=\\"Show it in the video\\"]")].map((b) => b.innerText.trim())');
  check("the steps have their moments", moments.length === 3, moments);
  check("the video plays in the window", await qa.run('new Promise((ok) => { const v = document.querySelector("video"); if (!v) return ok("none"); if (v.readyState) return ok(true); v.onloadedmetadata = () => ok(true); v.onerror = () => ok("error"); setTimeout(() => ok("late"), 5000); })') === true);
  await qa.run('document.querySelectorAll("button[title=\\"Show it in the video\\"]")[1].click()');
  await sleep(500);
  check("a moment is one click away", await qa.run('document.querySelector("video").currentTime') > 0);
  const left = fs.existsSync(path.join(CACHE, "browsers")) ? fs.readdirSync(path.join(CACHE, "browsers")) : [];
  check("the visitor's browser leaves nothing behind", left.length === 0, left);

  console.log(`      ${await qa.picture(path.join(sandbox("shots-qa"), "qa.png"))}`);
  await qa.click("Decline");
  await qa.click("Close QA (verdicts are sent)");
  const fix = await until("the fix", (s) => s.tabs.flatMap((t) => t.blocks).map((b) => b.output ?? b.text ?? "").find((t) => t.includes("did NOT pass QA")));
  check("a decline tells the agent what failed, where in which video, and the errors", fix.includes("step 2 in a browser and it failed: Nothing came after Pay") && /at [\d.]+ s in the video .+\.mp4/.test(fix) && fix.includes("500 GET") && fix.includes("These steps were fine: 1."), fix);
  await call("click", button("Recording: nothing now"));
  check("the video is in the Recording workspace too", await appears("QA: Coupon"));
  console.log(`      ${screenshot("qa-browser")}`);
  await call("click", button("Main hub"));
  await call("click", button("Open Coding"));

  plan([["wait", 20000]]);
  await call("click", { text: "Open QA Mode (2 features)" });
  qa = await qaWindow();
  check("the findings are still there", await qa.shows("Passed in a browser") && await qa.run('!!document.querySelector("video")'));
  await qa.click("Try again in a browser");
  check("it says what goes on", await qa.shows("An agent tries it in a browser: Coupon", 30), await qa.text());
  await sleep(2500);
  await qa.click("Stop");
  check("and can be stopped", await qa.shows("Try again in a browser", 20) && !obs.recording, [await qa.text(), obs.recording]);
  const { entries } = await call("logs");
  const uncaught = entries.filter((l) => l.level.startsWith("un"));
  check("nothing threw", uncaught.length === 0, uncaught);
  await quit();
}, () => { removeStub(); obs?.close?.(); fs.rmSync(OBS_SETTINGS, { force: true }); });

function button(name) {
  return { role: "button", name, exact: true };
}
