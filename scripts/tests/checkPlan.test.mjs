import { test } from "node:test";
import assert from "node:assert/strict";
import { checksLine, parsePlan, planPrompt } from "../../src/qa/checkPlan.ts";

const items = [{ title: "Coupon", steps: ["it is on\nthe page", "it looks good"] }, { title: "Tax", steps: ["adds 24%"] }];
const block = (v) => `Here:\n\`\`\`octo-checks\n${JSON.stringify(v)}\n\`\`\``;

test("each step has its place in the question", () => {
  const asked = planPrompt({ items, folder: "C:\\shop", url: "http://localhost:4555", windows: true });
  for (const part of ["1.1 it is on the page", "1.2 it looks good", "2.1 adds 24%", "http://localhost:4555", "PowerShell", "C:\\shop"]) assert.ok(asked.includes(part), part);
  assert.ok(planPrompt({ items, folder: "/shop", windows: false }).includes("does not run"));
});

test("reads a command, a reason, and a step it forgot", () => {
  const plan = parsePlan(block([{ id: "1.1", check: " curl x " }, { id: 2.1, eyes: "needs a click" }, { id: "9.9", check: "rm" }, null]), items);
  assert.deepEqual(plan, [[{ command: "curl x" }, { why: "No command was found for it." }], [{ why: "needs a click" }]]);
});

test("takes the last block, and nothing from an answer without one", () => {
  assert.equal(parsePlan(`${block([{ id: "1.1", check: "a" }])}\n${block([{ id: "1.1", check: "b" }])}`, items)[0][0].command, "b");
  for (const bad of ["", "no", "```octo-checks\nnot json\n```", block({ id: "1.1" })]) assert.equal(parsePlan(bad, items), null);
});

test("says how they went", () => {
  assert.equal(checksLine([{ state: "passed" }, { state: "failed" }, { why: "x" }, { state: "passed" }]), "2 passed, 1 failed, 1 for you to look at");
  assert.equal(checksLine([{ why: "x" }]), "1 for you to look at");
});
