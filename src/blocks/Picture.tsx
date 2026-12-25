import { createContext, useContext, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";

/** The folder a picture's relative path is in. Empty where there is none. */
export const PictureFolder = createContext("");

/** How tall each picture was, so one that comes back into view takes its place at
 *  once and the feed does not jump. */
const heights = new Map<string, number>();

/** A picture that a click shows as large as the window. `drawn` ones, such as a
 *  diagram, also grow past their own size there. */
export function Zoomable({ src, alt, drawn, onLoad, onError }: { src: string; alt: string; drawn?: boolean; onLoad?: (height: number) => void; onError?: () => void }) {
  const [open, setOpen] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (open) dialog.current?.showModal();
  }, [open]);
  const close = () => dialog.current?.close();
  return (
    <>
      <button onClick={() => setOpen(true)} aria-label={`Enlarge ${alt}`} title="Enlarge" className="block max-w-full cursor-zoom-in rounded-sm">
        <img src={src} alt={alt} draggable={false} onLoad={(e) => onLoad?.(e.currentTarget.offsetHeight)} onError={onError} className="max-h-80 max-w-full rounded-sm" />
      </button>
      {open && (
        <dialog
          ref={dialog}
          aria-label={alt}
          onClose={() => setOpen(false)}
          onClick={close}
          onKeyDown={(e) => e.stopPropagation()}
          className="m-auto max-h-none max-w-none cursor-zoom-out rounded-lg border border-edge bg-card p-3 backdrop:bg-black/70"
        >
          <button onClick={close} aria-label="Close picture" className="absolute right-2 top-2 rounded-sm border border-edge bg-panel px-2 py-0.5 text-xs text-gray-200 hover:bg-edge">✕</button>
          <img src={src} alt={alt} draggable={false} className={drawn ? "h-[85vh] w-[90vw] object-contain" : "max-h-[85vh] max-w-[90vw]"} />
        </dialog>
      )}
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
