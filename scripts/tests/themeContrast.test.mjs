// Run with `node --test "scripts/tests/*.test.mjs"` (Node 22.18+ loads the .ts module as is).
// Every built-in theme's text meets WCAG AA where the app draws it. The ratio is
// computed here from the WCAG definition, not with theme.ts's own maths, so a
// derivation that measures contrast its own way can't pass by agreeing with itself.
import { test } from "node:test";
import assert from "node:assert/strict";
import { BUILTINS, adapt, TEXT_CONTRAST, MARK_CONTRAST } from "../../src/util/theme.ts";
import { STATUS_COLOR } from "../../src/shell/agentStatus.ts";

function luminance(hex) {
  const lin = (i) => {
    const s = parseInt(hex.slice(i, i + 2), 16) / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(1) + 0.7152 * lin(3) + 0.0722 * lin(5);
}
function wcag(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}
const atLeast = (fg, bg, need, what) =>
  assert.ok(wcag(fg, bg) >= need, `${what}: ${fg} on ${bg} is ${wcag(fg, bg).toFixed(2)}, needs ${need}`);

test("the targets are WCAG's own numbers", () => {
  assert.equal(TEXT_CONTRAST, 4.5);
  assert.equal(MARK_CONTRAST, 3);
});

for (const { id, palette: p } of BUILTINS) {
  test(`${id}: text, muted and accent read at 4.5:1 on card and panel`, () => {
    for (const k of ["textStrong", "text", "textSoft", "textDim", "muted", "accent"]) {
      atLeast(p[k], p.card, 4.5, `${id} ${k} on card`);
    }
    atLeast(p.muted, p.panel, 4.5, `${id} muted on panel`);
    atLeast(p.accent, p.panel, 4.5, `${id} accent on panel`);
    atLeast(p.onAccent, p.accentFill, 4.5, `${id} text on an accent button`);
  });

  test(`${id}: status words reach 4.5:1 and status dots 3:1`, () => {
    for (const [status, hex] of Object.entries(STATUS_COLOR)) {
      atLeast(adapt(hex, TEXT_CONTRAST, p), p.card, 4.5, `${id} ${status} word`);
      atLeast(adapt(hex, MARK_CONTRAST, p), p.card, 3, `${id} ${status} dot`);
    }
  });
}
