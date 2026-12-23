import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { CodeBlock } from "./CodeBlock";
import { CopyButton } from "./CopyButton";
import { FENCE_CODE_CLASS } from "./FencedCode";
import { previewDoc } from "./htmlPreview";
import { OpenInBrowserButton } from "../ui/OpenInBrowser";
import { Icon } from "../ui/icons";
import { CappedCache } from "../util/cappedCache";

const RenderIcon = () => <Icon name="eye" className="h-3 w-3" />;
const CodeIcon = () => <Icon name="code-xml" className="h-3 w-3" />;

/** Fences someone switched to the page view, with the height they dragged it
 *  to. The feed unmounts a block that scrolls away, so this brings it back the
 *  same, without a jump. Only rendered fences get an entry. */
const shown = new CappedCache<{ height: string }>(32);

/** Press and focus for the corner buttons. CopyButton brings its own hover
 *  (and keeps its green check), the other two get the same one. */
const PRESS_FOCUS = "active:bg-edge focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent";
const CORNER_BUTTON = `hover:bg-edge/60 hover:text-gray-100 ${PRESS_FOCUS}`;

/** A view the user switched to fades in; one that mounts on scroll doesn't. */
const SWAP_FADE = "motion-safe:animate-[octofade_150ms_ease-out]";

/**
 * A ```html fence. It's a code block until Render, then the page itself in a
 * frame with no scripts, no network and no way out (see htmlPreview.ts). The
 * frame exists only while the page view is on and the block is on screen.
 * While the agent is still writing the fence (`streaming`), the frame keeps
 * the page it has and loads the finished one when the fence closes, instead
 * of reloading on every delta.
 */
export function HtmlFence({ code, lang, streaming = false }: { code: string; lang: string; streaming?: boolean }) {
  const [initial] = useState(() => shown.get(code));
  const [rendered, setRendered] = useState(initial !== undefined);
  const [error, setError] = useState<string | null>(null);
  const doc = useMemo(() => previewDoc(code), [code]);
  // What the frame shows: held while streaming, caught up once it ends.
  const [frameDoc, setFrameDoc] = useState(doc);
  if (!streaming && frameDoc !== doc) setFrameDoc(doc);
  // The page view's last box. Kept after the view goes (React clears a plain
  // ref first), so the unmount below can still read the dragged height.
  const sizer = useRef<HTMLDivElement | null>(null);
  const keepSizer = (el: HTMLDivElement | null) => {
    if (el) sizer.current = el;
  };
  const [swapped, setSwapped] = useState(false);
  // Read by the unmount below: the latest source, and whether the page view
  // is still on (false once the user went back to the code).
  const latest = useRef({ code, rendered });
  latest.current = { code, rendered };

  // Only on unmount (the block scrolled away, the feed went), remember the
  // page view and the dragged height, keyed by the source as it is then.
  useLayoutEffect(
    () => () => {
      const { code, rendered } = latest.current;
      if (rendered && sizer.current) shown.set(code, { height: sizer.current.style.height });
    },
    [],
  );

  const toggle = () => {
    if (rendered) shown.delete(code);
    // Turned on mid-stream: show the page as it is now.
    else setFrameDoc(doc);
    setRendered(!rendered);
    setSwapped(true);
  };

  return (
    <div className="my-1">
      <div className="relative">
        {rendered ? (
          <div className={`rounded-sm bg-well px-1 pb-1 pt-8 ${swapped ? SWAP_FADE : ""}`}>
            <span className="absolute left-2 top-1 flex h-6 items-center text-[0.85em] text-muted">Preview</span>
            {/* The handle is CSS: no script runs in the frame, so nothing can
                measure the page. The bottom padding keeps the grip off it. */}
            <div
              ref={keepSizer}
              style={initial?.height ? { height: initial.height } : undefined}
              className="h-80 max-h-[80vh] min-h-24 resize-y overflow-hidden pb-3"
            >
              <iframe
                sandbox=""
                srcDoc={frameDoc}
                title="HTML preview"
                className="block h-full w-full rounded-sm border-0 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent"
              />
            </div>
          </div>
        ) : (
          <CodeBlock code={code} lang={lang} className={`${FENCE_CODE_CLASS} ${swapped ? SWAP_FADE : ""}`} />
        )}
        <div className="absolute right-1 top-1 flex gap-0.5 rounded-sm bg-well">
          <button
            onClick={toggle}
            title={rendered ? "Code" : "Render"}
            aria-label={rendered ? "Code" : "Render"}
            className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-sm text-muted transition-colors duration-150 motion-reduce:transition-none ${CORNER_BUTTON}`}
          >
            {rendered ? <CodeIcon /> : <RenderIcon />}
          </button>
          <OpenInBrowserButton html={doc} onResult={setError} className={CORNER_BUTTON} />
          <CopyButton text={code} label="Copy code" className={PRESS_FOCUS} />
        </div>
      </div>
      {error && (
        <div role="alert" className="mb-2 mt-1 text-[0.85em] text-muted motion-safe:animate-[octofade_150ms_ease-out]">
          {error.charAt(0).toUpperCase() + error.slice(1)}
        </div>
      )}
    </div>
  );
}
