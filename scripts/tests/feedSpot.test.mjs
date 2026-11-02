import { test } from "node:test";
import assert from "node:assert/strict";
import { spotAt, topOf } from "../../src/blocks/feedSpot.ts";

const h = () => 100;
const ids = ["a", "b", "c"];
test("the block at the top and how far into it", () => assert.deepEqual(spotAt(ids, h, 8 + 112 + 30, 12, 8), { id: "b", offset: 30 }));
test("the gap counts as the block above", () => assert.deepEqual(spotAt(ids, h, 8 + 105, 12, 8), { id: "a", offset: 105 }));
test("topOf inverts spotAt", () => assert.equal(topOf(ids, h, { id: "b", offset: 30 }, 12, 8), 150));
test("a block that is gone gives null (Review Focus 4)", () => assert.equal(topOf(ids, h, { id: "zz", offset: 0 }, 12, 8), null));
test("an empty feed has no spot", () => assert.equal(spotAt([], h, 0, 12, 8), null));
test("past the end lands in the last block", () => assert.deepEqual(spotAt(ids, h, 5000, 12, 8), { id: "c", offset: 5000 - 8 - 224 }));
