import { test } from "node:test";
import assert from "node:assert/strict";
import { fitReports } from "../../src/ai/reports.ts";

const one = (text) => fitReports([{ id: "a", text, at: 1 }]).get("a");

test("a report of a usual length arrives whole", () => {
  const text = "x".repeat(7300) + "END";
  assert.equal(one(text), text);
});

test("a very long one keeps its start and its end, and says how much is missing", () => {
  const got = one(`START${"x".repeat(25_000)}END`);
  assert.ok(got.startsWith("START") && got.endsWith("END") && got.length < 12_100);
  assert.match(got, /13008 characters left out/);
});

test("with many projects the newest are whole and older ones are short", () => {
  const got = fitReports(Array.from({ length: 20 }, (_, i) => ({ id: `p${i}`, text: `${i}`.padEnd(6000, "x"), at: i })));
  assert.equal(got.size, 20);
  assert.equal(got.get("p19").length, 6000);
  assert.ok(got.get("p0").length < 1100);
  assert.ok([...got.values()].join("").length < 62_000);
});
