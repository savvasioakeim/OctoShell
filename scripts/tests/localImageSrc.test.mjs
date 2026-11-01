// Run with `node --test "scripts/tests/*.test.mjs"` (Node 22.18+ loads the .ts module as is).
import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveImageSrc, mimeForPath } from "../../src/blocks/localImageSrc.ts";

test("relative and dot paths join the tab folder", () => {
  assert.equal(resolveImageSrc("docs/a.png", "/r"), "/r/docs/a.png");
  assert.equal(resolveImageSrc("./a.png", "/r/"), "/r/a.png");
  assert.equal(resolveImageSrc("docs/a%20b.png", "/r"), "/r/docs/a b.png");
});

test("absolute, home and file urls", () => {
  assert.equal(resolveImageSrc("/x/a.png", "/r"), "/x/a.png");
  assert.equal(resolveImageSrc("~/a.png", "/r"), "~/a.png");
  assert.equal(resolveImageSrc("file:///x/a%20b.png", "/r"), "/x/a b.png");
});

test("web, data and empty sources stay links", () => {
  for (const s of ["https://e.com/a.png", "http://e.com/a.png", "data:image/png;base64,AA", "mailto:a@b.c", "", "  ", "#x"]) {
    assert.equal(resolveImageSrc(s, "/r"), null, s);
  }
});

test("a relative path with no tab folder stays a link", () => {
  assert.equal(resolveImageSrc("a.png", ""), null);
});

test("mime by extension", () => {
  assert.equal(mimeForPath("/a/B.PNG"), "image/png");
  assert.equal(mimeForPath("/a/b.jpg"), "image/jpeg");
  assert.equal(mimeForPath("/a/b.jpeg"), "image/jpeg");
  assert.equal(mimeForPath("/a/b.gif"), "image/gif");
  assert.equal(mimeForPath("/a/b.webp"), "image/webp");
  assert.equal(mimeForPath("/a/b.svg"), "image/svg+xml");
  assert.equal(mimeForPath("/a/b.txt"), null);
  assert.equal(mimeForPath("/a/png"), null);
});
