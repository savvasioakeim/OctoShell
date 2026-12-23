// One op from the command line, against a test build that is already running:
//   node scripts/test-bridge/cli.mjs state
//   node scripts/test-bridge/cli.mjs click '{"role":"button","name":"Settings"}'
//   node scripts/test-bridge/cli.mjs screenshot settings
import { call, quit, screenshot } from "./client.mjs";

const [op, arg] = process.argv.slice(2);
try {
  if (!op) throw new Error("usage: cli.mjs <op> [json args]   (ops: scripts/test-bridge/README.md)");
  else if (op === "quit") await quit();
  else if (op === "screenshot") console.log(screenshot(arg ?? "shot"));
  else {
    const r = await call(op, arg ? JSON.parse(arg) : {}, { waitMs: 0 });
    console.log(op === "snapshot" ? r.tree : JSON.stringify(r, null, 2));
  }
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
}
