import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { CloseIcon } from "../ui/icons";

const STEP = 1.25;
/** Eight times its own size, or eight times what fits for one that is tiny. */
const MOST = 8;
/** A press that moves less than this is a click, not a drag. */
const SLOP = 4;

type Size = { w: number; h: number };
/** A point of the picture (0 to 1 each way) and where in the window it belongs. */
type Anchor = { fx: number; fy: number; x: number; y: number };

const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));

/** A picture as large as the window, to zoom and move around in. The wheel zooms at
 *  the pointer, a drag moves, and Escape or a click beside the picture closes. */
export function PictureViewer({ src, alt, drawn, onClose }: { src: string; alt: string; drawn?: boolean; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const img = useRef<HTMLImageElement>(null);
  const [own, setOwn] = useState<Size | null>(null);
  const [room, setRoom] = useState<Size | null>(null);
  /** 1 is the size that fits. */
  const [zoom, setZoom] = useState(1);
  const anchor = useRef<Anchor | null>(null);
  const press = useRef<{ x: number; y: number; left: number; top: number } | null>(null);
  const dragged = useRef(false);

  const fit = own && room ? Math.min(room.w / own.w, room.h / own.h, drawn ? Infinity : 1) : 0;
  const most = fit ? Math.max(MOST, MOST / fit) : 1;

  useEffect(() => {
    dialog.current?.showModal();
    const el = stage.current!;
    const watch = new ResizeObserver(() => setRoom({ w: el.clientWidth, h: el.clientHeight }));
    watch.observe(el);
    return () => watch.disconnect();
  }, []);

  /** Zoom by `factor`, holding still what is at (x, y), or in the middle. */
  const zoomBy = useCallback((factor: number, x?: number, y?: number) => {
    const s = stage.current!.getBoundingClientRect();
    const i = img.current!.getBoundingClientRect();
    if (!i.width || !i.height) return;
    const at = { x: x ?? s.left + s.width / 2, y: y ?? s.top + s.height / 2 };
    anchor.current = { ...at, fx: clamp((at.x - i.left) / i.width, 0, 1), fy: clamp((at.y - i.top) / i.height, 0, 1) };
    setZoom((z) => clamp(z * factor, 1, most));
  }, [most]);

  useLayoutEffect(() => {
    const a = anchor.current;
    anchor.current = null;
    if (!a) return;
    const i = img.current!.getBoundingClientRect();
    stage.current!.scrollLeft += i.left + a.fx * i.width - a.x;
    stage.current!.scrollTop += i.top + a.fy * i.height - a.y;
  }, [zoom]);

  // React's own wheel listener is passive, so it could not keep the page still.
  useEffect(() => {
    const el = dialog.current!;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const pixels = e.deltaMode === WheelEvent.DOM_DELTA_PIXEL ? e.deltaY : e.deltaY * 33;
      // A trackpad pinch arrives as Ctrl and the wheel, in much smaller steps.
      if (pixels) zoomBy(Math.exp(-clamp(pixels, -200, 200) * (e.ctrlKey ? 0.01 : 0.002)), e.clientX, e.clientY);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [zoomBy]);

  const onKeyDown = (e: KeyboardEvent) => {
    e.stopPropagation();
    if (e.altKey) return;
    const move = (x: number, y: number) => stage.current!.scrollBy(x, y);
    if (e.key === "+" || e.key === "=") zoomBy(STEP);
    else if (e.key === "-" || e.key === "_") zoomBy(1 / STEP);
    else if (e.key === "0") setZoom(1);
    else if (e.key === "ArrowLeft") move(-60, 0);
    else if (e.key === "ArrowRight") move(60, 0);
    else if (e.key === "ArrowUp") move(0, -60);
    else if (e.key === "ArrowDown") move(0, 60);
    else return;
    e.preventDefault();
  };

  const onPointerDown = (e: PointerEvent) => {
    dragged.current = false;
    if (e.button !== 0) return;
    const el = stage.current!;
    press.current = { x: e.clientX, y: e.clientY, left: el.scrollLeft, top: el.scrollTop };
  };
  const onPointerMove = (e: PointerEvent) => {
    const p = press.current;
    if (!p) return;
    const dx = e.clientX - p.x;
    const dy = e.clientY - p.y;
    const el = stage.current!;
    if (!dragged.current) {
      if (Math.hypot(dx, dy) < SLOP) return;
      dragged.current = true;
      try {
        // Only now: captured from the start, a click would never be the picture's.
        el.setPointerCapture(e.pointerId);
      } catch {
        // The pointer is already gone.
      }
    }
    el.scrollTo(p.left - dx, p.top - dy);
  };
  const release = () => (press.current = null);

  return (
    <dialog
      ref={dialog}
      // Focusable, so the keys still work after a click on the picture.
      tabIndex={-1}
      aria-label={alt}
      onClose={onClose}
      onClick={(e) => e.target === e.currentTarget && !dragged.current && dialog.current?.close()}
      onKeyDown={onKeyDown}
      className="m-auto max-h-none max-w-none rounded-lg border border-edge bg-card p-3 outline-none backdrop:bg-black/70"
    >
      <div
        ref={stage}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={release}
        onPointerCancel={release}
        onClick={(e) => {
          if (dragged.current) return;
          if (e.target !== img.current) dialog.current?.close();
          else if (zoom === 1) zoomBy(Math.max(2.5, 1 / fit), e.clientX, e.clientY);
        }}
        className="flex h-[85vh] w-[90vw] touch-none select-none overflow-hidden"
      >
        <img
          ref={img}
          src={src}
          alt={alt}
          draggable={false}
          onLoad={(e) => setOwn({ w: e.currentTarget.naturalWidth || 300, h: e.currentTarget.naturalHeight || 150 })}
          style={fit ? { width: own!.w * fit * zoom, height: own!.h * fit * zoom } : { visibility: "hidden" }}
          className={`m-auto max-w-none shrink-0 object-contain ${zoom === 1 ? "cursor-zoom-in" : "cursor-grab active:cursor-grabbing"}`}
        />
      </div>
      <div className="absolute right-2 top-2 flex gap-1">
        <Tool label="Zoom out" title="Zoom out (-)" onClick={() => zoomBy(1 / STEP)}>−</Tool>
        <Tool label="Fit to window" title="Fit to window (0)" onClick={() => setZoom(1)} wide>{fit ? `${Math.round(fit * zoom * 100)}%` : ""}</Tool>
        <Tool label="Zoom in" title="Zoom in (+)" onClick={() => zoomBy(STEP)}>+</Tool>
        <Tool label="Close picture" title="Close (Esc)" onClick={() => dialog.current?.close()}><CloseIcon /></Tool>
      </div>
    </dialog>
  );
}

function Tool({ label, title, onClick, wide, children }: { label: string; title: string; onClick: () => void; wide?: boolean; children: ReactNode }) {
  return (
    <button onClick={onClick} aria-label={label} title={title} className={`h-7 rounded-sm border border-edge bg-panel text-xs tabular-nums text-gray-200 hover:bg-edge ${wide ? "w-14" : "w-7"}`}>
      {children}
    </button>
  );
}
