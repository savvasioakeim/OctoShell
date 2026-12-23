// npm run test:unit (Node 22.18+ loads the .ts module as it is).
import { test } from "node:test";
import assert from "node:assert/strict";
import { fmtDuration } from "../../src/util/duration.ts";

test("a duration reads the way people say it", () => {
  const cases = [[0, "1s"], [41_700, "42s"], [59_600, "1m 0s"], [252_000, "4m 12s"], [3_599_600, "1h 0m"], [3_900_000, "1h 5m"]];
  for (const [ms, text] of cases) assert.equal(fmtDuration(ms), text);
});
