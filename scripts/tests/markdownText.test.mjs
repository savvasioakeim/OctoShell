// CI runs these with nothing installed, so the trees are made by hand. The real
// parser is in scripts/inapp/markdown.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { asWritten, isWebLink, pictureFile } from "../../src/blocks/markdownText.ts";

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

test("a picture's Windows path is whole", () => {
  const src = "![a](C:\\Users\\me\\.claude\\_x.png)";
  const n = { type: "image", url: "C:\\Users\\me.claude_x.png", position: { start: { offset: 0 }, end: { offset: src.length } } };
  asWritten()({ type: "root", children: [n] }, { value: src });
  assert.equal(n.url, "C:\\Users\\me\\.claude\\_x.png");
});

test("a picture is a file of this computer", () => {
  assert.equal(pictureFile("docs/my%20chart.PNG"), "docs/my chart.PNG");
  assert.equal(pictureFile("C:%5Ca%5C100%25.png"), "C:\\a\\100%.png");
  assert.equal(pictureFile("100%.png"), "100%.png");
  assert.equal(pictureFile("file:///C:/a.svg"), "C:/a.svg");
  assert.equal(pictureFile("file:///home/me/a.svg"), "/home/me/a.svg");
  for (const no of [undefined, "", "notes.txt", "https://a.b/c.png", "data:image/png", "//srv/a.png", "%5C%5Csrv%5Ca.png", "file://srv/a.png"]) assert.equal(pictureFile(no), null, no);
});

test("only web and mail links open", () => {
  for (const ok of ["https://a.b", "HTTP://a.b", "mailto:a@b.c"]) assert.ok(isWebLink(ok), ok);
  for (const no of [undefined, "", "src/App.tsx", "file:///c:/x", "javascript:alert(1)", "https:x"]) assert.ok(!isWebLink(no), no);
});
