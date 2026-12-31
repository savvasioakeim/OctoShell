// The Media workspace, with a stand-in for OBS (obs-stub.mjs) and for the agent: it
// connects, records what was chosen, and leaves OBS as it was. Needs `npm run test:build`.
import fs from "node:fs";
import path from "node:path";
import { OBS_SETTINGS, call, installStub, launch, quit, removeStub, sandbox, screenshot, sleep, until } from "../test-bridge/client.mjs";
import { startObs } from "../test-bridge/obs-stub.mjs";
import { appears, check, scenario } from "./lib.mjs";

const button = (name) => ({ role: "button", name, exact: true });
const has = async (what) => (await call("find", typeof what === "string" ? { text: what } : what)).matches.length > 0;
const active = (s) => s.tabs.find((t) => t.active);
const soon = async (is) => { for (const end = Date.now() + 10_000; Date.now() < end; await sleep(100)) if (await is()) return true; return false; };
const asItWas = (obs) => soon(() => obs.scene === "Mine" && obs.profile === "Theirs" && !obs.muted.Desktop && !obs.muted.Mic && obs.muted.Off);

let obs;
await scenario(async () => {
  // A folder that is gone, as on a new disk.
  const videos = path.join(sandbox("videos"), "gone");
  obs = await startObs(OBS_SETTINGS, videos);
  obs.settings({ server_enabled: false, server_port: 1 });
  installStub();
  await launch();
  await call("open_tab", { cwd: sandbox("film") });
  await call("click", button("Main hub"));
  await call("click", button("Open Media"));
  check("at first it says how to begin", await appears("No videos yet"));
  await call("click", { role: "tab", name: "Record", exact: true });
  check("it says what to switch on in OBS", await appears("OBS does not let OctoShell in yet"));
  obs.settings({ server_password: "another" });
  check("and when the password is another", await appears("OBS did not take the password"));
  obs.settings();
  check("it connects by itself", await appears({ role: "img", name: "What OBS shows now" }));
  check("nothing is chosen, so nothing records", (await call("find", button("Record"))).matches[0].flags.includes("disabled"));

  const windows = (await call("find", { role: "combobox", name: "Window", exact: true })).matches[0];
  await sleep(500);
  await call("type", { id: windows.id, text: "My game:Class:game.exe" });
  check("the window comes to the front in OBS", await soon(() => obs.scene === "OctoShell" && obs.items["OctoShell window"] && obs.inputs["OctoShell window"].window === "My game:Class:game.exe"), obs);
  await call("click", button("Record"));
  check("it records, also into a folder that was gone", await appears(button("Stop")) && obs.recording);
  check("as large as the window, which is sharp", obs.size === "1000x700" && obs.placed.scaleX === 1 && obs.placed.boundsWidth === 1000, [obs.size, obs.placed]);
  check("without a sound", obs.muted.Desktop && obs.muted.Mic, obs.muted);
  console.log(`      ${screenshot("recording-live")}`);

  await call("click", button("Main hub"));
  check("the hub says so", await appears("Recording now"));
  await call("click", button("Open Coding"));
  check("a tab next to the logo says it too", await appears({ role: "button", name: "Recording: My game (game.exe)", exact: true }));
  console.log(`      ${screenshot("recording-tab")}`);
  await call("click", button("Stop recording"));
  check("it stops from any workspace", await soon(() => !obs.recording) && await soon(async () => !(await has(button("Stop recording")))));
  check("and OBS is as it was, scene and sound", await asItWas(obs), obs);

  // ---- agents ----
  check("the tab stays when nothing is recorded", await appears(button("Media")));
  await call("click", button("Agent"));
  await call("type", { text: "show me [film]", submit: true });
  let last = (await until("the refusal", (s) => !active(s).agent.busy && active(s).blocks.at(-1)?.text?.startsWith("stub: tools") && active(s))).blocks.at(-1).text;
  check("an agent has no tools to record, and is refused, until the user says so", last.includes("tools false") && last.includes("does not let agents record") && !obs.recording, last);

  await call("click", button("Main hub"));
  await call("click", button("Open Media"));
  check("the video is in the list", await appears("You · "));
  await call("click", { role: "tab", name: "Agents", exact: true });
  await call("click", { role: "switch" });
  await call("click", button("Main hub"));
  await call("click", button("Open Coding"));
  await call("type", { text: "again [film]", submit: true });
  check("then it records", await soon(() => obs.recording) && obs.muted.Mic);
  last = (await until("the end", (s) => !active(s).agent.busy && active(s).blocks.at(-1)?.text?.includes("tools true") && active(s))).blocks.at(-1).text;
  const told = JSON.parse(last.match(/ended (\{.*\})/)[1]);
  const seen = JSON.parse(last.match(/started (\{.*\}), ended/)[1]);
  check("and is told where the video and the picture are", told.ok && fs.existsSync(told.path) && fs.existsSync(seen.picture), last);
  const look = async (ask) => {
    const n = active(await call("state")).blocks.length;
    await call("type", { text: `[frames ${ask}]`, submit: true });
    const { text } = (await until("the frames", (s) => !active(s).agent.busy && active(s).blocks.length > n && active(s).blocks.at(-1).text?.startsWith("stub: obs") && active(s))).blocks.at(-1);
    return JSON.parse(text.slice(text.indexOf("{")));
  };
  const frames = await look("{}");
  console.log(`      ${frames.overview}`);
  check("it is told of what lasted one frame", frames.ok && frames.size === "640x400" && frames.changes.some((c) => c.frames === 2 && c.to - c.from < 0.02), last);
  check("and gets the pictures", frames.pictures.length === 7 && [frames.overview, ...frames.pictures.map((p) => p.file)].every((f) => fs.statSync(f).size > 1000), [frames.changes, frames.pictures.map((p) => [p.at, fs.statSync(p.file).size]), fs.statSync(frames.overview).size]);
  const close = await look('{"from":1,"to":1.1,"every_ms":1}');
  check("or of every frame between two moments", close.ok && close.pictures.length === 7 && close.pictures[1].at - close.pictures[0].at < 0.018, last);

  await call("type", { text: 'now [obs {"quality":"small","cursor":false}]', submit: true });
  last = (await until("the settings", (s) => !active(s).agent.busy && active(s).blocks.at(-1)?.text?.includes("encoder") && active(s))).blocks.at(-1).text;
  check("it can change how OBS records", last.includes('"quality":"small"') && last.includes('"cursor":false') && obs.profiles.OctoShell["SimpleOutput.RecQuality"] === "Small", last);

  await call("type", { text: "and [film and forget]", submit: true });
  await soon(() => obs.recording);
  await until("the end of the turn", (s) => !active(s).agent.busy);
  check("one that forgets to stop is stopped with its turn", await soon(() => !obs.recording) && await asItWas(obs), obs);

  // ---- what must not change under the user ----
  await call("click", button("Main hub"));
  await call("click", button("Open Media"));
  check("its videos say who made them", await appears("Claude in film"));
  await call("click", { role: "tab", name: "Record", exact: true });
  obs.streaming = true;
  const again = (await call("find", { role: "combobox", name: "Window", exact: true })).matches[0];
  await sleep(500);
  await call("type", { id: again.id, text: "My game:Class:game.exe" });
  check("a live stream keeps its scene", await appears("OBS is streaming") && obs.scene === "Mine", obs.scene);
  obs.streaming = false;

  await call("click", { role: "radio", name: "OBS scene", exact: true });
  await call("click", button("Record"));
  check("the scene of the user is recorded as it is", await appears(button("Stop")) && obs.scene === "Mine" && !obs.muted.Mic, obs);
  obs.stop();
  check("stopped in OBS, it is stopped here", await appears(button("Record")));

  await call("click", { role: "radio", name: "Web page", exact: true });
  await call("type", { role: "textbox", name: "Address", text: "localhost:3000" });
  await call("key", { key: "Enter", role: "textbox", name: "Address" });
  check("a page is shown by OBS itself", await soon(() => obs.scene === "OctoShell" && obs.items["OctoShell page"] && !obs.items["OctoShell window"] && obs.inputs["OctoShell page"].url === "http://localhost:3000"), obs);
  check("as it looks in a browser, on white", obs.inputs["OctoShell page"].css === "" && await soon(() => obs.items["OctoShell paper"]), obs);
  const { loads } = obs;
  await call("click", button("Record"));
  check("and loaded again to be recorded, as it may have changed", await appears(button("Stop")) && obs.loads > loads, obs.loads);
  await quit();
  await sleep(300);
  check("OBS goes on when OctoShell closes", obs.recording);
  await launch({ fresh: false });
  check("and it is still there to stop", await appears(button("Stop")) && await appears({ role: "img", name: "What OBS shows now" }));
  await call("click", button("Stop"));
  await soon(() => !obs.recording);
  await call("click", button("Main hub"));
  check("leaving the workspace gives OBS back", await asItWas(obs), obs);

  await call("click", button("Open Media"));
  await appears("Claude in film");
  console.log(`      ${screenshot("recording-list")}`);
  const files = () => fs.readdirSync(videos).length;
  const before = files();
  await call("click", button("Delete http://localhost:3000"));
  check("deleting asks first", await appears("can't be brought back") && files() === before);
  await call("click", button("Delete"));
  check("and deletes the file", await soon(() => files() === before - 1));
  check("the settings of the user were never touched", !obs.wrote.includes("Theirs") && obs.wrote.length > 0, obs.wrote);
  const uncaught = (await call("logs")).entries.filter((l) => l.level.startsWith("un"));
  check("nothing threw", !uncaught.length, uncaught);
}, () => { obs?.close(); removeStub(); });
