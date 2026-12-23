// npm run test:unit (Node 22.18+ loads the .ts module as it is).
import { test } from "node:test";
import assert from "node:assert/strict";
import { contextNudge } from "../../src/agents/contextNudge.ts";
import { isCompact } from "../../src/agents/slash.ts";

test("a long conversation is named earlier than a full window", () => {
  const word = (n) => contextNudge(n, true)?.word ?? null;
  assert.deepEqual([249_999, 250_000, 400_000, 600_000].map(word), [null, "large", "compact soon", "compact now"]);
  assert.equal(contextNudge(600_000, false).word, "new session now");
});

test("only the command itself counts as /compact", () => {
  for (const yes of ["/compact", "  /compact ", "/compact keep the API notes"]) assert.ok(isCompact(yes), yes);
  for (const no of ["/compactor", "/compact/file.ts", "run /compact", ""]) assert.ok(!isCompact(no), no);
});
