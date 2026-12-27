import { test } from "node:test";
import assert from "node:assert/strict";
import { PAGE_POLICY, isHtml, pageDoc, pageFile } from "../../src/blocks/pageDoc.ts";

test("only html blocks are pages", () => {
  for (const yes of ["html", "HTML", "htm"]) assert.ok(isHtml(yes), yes);
  for (const no of ["", "xhtml", "html5", "xml", "vue"]) assert.ok(!isHtml(no), no);
});

test("the policy is before anything of the page's own, with or without a doctype", () => {
  for (const html of ["<h1>a</h1>", "\n<!DOCTYPE html>\n<html><h1>a</h1>", '<!doctype html PUBLIC "x"><h1>a</h1>']) {
    const doc = pageDoc(html);
    assert.equal(doc.match(/<!doctype/gi).length, 1);
    assert.ok(doc.startsWith("<!doctype html><meta") && doc.indexOf(PAGE_POLICY) < doc.indexOf("<h1>"), doc);
  }
});

test("a page can't get out of its frame in the file", () => {
  const file = pageFile('<p title="a&quot;b">x</p>"></iframe><script>1</script>');
  const inside = /srcdoc="([^"]*)"><\/iframe>$/.exec(file)[1];
  assert.equal(inside.replace(/&quot;/g, '"').replace(/&amp;/g, "&"), pageDoc('<p title="a&quot;b">x</p>"></iframe><script>1</script>'));
  assert.equal(file.split('"></iframe>').length, 2);
});
