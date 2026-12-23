// The label a model picker shows for the model a tab or the orchestrator runs.
// The pickers offer CLI aliases ("haiku"), but a tab can also carry a full id
// (`claude-haiku-5-5`), and matching the alias exactly showed those as
// "Default". Its own file, with type imports only, so `node --test` loads it.

import type { ModelOption } from "./providers";

/** The picker's label for `model`, or undefined when no row fits. A full id
 *  takes the label of the alias that is one of its words, plus the version
 *  after it: `claude-haiku-5-5` → "Haiku 5.5". */
export function modelLabelFor(models: ModelOption[], model: string | null): string | undefined {
  const exact = models.find((m) => m.value === model);
  if (exact || !model) return exact?.label;
  const words = model.replace(/\[.*\]$/, "").split("-");
  const row = models.find((m) => m.value && !m.value.includes("-") && words.includes(m.value));
  if (!row?.value) return undefined;
  const version: string[] = [];
  for (const w of words.slice(words.indexOf(row.value) + 1)) {
    if (!/^\d{1,2}$/.test(w)) break; // stops at a date stamp (20251001)
    version.push(w);
  }
  return version.length ? `${row.label} ${version.join(".")}` : row.label;
}
