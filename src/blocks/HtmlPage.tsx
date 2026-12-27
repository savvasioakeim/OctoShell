import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { pageDoc, pageFile } from "./pageDoc";

/** The blocks shown as a page, by their code, with the height each was dragged to. The
 *  feed drops a block that scrolls away, and this brings it back as it was. */
const shown = new Map<string, string>();

const BUTTON = "rounded-sm border border-edge px-1.5 py-0.5 text-[11px] text-gray-200 hover:bg-edge";

/** An `html` block of a reply. `children` is its code, shown until the page is asked for. */
export function HtmlPage({ code, copy, children }: { code: string; copy: ReactNode; children: ReactNode }) {
  const [page, setPage] = useState(() => shown.has(code));
  const [doc, setDoc] = useState(() => pageDoc(code));
  const [error, setError] = useState("");
  const frame = useRef<HTMLDivElement>(null);
  const height = useRef(shown.get(code) ?? "");

  // The code may still be streaming in: load it once it rests.
  useEffect(() => {
    const t = setTimeout(() => setDoc(pageDoc(code)), 300);
    return () => clearTimeout(t);
  }, [code]);
  useLayoutEffect(() => {
    if (!page) return;
    const el = frame.current;
    return () => {
      height.current = el?.style.height ?? "";
      shown.set(code, height.current);
    };
  }, [page, code]);

  const toggle = () => {
    setPage(!page);
    // After the effect above has kept it.
    if (page) queueMicrotask(() => shown.delete(code));
  };
  const open = () => invoke("open_page", { html: pageFile(code) }).then(() => setError(""), (e) => setError(String(e)));

  return (
    <div className="my-2">
      {page ? (
        <div className="group relative rounded-sm bg-well p-1">
          <div ref={frame} style={{ height: height.current || undefined }} className="h-80 max-h-[80vh] min-h-24 resize-y overflow-hidden pb-3">
            <iframe sandbox="" srcDoc={doc} title="HTML preview" className="block h-full w-full rounded-sm border-0 bg-white" />
          </div>
          {copy}
        </div>
      ) : (
        <div className="[&>*]:my-0">{children}</div>
      )}
      <div className="mt-1 flex flex-wrap items-center gap-1.5">
        <button onClick={toggle} className={BUTTON}>{page ? "Show the code" : "Show the page"}</button>
        <button onClick={open} className={BUTTON}>Open in browser</button>
        {page && <span className="text-[11px] text-muted">Without scripts or pictures from the web</span>}
        {error && <span role="alert" className="text-[11px] text-red-400">{error}</span>}
      </div>
    </div>
  );
}
