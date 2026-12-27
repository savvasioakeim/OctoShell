// The rules behind Up and Down in the input. Pure, so the node tests load it.

const MAX = 100;

/** Where someone is in the list: -1 is their own unsent text, kept in `draft`. */
export interface Browse {
  at: number;
  draft: string;
}

/** The list with `text` as its newest entry, each text once. */
export function append(items: readonly string[], text: string): string[] {
  return [...items.filter((x) => x !== text), text].slice(-MAX);
}

/** One press of Up or Down with the caret at `caret`. Null leaves the key to the
 *  text box, which is what moves the caret between the lines of a message. */
export function step(
  dir: "up" | "down",
  items: readonly string[],
  b: Browse,
  value: string,
  caret: number,
  /** Only the entries that start with the draft, as a shell does. */
  byStart = false,
): { browse: Browse; value: string } | null {
  const draft = b.at < 0 ? value : b.draft;
  const fits = (x: string) => !byStart || x.toLowerCase().startsWith(draft.toLowerCase());
  if (dir === "up") {
    if (!items.length || value.slice(0, caret).includes("\n")) return null;
    let at = (b.at < 0 ? items.length : b.at) - 1;
    while (at >= 0 && (!fits(items[at]) || items[at] === value)) at--;
    if (at < 0) return b.at < 0 ? null : { browse: b, value: items[b.at] };
    return { browse: { at, draft }, value: items[at] };
  }
  if (b.at < 0 || value.slice(caret).includes("\n")) return null;
  let at = b.at + 1;
  while (at < items.length && !fits(items[at])) at++;
  if (at >= items.length) return { browse: { at: -1, draft: "" }, value: b.draft };
  return { browse: { at, draft }, value: items[at] };
}
