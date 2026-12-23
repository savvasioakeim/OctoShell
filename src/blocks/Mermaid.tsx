import { useEffect, useState, useSyncExternalStore } from "react";
import { CopyButton } from "./CopyButton";
import { FencedCode } from "./FencedCode";
import {
  mermaidGeneration,
  peekMermaid,
  renderMermaid,
  subscribeMermaidTheme,
  type MermaidResult,
} from "../util/mermaid";

/** How long the source has to stop changing before it's drawn, so a fence that
 *  is still streaming isn't laid out on every delta. */
const SETTLE_MS = 300;

type View = { kind: "code" } | MermaidResult;

/**
 * A ```mermaid fence. The source shows as a code block until the diagram is
 * drawn, then the diagram takes its place as an <img>. A diagram mermaid can't
 * draw keeps the code block with one line saying so.
 */
export function MermaidDiagram({ code }: { code: string }) {
  const gen = useSyncExternalStore(subscribeMermaidTheme, mermaidGeneration);
  const [view, setView] = useState<View>(() => peekMermaid(code) ?? { kind: "code" });
  const [drawing, setDrawing] = useState(false);

  useEffect(() => {
    const hit = peekMermaid(code);
    if (hit) {
      setView(hit);
      return;
    }
    // A diagram on screen stays until its replacement is ready (new colours,
    // or more source after a pause in the stream). A stale error line goes.
    setView((v) => (v.kind === "error" ? { kind: "code" } : v));
    let alive = true;
    const timer = setTimeout(() => {
      setDrawing(true);
      renderMermaid(code).then(
        (url) => alive && setView({ kind: "image", url }),
        () => alive && setView({ kind: "error" }),
      ).finally(() => alive && setDrawing(false));
    }, SETTLE_MS);
    return () => {
      alive = false;
      clearTimeout(timer);
      setDrawing(false);
    };
  }, [code, gen]);

  if (view.kind === "image") {
    return (
      <div className="relative my-1">
        <div className="overflow-x-auto rounded-sm bg-well p-2 pr-8">
          <img
            src={view.url}
            alt="Mermaid diagram"
            draggable={false}
            decoding="async"
            onError={() => setView({ kind: "error" })}
            className="max-w-full motion-safe:animate-[octofade_150ms_ease-out]"
          />
        </div>
        <CopyButton text={code} label="Copy diagram source" className="absolute right-1 top-1" />
      </div>
    );
  }

  // Hidden for the first 400 ms (see octofade), so a quick redraw shows no
  // note at all; the first diagram, which loads mermaid, does.
  const badge = drawing ? (
    <span
      role="status"
      className="absolute right-8 top-1 flex h-6 items-center gap-1.5 rounded-sm bg-well px-1.5 text-[0.85em] text-muted animate-[octofade_1ms_linear_400ms_both] motion-safe:animate-[octofade_150ms_ease-out_400ms_both]"
    >
      <span className="octo-spinner motion-reduce:[animation:none]" aria-hidden="true" />
      Drawing diagram
    </span>
  ) : undefined;

  return (
    <>
      <FencedCode code={code} lang="mermaid" badge={badge} />
      {view.kind === "error" && <div className="mb-2 text-[0.85em] text-muted">Couldn't draw this diagram</div>}
    </>
  );
}
