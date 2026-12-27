// Which settings a search shows. No imports: the unit tests load it alone.

/** Props that a setting shows as words: a row's label, a card's title. */
const WORDS = ["label", "title", "desc", "placeholder"];

type Props = Record<string, unknown>;

/** The words in what a card was given, read from its elements without drawing them. */
export function textOf(node: unknown, out: string[] = []): string[] {
  if (typeof node === "string" || typeof node === "number") out.push(String(node));
  else if (Array.isArray(node)) for (const n of node) textOf(n, out);
  else if (node && typeof node === "object" && "props" in node) {
    const props = (node as { props: Props }).props;
    for (const k of WORDS) if (typeof props[k] === "string") out.push(props[k]);
    if (Array.isArray(props.options)) for (const o of props.options as { label?: unknown }[]) textOf(o?.label, out);
    textOf(props.children, out);
  }
  return out;
}

/** Whether every word of the search is somewhere in there. */
export function matches(query: string, ...nodes: unknown[]): boolean {
  const text = textOf(nodes).join(" ").toLowerCase();
  return query.toLowerCase().split(/\s+/).every((w) => text.includes(w));
}
