// Extra folders for a project's agents, set in Settings, Project scripts. The
// agent is a stub, so no account is used. Needs `npm run test:build`.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { call, installStub, launch, quit, removeStub, sandbox, screenshot, until } from "../test-bridge/client.mjs";
import { appears, check, scenario } from "./lib.mjs";

const active = (s) => s.tabs.find((t) => t.active);
const repo = sandbox("folders");
const tree = sandbox("folders-tree");
const shared = sandbox("folders-shared");
const FIELD = "Extra folders for Claude agents in folders";
const git = (...args) => execFileSync("git", args, { cwd: repo, stdio: "pipe", windowsHide: true });

/** What the agent of the open tab says it was given. */
async function given() {
  const before = active(await call("state")).blocks.length;
  await call("type", { text: "[folders?]", submit: true });
  const tab = await until("the turn", (s) => !active(s).agent.busy && active(s).blocks.length >= before + 2 && active(s));
  return tab.blocks.at(-1).text;
}
const openScripts = async () => {
  await call("click", { text: "folders", exact: true, button: "right" });
  await call("click", { role: "button", text: "Project scripts" });
  if (!(await appears("Extra folders for Claude agents"))) throw new Error("no field for the folders");
};

await scenario(async () => {
  installStub();
  fs.mkdirSync(path.join(shared, "notes"), { recursive: true });
  git("init", "-q", "-b", "main");
  git("-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "start");
  fs.rmSync(tree, { recursive: true });
  git("worktree", "add", "-q", tree);

  await launch();
  await call("open_tab", { cwd: repo });
  await call("click", { role: "button", name: "Agent", exact: true });
  const none = await given();
  if (none?.trim() !== "stub: folders") throw new Error(`this is not the stub: ${none}`);
  check("an agent gets no folder unless told", true);

  await openScripts();
  await call("type", { text: `../${path.basename(shared)}\n${path.join(shared, "notes")}\n../nowhere`, name: FIELD });
  check("a folder that isn't there is named", await appears("no such local folder: ../nowhere"));
  console.log(`      ${screenshot("folders")}`);
  await call("click", { role: "button", text: "Close" });

  const both = `stub: folders ${path.basename(shared)} notes`;
  const own = await given();
  check("the agent gets those that are there", own === both, own);
  await call("open_tab", { cwd: tree });
  await call("click", { role: "button", name: "Agent", exact: true });
  const inTree = await given();
  check("so does the agent of a worktree", inTree === both, inTree);

  const { entries } = await call("logs");
  const uncaught = entries.filter((l) => l.level.startsWith("un"));
  check("nothing threw", uncaught.length === 0, uncaught);
  await quit();
}, removeStub);
