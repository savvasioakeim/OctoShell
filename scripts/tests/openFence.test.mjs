// Run with `node --test "scripts/tests/*.test.mjs"` (Node 22.18+ loads the .ts module as is).
import { test } from "node:test";
import assert from "node:assert/strict";
import { unified } from "unified";
import remarkParse from "remark-parse";
import { fenceClosed, remarkOpenFence } from "../../src/blocks/openFence.ts";

test("a fence is closed by a matching fence of at least its length", () => {
  assert.equal(fenceClosed("```html\n<p>a</p>\n```"), true);
  assert.equal(fenceClosed("~~~\nx\n~~~~"), true);
  assert.equal(fenceClosed("````\nx\n```"), false);
  assert.equal(fenceClosed("```\nx\n~~~"), false);
  assert.equal(fenceClosed("```html\n<p>a</p>"), false);
  assert.equal(fenceClosed("```html"), false);
  assert.equal(fenceClosed("> ```\n> x\n> ```"), true);
  assert.equal(fenceClosed("   ```\n   x\n   ```"), true);
  // Indented code has no fence to wait for.
  assert.equal(fenceClosed("    x = 1"), true);
});

function openFlags(md) {
  const processor = unified().use(remarkParse).use(remarkOpenFence);
  const tree = processor.runSync(processor.parse(md), md);
  const out = [];
  const walk = (n) => {
    if (n.type === "code") out.push(n.data?.hProperties?.dataOpen === "true");
    n.children?.forEach(walk);
  };
  walk(tree);
  return out;
}

test("the plugin marks only a fence the stream hasn't closed", () => {
  assert.deepEqual(openFlags("a\n\n```html\n<p>x</p>\n```\n\nb"), [false]);
  assert.deepEqual(openFlags("a\n\n```html\n<p>x</p>\n```\n\n```html\n<p>y"), [false, true]);
  assert.deepEqual(openFlags("- item\n\n  ```html\n  <p>x</p>"), [true]);
});
