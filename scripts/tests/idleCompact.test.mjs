// npm run test:unit (Node 22.18+ loads the .ts module as it is).
import { test } from "node:test";
import assert from "node:assert/strict";
import { worthCompacting } from "../../src/agents/idleCompact.ts";

const min = (n) => n * 60_000;
const idle = (more) => worthCompacting({ now: min(54), lastRequestAt: 0, kept: true, tokens: 200_000, otherModel: false, typedAt: 0, used: [40, null], ...more });

test("a long conversation is compacted just before its hour ends", () => {
  assert.ok(idle());
  assert.ok(!idle({ now: min(53) }), "too early");
  assert.ok(idle({ now: min(57) }), "a timer may come late");
  assert.ok(!idle({ now: min(58) }), "the computer slept");
});

test("not when it saves nothing", () => {
  assert.ok(!idle({ tokens: 199_999 }));
  assert.ok(!idle({ kept: false }));
  assert.ok(!idle({ otherModel: true }));
});

test("not when it would be in the way", () => {
  assert.ok(!idle({ typedAt: min(50) }));
  assert.ok(!idle({ used: [80, 10] }));
  assert.ok(!idle({ used: [10, 95] }));
  assert.ok(idle({ used: [] }));
});
