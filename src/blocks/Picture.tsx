import { createContext, useContext, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { PictureViewer } from "./PictureViewer";

/** The folder a picture's relative path is in. Empty where there is none. */
export const PictureFolder = createContext("");

/** How tall each picture was, so one that comes back into view takes its place at
 *  once and the feed does not jump. */
const heights = new Map<string, number>();

/** A picture that a click shows as large as the window. `drawn` ones, such as a
 *  diagram, also grow past their own size there. */
export function Zoomable({ src, alt, drawn, onLoad, onError }: { src: string; alt: string; drawn?: boolean; onLoad?: (height: number) => void; onError?: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button onClick={() => setOpen(true)} aria-label={`Enlarge ${alt}`} title="Enlarge" className="block max-w-full cursor-zoom-in rounded-sm">
        <img src={src} alt={alt} draggable={false} onLoad={(e) => onLoad?.(e.currentTarget.offsetHeight)} onError={onError} className="max-h-80 max-w-full rounded-sm" />
      </button>
      {open && <PictureViewer src={src} alt={alt} drawn={drawn} onClose={() => setOpen(false)} />}
    </>
  );
}

/** The picture file at `path`, or a line that says it is not there. */
export function Picture({ path, alt }: { path: string; alt?: string }) {
  const cwd = useContext(PictureFolder);
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const key = `${cwd}\n${path}`;
  useEffect(() => {
    let made: string | null = null;
    let alive = true;
    setUrl(null);
    setFailed(false);
    invoke<ArrayBuffer>("read_picture", { path, cwd }).then(
      (bytes) => {
        if (!alive) return;
        // The type matters only to an SVG: the rest are told by their bytes.
        made = URL.createObjectURL(new Blob([bytes], { type: /\.svg$/i.test(path) ? "image/svg+xml" : "" }));
        setUrl(made);
      },
      () => alive && setFailed(true),
    );
    return () => {
      alive = false;
      if (made) URL.revokeObjectURL(made);
    };
  }, [path, cwd]);

  const name = alt || path.split(/[\\/]/).pop() || path;
  if (failed) return <span title={path} className="text-muted">{name} (this picture can't be shown)</span>;
  return (
    <span className="my-1 block" style={{ minHeight: heights.get(key) }}>
      {url && <Zoomable src={url} alt={name} onLoad={(h) => heights.set(key, h)} onError={() => setFailed(true)} />}
    </span>
  );
}
