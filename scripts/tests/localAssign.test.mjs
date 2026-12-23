// Run with `node --test "scripts/tests/*.test.mjs"` (Node 22.18+ loads the .ts module as is).
import { test } from "node:test";
import assert from "node:assert/strict";
import { cloudChoice, localChoice } from "../../src/settings/localAssign.ts";

const codex = { provider: "codex", model: "gpt-5.5" };
const local = { provider: "acp-ollama", model: "ollama/qwen2.5-coder:14b" };

test("Cloud API on a role that is already on the cloud changes nothing", () => {
  assert.equal(cloudChoice(codex, null), null, "a Codex default must not flip to Claude");
  assert.equal(cloudChoice(codex, { provider: "claude", model: null }), null);
});

test("Cloud API on a local role brings back the cloud choice it had before", () => {
  assert.deepEqual(cloudChoice(local, codex), codex);
});

test("Cloud API on a local role with nothing remembered falls back to Claude's default", () => {
  assert.deepEqual(cloudChoice(local, null), { provider: "claude", model: null });
  assert.deepEqual(cloudChoice(local, local), { provider: "claude", model: null }, "never restores a local choice");
});

test("Local LLM on a role that is already local keeps its model", () => {
  assert.equal(localChoice(local, ["ollama/llama3:8b", "ollama/qwen2.5-coder:14b"]), null);
});

test("Local LLM on a local role with no downloaded model picks the first one", () => {
  const none = { provider: "acp-ollama", model: null };
  const gone = { provider: "acp-ollama", model: "ollama/deleted:1b" };
  assert.deepEqual(localChoice(none, ["ollama/llama3:8b"]), { provider: "acp-ollama", model: "ollama/llama3:8b" });
  assert.deepEqual(localChoice(gone, ["ollama/llama3:8b"]), { provider: "acp-ollama", model: "ollama/llama3:8b" });
  assert.equal(localChoice(gone, []), null, "nothing to pick");
});

test("Local LLM on a cloud role picks the first downloaded model", () => {
  assert.deepEqual(localChoice(codex, ["ollama/llama3:8b"]), { provider: "acp-ollama", model: "ollama/llama3:8b" });
  assert.deepEqual(localChoice(codex, []), { provider: "acp-ollama", model: null });
});
