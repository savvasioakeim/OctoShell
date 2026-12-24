import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import { asWritten, isWebLink } from "../../src/blocks/markdownText.ts";

const html = (text) => renderToStaticMarkup(createElement(ReactMarkdown, { remarkPlugins: [asWritten] }, text));

test("a Windows path keeps its backslashes", () => {
  assert.equal(html("C:\\.claude\\_x"), "<p>C:\\.claude\\_x</p>");
  assert.equal(html("> in C:\\a\\(b)\n> and \\\\srv\\.x, $& too"), "<blockquote>\n<p>in C:\\a\\(b)\nand \\\\srv\\.x, $&amp; too</p>\n</blockquote>");
  assert.equal(html("`C:\\.claude` and C:\\.claude"), "<p><code>C:\\.claude</code> and C:\\.claude</p>");
});

test("an escape outside a path is still one", () => {
  assert.equal(html("\\*not bold\\* in C:\\.x"), "<p>*not bold* in C:\\.x</p>");
});

test("HTML is text, and keeps its lines", () => {
  assert.equal(html("<script>\nx()\n</script>"), "<p>&lt;script&gt;\nx()\n&lt;/script&gt;</p>");
  assert.equal(html("a <b>c</b>"), "<p>a &lt;b&gt;c&lt;/b&gt;</p>");
});

test("only web and mail links open", () => {
  for (const ok of ["https://a.b", "HTTP://a.b", "mailto:a@b.c"]) assert.ok(isWebLink(ok), ok);
  for (const no of [undefined, "", "src/App.tsx", "file:///c:/x", "javascript:alert(1)", "https:x"]) assert.ok(!isWebLink(no), no);
});
