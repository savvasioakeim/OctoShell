// A/B guard: node scripts/perf/abCheck.mjs <a.json> <b.json>
// Prints each arm's physical footprint by kind. Says INVALID (exit 2) when the zsh footprint control differs
// by more than 15% or the memory pressure level differs; otherwise prints the footprint delta (b minus a).
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { compareArms } from "./budgets.mjs";

export function report(a, b, names = ["A", "B"]) {
  const lines = [];
  for (const [n, r] of [[names[0], a], [names[1], b]]) {
    const k = r.idle?.byKindFootprint ?? {};
    lines.push(`${n} (${r.label ?? r.buildId ?? "?"}): footprint ${r.idle?.footprintMB ?? "n/a"} MB, ` +
      (Object.entries(k).map(([x, v]) => `${x} ${v}`).join(", ") || "no byKindFootprint") +
      `; pressure ${r.idle?.pressure?.level ?? "n/a"}, per-zsh footprint ${r.idle?.pressure?.perZshFootprintMB ?? "n/a"} MB`);
  }
  const c = compareArms(a, b);
  if (!c.valid) lines.push(`INVALID: ${c.reasons.join("; ")}`);
  else lines.push(c.deltaMB === null ? "valid, but footprintMB missing on an arm" : `valid: delta ${c.deltaMB >= 0 ? "+" : ""}${c.deltaMB} MB (${c.deltaPct}%) from A to B`);
  return { text: lines.join("\n"), valid: c.valid };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [fa, fb] = process.argv.slice(2);
  if (!fa || !fb) { console.error("usage: abCheck.mjs <a.json> <b.json>"); process.exit(64); }
  const { text, valid } = report(JSON.parse(fs.readFileSync(fa, "utf8")), JSON.parse(fs.readFileSync(fb, "utf8")), [fa, fb].map((f) => path.basename(f)));
  console.log(text);
  process.exit(valid ? 0 : 2);
}
