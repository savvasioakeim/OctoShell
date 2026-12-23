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
): { browse: Browse; value: string } | null {
  if (dir === "up") {
    if (!items.length || value.slice(0, caret).includes("\n")) return null;
    const at = b.at < 0 ? items.length - 1 : Math.max(0, b.at - 1);
    return { browse: { at, draft: b.at < 0 ? value : b.draft }, value: items[at] };
  }
  if (b.at < 0 || value.slice(caret).includes("\n")) return null;
  const at = b.at + 1;
  if (at >= items.length) return { browse: { at: -1, draft: "" }, value: b.draft };
  return { browse: { at, draft: b.draft }, value: items[at] };
}
