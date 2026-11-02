// Images on tool results. Rust (images.rs) takes every base64 image out of the
// agent stream before it reaches the webview and leaves a small part in its
// place: `{type:"image", octo:{path, owned, w, h}}`, or `{type:"image",
// octo:{error}}` when it couldn't keep one. This module reads those parts and
// does the bookkeeping for the files we own. Pure, no runtime imports, so the
// node tests load it directly.

/** One image on a tool block. `owned` means the file lives in the tab's image
 *  dir and goes with the history that points at it; otherwise it's a file the
 *  agent read, referenced by path and never deleted by us. */
export interface ToolImage {
  path?: string;
  owned?: boolean;
  w?: number;
  h?: number;
  error?: string;
  /** Size in whole MB when `error` is because the file is too large to show. */
  mb?: number;
  /** A referenced file's mtime (ms) and length when the agent saw it, so the
   *  feed can say it changed since. Only on references Rust couldn't clone. */
  mtime?: number;
  len?: number;
}

function fromOcto(o: any): ToolImage | null {
  if (!o || typeof o !== "object") return null;
  if (typeof o.error === "string") {
    return Number.isFinite(o.mb) && o.mb >= 0 ? { error: o.error, mb: o.mb } : { error: o.error };
  }
  if (typeof o.path !== "string" || !o.path) return null;
  const img: ToolImage = { path: o.path };
  if (typeof o.owned === "boolean") img.owned = o.owned;
  if (Number.isFinite(o.w) && o.w > 0) img.w = o.w;
  if (Number.isFinite(o.h) && o.h > 0) img.h = o.h;
  if (Number.isFinite(o.mtime) && o.mtime >= 0 && Number.isFinite(o.len) && o.len >= 0) {
    img.mtime = o.mtime;
    img.len = o.len;
  }
  return img;
}

/** Every image part in a tool result: a string (none), an array of content
 *  parts (Claude, Gemini), or ACP `ToolCallContent[]` (`{type:"content",
 *  content}`). Parts without `octo` are skipped, so stray base64 never renders. */
export function toolImages(content: unknown): ToolImage[] {
  if (!Array.isArray(content)) return [];
  const out: ToolImage[] = [];
  for (const raw of content) {
    const p: any = raw?.type === "content" ? raw.content : raw;
    if (p?.type !== "image") continue;
    const img = fromOcto(p.octo);
    if (img) out.push(img);
  }
  return out;
}

/** Paths of the files we own across a set of blocks. */
export function ownedImagePaths(
  blocks: readonly { kind: string; images?: ToolImage[] }[],
): Set<string> {
  const s = new Set<string>();
  for (const b of blocks) {
    for (const img of b.images ?? []) if (img.owned && img.path) s.add(img.path);
  }
  return s;
}

/** Owned files we have seen that no kept block points at any more. */
export function droppedImages(seen: ReadonlySet<string>, kept: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (const p of seen) if (!kept.has(p)) out.push(p);
  return out;
}
