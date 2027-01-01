// Every in-app scenario, one after another: they share one profile. One that
// ends without its tally is named with its exit code, and the rest still run.
// `node scripts/inapp/all.mjs slash away` runs only those.
import path from "node:path";
import { spawnSync } from "node:child_process";

const ALL = ["smoke", "hub", "recording", "browser", "logins", "first-steps", "agent-input", "status-row", "turn-footer", "slash", "login", "terminal", "away", "smart-commit", "folders", "hooks", "markdown", "pictures", "restart", "closed", "output", "worktrees", "assistant", "chats", "tasks", "choice", "ports", "queue", "servers", "idle", "settings-search", "suggest", "shell-ended", "together", "codex", "codex-tasks", "qa", "qa-browser"];
const asked = process.argv.slice(2);
const bad = [];
for (const name of asked.length ? asked : ALL) {
  console.log(`\n== ${name}`);
  const start = Date.now();
  const run = () => spawnSync(process.execPath, [path.join(import.meta.dirname, `${name}.mjs`)], { stdio: "inherit" });
  let r = run();
  // Now and then Node itself crashes on Windows (0xC0000409), with no word from the
  // scenario. A check that fails exits with 1, and is not run again.
  if (r.status > 0xc0000000) {
    console.log(`== ${name}: Node crashed (0x${r.status.toString(16)}), running it once more`);
    r = run();
  }
  const how = r.error ? String(r.error) : `exit ${r.status ?? r.signal}`;
  console.log(`== ${name}: ${how}, ${Math.round((Date.now() - start) / 1000)} s`);
  if (r.status !== 0) bad.push(`${name} (${how})`);
}
console.log(bad.length ? `\nFailed: ${bad.join(", ")}` : "\nEvery scenario passed");
process.exitCode = bad.length ? 1 : 0;
