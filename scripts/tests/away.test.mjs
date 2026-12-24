import test from "node:test";
import assert from "node:assert/strict";
import { awayTabs, firstSentence, turnsSince } from "../../src/away/away.ts";

const user = (text) => ({ id: text, kind: "agentText", role: "user", text });
const said = (text, turn) => ({ id: text, kind: "agentText", role: "assistant", text, turn });
const ended = (at, how = "finished") => ({ how, at, ms: 1, tools: 0 });

test("the first sentence, without the markdown around it", () => {
  assert.equal(firstSentence("## Result\n\n**Fixed** the `login`, e.g. the [form](x.ts). All tests pass."), "Fixed the login, e.g. the form.");
  assert.equal(firstSentence("```\ncode. Here.\n```\n- Έγινε η αλλαγή. Όλα πέρασαν."), "Έγινε η αλλαγή.");
  assert.equal(firstSentence("Changed snake_case_name in v1.2.3 only"), "Changed snake_case_name in v1.2.3 only");
  assert.equal(firstSentence("x".repeat(300)).length, 200);
  assert.equal(firstSentence("```\nonly code\n```"), "");
});

test("only turns that ended since then, each with its own last reply", () => {
  const blocks = [
    user("a"), said("Old.", ended(5)),
    user("b"), said("Looking."), said("Done b."), { id: "t", kind: "agentTool", turn: ended(20) },
    user("c"), { id: "t2", kind: "agentTool", turn: ended(30, "stopped") },
    user("d"), said("⚠️ Usage limit reached.", ended(40, "failed")),
  ];
  assert.deepEqual(turnsSince(blocks, 10).map((t) => [t.how, t.said]), [["finished", "Done b."], ["stopped", ""], ["failed", "Usage limit reached."]]);
});

test("a tab that only works on is shown beside news, not alone", () => {
  const busy = { id: "1", name: "busy", blocks: [], running: true };
  const quiet = { id: "2", name: "quiet", blocks: [], running: false };
  const asks = { id: "3", name: "asks", blocks: [{ id: "p", kind: "agentApproval", status: "pending", toolName: "Bash" }], running: true };
  assert.deepEqual(awayTabs([busy, quiet], 0), []);
  assert.deepEqual(awayTabs([busy, quiet, asks], 0).map((t) => [t.name, t.waiting]), [["busy", []], ["asks", ["Bash"]]]);
});
