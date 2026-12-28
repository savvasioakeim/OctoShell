// The search in Settings: which settings it finds, and that they work from there.
// Needs `npm run test:build`.
import { call, launch, sandbox, screenshot } from "../test-bridge/client.mjs";
import { appears, check, scenario, settingsTab } from "./lib.mjs";

const BOX = { name: "Search settings", exact: true };
const there = async (query) => (await call("find", query)).matches.length > 0;
/** Search, and wait for something that only the result shows. */
const search = async (text, result) => { await call("type", { ...BOX, text }); return appears(result); };

await scenario(async () => {
  await launch();
  await call("open_tab", { cwd: sandbox("needle-project") });
  await call("click", { role: "button", name: "Settings" });
  check("Settings opens at the workspace you came from", await appears("Agents — default"));
  await settingsTab("General", "Appearance");
  check("a category shows its own settings only", (await appears("Typography")) && !(await there({ text: "Agents — default" })));
  console.log(`      ${screenshot("settings-general")}`);

  check("a setting is found from another tab", await search("shell terminal", "Default shell"));
  check("under the name of its tab", await there({ role: "button", name: "Coding, Terminal →", exact: true }));
  check("and the rest is hidden", !(await there({ text: "Typography", exact: true })) && !(await there({ text: "Worktrees", exact: true })));

  check("a word of an explanation counts", await search("goes on from a summary", "Compact a conversation you left"));
  check("but not one in the list of what is new", !(await there({ text: "What's new", exact: true })));
  console.log(`      ${screenshot("settings-search")}`);
  const workspace = async () => JSON.stringify((await call("settings_get", { path: "workspace" })).value);
  const before = await workspace();
  await call("click", { role: "switch", nth: 0 });
  check("and it can be changed right there", (await workspace()) !== before);

  check("what opens later is found too", await search("temperature", "Advanced — context & sampling"));
  check("nothing found says so", await search("zzqq", "No setting matches"));

  check("a project is found by its name", await search("needle-project", "Open Coding, Project scripts →"));
  await call("click", { role: "button", name: "Open Coding, Project scripts →", exact: true });
  check("its tab opens, and the search is empty", await appears("Pin the exact dev-server") && (await call("find", BOX)).matches.length === 1 && !(await there({ text: "Open Coding, Project scripts →" })));

  await search("typography", "Typography");
  await call("key", { ...BOX, key: "Escape" });
  check("Escape goes back to the tab you were in", await appears("Pin the exact dev-server") && !(await there({ text: "Typography", exact: true })));

  check("the shortcuts are listed", await search("shortcuts", "Clear the feed"));
  await call("key", { ...BOX, key: "Escape" });
  await call("key", { ...BOX, key: "Escape" });
  check("a second Escape closes Settings", !(await there(BOX)));
});
