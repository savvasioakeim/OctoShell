import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { diagramColours, drawDiagram, drawnDiagram, onDiagramColours, type Drawn } from "../util/diagram";
import { Zoomable } from "./Picture";

/** A `mermaid` block of a reply. `children` is its code, shown until the diagram is
 *  drawn and for one that can't be. */
export function Diagram({ code, copy, children }: { code: string; copy: ReactNode; children: ReactNode }) {
  const colours = useSyncExternalStore(onDiagramColours, diagramColours);
  const [drawn, setDrawn] = useState<Drawn | undefined>(() => drawnDiagram(code));
  useEffect(() => {
    let alive = true;
    // The code may still be streaming in: draw it once it rests.
    const t = setTimeout(() => {
      drawDiagram(code).then((d) => alive && setDrawn(d), (e) => console.warn("couldn't load Mermaid", e));
    }, drawnDiagram(code) === undefined ? 300 : 0);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [code, colours]);

  if (drawn) {
    return (
      <div className="group relative my-2 overflow-x-auto rounded-sm bg-well p-2">
        <Zoomable src={drawn} alt="diagram" drawn onError={() => setDrawn(null)} />
        {copy}
      </div>
    );
  }
  return (
    <>
      {children}
      {drawn === null && <div className="-mt-1 mb-2 text-[12px] text-muted">This diagram can't be drawn.</div>}
    </>
  );
}
