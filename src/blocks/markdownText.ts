// What Markdown does to a message that nobody meant. No runtime imports, so the
// unit tests load it in plain Node.

interface Node {
  type: string;
  value?: string;
  url?: string;
  children?: Node[];
  position?: { start: { offset?: number }; end: { offset?: number } };
}

/** `C:\…` or `\\server\…`, up to the next space. */
const WINDOWS_PATH = /(?:\b[A-Za-z]:|\\)\\\S*/g;
/** A backslash Markdown takes for an escape, and drops. */
const ESCAPE = /\\([!-/:-@[-`{-~])/g;

/** Remark plugin: a Windows path keeps its backslashes (`C:\.claude` would read
 *  `C:.claude`), and HTML on lines of its own keeps its lines. */
export function asWritten() {
  return (tree: Node, file: { value?: unknown }) => {
    const src = String(file.value ?? "");
    const walk = (n: Node) => {
      const { start, end } = n.position ?? {};
      if (n.type === "text" && start?.offset !== undefined && end?.offset !== undefined) {
        for (const [path] of src.slice(start.offset, end.offset).matchAll(WINDOWS_PATH))
          n.value = n.value?.replace(path.replace(ESCAPE, "$1"), () => path);
      }
      if (n.type === "image" && start?.offset !== undefined && end?.offset !== undefined)
        n.url = src.slice(start.offset, end.offset).match(/\]\(<?([A-Za-z]:\\[^<>"]*?)>?\)$/)?.[1] ?? n.url;
      if (n.children) n.children = n.children.map((c) =>
        c.type === "html" && n.type !== "paragraph" ? { type: "paragraph", children: [{ type: "text", value: c.value }] } : c,
      );
      n.children?.forEach(walk);
    };
    walk(tree);
  };
}

/** The file a picture of a reply points at, or null when it is not one on this
 *  computer. `src` is as Markdown leaves it, with `%20` for a space. */
export function pictureFile(src?: string): string | null {
  let path = src ?? "";
  try {
    path = decodeURIComponent(path);
  } catch {
    // A lone % is part of the name.
  }
  path = path.replace(/^file:\/\/\/(?=[A-Za-z]:)/i, "").replace(/^file:\/\/(?=\/)/i, "");
  if (/^[a-z][a-z\d+.-]+:/i.test(path) || /^[\\/]{2}/.test(path)) return null;
  return /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(path) ? path : null;
}

/** Links that open in the browser. Others, such as a file, stay text. */
export const isWebLink = (url?: string): url is string => /^(https?:\/\/|mailto:)/i.test(url ?? "");
