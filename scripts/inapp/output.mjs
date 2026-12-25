// A command's output keeps its own lines, from the first command on: programs that
// pause between lines (git status) used to come out with rows of nothing between.
// Needs `npm run test:build`.
import { execFileSync } from "node:child_process";
import { call, launch, quit, sandbox, until } from "../test-bridge/client.mjs";
import { check, scenario } from "./lib.mjs";

const active = (s) => s.tabs.find((t) => t.active);
const lines = (text) => text.split(/\r?\n/).map((l) => l.trimEnd());
const run = async (command) => {
  const before = active(await call("state", { blocks: 0 })).blockCount;
  await call("type", { text: command, submit: true });
  const done = await until(command, (s) => active(s).blockCount > before && !active(s).busy && s);
  return lines(active(done).blocks.at(-1).output);
};

await scenario(async () => {
  const repo = sandbox("output");
  const git = (...args) => execFileSync("git", args, { cwd: repo });
  git("init", "-q", "-b", "test");
  git("-c", "user.name=t", "-c", "user.email=t@t.invalid", "commit", "-q", "--allow-empty", "-m", "first");
  git("remote", "add", "origin", ".");
  git("update-ref", "refs/remotes/origin/test", "HEAD");
  git("config", "branch.test.remote", "origin");
  git("config", "branch.test.merge", "refs/heads/test");
  const expected = lines(git("status").toString().trimEnd());

  await launch();
  await call("open_tab", { cwd: repo });
  const wrong = [];
  for (let i = 0; i < 6; i++) {
    const got = await run("git status");
    if (got.join("\n") !== expected.join("\n")) wrong.push({ run: i + 1, got });
  }
  check("git status looks the same every time", !wrong.length, wrong);

  const node = (code) => `node -e "${code}"`;
  let got = await run(node("process.stdout.write('no newline')"));
  check("output without a last newline is whole", got.join() === "no newline", got);
  got = await run(node("console.log('next')"));
  check("and leaves nothing in the next one", got.join() === "next", got);
  got = await run(node("for(let i=1;i<=60;i++)console.log(i)"));
  check("output longer than the screen is all there", got.join() === Array.from({ length: 60 }, (_, i) => i + 1).join(), got);
  got = await run("git status");
  check("and the next one starts clean", got.join("\n") === expected.join("\n"), got);

  const { entries } = await call("logs");
  const uncaught = entries.filter((l) => l.level.startsWith("un"));
  check("nothing threw", uncaught.length === 0, uncaught);
  await quit();
});
