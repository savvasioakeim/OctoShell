import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { CodeBlock } from "./CodeBlock";
import { CopyButton } from "./CopyButton";
import { FENCE_CODE_CLASS } from "./FencedCode";
import { previewDoc } from "./htmlPreview";
import { OpenInBrowserButton } from "../ui/OpenInBrowser";
import { CappedCache } from "../util/cappedCache";

const RenderIcon = () => (
  <svg viewBox="0 0 14 14" className="h-3 w-3" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
    <path d="M1.5 7S3.5 3 7 3s5.5 4 5.5 4-2 4-5.5 4S1.5 7 1.5 7Z" />
    <circle cx="7" cy="7" r="1.75" />
  </svg>
);
const CodeIcon = () => (
  <svg viewBox="0 0 14 14" className="h-3 w-3" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
    <path d="M5 3.5 1.5 7 5 10.5M9 3.5 12.5 7 9 10.5" />
  </svg>
);

/** Fences someone switched to the page view, with the height they dragged it
 *  to. The feed unmounts a block that scrolls away, so this brings it back the
 *  same, without a jump. Only rendered fences get an entry. */
const shown = new CappedCache<{ height: string }>(32);

/**
 * A ```html fence. It's a code block until Render, then the page itself in a
 * frame with no scripts, no network and no way out (see htmlPreview.ts). The
 * frame exists only while the page view is on and the block is on screen.
 */
export function HtmlFence({ code, lang }: { code: string; lang: string }) {
  const [initial] = useState(() => shown.get(code));
  const [rendered, setRendered] = useState(initial !== undefined);
  const [error, setError] = useState<string | null>(null);
  const doc = useMemo(() => previewDoc(code), [code]);
  const sizer = useRef<HTMLDivElement>(null);
  // Read by the cleanup below: false once the user went back to the code.
  const live = useRef(rendered);
  live.current = rendered;

  // On unmount, remember the page view and the dragged height.
  useLayoutEffect(() => {
    const el = sizer.current;
    if (!el) return;
    return () => {
      if (live.current) shown.set(code, { height: el.style.height });
    };
  }, [rendered, code]);

  const toggle = () => {
    if (rendered) shown.delete(code);
    setRendered(!rendered);
  };

  return (
    <div className="my-1">
      <div className="relative">
        {rendered ? (
          <div className="rounded-sm bg-well px-1 pb-1 pt-8">
            <span className="absolute left-2 top-1 flex h-6 items-center text-[0.85em] text-muted">Preview</span>
            {/* The handle is CSS: no script runs in the frame, so nothing can
                measure the page. The bottom padding keeps the grip off it. */}
            <div
              ref={sizer}
              style={initial?.height ? { height: initial.height } : undefined}
              className="h-80 max-h-[80vh] min-h-24 resize-y overflow-hidden pb-3"
            >
              <iframe sandbox="" srcDoc={doc} title="HTML preview" className="block h-full w-full rounded-sm border-0" />
            </div>
          </div>
        ) : (
          <CodeBlock code={code} lang={lang} className={FENCE_CODE_CLASS} />
        )}
        <div className="absolute right-1 top-1 flex gap-0.5 rounded-sm bg-well">
          <button
            onClick={toggle}
            title={rendered ? "Code" : "Render"}
            aria-label={rendered ? "Code" : "Render"}
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-sm text-muted"
          >
            {rendered ? <CodeIcon /> : <RenderIcon />}
          </button>
          <OpenInBrowserButton html={doc} onResult={setError} />
          <CopyButton text={code} label="Copy code" />
        </div>
      </div>
      {error && (
        <div role="alert" className="mb-2 mt-1 text-[0.85em] text-muted">
          {error.charAt(0).toUpperCase() + error.slice(1)}
        </div>
      )}
    </div>
  );
}
