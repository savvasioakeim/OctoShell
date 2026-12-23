// A scripted `claude` for the test build's orchestrator. scripts/inapp/lib.mjs installStub()
// puts a `claude` wrapper in the test build's stub folder (testbridge.rs, first on the app's
// PATH) that runs this file, and removeStub() takes it away.
//
// Only the orchestrator is scripted: it is the one `claude` the app starts in its neutral
// folder (`<cache>/workdir`, platform.rs neutral_dir). Run anywhere else (an agent tab, the
// review agent) this hands over to the next `claude` on PATH after the stub folder, with
// the same arguments, stdio and exit code, so agent tabs keep the real CLI.
//
// As the orchestrator it reads stream-json from stdin. Each user line is echoed as read
// (`isReplay`, as --replay-user-messages does) and its text appended to
// `<cache>/stub/prompts.jsonl`. The first rule in `<cache>/stub/script.json` whose `match` is
// part of that text answers it, after `delayMs`: an assistant line and a result line with
// `reply`, or an error result with `error`. It exits when stdin closes.
//
// OCTO_STUB_HOME overrides `<cache>` (the node tests use a temporary folder).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

export const CACHE = process.env.OCTO_STUB_HOME || path.join(os.homedir(), "Library/Caches/OctoShell-com.octoshell.test");
export const BIN = path.join(CACHE, "bin");
export const WORKDIR = path.join(CACHE, "workdir");
export const STUB = path.join(CACHE, "stub");
export const NO_RULE = "stub: no rule matched";

const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };

/** The first rule whose `match` is part of `text`. */
export function pickRule(rules, text) {
  return rules.find((r) => typeof r.match === "string" && text.includes(r.match)) ?? null;
}

/** The text of a stream-json user line's content (a string or text blocks). */
export function userText(msg) {
  const c = msg?.message?.content;
  if (typeof c === "string") return c;
  return Array.isArray(c) ? c.filter((b) => b?.type === "text").map((b) => b.text ?? "").join("\n") : "";
}

/** The `claude` that would run if the stub folder weren't on PATH. */
export function nextClaude(pathVar = process.env.PATH ?? "") {
  const own = real(BIN);
  for (const dir of pathVar.split(":")) {
    if (!dir || real(dir) === own) continue;
    const exe = path.join(dir, "claude");
    try { fs.accessSync(exe, fs.constants.X_OK); if (fs.statSync(exe).isFile()) return exe; } catch {}
  }
  return null;
}

function passThrough(args) {
  const exe = nextClaude();
  if (!exe) { process.stderr.write("claude stub: no other claude on PATH\n"); process.exit(127); }
  const child = spawn(exe, args, { stdio: "inherit" });
  const forward = (sig) => () => { try { child.kill(sig); } catch {} };
  const sigs = ["SIGTERM", "SIGINT", "SIGHUP"];
  for (const s of sigs) process.on(s, forward(s));
  child.on("error", (e) => { process.stderr.write(`claude stub: ${e.message}\n`); process.exit(127); });
  child.on("exit", (code, signal) => {
    if (signal) { for (const s of sigs) process.removeAllListeners(s); process.kill(process.pid, signal); }
    else process.exit(code ?? 1);
  });
}

function orchestrate() {
  let rules = [];
  try { rules = JSON.parse(fs.readFileSync(path.join(STUB, "script.json"), "utf8")); } catch {}
  fs.mkdirSync(STUB, { recursive: true });
  const promptsFile = path.join(STUB, "prompts.jsonl");
  const out = (obj) => new Promise((r) => process.stdout.write(JSON.stringify(obj) + "\n", r));
  let chain = Promise.resolve();
  const rl = readline.createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg?.type !== "user") return;
    const text = userText(msg);
    chain = chain.then(async () => {
      await out({ type: "user", isReplay: true, uuid: msg.uuid });
      fs.appendFileSync(promptsFile, JSON.stringify({ at: Date.now(), text }) + "\n");
      const n = fs.readFileSync(promptsFile, "utf8").split("\n").filter(Boolean).length;
      const rule = pickRule(rules, text);
      if (rule?.delayMs) await new Promise((r) => setTimeout(r, rule.delayMs));
      if (rule?.error !== undefined) {
        await out({ type: "result", subtype: "error_during_execution", is_error: true, result: rule.error, session_id: `stub-${n}` });
        return;
      }
      const reply = rule?.reply ?? NO_RULE;
      await out({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: reply }] }, session_id: `stub-${n}` });
      await out({ type: "result", subtype: "success", is_error: false, result: reply, session_id: `stub-${n}` });
    });
  });
  rl.on("close", () => { void chain.then(() => process.exit(0)); });
}

if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) {
  if (real(process.cwd()) === real(WORKDIR)) orchestrate();
  else passThrough(process.argv.slice(2));
}
