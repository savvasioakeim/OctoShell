import test from "node:test";
import assert from "node:assert/strict";
import { stepRules } from "../../src/agents/taskSteps.ts";

test("each agent is told about the tool it has", () => {
  assert.match(stepRules("always", "claude"), /MANDATORY[\s\S]*EVERY task[\s\S]*set_task_steps/);
  assert.match(stepRules("always", "acp"), /your planning \/ todo tool/);
  assert.doesNotMatch(stepRules("always", "acp"), /set_task_steps/);
  assert.equal(stepRules("always", "other"), "");
});

test("small jobs go without, and off says nothing", () => {
  for (const agent of ["claude", "acp"]) {
    assert.match(stepRules("bigger", agent), /For a question.*skip all of it/);
    assert.doesNotMatch(stepRules("bigger", agent), /MANDATORY|EVERY task|even if the task looks simple/);
    assert.equal(stepRules("off", agent), "");
  }
});
