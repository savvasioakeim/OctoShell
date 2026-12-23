// Where a markdown image points. Resolves `src` to an absolute path for the
// read_image command (which canonicalises it and checks it against the
// project's folders), or null when it should stay a plain link. Pure, no
// runtime imports, so the node tests load it directly.

const MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
};

function decode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Absolute path for a local image, `~/...` passed through for Rust to expand,
 *  `file:///x` as `/x`, relative joined to `cwd`. Web, data and other schemes,
 *  empty and `#...` give null. `..` is left in: Rust resolves and checks it. */
export function resolveImageSrc(src: string, cwd: string): string | null {
  const s = src.trim();
  if (!s || s.startsWith("#")) return null;
  if (/^file:\/\//i.test(s)) {
    const p = decode(s.replace(/^file:\/\/(localhost)?/i, ""));
    return p.startsWith("/") ? p : null;
  }
  if (/^[A-Za-z]:[\\/]/.test(s)) return decode(s);
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(s)) return null;
  if (s.startsWith("/") || s.startsWith("~/")) return decode(s);
  const base = cwd.replace(/[\\/]+$/, "");
  if (!base) return null;
  return `${base}/${decode(s.replace(/^\.\//, ""))}`;
}

/** Mime type by extension for the image types read_image serves, else null. */
export function mimeForPath(path: string): string | null {
  const m = /\.([A-Za-z0-9]+)$/.exec(path);
  return (m && MIME[m[1].toLowerCase()]) || null;
}
