// The scripted orchestrator CLI the in-app checks install (scripts/test-bridge/claude-stub.mjs),
// and the in-app scripts' arguments.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { pickRule } from "../test-bridge/claude-stub.mjs";
import { parseArgs } from "../inapp/lib.mjs";

const STUB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../test-bridge/claude-stub.mjs");

function home(rules) {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "claude-stub-"));
  fs.mkdirSync(path.join(h, "workdir"));
  fs.mkdirSync(path.join(h, "stub"));
  fs.mkdirSync(path.join(h, "bin"));
  fs.writeFileSync(path.join(h, "stub/script.json"), JSON.stringify(rules));
  return h;
}

/** Run the stub in `cwd`, feed it `input` lines, and collect stdout lines and the exit code. */
function run(h, cwd, { input = [], args = [], env = {}, closeAfter = 1 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [STUB, ...args], { cwd, env: { ...process.env, OCTO_STUB_HOME: h, ...env } });
    let out = "";
    child.stdout.on("data", (d) => {
      out += d;
      // Close stdin once the expected number of result lines arrived, as the app does.
      if (out.split("\n").filter((l) => l.includes('"type":"result"')).length >= closeAfter) child.stdin.end();
    });
    for (const l of input) child.stdin.write(JSON.stringify(l) + "\n");
    if (!input.length) child.stdin.end();
    child.on("exit", (code) => resolve({ code, lines: out.split("\n").filter(Boolean) }));
  });
}

const user = (uuid, text) => ({ type: "user", uuid, message: { role: "user", content: [{ type: "text", text }] } });

test("in the orchestrator's folder it echoes, logs and answers by the first matching rule", async () => {
  const h = home([{ match: "GO", reply: "first" }, { match: "GO", reply: "second" }]);
  const { code, lines } = await run(h, path.join(h, "workdir"), { input: [user("u1", "context… GO now")] });
  assert.equal(code, 0);
  const parsed = lines.map((l) => JSON.parse(l));
  assert.deepEqual(parsed[0], { type: "user", isReplay: true, uuid: "u1" });
  assert.equal(parsed[1].type, "assistant");
  assert.equal(parsed[1].message.content[0].text, "first");
  assert.equal(parsed[2].type, "result");
  assert.equal(parsed[2].result, "first");
  assert.equal(parsed[2].is_error, false);
  assert.equal(parsed[2].session_id, "stub-1");
  const logged = fs.readFileSync(path.join(h, "stub/prompts.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(logged.length, 1);
  assert.equal(logged[0].text, "context… GO now");
});

test("an error rule ends the turn with an error result", async () => {
  const h = home([{ match: "LIMIT", error: "usage limit reached" }]);
  const { code, lines } = await run(h, path.join(h, "workdir"), { input: [user("u2", "LIMIT")] });
  assert.equal(code, 0);
  const last = JSON.parse(lines.at(-1));
  assert.equal(last.type, "result");
  assert.equal(last.is_error, true);
  assert.equal(last.result, "usage limit reached");
});

test("no matching rule still answers, so a turn never hangs", async () => {
  const h = home([]);
  const { lines } = await run(h, path.join(h, "workdir"), { input: [user("u3", "anything")] });
  assert.equal(JSON.parse(lines.at(-1)).result, "stub: no rule matched");
});

test("anywhere else it runs the next claude on PATH after its own folder, with the same args and exit code", async () => {
  const h = home([]);
  const real = path.join(h, "real");
  fs.mkdirSync(real);
  // A claude in the stub's own folder must be skipped.
  for (const [dir, word] of [[path.join(h, "bin"), "self"], [real, "real"]]) {
    fs.writeFileSync(path.join(dir, "claude"), `#!/bin/sh\necho "${word} $*"\nexit 7\n`);
    fs.chmodSync(path.join(dir, "claude"), 0o755);
  }
  const { code, lines } = await run(h, h, { args: ["--print", "x y"], env: { PATH: `${path.join(h, "bin")}:${real}:/usr/bin:/bin` } });
  assert.equal(code, 7);
  assert.deepEqual(lines, ["real --print x y"]);
});

test("pickRule takes the first rule whose match is in the text", () => {
  assert.equal(pickRule([{ match: "b", reply: 1 }, { match: "a", reply: 2 }], "xa b").reply, 1);
  assert.equal(pickRule([{ match: "zz" }], "abc"), null);
});

test("--expect takes a comma list and defaults to today", () => {
  assert.deepEqual([...parseArgs([]).expect], ["today"]);
  assert.deepEqual([...parseArgs(["--expect", "fixed,closeKeeps"]).expect], ["fixed", "closeKeeps"]);
  assert.deepEqual([...parseArgs(["--expect", "fixed", "--expect", "closeKeeps"]).expect], ["fixed", "closeKeeps"]);
  assert.deepEqual([...parseArgs(["--only", "O1,T4"]).only], ["O1", "T4"]);
  assert.throws(() => parseArgs(["--expect", "nope"]));
});

test("the pressure gate is opt-in, and once named fails closed: a missing or silent probe counts as RED", async () => {
  const idle = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../test-bridge/idle.mjs");
  const probe = async (script, named = true) => {
    const h = fs.mkdtempSync(path.join(os.tmpdir(), "pressure-"));
    const file = path.join(h, "pressure.sh");
    if (script !== null) fs.writeFileSync(file, script);
    const env = { ...process.env };
    delete env.OCTOSHELL_PRESSURE_SCRIPT;
    if (named) env.OCTOSHELL_PRESSURE_SCRIPT = file;
    const code = `import(${JSON.stringify(idle)}).then((m) => process.stdout.write(String(m.pressureRed())))`;
    return new Promise((resolve) => {
      const c = spawn(process.execPath, ["-e", code], { env });
      let out = "";
      c.stdout.on("data", (d) => (out += d));
      c.on("exit", () => resolve(out));
    });
  };
  assert.equal(await probe(null, false), "false");
  assert.equal(await probe(null), "true");
  assert.equal(await probe("exit 0\n"), "true");
  assert.equal(await probe("echo 'RED | swap 95%'\n"), "true");
  assert.equal(await probe("echo 'AMBER | caution'\n"), "false");
});
