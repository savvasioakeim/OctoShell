// A shell that ends under OctoShell is noticed, and a new one takes its place.
// Needs `npm run test:build`.
import { call, launch, sandbox, until } from "../test-bridge/client.mjs";
import { check, scenario } from "./lib.mjs";

const active = (s) => s.tabs.find((t) => t.active);
const send = (text) => call("type", { text, submit: true });
const done = (text) => until(`"${text}"`, (s) => {
  const t = active(s);
  return !t.busy && t.blocks.find((b) => b.kind === "command" && b.command === text && b.status !== "running");
});
const pid = process.platform === "win32" ? "echo $PID" : "echo $$";
const shell = async () => Number((await done(pid)).output.trim());

await scenario(async () => {
  await launch();
  await call("open_tab", { cwd: sandbox("shell-ended") });
  await send(pid);
  const first = await shell();
  check("the shell answers", first > 0, first);

  process.kill(first, "SIGKILL");
  // Busy from the moment the end is noticed until the new shell is at its prompt.
  await until("the end to be noticed", (s) => active(s).busy);
  await until("the new shell", (s) => !active(s).busy);
  await send(pid);
  const second = Number((await until("the second answer", (s) => {
    const t = active(s);
    const ran = t.blocks.filter((b) => b.kind === "command" && b.command === pid && b.status !== "running");
    return !t.busy && ran.length === 2 && ran[1];
  })).output.trim());
  check("a command after that runs in a new one", second > 0 && second !== first, { first, second });
});
