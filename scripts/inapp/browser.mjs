// The browser of the agents: the real Edge or Chrome of this computer, and a page with all that
// makes a test hard. The agent is a stand-in that asks for what it is told. Needs `npm run test:build`.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import { OBS_SETTINGS, call, installStub, launch, removeStub, sandbox, screenshot, sleep, until } from "../test-bridge/client.mjs";
import { browserWindows, startObs } from "../test-bridge/obs-stub.mjs";
import { appears, check, scenario, settingsTab } from "./lib.mjs";

const PAGE = `<!doctype html><title>Shop</title><style>#menu>div{display:none}#menu:hover>div{display:block}#cover{position:fixed;inset:0;display:none;background:#0008}</style>
<h1>Orders</h1><label>Name <input id=name></label><label>Password <input id=pw type=password></label>
<select id=size aria-label="Size"><option>Small<option>Large</select>
<button id=save onclick="saved.textContent='Saved '+document.getElementById('name').value+' '+size.value">Save</button><p id=saved></p>
<button onclick="setTimeout(()=>{const b=document.createElement('button');b.textContent='Late';b.onclick=()=>saved.textContent='late one';document.body.append(b)},700)">Slow</button>
<button onclick="cover.style.display='block';setTimeout(()=>cover.style.display='none',600)">Cover</button>
<button onclick="cover.style.display='block'">Cover for good</button>
<button onclick="fetch('/broken')">Broken</button><button onclick="fetch('/never')">Hangs</button><button onclick="nothing.here()">Throws</button>
<button onclick="saved.textContent=confirm('Sure?')?'sure':'not sure'">Asks</button>
<button disabled>Off</button><p style="display:none">hidden words</p>
<div style="cursor:pointer;width:80px" id=card>Card</div>
<div id=drag style="width:60px;height:30px;background:#06c">Drag me</div>
<a href="/second" target="_blank">New tab</a> <a id=out href="">Elsewhere</a>
<iframe srcdoc="<button onclick=&quot;parent.saved.textContent='from the frame'&quot;>Framed</button>"></iframe>
<div id=menu style="width:120px">Menu<div><button onclick="saved.textContent='from the menu'">Inside the menu</button></div></div>
<button id=hint>Hint</button><canvas id=chart width=200 height=60 style="background:#ddd"></canvas>
<div id=row draggable=true style="width:80px">Row one</div><div id=bin style="width:120px;height:40px;background:#eee">Bin</div>
<div id=cover></div><div id=host></div><script>
card.addEventListener('click',()=>saved.textContent='card');
let passed=0;menu.addEventListener('mousemove',()=>passed++);let soon;hint.onmouseenter=()=>soon=setTimeout(()=>saved.textContent='a hint after '+passed,500);hint.onmouseleave=()=>clearTimeout(soon);
chart.onclick=(e)=>saved.textContent='chart '+Math.round(e.offsetX)+','+Math.round(e.offsetY);
row.ondragstart=(e)=>e.dataTransfer.setData('text','row');bin.ondragover=(e)=>e.preventDefault();bin.ondrop=(e)=>saved.textContent='dropped '+e.dataTransfer.getData('text');
host.attachShadow({mode:'open'}).innerHTML='<button>In the shadow</button>';host.shadowRoot.firstChild.onclick=()=>saved.textContent='shadow';
drag.onpointerdown=(e)=>{drag.setPointerCapture(e.pointerId);drag.onpointermove=(m)=>{drag.style.transform='translateX('+(m.clientX-e.clientX)+'px)'};drag.onpointerup=(u)=>{drag.onpointermove=null;saved.textContent='moved '+Math.round(u.clientX-e.clientX)}};
out.href=location.href.replace('127.0.0.1','[::ffff:127.0.0.1]')+'elsewhere';
if(localStorage.seen)document.body.append('been here');localStorage.seen=1</script>`;
const server = http.createServer((q, r) => {
  r.setHeader("content-type", "text/html");
  if (q.url === "/never") return;
  if (q.url === "/broken") { r.statusCode = 500; return r.end("no"); }
  r.end(q.url === "/second" ? "<meta name=viewport content='width=device-width'><title>Second</title><i style='position:fixed;right:0;bottom:0;width:20px;height:20px;background:#0f0'></i><h1>Second page</h1><button onclick='window.close()'>Close me</button>" : q.url === "/elsewhere" ? "<h1>Another site</h1>" : PAGE);
});
await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
const url = `http://127.0.0.1:${server.address().port}/`;

/** Whether the page's lower right corner, which is green, is in that of the window as it shows. */
const corner = () => process.platform !== "win32" || execFileSync("powershell", ["-NoProfile", "-Command", `Add-Type 'using System;using System.Runtime.InteropServices;public class W{[DllImport("user32.dll")]public static extern bool PrintWindow(IntPtr h,IntPtr d,uint f);[DllImport("user32.dll")]public static extern bool GetWindowRect(IntPtr h,out R r);public struct R{public int l,t,r,b;}}'; Add-Type -AssemblyName System.Drawing
$h=(Get-Process msedge,chrome -EA 0 | ? MainWindowTitle -match '^Second' | select -First 1).MainWindowHandle; $r=New-Object W+R; [void][W]::GetWindowRect($h,[ref]$r); $w=$r.r-$r.l; $t=$r.b-$r.t; $b=New-Object Drawing.Bitmap $w,$t; $g=[Drawing.Graphics]::FromImage($b); $d=$g.GetHdc(); [void][W]::PrintWindow($h,$d,2); $g.ReleaseHdc($d); $p=$b.GetPixel($w-24,$t-24); "$($p.R),$($p.G),$($p.B)"; exit 0`]).toString().trim() === "0,255,0";
const button = (name) => ({ role: "button", name, exact: true });
const active = (s) => s.tabs.find((t) => t.active);
const send = async (op, args = {}) => {
  const n = active(await call("state")).blocks.length;
  await call("type", { text: `[do ${op} ${JSON.stringify(args)}]`, submit: true });
  return async () => {
    const { text } = (await until(`the answer to ${op}`, (s) => !active(s).agent.busy && active(s).blocks.length > n && active(s).blocks.at(-1).text?.startsWith("stub: did") && active(s), { ms: 90_000 })).blocks.at(-1);
    return JSON.parse(text.slice(text.indexOf("{")));
  };
};
const ask = async (op, args) => (await send(op, args))();
const act = (...steps) => ask("br_act", { steps });
const click = (text) => ({ do: "click", text });
const has = (r, words) => JSON.stringify(r ?? "").includes(words);

let obs;
await scenario(async () => {
  obs = await startObs(OBS_SETTINGS, sandbox("videos"));
  installStub();
  await launch();
  await call("open_tab", { cwd: sandbox("shop") });
  await call("click", button("Agent"));
  let r = await ask("br_open", { url });
  check("without the user's word there is no browser", !r.ok && has(r, "does not let agents"), r);
  await call("click", button("Media"));
  await call("click", { role: "tab", name: "Agents", exact: true });
  await appears("Agents may use a browser");
  const switches = (await call("find", { role: "switch" })).matches;
  for (const s of switches) await call("click", { id: s.id });
  console.log(`      ${screenshot("browser-switch")}`);
  await call("click", button("Main hub"));
  await call("click", button("Open Coding"));

  r = await ask("br_open", { url, width: 1000, height: 700 });
  check("it opens a page, in the size asked for", r.ok && r.size === "1000x700" && r.title === "Shop", r);
  check("and says what is there, not what is hidden", has(r, "# Orders") && /\[e\d+ button \\"Save\\"\]/.test(JSON.stringify(r)) && has(r, "disabled") && !has(r, "hidden words"), r.page);
  check("also in frames and shadow roots", has(r, "Framed") && has(r, "In the shadow") && has(r, "clickable \\\"Card"), r.page);
  const ref = r.page.match(/\[(e\d+) button "Save"/)[1];

  r = await act({ do: "type", into: "Name", value: "Άννα B" }, { do: "select", text: "Size", value: "Large" }, { do: "click", ref });
  check("it types, chooses and clicks, and tells only what changed", r.ok && r.did.length === 3 && has(r.appeared, "Saved Άννα B Large") && !has(r, "# Orders"), r);
  r = await act({ do: "type", into: "Password", value: "secret" });
  check("a password is not repeated", r.ok && !has(r, "secret"), r);
  r = await act(click("Slow"), click("Late"));
  check("it waits for what comes late", has(r.appeared, "late one"), r);
  r = await act(click("Cover"), click("Card"));
  check("and until nothing covers it", has(r.appeared, "card"), r);
  r = await act(click("Framed"), { do: "wait", text: "from the frame" }, click("In the shadow"));
  check("it clicks in a frame and in a shadow root", r.ok && !r.failed && has(r.appeared, "shadow"), r);
  r = await act({ do: "drag", text: "Drag me", x: 120, y: 0 });
  check("it drags", has(r.appeared, "moved 120"), r);
  r = await act({ do: "drag", text: "Row one", to: { text: "Bin" } });
  check("also where the page uses the system's drag and drop", has(r.appeared, "dropped row"), r);
  r = await act({ do: "hover", text: "Menu" }, click("Inside the menu"));
  check("a menu that opens under the mouse stays open on the way into it", has(r.appeared, "from the menu"), r);
  r = await act({ do: "hover", text: "Orders" }, { do: "hover", text: "Hint" });
  check("a hint that comes after a while is seen, and the mouse passed over what lies between", /a hint after [1-9]/.test(JSON.stringify(r.appeared)), r);
  const canvas = (await act({ do: "script", code: "(({ x, y }) => [x, y])(chart.getBoundingClientRect())" })).did[0].match(/\[([\d.]+),([\d.]+)\]/).slice(1).map(Number);
  r = await act({ do: "click", x: canvas[0] + 50, y: canvas[1] + 20 });
  check("it clicks at a place in a drawing", has(r.appeared, "chart 50,20"), r);
  r = await ask("br_picture");
  console.log(`      ${r.picture}`);
  r = await act(click("Broken"), click("Throws"));
  check("it hears of failed requests and errors", has(r.happened, "500 GET") && has(r.happened, "nothing is not defined"), r);
  r = await ask("br_act", { steps: [click("Asks")], dialogs: "dismiss" });
  check("it answers dialogs", has(r.appeared, "not sure") && has(r.happened, "Sure?"), r);
  r = await act(click("Off"), click("Save"));
  check("what a person could not click fails, and nothing after it is done", has(r.failed, "disabled") && r.did.length === 0, r);
  r = await act(click("Broken"), { do: "script", code: "await Promise.resolve(localStorage.seen)" });
  check("a script can look at what is not seen", has(r.did, "script: \\\"1"), r);

  r = await act(click("New tab"));
  check("it follows into a new tab", r.title === "Second" && has(r.happened, "new tab"), r);
  r = await act(click("Close me"));
  r = await ask("br_read", { find: "orders" });
  check("and comes back when that closes", r.title === "Shop" && has(r.page, "# Orders"), r);

  // ---- other sites ----
  let later = await send("br_act", { steps: [click("Elsewhere")] });
  check("another site: the user is asked", await appears(button("Deny")) && await appears("Open [::ffff:7f00:1]"));
  console.log(`      ${screenshot("browser-ask")}`);
  await call("click", button("Deny"));
  r = await later();
  check("and the agent, who waited, hears the no", has(r.failed, "did not allow"), r);
  r = await ask("br_read", { find: "orders" });
  check("nothing of it was opened", r.url === url, r);
  later = await send("br_open", { url: `${url.replace("127.0.0.1", "[::ffff:127.0.0.1]")}elsewhere` });
  await sleep(500);
  await call("click", button("Approve"));
  r = await later();
  check("with a yes it opens", r.ok && has(r.page, "Another site"), r);
  r = await act({ do: "script", code: "document.cookie" });
  check("but scripts are only for pages of this computer", has(r.failed, "only in pages of this computer"), r);

  // ---- looks ----
  r = await ask("br_open", { url: `${url}second`, phone: true });
  check("as a phone", r.size === "390x844", r);
  check("and all of it is in the window", corner(), "the lower right corner is not where it should be");
  r = await ask("br_open", { width: 1000, height: 500 });
  check("also in a wide size", r.size === "1000x500" && corner(), r.size);
  await ask("br_open", { phone: true });
  r = await ask("br_open", { url });
  r = await act(click("Card"));
  check("a page not made for phones is shrunk as on one, and clicks still hit", r.size.startsWith("980x") && has(r.appeared, "card"), r);
  r = await ask("br_picture");
  check("a picture", r.ok && fs.statSync(r.picture).size > 2000, r);
  console.log(`      ${r.picture}`);
  r = await ask("br_open", { phone: false });
  const [wide, high] = r.size.split("x").map(Number);
  check("without a size, the window is as large as the screen", wide > 1200 && high > 600, r.size);

  // ---- with a video ----
  if (process.platform === "win32") {
    // As OBS lists them.
    obs.more = browserWindows;
    // One turn: a recording ends with the turn of its agent.
    const n = active(await call("state")).blocks.length;
    await call("type", { text: `[taped ${JSON.stringify({ steps: [click("Save"), click("Broken")] })}]`, submit: true });
    const { text } = (await until("the video", (s) => !active(s).agent.busy && active(s).blocks.length > n && active(s).blocks.at(-1).text?.startsWith("stub: taped") && active(s), { ms: 90_000 })).blocks.at(-1);
    check("its window is found among all, and recorded", /octo [0-9a-f]{8} .*msedge/.test(obs.inputs["OctoShell window"].window), [obs.inputs, text]);
    check("without the user's own mouse, as the agent's is in the page", obs.inputs["OctoShell window"].cursor === false, obs.inputs);
    check("and what it did is kept with the time", /"did":\["[\d.]+ click [^]*[\d.]+ network: 500 GET/.test(text), text);
    await call("type", { text: "[thinks]", submit: true });
    const thought = (await until("the thinking", (s) => !active(s).agent.busy && active(s).blocks.at(-1).text?.startsWith("stub: thinks") && active(s), { ms: 90_000 })).blocks.at(-1).text;
    const [first, second] = [...thought.matchAll(/"([\d.]+) click/g)].map((m) => Number(m[1]));
    check("the time in which the agent thinks is not in it", second - first > 0.5 && second - first < 4, [first, second, thought.slice(0, 300)]);
    check("and it went on for the next click", obs.resumed && obs.paused, obs.paused);
    const size = async () => (await ask("br_read")).size;
    const normal = await size();
    await call("type", { text: `[promo ${JSON.stringify({ steps: [click("Save"), click("Card")] })}]`, submit: true });
    const promo = (await until("the promo", (s) => !active(s).agent.busy && active(s).blocks.at(-1).text?.startsWith("stub: taped") && active(s), { ms: 90_000 })).blocks.at(-1).text;
    check("a promo is made from what was filmed", / promo\.mp4"/.test(promo), promo.slice(0, 400));
    check("and is filmed whole, without the browser around the page", obs.placed.cropBottom >= 0 && obs.placed.positionX === 0 && obs.placed.boundsType === "OBS_BOUNDS_NONE", obs.placed);
    const effects = async (args) => {
      const n = active(await call("state")).blocks.length;
      await call("type", { text: `[effects ${JSON.stringify(args)}]`, submit: true });
      const { text } = (await until("the effects", (s) => !active(s).agent.busy && active(s).blocks.length > n && active(s).blocks.at(-1).text?.startsWith("stub: obs") && active(s))).blocks.at(-1);
      return JSON.parse(text.slice(text.indexOf("{")));
    };
    r = await effects({ steps: [{ step: 1, highlight: true, text: "Kept at once" }] });
    check("the agent highlights a step after it", r.ok && /1\. click button "Save".*highlighted, text "Kept at once"/.test(r.steps?.[0]), r);
    r = await effects({ steps: [{ step: 9, text: "x" }] });
    check("and hears of a step that is not there", !r.ok && /no step 9. There are 2/.test(r.error), r);
    const wish = { place: "bottom", text_color: "#ffd400", highlight_color: "#22d3ee", resolution: "720p" };
    r = await effects({ look: wish });
    check("the look is the user's", r.ok && r.look.place === "near" && r.kept?.length === 1, r);
    r = await effects({ look: wish, user_asked: true });
    check("until they ask for another", r.ok && r.look.place === "bottom" && r.look.text_color === "#ffd400" && r.look.resolution === "720p", r);
    r = await effects({ look: { font: "Comic" }, user_asked: true });
    check("and it hears of a font that is not there", !r.ok && /font is one of/.test(r.error), r);
    await sleep(2500);
    check("after it the browser is as before", (await size()) === normal, [normal, await size()]);
    await call("click", button("Media"));
    check("the user finds it in the list", await appears(button("Play The browser")));
    await sleep(800);
    console.log(`      ${screenshot("media-videos")}`);
    const now = new Date();
    check("under its day", await appears(`${now.getDate()}/${now.getMonth() + 1}/${now.getFullYear()}`));
    const radio = (name) => ({ role: "radio", name, exact: true });
    await call("click", radio("Debugging"));
    check("tests are apart from promos", (await call("find", button("Play The browser"))).matches.length === 1 && (await call("find", button("Play Thinking"))).matches.length === 1);
    await call("click", radio("Promos"));
    check("and promos from tests", !(await call("find", button("Play Thinking"))).matches.length && (await call("find", button("Play The browser"))).matches.length === 1);
    await call("click", button("Settings"));
    const sample = { role: "img", name: "How it will look", exact: true };
    check("Settings show how new ones will look", await appears(sample));
    await sleep(500);
    console.log(`      ${screenshot("media-look")}`);
    const place = (await call("find", { role: "combobox" })).matches.find((m) => m.name.startsWith("Where the text is"));
    await call("type", { id: place.id, text: "Middle" });
    await sleep(300);
    await call("drag", { ...sample, dx: 100, dy: -120 });
    check("the text goes where it is dragged", await sleep(300).then(() => call("type", { id: place.id, text: "Where you put it" })).then(() => true, () => false));
    await settingsTab("Media", "Agents");
    check("what agents may do is there too", await appears("What agents may do"));
    await call("key", { name: "Search settings", exact: true, key: "Escape" });
    await call("click", radio("All"));
    const item = async (name) => (await call("find", { role: "menuitem", name, exact: true })).matches[0]?.flags ?? [];
    await call("click", { ...button("Play Thinking"), button: "right" });
    check("a right click shows the file", (await appears({ role: "menuitem", name: "Open in file manager" })) && !(await item("Open in file manager")).includes("disabled"));
    await call("click", { role: "menuitem", name: "Rename", exact: true });
    await call("type", { role: "textbox", name: "Name", exact: true, text: "Thoughts" });
    await call("key", { role: "textbox", name: "Name", exact: true, key: "Enter" });
    check("a video gets another name", await appears(button("Play Thoughts")));
    await call("click", { ...button("Play Thoughts"), button: "right" });
    await call("click", { role: "menuitem", name: "Rename", exact: true });
    await call("type", { role: "textbox", name: "Name", exact: true, text: "Nothing" });
    await call("key", { role: "textbox", name: "Name", exact: true, key: "Escape" });
    check("and keeps it on Escape", await appears(button("Play Thoughts")));
    await call("click", button("Edit Thoughts"));
    await appears({ role: "slider", name: "Start", exact: true });
    await sleep(1500);
    for (let i = 0; i < 5; i++) await call("key", { role: "slider", name: "Start", exact: true, key: "ArrowRight" });
    await sleep(500);
    console.log(`      ${screenshot("media-cut")}`);
    await call("click", button("Save video"));
    check("and can be cut", await appears("The video has all of this", 40));
    await call("click", button("Close the editor"));
    check("it is no promo", !(await call("find", { text: "Promos 2" })).matches.length && (await appears("Debugging 2")));
    await call("click", { ...button("Play The browser"), button: "right" });
    await sleep(300);
    console.log(`      ${screenshot("media-menu")}`);
    await call("click", { role: "menuitem", name: "Edit", exact: true });
    check("the user can change it too", await appears("Highlight"));
    await sleep(1200);
    console.log(`      ${screenshot("promo-editor")}`);
    await call("type", { role: "textbox", name: "Text", text: "Mine" });
    await call("click", { role: "tab", name: "Look", exact: true });
    check("its look is changed there", await appears("Use it for new promos too"));
    await sleep(500);
    for (let i = 0; i < 3; i++) await call("key", { role: "slider", name: "End", exact: true, key: "ArrowLeft" });
    check("a promo can be cut too", await appears("Whole video"));
    console.log(`      ${screenshot("promo-look")}`);
    await call("click", button("Save video"));
    check("and saves it", await appears("The video has all of this"));
    await call("click", button("Close the editor"));
    await call("click", button("Main hub"));
    await call("click", button("Open Coding"));
    r = await effects({ steps: [{ step: 1, text: "Not yours" }] });
    check("what the user wrote stays", r.ok && r.kept?.length === 1 && /set by the user/.test(r.steps[0]) && !has(r, "Not yours"), r);
    await call("click", button("Media"));
    await call("click", button("Play The browser"));
    check("it plays with what the agent did next to it", await appears("What the agent did"));
    await sleep(800);
    console.log(`      ${screenshot("browser-steps")}`);
    await call("click", button("Close the video"));
    await call("click", button("Main hub"));
    await call("click", button("Open Coding"));
  }

  await act(click("Hangs"));
  const from = Date.now();
  r = await act(...Array(4).fill({ do: "press", key: "Shift" }));
  check("what never ends to load does not slow each step", r.ok && Date.now() - from < 4000, [Date.now() - from, r]);
  r = await ask("br_close", { forget: true });
  check("it closes", r.ok, r);
  r = await ask("br_open", { url });
  check("and starts as a new visitor", r.ok && !has(r.page, "been here"), r);
  const uncaught = (await call("logs")).entries.filter((l) => l.level.startsWith("un"));
  check("nothing threw", !uncaught.length, uncaught);
}, () => { obs?.close(); removeStub(); server.closeAllConnections(); server.close(); });
