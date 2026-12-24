// CI runs these with nothing installed, so the trees are made by hand. The real
// parser is in scripts/inapp/markdown.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { asWritten, isWebLink } from "../../src/blocks/markdownText.ts";

/** A paragraph with one text node, as the parser leaves it: `value`, from `src`. */
function read(src, value) {
  const text = { type: "text", value, position: { start: { offset: 0 }, end: { offset: src.length } } };
  asWritten()({ type: "root", children: [{ type: "paragraph", children: [text] }] }, { value: src });
  return text.value;
}

test("a Windows path keeps its backslashes", () => {
  assert.equal(read("C:\\.claude\\_x", "C:.claude_x"), "C:\\.claude\\_x");
  assert.equal(read("in C:\\a\\(b)\n> and \\\\srv\\.x, $&", "in C:\\a(b)\nand \\srv.x, $&"), "in C:\\a\\(b)\nand \\\\srv\\.x, $&");
});

test("an escape outside a path is still one", () => {
  assert.equal(read("\\*not bold\\* in C:\\.x", "*not bold* in C:.x"), "*not bold* in C:\\.x");
});

test("HTML on lines of its own becomes a paragraph, so it keeps its lines", () => {
  const inline = { type: "html", value: "<b>" };
  const tree = { type: "root", children: [{ type: "html", value: "<p>\nx" }, { type: "paragraph", children: [inline] }] };
  asWritten()(tree, { value: "" });
  assert.deepEqual(tree.children[0], { type: "paragraph", children: [{ type: "text", value: "<p>\nx" }] });
  assert.equal(tree.children[1].children[0], inline);
});

test("only web and mail links open", () => {
  for (const ok of ["https://a.b", "HTTP://a.b", "mailto:a@b.c"]) assert.ok(isWebLink(ok), ok);
  for (const no of [undefined, "", "src/App.tsx", "file:///c:/x", "javascript:alert(1)", "https:x"]) assert.ok(!isWebLink(no), no);
});
