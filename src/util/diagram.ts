// Mermaid diagrams as pictures. The library is large, so it loads with the first
// diagram. What it draws is only ever the source of an <img>, where it can neither
// run a script nor reach the page.
import type { Mermaid } from "mermaid";
import { currentPalette, onPalette } from "./theme";

/** The picture's address, or null for a diagram Mermaid can't draw. */
export type Drawn = string | null;

const KEEP = 30;
const done = new Map<string, Drawn>();
const listeners = new Set<() => void>();
let generation = 0;
let configured = -1;
let loading: Promise<Mermaid> | null = null;
let last: Promise<unknown> = Promise.resolve();
let seq = 0;

onPalette(() => {
  generation++;
  done.clear();
  listeners.forEach((l) => l());
});

/** Changes when the colours do, for `useSyncExternalStore`. */
export const diagramColours = () => generation;
export function onDiagramColours(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/** What is already drawn, so a diagram back in view is there at once. */
export const drawnDiagram = (code: string): Drawn | undefined => done.get(code);

function configure(mermaid: Mermaid): void {
  if (configured === generation) return;
  configured = generation;
  const p = currentPalette();
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    suppressErrorRendering: true,
    theme: "base",
    themeVariables: {
      darkMode: p.mode === "dark", background: p.well, textColor: p.fg, lineColor: p.muted,
      primaryColor: p.card, primaryTextColor: p.fg, primaryBorderColor: p.accent, secondaryColor: p.panel, tertiaryColor: p.well,
      dropShadow: "none", useGradient: false,
    },
    // HTML labels are not drawn inside an <img> everywhere, nor are the app's fonts.
    htmlLabels: false,
    flowchart: { useMaxWidth: false },
    fontFamily: "system-ui, sans-serif",
  });
}

/** Draw `code`. Rejects only when the library itself can't be loaded. */
export function drawDiagram(code: string): Promise<Drawn> {
  // One at a time: Mermaid's settings are global and drawing is not instant.
  const run = last.then(async () => {
    const hit = done.get(code);
    if (hit !== undefined) return hit;
    loading ??= import("mermaid").then((m) => m.default);
    const mermaid = await loading.catch((e) => {
      loading = null;
      throw e;
    });
    configure(mermaid);
    const from = generation;
    const id = `octo-diagram-${++seq}`;
    let out: Drawn = null;
    try {
      out = "data:image/svg+xml;charset=utf-8," + encodeURIComponent((await mermaid.render(id, code)).svg);
    } catch {
      // The reply shows the code instead.
    } finally {
      // It lays out in the page and can leave that behind when it fails.
      for (const left of [id, `d${id}`]) document.getElementById(left)?.remove();
    }
    if (from === generation) {
      if (done.size >= KEEP) done.delete(done.keys().next().value!);
      done.set(code, out);
    }
    return out;
  });
  last = run.catch(() => {});
  return run;
}
