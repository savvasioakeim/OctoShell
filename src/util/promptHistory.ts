// Up and Down bring back what was sent before, as a shell does. One list per
// project and per mode, saved, so it survives a restart. The idea and the
// "first line, last line" rule come from dimokol's handover/workflow.
import { loadJSON, saveJSON } from "./persist";
import { looksSecret } from "./secretFilter";
import { append, type Browse } from "./historyStep";

/** Longer than this is a pasted log, not something to keep on disk. */
const MAX_SAVED_CHARS = 8_000;

/** What this window has read or added, by storage key. A message that looks like
 *  it holds a secret lives only here: it can be recalled until the app closes. */
const lists = new Map<string, string[]>();

export function historyItems(key: string): readonly string[] {
  let items = lists.get(key);
  if (!items) {
    items = loadJSON<string[]>(key, []);
    lists.set(key, items);
  }
  return items;
}

export function remember(key: string, text: string): void {
  if (!text.trim()) return;
  const items = append(historyItems(key), text);
  lists.set(key, items);
  saveJSON(key, items.filter((t) => t.length <= MAX_SAVED_CHARS && !looksSecret(t)));
}

export const NOT_BROWSING: Browse = { at: -1, draft: "" };
export { step, type Browse } from "./historyStep";
