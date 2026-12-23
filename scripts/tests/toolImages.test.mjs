// Run with `node --test "scripts/tests/*.test.mjs"` (Node 22.18+ loads the .ts module as is).
import { test } from "node:test";
import assert from "node:assert/strict";
import { toolImages, ownedImagePaths, droppedImages } from "../../src/agents/toolImages.ts";

test("claude parts give their images in order and skip text", () => {
  const parts = [
    { type: "text", text: "a" },
    { type: "image", octo: { path: "/p/a.webp", owned: true, w: 2, h: 3 } },
    { type: "image", octo: { path: "/p/b.png", owned: false, w: 4, h: 5 } },
  ];
  assert.deepEqual(toolImages(parts), [
    { path: "/p/a.webp", owned: true, w: 2, h: 3 },
    { path: "/p/b.png", owned: false, w: 4, h: 5 },
  ]);
});

test("acp ToolCallContent is unwrapped", () => {
  const content = [{ type: "content", content: { type: "image", octo: { path: "/x.png", owned: false } } }];
  assert.deepEqual(toolImages(content), [{ path: "/x.png", owned: false }]);
});

test("an error part keeps only its reason", () => {
  assert.deepEqual(toolImages([{ type: "image", octo: { error: "too big" } }]), [{ error: "too big" }]);
});

test("a too-large part keeps its size in MB", () => {
  assert.deepEqual(toolImages([{ type: "image", octo: { error: "too large to show", mb: 25 } }]), [
    { error: "too large to show", mb: 25 },
  ]);
  assert.deepEqual(toolImages([{ type: "image", octo: { error: "x", mb: "25" } }]), [{ error: "x" }]);
});

test("raw base64 image parts are ignored", () => {
  assert.deepEqual(toolImages([{ type: "image", source: { type: "base64", data: "AAA" } }]), []);
  assert.deepEqual(toolImages([{ type: "content", content: { type: "image", data: "AAA", mimeType: "image/png" } }]), []);
});

test("strings, null and objects give no images", () => {
  assert.deepEqual(toolImages("text"), []);
  assert.deepEqual(toolImages(null), []);
  assert.deepEqual(toolImages(undefined), []);
  assert.deepEqual(toolImages({ type: "image", octo: { path: "/a.png" } }), []);
});

test("malformed octo fields are dropped, not trusted", () => {
  assert.deepEqual(toolImages([{ type: "image", octo: { path: 5, w: "x" } }]), []);
  assert.deepEqual(toolImages([{ type: "image", octo: { path: "/a.png", w: "x", owned: "yes" } }]), [
    { path: "/a.png" },
  ]);
});

test("owned paths come only from owned images", () => {
  const blocks = [
    { kind: "agent-tool", images: [{ path: "/t/a.webp", owned: true }] },
    { kind: "agent-tool", images: [{ path: "/proj/b.png", owned: false }] },
    { kind: "agent-tool", images: [{ error: "not shown" }] },
    { kind: "agent-text" },
  ];
  assert.deepEqual([...ownedImagePaths(blocks)], ["/t/a.webp"]);
});

test("a file shared by two blocks survives trimming one of them", () => {
  assert.deepEqual(droppedImages(new Set(["a", "b"]), new Set(["a"])), ["b"]);
});

test("clearing the feed drops every owned image", () => {
  assert.deepEqual(droppedImages(new Set(["a", "b"]), new Set()).sort(), ["a", "b"]);
});

test("a referenced image keeps the stamp it was seen with", () => {
  assert.deepEqual(toolImages([{ type: "image", octo: { path: "/x.png", owned: false, w: 2, h: 3, mtime: 1700000000123, len: 42 } }]), [
    { path: "/x.png", owned: false, w: 2, h: 3, mtime: 1700000000123, len: 42 },
  ]);
  // Half a stamp, or a bad one, is no stamp.
  assert.deepEqual(toolImages([{ type: "image", octo: { path: "/x.png", mtime: 5 } }]), [{ path: "/x.png" }]);
  assert.deepEqual(toolImages([{ type: "image", octo: { path: "/x.png", mtime: "5", len: 1 } }]), [{ path: "/x.png" }]);
});
