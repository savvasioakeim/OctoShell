// Run with `node --test "scripts/tests/*.test.mjs"` (Node 22.18+ loads the .ts module as is).
import { test } from "node:test";
import assert from "node:assert/strict";
import { isHtmlFence, previewDoc, PREVIEW_CSP } from "../../src/blocks/htmlPreview.ts";

test("html and htm fences render, others don't", () => {
  for (const ok of ["html", "HTML", "htm", " Html "]) assert.equal(isHtmlFence(ok), true, ok);
  for (const no of ["", "xml", "svg", "htmlbars", "mermaid", "js"]) assert.equal(isHtmlFence(no), false, no);
});

test("the policy only tightens: no scripts, no network, inline styles and data: images", () => {
  assert.match(PREVIEW_CSP, /default-src 'none'/);
  assert.match(PREVIEW_CSP, /img-src data:/);
  assert.match(PREVIEW_CSP, /style-src 'unsafe-inline'/);
  assert.match(PREVIEW_CSP, /font-src data:/);
  assert.doesNotMatch(PREVIEW_CSP, /script-src/);
  assert.doesNotMatch(PREVIEW_CSP, /https?:|\*/);
});

test("a fragment gets a doctype and the policy in front", () => {
  const doc = previewDoc("<h1>Hi</h1>");
  assert.ok(doc.startsWith("<!doctype html>"), doc);
  const meta = doc.indexOf('http-equiv="Content-Security-Policy"');
  assert.ok(meta > 0 && meta < doc.indexOf("<h1>Hi</h1>"), doc);
  assert.ok(doc.endsWith("<h1>Hi</h1>"));
});

test("a full document keeps its own doctype first, so it stays in standards mode", () => {
  const src = "  <!DOCTYPE html>\n<html><head><title>x</title></head><body>b</body></html>";
  const doc = previewDoc(src);
  assert.ok(doc.startsWith("<!DOCTYPE html>"), doc);
  assert.equal(doc.match(/<!doctype/gi).length, 1);
  assert.ok(doc.indexOf("Content-Security-Policy") < doc.indexOf("<html>"));
  assert.ok(doc.endsWith("<body>b</body></html>"));
});

test("the policy's quotes can't break out of its attribute", () => {
  assert.ok(!PREVIEW_CSP.includes('"'));
});
