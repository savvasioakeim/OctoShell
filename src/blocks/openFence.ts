// Pure: tells a fenced code block the stream hasn't closed yet from one that's
// finished, so an html fence can keep its frame steady until the agent is done
// writing it. No runtime imports, so the node tests load it directly.

const OPEN = /^[ \t>]*(`{3,}|~{3,})/;
const CLOSE = /^[ \t>]*(`{3,}|~{3,})[ \t]*$/;

/** Is this fence's source (opening line to where the parser ended it) closed
 *  by a fence of the same character and at least the same length? Indented
 *  code has no fence and counts as closed. */
export function fenceClosed(src: string): boolean {
  const firstEnd = src.indexOf("\n");
  const open = OPEN.exec(firstEnd < 0 ? src : src.slice(0, firstEnd));
  if (!open) return true;
  if (firstEnd < 0) return false;
  const close = CLOSE.exec(src.slice(src.lastIndexOf("\n") + 1));
  return !!close && close[1][0] === open[1][0] && close[1].length >= open[1].length;
}

interface Node {
  type: string;
  children?: Node[];
  position?: { start: { offset?: number }; end: { offset?: number } };
  data?: { hProperties?: Record<string, unknown> } & Record<string, unknown>;
}

/** Remark plugin: a fence still open at the end of the text gets
 *  `data-open="true"` on its `code` element. One walk over the tree, looking
 *  only at positions the parser already recorded. */
export function remarkOpenFence() {
  return (tree: Node, file: { value?: unknown }) => {
    const src = String(file.value ?? "");
    const walk = (n: Node) => {
      if (n.type === "code") {
        const s = n.position?.start.offset;
        const e = n.position?.end.offset;
        if (s !== undefined && e !== undefined && !fenceClosed(src.slice(s, e))) {
          n.data = { ...n.data, hProperties: { ...n.data?.hProperties, dataOpen: "true" } };
        }
        return;
      }
      n.children?.forEach(walk);
    };
    walk(tree);
  };
}
