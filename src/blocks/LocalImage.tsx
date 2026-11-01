import { createContext, useEffect, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { mimeForPath } from "./localImageSrc";

/** The tab's folder and the folders a markdown image may come from. `roots`
 *  is a function so the worktree lookup behind it runs only when the first
 *  markdown image asks. No provider (orchestrator, Strategy) = images stay links. */
export const ImageRootsContext = createContext<{ cwd: string; roots: () => Promise<string[]> } | null>(null);

/** Thumbnail height cap, px. */
const THUMB_MAX_H = 320;
/** Box reserved while an image of unknown size loads. */
const UNKNOWN_BOX = { w: 160, h: 120 };

function fileName(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}

type Dims = { w: number; h: number };
type State = { kind: "waiting" } | { kind: "ready"; url: string; dims: Dims } | { kind: "failed" };

/** Decode the image once, off the layout, to learn its size. A known size
 *  skips the decode here (the img element decodes it when painted). */
async function sizeOf(url: string): Promise<Dims> {
  const probe = new Image();
  probe.src = url;
  await probe.decode();
  return probe.naturalWidth && probe.naturalHeight ? { w: probe.naturalWidth, h: probe.naturalHeight } : UNKNOWN_BOX;
}

/**
 * An image from the local disk, shown inline. Its bytes come from the checked
 * `read_image` command (the asset protocol stays off) when the image mounts:
 * the feed's VirtualBlock mounts a block shortly before it scrolls into view
 * and unmounts it once it's far away, and the blob URL is revoked on unmount,
 * so a block that scrolls away gives its memory back. Click toggles between
 * the thumbnail and natural size, capped at the feed's width.
 *
 * With a `fallback` (a markdown image) the fallback stays in place while the
 * bytes load and on any refusal; the image replaces it once, already sized.
 * Without one (a tool image) the box is reserved from `w`/`h` up front.
 */
export function LocalImage({
  path,
  roots,
  alt,
  w,
  h,
  owned,
  fallback,
}: {
  path: string;
  roots: string[] | (() => Promise<string[]>);
  alt: string;
  w?: number;
  h?: number;
  owned?: boolean;
  fallback?: ReactNode;
}) {
  const [state, setState] = useState<State>({ kind: "waiting" });
  const [shown, setShown] = useState(false);
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    let url: string | null = null;
    let live = true;
    (async () => {
      try {
        const list = typeof roots === "function" ? await roots() : roots;
        const buf = await invoke<ArrayBuffer>("read_image", { path, roots: list });
        if (!live) return;
        url = URL.createObjectURL(new Blob([buf], { type: mimeForPath(path) ?? "" }));
        const dims = w && h ? { w, h } : await sizeOf(url);
        if (live) setState({ kind: "ready", url, dims });
      } catch {
        if (live) setState({ kind: "failed" });
      }
    })();
    return () => {
      live = false;
      if (url) URL.revokeObjectURL(url);
    };
    // `roots` is left out on purpose: it's a stable memo, or a fresh one-item
    // array for the same path, and a new array must not refetch. `w`/`h` come
    // with the path and don't change for it.
  }, [path]);

  if (state.kind === "failed") {
    if (fallback !== undefined) return <>{fallback}</>;
    return (
      <div className="text-[12px] text-muted" title={path}>
        {owned ? "Image removed with older history" : `Image not found: ${fileName(path)}`}
      </div>
    );
  }
  // A markdown image keeps its link until the image can take its place.
  if (state.kind === "waiting" && fallback !== undefined) return <>{fallback}</>;

  // The box is sized before the image paints, so nothing below it moves.
  const dims = state.kind === "ready" ? state.dims : w && h ? { w, h } : UNKNOWN_BOX;
  const style = expanded
    ? { aspectRatio: `${dims.w} / ${dims.h}`, width: `min(100%, ${dims.w}px)` }
    : {
        aspectRatio: `${dims.w} / ${dims.h}`,
        width: `min(100%, ${dims.w}px, ${(THUMB_MAX_H * dims.w) / dims.h}px)`,
      };

  return (
    <button
      type="button"
      onClick={() => state.kind === "ready" && setExpanded((e) => !e)}
      aria-label={expanded ? `${alt}, show smaller` : `${alt}, show full size`}
      aria-busy={state.kind !== "ready"}
      title={path}
      style={style}
      className={`block max-w-full overflow-hidden rounded-sm border border-edge bg-well transition-colors hover:border-muted focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent ${
        state.kind === "ready" ? (expanded ? "cursor-zoom-out" : "cursor-zoom-in") : "cursor-default"
      }`}
    >
      {state.kind === "ready" && (
        <img
          src={state.url}
          alt={alt}
          draggable={false}
          onLoad={() => setShown(true)}
          onError={() => setState({ kind: "failed" })}
          className={`h-full w-full object-contain motion-safe:transition-opacity motion-safe:duration-150 ${
            shown ? "opacity-100" : "opacity-0"
          }`}
        />
      )}
    </button>
  );
}
