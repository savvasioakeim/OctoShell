// Mermaid fences drawn as inert images. The library is a dynamic import behind
// one memoised promise, so it stays out of the main chunk and nothing loads
// until the first diagram. Its output only ever becomes an <img> source: the
// SVG can't run script or pick up the app's styles from there.

import type { Mermaid, MermaidConfig } from "mermaid";
import { CappedCache } from "./cappedCache";
import { mermaidThemeVariables, svgDataUrl } from "./mermaidTheme";
import { currentPalette, onPalette } from "./theme";

/** A settled render: the image's data URL, or a diagram mermaid refused. */
export type MermaidResult = { kind: "image"; url: string } | { kind: "error" };

interface Entry {
  promise: Promise<string>;
  settled?: MermaidResult;
}

// Failures are kept as well: a remount (a project switch, the feed scrolling
// back) shouldn't parse a broken diagram again. A new palette clears both.
const cache = new CappedCache<Entry>(30);

/** Bumped on every palette change, so a diagram on screen redraws in the new
 *  colours. Every cached image carries the old ones, so the cache empties too. */
let generation = 0;
const listeners = new Set<() => void>();
onPalette(() => {
  generation++;
  cache.clear();
  for (const cb of listeners) cb();
});

/** Subscribe to palette changes (for `useSyncExternalStore`). */
export function subscribeMermaidTheme(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/** A value that changes whenever the diagram colours do. */
export function mermaidGeneration(): number {
  return generation;
}

/** The library itself didn't load (a missing chunk), as opposed to a diagram
 *  mermaid refused. Never cached, so the next mount tries again. */
class LoadFailed extends Error {}

let loading: Promise<Mermaid> | null = null;
function load(): Promise<Mermaid> {
  loading ??= import("mermaid").then(
    (m) => m.default,
    (e) => {
      loading = null; // a chunk that failed to load can be tried again
      throw new LoadFailed(String(e));
    },
  );
  return loading;
}

function config(): MermaidConfig {
  return {
    startOnLoad: false,
    securityLevel: "strict",
    // Errors reject the render; don't let mermaid draw its own error graphic.
    suppressErrorRendering: true,
    theme: "base",
    themeVariables: mermaidThemeVariables(currentPalette()),
    // Labels as SVG <text>: <foreignObject> HTML doesn't reliably draw inside
    // an <img> on WebKit.
    htmlLabels: false,
    flowchart: { useMaxWidth: false },
    // An <img> SVG can't load the app's fonts.
    fontFamily: "-apple-system, system-ui, sans-serif",
  };
}

// mermaid.initialize is global and render is async, so one job runs at a time:
// a new palette can't land in the middle of another diagram's layout.
let queue: Promise<unknown> = Promise.resolve();
let initialisedFor = -1;
let seq = 0;

function draw(code: string): Promise<string> {
  const job = async () => {
    const mermaid = await load();
    if (initialisedFor !== generation) {
      mermaid.initialize(config());
      initialisedFor = generation;
    }
    const id = `octo-mmd-${++seq}`;
    try {
      const { svg } = await mermaid.render(id, code);
      return svgDataUrl(svg);
    } finally {
      // render() lays out in a scratch node on document.body (`d<id>`, or
      // `i<id>` when sandboxed) and can leave it behind when it throws.
      for (const el of [id, `d${id}`, `i${id}`]) document.getElementById(el)?.remove();
    }
  };
  const run = queue.then(job, job);
  queue = run.catch(() => undefined);
  return run;
}

/** The finished result for this source in the current colours, if there is one,
 *  so a remounted diagram paints at once. */
export function peekMermaid(code: string): MermaidResult | undefined {
  return cache.get(`${generation}:${code}`)?.settled;
}

/** Draw a diagram. Resolves to an `image/svg+xml` data URL, rejects when
 *  mermaid can't parse or lay it out. */
export function renderMermaid(code: string): Promise<string> {
  const key = `${generation}:${code}`;
  const hit = cache.get(key);
  if (hit) return hit.promise;
  const entry: Entry = { promise: draw(code) };
  entry.promise.then(
    (url) => (entry.settled = { kind: "image", url }),
    (e) => {
      // Only a diagram mermaid refused is worth remembering.
      if (!(e instanceof LoadFailed)) entry.settled = { kind: "error" };
      else if (cache.get(key) === entry) cache.delete(key);
    },
  );
  cache.set(key, entry);
  return entry.promise;
}
