// What the status row's model and effort pills read, and which menu row is the
// default. The pills name the value in force and never say "default"; only the
// open menu marks the default row. Its own file, with type imports only, so
// `node --test` loads it.

import type { ModelOption } from "./providers";
import { modelLabelFor } from "./modelLabel.ts";

/** The menu value for a model named by a settings file: the alias row it
 *  matches, so `claude-opus-5-5` and `opus` both land on Opus. */
export function aliasFor(models: ModelOption[], model: string | null | undefined): string | null {
  if (!model) return null;
  const exact = models.find((m) => m.value === model);
  if (exact) return exact.value;
  const words = model.replace(/\[.*\]$/, "").split("-");
  return models.find((m) => m.value && !m.value.includes("-") && words.includes(m.value))?.value ?? null;
}

/** The model in force: what the tab picked, what the running session reports,
 *  what the CLI's settings pick, and failing all of those the agent's name. */
export function modelPillText(
  models: ModelOption[],
  picked: string | null,
  live: string | null,
  cli: string | null | undefined,
  provider: string,
  pretty: (id: string) => string,
): string {
  if (picked) return modelLabelFor(models, picked) ?? picked;
  if (live) return pretty(live);
  if (cli) return modelLabelFor(models, cli) ?? pretty(cli);
  return provider;
}

/** The effort in force. "auto" when the CLI's settings don't name one: the CLI
 *  decides per model and doesn't report it. */
export function effortPillText(levels: { value: string | null; label: string }[], picked: string | null, cli: string | null | undefined): string {
  const value = picked ?? cli;
  const row = value ? levels.find((e) => e.value === value) : undefined;
  return `${row ? row.label.toLowerCase() : value || "auto"} effort`;
}
