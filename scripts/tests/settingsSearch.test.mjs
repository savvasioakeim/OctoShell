import test from "node:test";
import assert from "node:assert/strict";
import { matches, textOf } from "../../src/settings/search.ts";

const el = (props) => ({ props });

test("words come from text, labels, options and what is inside", () => {
  const card = [
    el({ label: "Font", children: el({ value: "x", options: [{ label: "Cascadia Code", value: "c" }] }) }),
    false, null, undefined, 12,
    el({ children: ["Lower", el({ children: " is stricter" })] }),
  ];
  assert.deepEqual(textOf(card), ["Font", "Cascadia Code", "12", "Lower", " is stricter"]);
});

test("every word has to be there, in any order and case", () => {
  const card = el({ title: "Terminal", desc: "Which shell opens", children: el({ label: "Default shell" }) });
  assert.ok(matches("SHELL terminal", card));
  assert.ok(matches("term", card));
  assert.ok(!matches("terminal font", card));
});

test("values and handlers are not words", () => {
  assert.ok(!matches("secret", el({ value: "secret", onChange: () => "secret", className: "secret" })));
});
